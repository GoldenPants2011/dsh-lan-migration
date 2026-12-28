/**
 * Read-only workspace discovery and dry-run inventory.
 *
 * The scanner only enumerates names and file metadata. It never opens file
 * contents and never descends into excluded or sensitive directories. Default
 * exclusions are intentionally conservative; build artifacts and credentials
 * stay out of every migration plan unless a later phase explicitly adds them.
 */
import { randomBytes } from 'node:crypto'
import { lstat, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

export const SCANNER_VERSION = 1
export const DEFAULT_LARGE_DIR_BYTES = 1024 ** 3
export const DEFAULT_MAX_FILES = 2_000_000
export const DEFAULT_EXCLUSION_POLICY = 'default-safe-v1'

export const EXCLUSION_LABELS = Object.freeze({
  private_material: '私有材料、密钥或凭据（仅元数据，不读取内容）',
  credentials: '凭据或环境变量文件（不读取内容）',
  machine_local: '机器相关配置（不迁移）',
  git_metadata: 'Git 元数据（后续阶段使用 bundle/patch，不按普通文件复制）',
  cache: '可重建缓存',
  runtime_state: '插件或工具运行时状态',
  dependencies: '依赖目录（应由目标机重装）',
  build_output: '构建产物',
  temporary: '临时文件或自动保存',
  reparse_point: '符号链接或目录联接（不跟随）',
  special_file: '特殊文件（不复制）',
})

const EXCLUDED_DIRECTORY_NAMES = new Map([
  ['.git', 'git_metadata'],
  ['.private', 'private_material'],
  ['.ssh', 'private_material'],
  ['.cache', 'cache'],
  ['.gradle', 'cache'],
  ['.dsh-pilot', 'runtime_state'],
  ['node_modules', 'dependencies'],
  ['build', 'build_output'],
  ['.tmp', 'temporary'],
  ['.temp', 'temporary'],
  ['tmp', 'temporary'],
  ['temp', 'temporary'],
])

const SENSITIVE_FILE_NAMES = new Set([
  'keystore.properties',
  'local.properties',
  '.credentials.yaml',
  '.credentials.yml',
  '.env',
  '.env.local',
  '.env.production',
  '.env.development',
  '.npmrc',
  '.pypirc',
  '.netrc',
])

const TEMP_FILE_PATTERN = /\.(tmp|temp|swp|swo|autosave|bak~)$/i
const SYSTEM_JUNK = new Set(['.ds_store', 'thumbs.db', 'desktop.ini'])

export function classifyDirectoryName(name) {
  return EXCLUDED_DIRECTORY_NAMES.get(name.toLowerCase()) ?? null
}

export function classifyFileName(name) {
  const lower = name.toLowerCase()
  if (lower === '.git') return 'git_metadata'
  if (SENSITIVE_FILE_NAMES.has(lower) || lower.startsWith('.env.') || lower.startsWith('.credentials.')) return 'credentials'
  if (lower === '.private' || lower.startsWith('.private.')) return 'private_material'
  if (lower.endsWith('.dpapi')) return 'credentials'
  if (/^id_(rsa|ed25519|ecdsa|dsa)(\.|$)/.test(lower)) return 'private_material'
  if (/\.(pem|key|p12|pfx|jks|keystore|kdbx)$/.test(lower)) return 'private_material'
  if (SYSTEM_JUNK.has(lower) || TEMP_FILE_PATTERN.test(name) || name.startsWith('~$')) return 'temporary'
  return null
}

function abortError() {
  const error = new Error('workspace scan aborted')
  error.name = 'AbortError'
  return error
}

function emptyCounts() {
  return {}
}

function addCount(target, category, amount = 1) {
  target[category] = (target[category] ?? 0) + amount
}

function mergeCounts(target, source) {
  for (const [key, value] of Object.entries(source)) addCount(target, key, value)
}

function failureCode(error) {
  if (error && typeof error.code === 'string') return error.code
  return 'READ_ERROR'
}

function compareNames(a, b) {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
}

async function measureTree(root, state, options, depth = 0) {
  if (state.truncated) return
  if (options.signal?.aborted) throw abortError()
  if (depth > 80) {
    state.truncated = true
    addError(state, 'MAX_DEPTH', '.')
    return
  }
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch (error) {
    addError(state, failureCode(error), '.')
    return
  }
  entries.sort(compareNames)
  const subdirectories = []
  const files = []
  for (const entry of entries) {
    if (options.signal?.aborted) throw abortError()
    if (entry.isSymbolicLink()) {
      addCount(state.excludedCounts, 'reparse_point')
      continue
    }
    if (entry.isDirectory()) {
      const category = classifyDirectoryName(entry.name)
      if (category !== null) {
        addCount(state.excludedCounts, category)
        continue
      }
      subdirectories.push(entry.name)
      continue
    }
    if (entry.isFile()) {
      const category = classifyFileName(entry.name)
      if (category !== null) {
        addCount(state.excludedCounts, category)
        continue
      }
      files.push(entry.name)
      continue
    }
    addCount(state.excludedCounts, 'special_file')
  }

  // Stat files in modest batches so large flat folders stay responsive.
  for (let offset = 0; offset < files.length; offset += 64) {
    if (state.truncated) return
    if (options.signal?.aborted) throw abortError()
    const batch = files.slice(offset, offset + 64)
    const stats = await Promise.all(batch.map(async name => {
      try {
        return await lstat(join(root, name))
      } catch (error) {
        addError(state, failureCode(error), name)
        return null
      }
    }))
    for (const info of stats) {
      if (info === null) continue
      if (state.files >= options.maxFiles) {
        state.truncated = true
        return
      }
      state.files++
      state.bytes += info.size
    }
  }

  for (const name of subdirectories) {
    if (state.truncated) return
    if (options.signal?.aborted) throw abortError()
    state.directories++
    await measureTree(join(root, name), state, options, depth + 1)
  }
}

function addError(state, code, relativePath) {
  if (state.errors.length >= 12) {
    state.errorCount++
    return
  }
  state.errors.push({ code, relativePath })
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length)
  let cursor = 0
  async function run() {
    while (true) {
      const index = cursor++
      if (index >= items.length) return
      results[index] = await worker(items[index], index)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run))
  return results
}

/** Scan one registered directory. Missing paths are reported, never created. */
export async function scanDirectory(root, options = {}) {
  const largeDirBytes = Number.isFinite(options.largeDirBytes) && options.largeDirBytes > 0
    ? options.largeDirBytes
    : DEFAULT_LARGE_DIR_BYTES
  const maxFiles = Number.isFinite(options.maxFiles) && options.maxFiles > 0
    ? Math.floor(options.maxFiles)
    : DEFAULT_MAX_FILES
  const settings = { signal: options.signal, maxFiles }
  let rootStat
  try {
    rootStat = await stat(root)
  } catch (error) {
    return {
      path: root,
      exists: false,
      totalBytes: 0,
      fileCount: 0,
      directoryCount: 0,
      gitRepository: false,
      topLevel: [],
      excludedTopLevel: [],
      excludedCounts: {},
      errors: [{ code: failureCode(error), relativePath: '.' }],
      truncated: false,
    }
  }
  if (!rootStat.isDirectory()) {
    return {
      path: root,
      exists: false,
      totalBytes: 0,
      fileCount: 0,
      directoryCount: 0,
      gitRepository: false,
      topLevel: [],
      excludedTopLevel: [],
      excludedCounts: {},
      errors: [{ code: 'NOT_A_DIRECTORY', relativePath: '.' }],
      truncated: false,
    }
  }

  let rootEntries
  try {
    rootEntries = await readdir(root, { withFileTypes: true })
  } catch (error) {
    return {
      path: root,
      exists: true,
      totalBytes: 0,
      fileCount: 0,
      directoryCount: 0,
      gitRepository: false,
      topLevel: [],
      excludedTopLevel: [],
      excludedCounts: {},
      errors: [{ code: failureCode(error), relativePath: '.' }],
      truncated: false,
    }
  }
  rootEntries.sort(compareNames)
  const gitRepository = rootEntries.some(entry => entry.name === '.git')

  const shared = {
    bytes: 0,
    files: 0,
    directories: 0,
    excludedCounts: emptyCounts(),
    errors: [],
    errorCount: 0,
    truncated: false,
  }
  const excludedTopLevel = []
  const topEntries = []

  for (const entry of rootEntries) {
    const path = join(root, entry.name)
    if (entry.isSymbolicLink()) {
      excludedTopLevel.push({ relativePath: entry.name, kind: 'symlink', category: 'reparse_point' })
      addCount(shared.excludedCounts, 'reparse_point')
      continue
    }
    if (entry.isDirectory()) {
      const category = classifyDirectoryName(entry.name)
      if (category !== null) {
        excludedTopLevel.push({ relativePath: entry.name, kind: 'directory', category })
        addCount(shared.excludedCounts, category)
        continue
      }
      const state = {
        bytes: 0,
        files: 0,
        directories: 0,
        excludedCounts: emptyCounts(),
        errors: [],
        errorCount: 0,
        truncated: shared.truncated,
      }
      await measureTree(path, state, settings, 1)
      shared.bytes += state.bytes
      shared.files += state.files
      shared.directories += state.directories
      shared.truncated = state.truncated
      mergeCounts(shared.excludedCounts, state.excludedCounts)
      for (const error of state.errors) addError(shared, error.code, `${entry.name}/${error.relativePath}`)
      shared.errorCount += Math.max(0, state.errorCount - state.errors.length)
      const optional = entry.name === '_work' || state.bytes >= largeDirBytes
      topEntries.push({
        relativePath: entry.name,
        kind: 'directory',
        sizeBytes: state.bytes,
        fileCount: state.files,
        directoryCount: state.directories,
        optional,
        defaultSelected: !optional,
        ...(optional ? { optionalReason: entry.name === '_work' ? 'large_named_folder' : 'large_directory' } : {}),
      })
      continue
    }
    if (entry.isFile()) {
      const category = classifyFileName(entry.name)
      if (category !== null) {
        excludedTopLevel.push({ relativePath: entry.name, kind: 'file', category })
        addCount(shared.excludedCounts, category)
        continue
      }
      let info
      try {
        info = await lstat(path)
      } catch (error) {
        addError(shared, failureCode(error), entry.name)
        continue
      }
      if (shared.files >= maxFiles) {
        shared.truncated = true
        continue
      }
      shared.files++
      shared.bytes += info.size
      topEntries.push({
        relativePath: entry.name,
        kind: 'file',
        sizeBytes: info.size,
        fileCount: 1,
        directoryCount: 0,
        optional: false,
        defaultSelected: true,
      })
      continue
    }
    excludedTopLevel.push({ relativePath: entry.name, kind: 'other', category: 'special_file' })
    addCount(shared.excludedCounts, 'special_file')
  }

  return {
    path: root,
    exists: true,
    totalBytes: shared.bytes,
    fileCount: shared.files,
    directoryCount: shared.directories,
    gitRepository,
    topLevel: topEntries,
    excludedTopLevel,
    excludedCounts: shared.excludedCounts,
    errors: shared.errors,
    // The capped error list is enough for the UI; errorCount preserves the total.
    ...(shared.errorCount > 0 ? { errorCount: shared.errorCount } : {}),
    truncated: shared.truncated,
  }
}

/**
 * Scan workspace descriptors from the live registry. Nothing is written and the
 * only filesystem calls are stat/readdir/lstat. Results are plain JSON.
 */
export async function scanWorkspaces(workspaces, options = {}) {
  const startedAt = new Date().toISOString()
  const started = Date.now()
  const results = []
  for (const workspace of workspaces) {
    if (options.signal?.aborted) throw abortError()
    const directories = []
    for (const directory of workspace.directories ?? []) {
      const scan = await scanDirectory(directory.path, options)
      directories.push({
        path: directory.path,
        role: directory.role,
        exists: scan.exists,
        totalBytes: scan.totalBytes,
        fileCount: scan.fileCount,
        directoryCount: scan.directoryCount,
        gitRepository: scan.gitRepository,
        topLevel: scan.topLevel,
        excludedTopLevel: scan.excludedTopLevel,
        excludedCounts: scan.excludedCounts,
        errors: scan.errors,
        ...(scan.errorCount === undefined ? {} : { errorCount: scan.errorCount }),
        truncated: scan.truncated,
      })
    }
    const totalBytes = directories.reduce((sum, directory) => sum + directory.totalBytes, 0)
    const totalFiles = directories.reduce((sum, directory) => sum + directory.fileCount, 0)
    const optionalEntries = []
    directories.forEach((directory, directoryIndex) => {
      for (const entry of directory.topLevel) {
        if (!entry.optional) continue
        optionalEntries.push({
          key: `${directoryIndex}:${entry.relativePath}`,
          directoryIndex,
          directoryPath: directory.path,
          relativePath: entry.relativePath,
          sizeBytes: entry.sizeBytes,
          fileCount: entry.fileCount,
          optionalReason: entry.optionalReason ?? 'large_directory',
        })
      }
    })
    const optionalBytes = optionalEntries.reduce((sum, entry) => sum + entry.sizeBytes, 0)
    const optionalFiles = optionalEntries.reduce((sum, entry) => sum + entry.fileCount, 0)
    const excludedCounts = {}
    for (const directory of directories) mergeCounts(excludedCounts, directory.excludedCounts)
    results.push({
      workspaceId: workspace.id,
      title: workspace.title,
      environmentId: workspace.environmentId,
      sessionCount: workspace.sessionCount,
      ...(workspace.history ? { history: workspace.history } : {}),
      ...(workspace.returnSync ? { returnSync: workspace.returnSync } : {}),
      directories,
      gitRepository: directories.some(directory => directory.gitRepository),
      totalBytes,
      totalFiles,
      includedBytes: totalBytes - optionalBytes,
      includedFiles: totalFiles - optionalFiles,
      optionalEntries,
      excludedTopLevel: directories.flatMap((directory, directoryIndex) =>
        directory.excludedTopLevel.map(entry => ({ directoryIndex, ...entry }))),
      excludedCounts,
      warnings: directories.reduce((sum, directory) => sum + directory.errors.length + (directory.truncated ? 1 : 0) + (directory.exists ? 0 : 1), 0),
    })
  }
  const finishedAt = new Date().toISOString()
  return {
    scannerVersion: SCANNER_VERSION,
    readOnly: true,
    scanId: randomBytes(12).toString('hex'),
    startedAt,
    finishedAt,
    durationMs: Date.now() - started,
    largeDirThresholdBytes: Number.isFinite(options.largeDirBytes) && options.largeDirBytes > 0
      ? options.largeDirBytes
      : DEFAULT_LARGE_DIR_BYTES,
    exclusionPolicy: DEFAULT_EXCLUSION_POLICY,
    workspaces: results,
    totals: {
      workspaces: results.length,
      scannedBytes: results.reduce((sum, item) => sum + item.totalBytes, 0),
      scannedFiles: results.reduce((sum, item) => sum + item.totalFiles, 0),
      proposedBytes: results.reduce((sum, item) => sum + item.includedBytes, 0),
      proposedFiles: results.reduce((sum, item) => sum + item.includedFiles, 0),
    },
  }
}

/** Strip scan-session metadata and produce the immutable plan body. */
export function buildPlanFromInventory(inventory, { requestId, migrationId, createdAt, senderDevice, features = {} }) {
  const workspaces = inventory.workspaces.map(workspace => ({
    workspaceId: workspace.workspaceId,
    title: workspace.title,
    environmentId: workspace.environmentId,
    sessionCount: workspace.sessionCount,
    ...(workspace.history ? { history: workspace.history } : {}),
    ...(workspace.returnSync ? { returnSync: workspace.returnSync } : {}),
    included: true,
    gitRepository: workspace.gitRepository,
    directories: workspace.directories.map(directory => ({
      path: directory.path,
      role: directory.role,
      exists: directory.exists,
      gitRepository: directory.gitRepository,
      totalBytes: directory.totalBytes,
      fileCount: directory.fileCount,
      directoryCount: directory.directoryCount,
      topLevel: directory.topLevel,
      excludedTopLevel: directory.excludedTopLevel,
      excludedCounts: directory.excludedCounts,
      errors: directory.errors,
      truncated: directory.truncated,
    })),
    totalBytes: workspace.totalBytes,
    totalFiles: workspace.totalFiles,
    includedBytes: workspace.includedBytes,
    includedFiles: workspace.includedFiles,
    optionalEntries: workspace.optionalEntries,
    excludedCounts: workspace.excludedCounts,
    warnings: workspace.warnings,
  }))
  return {
    protocol: 1,
    schemaVersion: 1,
    requestId,
    migrationId,
    createdAt,
    mode: 'forward',
    readOnly: true,
    baseSnapshotId: null,
    senderDevice,
    workspaces,
    totals: {
      workspaces: workspaces.length,
      scannedBytes: inventory.totals.scannedBytes,
      scannedFiles: inventory.totals.scannedFiles,
      proposedBytes: inventory.totals.proposedBytes,
      proposedFiles: inventory.totals.proposedFiles,
    },
    exclusions: {
      policy: inventory.exclusionPolicy,
      categories: Object.keys(EXCLUSION_LABELS),
    },
    features: {
      transfer: false,
      profile: false,
      sessions: features.sessions === true,
      attachments: features.attachments === true,
      toolchainInstall: false,
    },
  }
}
