/**
 * Target-side staging, verification, backup, overlay restore, and rollback.
 *
 * Restore does not replace existing Git repositories for one-shot migrations
 * or return sync. A continuous-sync batch (workspace.sync) may replace an
 * existing target Git repository only after copying the whole repository into
 * the batch backup; an existing non-repository directory is still rejected.
 * Regular files use a same-directory temp file + rename. Any failure during
 * apply rolls back already-applied files/repositories and keeps the backup.
 */
import { randomBytes } from 'node:crypto'
import { createHash } from 'node:crypto'
import { createReadStream as rawCreateReadStream } from 'node:fs'
import { chmod as rawChmod, copyFile as rawCopyFile, cp as rawCp, lstat as rawLstat, mkdir as rawMkdir, readdir as rawReaddir, readFile as rawReadFile, rename as rawRename, rm as rawRm, rmdir as rawRmdir, stat as rawStat, utimes as rawUtimes, writeFile as rawWriteFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { dirname, isAbsolute, join, parse, resolve, sep } from 'node:path'
import { assertSafeRelativePath, SUPPORTED_SNAPSHOT_SCHEMA_VERSIONS } from './snapshot.js'
import { prepareSessionRestore } from './session-restore.js'
import { longPath, needsExtendedPath, withShortGitCwd } from './long-path.js'
import { decodePack, verifyPackEntry } from './packs.js'

const createReadStream = (path, ...args) => rawCreateReadStream(longPath(path), ...args)
const chmod = (path, ...args) => rawChmod(longPath(path), ...args)
const copyFile = (from, to, ...args) => rawCopyFile(longPath(from), longPath(to), ...args)
const cp = (from, to, ...args) => rawCp(longPath(from), longPath(to), ...args)
const lstat = (path, ...args) => rawLstat(longPath(path), ...args)
const mkdir = (path, ...args) => rawMkdir(longPath(path), ...args)
const readdir = (path, ...args) => rawReaddir(longPath(path), ...args)
const readFile = (path, ...args) => rawReadFile(longPath(path), ...args)
const rename = (from, to, ...args) => rawRename(longPath(from), longPath(to), ...args)
const rm = (path, ...args) => rawRm(longPath(path), ...args)
const rmdir = (path, ...args) => rawRmdir(longPath(path), ...args)
const stat = (path, ...args) => rawStat(longPath(path), ...args)
const utimes = (path, ...args) => rawUtimes(longPath(path), ...args)
const writeFile = (path, ...args) => rawWriteFile(longPath(path), ...args)

function fail(code, message) {
  const error = new Error(message)
  error.name = 'MigrationError'
  error.code = code
  return error
}

function lower(path) {
  return process.platform === 'win32' ? path.toLowerCase() : path
}

function sameOrInside(parent, child) {
  const p = lower(resolve(parent))
  const c = lower(resolve(child))
  return c === p || c.startsWith(p.endsWith(sep) ? p : `${p}${sep}`)
}

export function validateTargetRoot(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096 || value.includes('\0')) {
    throw fail('invalid_target_path', '目标路径无效。')
  }
  if (!isAbsolute(value)) throw fail('invalid_target_path', `目标路径必须是绝对路径：${value}`)
  const normalized = resolve(value)
  if (normalized === parse(normalized).root) throw fail('unsafe_target_root', '不能把整个磁盘根目录作为迁移目标路径。')
  return normalized
}

async function lstatOrNull(path) {
  try { return await lstat(path) } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null
    throw error
  }
}

async function hashFile(path, signal) {
  const hash = createHash('sha256')
  let bytes = 0
  for await (const chunk of createReadStream(path, { signal })) {
    hash.update(chunk)
    bytes += chunk.length
  }
  return { sha256: hash.digest('hex'), bytes }
}

export async function verifyStagingBlobs(manifest, blobsDir, { signal } = {}) {
  if (!manifest || !SUPPORTED_SNAPSHOT_SCHEMA_VERSIONS.includes(manifest.schemaVersion) || !Array.isArray(manifest.blobs)) {
    throw fail('invalid_manifest', '迁移清单结构无效。')
  }
  const seen = new Set()
  for (const blob of manifest.blobs) {
    if (!blob || typeof blob.id !== 'string' || !/^[a-f0-9]{64}$/.test(blob.id) || blob.sha256 !== blob.id) {
      throw fail('invalid_manifest', '迁移 blob 标识无效。')
    }
    if (seen.has(blob.id)) throw fail('invalid_manifest', '迁移清单包含重复 blob。')
    seen.add(blob.id)
    if (!Number.isInteger(blob.size) || blob.size < 0) throw fail('invalid_manifest', '迁移 blob 大小无效。')
    const path = join(blobsDir, blob.id)
    let info
    try {
      info = await lstat(path)
    } catch (error) {
      if (error?.code !== 'ENOENT' || blob.size !== 0) {
        throw fail('blob_missing', `缺少 blob ${blob.id.slice(0, 12)}…`)
      }
      // A zero-byte file has no chunks to upload, so either side may have
      // skipped creating it. Finish staging it here before the hash check.
      try {
        await writeFile(path, Buffer.alloc(0), { flag: 'wx' })
      } catch (writeError) {
        if (writeError?.code !== 'EEXIST') throw writeError
      }
      info = await lstat(path)
    }
    if (!info.isFile() || info.isSymbolicLink()) throw fail('blob_missing', 'blob 不是普通文件。')
    if (info.size !== blob.size) throw fail('blob_size_mismatch', `blob ${blob.id.slice(0, 12)}… 大小不一致。`)
    const digest = await hashFile(path, signal)
    if (digest.bytes !== blob.size || digest.sha256 !== blob.id) {
      throw fail('blob_hash_mismatch', `blob ${blob.id.slice(0, 12)}… SHA-256 校验失败。`)
    }
  }
  return { blobs: seen.size }
}

function runGit(gitExecutable, cwd, args, { signal } = {}) {
  return new Promise((resolvePromise, reject) => {
    if (signal?.aborted) { reject(fail('restore_cancelled', '恢复已取消。')); return }
    const child = spawn(gitExecutable, ['-c', 'core.longpaths=true', ...args], {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
    })
    const out = []
    const err = []
    let killed = false
    const onAbort = () => { killed = true; try { child.kill() } catch {} }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', chunk => out.push(chunk))
    child.stderr.on('data', chunk => { if (err.length < 32) err.push(chunk) })
    child.on('error', error => {
      if (signal) signal.removeEventListener('abort', onAbort)
      if (error?.code === 'ENOENT') reject(fail('git_unavailable', '目标端找不到 Git；无法恢复 Git 仓库。'))
      else reject(fail('git_spawn_failed', `无法在目标端启动 Git：${error?.code ?? 'unknown'}`))
    })
    child.on('close', code => {
      if (signal) signal.removeEventListener('abort', onAbort)
      if (killed) { reject(fail(signal?.aborted ? 'restore_cancelled' : 'git_failed', 'Git 命令被中止。')); return }
      resolvePromise({ code: code ?? -1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8').trim().slice(0, 800) })
    })
  })
}

async function gitOk(gitExecutable, cwd, args, message, signal) {
  const result = await runGit(gitExecutable, cwd, args, { signal })
  if (result.code !== 0) throw fail('git_failed', `${message}${result.stderr ? `：${result.stderr}` : `（退出码 ${result.code}）`}`)
  return result.stdout.trim()
}

async function setMetadata(path, { mode, mtimeMs }) {
  try { if (Number.isInteger(mode) && mode > 0) await chmod(path, mode & 0o777) } catch {}
  try { if (Number.isFinite(mtimeMs)) await utimes(path, new Date(mtimeMs), new Date(mtimeMs)) } catch {}
}

/**
 * Windows refuses rename/copyFile onto a destination carrying the read-only
 * attribute (EPERM), even in a writable directory. Git object files are
 * commonly read-only, so temporarily clear that attribute for replacement.
 * Returns the previous permission bits so a failed operation can restore it.
 */
async function relaxReadOnly(path) {
  if (process.platform !== 'win32') return null
  const info = await lstatOrNull(path)
  if (!info || info.isSymbolicLink() || !info.isFile()) return null
  const mode = info.mode & 0o777
  if ((mode & 0o222) !== 0) return null
  try {
    await chmod(path, mode | 0o200)
    return mode
  } catch {
    return null
  }
}

async function restorePreviousMode(path, mode) {
  if (mode === null) return
  try { await chmod(path, mode) } catch {}
}

/** Build a target-only restore tree under treeDir from verified blobs. */
export async function materializeTree({
  manifest, blobsDir, treeDir,
  gitExecutable = process.env.DSH_GIT_EXECUTABLE || 'git',
  gitLongPathExecutable = gitExecutable,
  signal,
}) {
  await rm(treeDir, { recursive: true, force: true })
  await mkdir(treeDir, { recursive: true })
  const bundleScratch = join(treeDir, '.lanm-bundles')
  await mkdir(bundleScratch, { recursive: true })
  const packCache = new Map()
  const workspaceTrees = []
  for (let wsIndex = 0; wsIndex < manifest.workspaces.length; wsIndex++) {
    if (signal?.aborted) throw fail('restore_cancelled', '恢复已取消。')
    const workspace = manifest.workspaces[wsIndex]
    const wsRoot = join(treeDir, `ws-${String(wsIndex).padStart(3, '0')}`)
    await mkdir(wsRoot, { recursive: true })
    workspaceTrees.push(wsRoot)
    for (const directory of workspace.directories ?? []) {
      const relative = assertSafeRelativePath(directory)
      await mkdir(join(wsRoot, ...relative.split('/')), { recursive: true })
    }
    for (const file of workspace.regularFiles ?? []) {
      const relative = assertSafeRelativePath(file.path)
      const blobPath = join(blobsDir, file.blobId)
      const destination = join(wsRoot, ...relative.split('/'))
      await mkdir(dirname(destination), { recursive: true })
      if (file.packOffset !== undefined) {
        let packed = packCache.get(file.blobId)
        if (!packed) {
          const buffer = await readFile(blobPath)
          packed = { buffer, decoded: decodePack(buffer) }
          // Keep only the most recent pack so large workspaces do not retain
          // every pack buffer in memory; an earlier pack is simply re-read.
          packCache.clear()
          packCache.set(file.blobId, packed)
        }
        const slice = verifyPackEntry(packed.buffer, packed.decoded, {
          path: relative,
          offset: file.packOffset,
          length: file.packLength,
          sha256: file.sha256,
        })
        if (slice.length !== file.size) throw fail('pack_manifest_mismatch', `小文件包条目大小与清单不一致：${relative}`)
        await writeFile(destination, slice, { flag: 'wx' })
      } else {
        await copyFile(blobPath, destination)
      }
      await setMetadata(destination, file)
    }
    for (let repoIndex = 0; repoIndex < (workspace.gitRepositories ?? []).length; repoIndex++) {
      const repo = workspace.gitRepositories[repoIndex]
      // Repository-internal incremental entries keep the target repository
      // and update only their worktree files in place; they have no tree to
      // materialize and no bundle to clone.
      if (repo.incremental === true) continue
      const repoRelative = assertSafeRelativePath(repo.repoPath)
      const destination = join(wsRoot, ...repoRelative.split('/'))
      await mkdir(dirname(destination), { recursive: true })
      const bundlePath = join(bundleScratch, `${wsIndex}-${repoIndex}.bundle`)
      await copyFile(join(blobsDir, repo.bundleBlobId), bundlePath)
      const autocrlf = ['true', 'false', 'input'].includes(repo.coreAutocrlf) ? repo.coreAutocrlf : 'false'
      const repoGit = needsExtendedPath(destination) ? gitLongPathExecutable : gitExecutable
      if (needsExtendedPath(destination)) await mkdir(destination, { recursive: true })
      await withShortGitCwd(destination, async gitDestination => {
      await gitOk(repoGit, treeDir, ['clone', '--no-hardlinks', '--quiet', '-c', 'core.symlinks=false', '-c', `core.autocrlf=${autocrlf}`, bundlePath, gitDestination], `无法从 bundle 恢复 Git 仓库 ${repoRelative}`, signal)
      const remoteNames = (await gitOk(repoGit, gitDestination, ['remote'], '无法读取恢复仓库的 remote', signal)).split(/\r?\n/).filter(Boolean)
      for (const name of remoteNames) await gitOk(repoGit, gitDestination, ['remote', 'remove', name], '无法清理临时 bundle remote', signal)
      const seenRemotes = new Set()
      for (const remote of repo.remotes ?? []) {
        if (!remote || typeof remote.name !== 'string' || !/^[A-Za-z0-9._-]+$/.test(remote.name) || seenRemotes.has(remote.name)) {
          throw fail('invalid_manifest', 'Git remote 名称无效。')
        }
        if (typeof remote.url !== 'string' || !remote.url || remote.url.length > 4096 || /[\0\r\n]/.test(remote.url)) {
          throw fail('invalid_manifest', 'Git remote URL 无效。')
        }
        seenRemotes.add(remote.name)
        await gitOk(repoGit, gitDestination, ['remote', 'add', remote.name, remote.url], '无法恢复 Git remote', signal)
      }
      for (const ref of repo.refs ?? []) {
        if (!ref || typeof ref.name !== 'string' || !/^refs\/(heads|tags)\//.test(ref.name)
          || /[\0\r\n]/.test(ref.name) || typeof ref.commit !== 'string' || !/^[a-f0-9]{40,64}$/.test(ref.commit)) {
          throw fail('invalid_manifest', 'Git 引用记录无效。')
        }
        await gitOk(repoGit, gitDestination, ['update-ref', ref.name, ref.commit], '无法恢复 Git 分支或标签', signal)
      }
      const expectedHead = repo.headCommit
      if (typeof expectedHead !== 'string' || !/^[a-f0-9]{40,64}$/.test(expectedHead)) throw fail('invalid_manifest', 'Git HEAD 记录无效。')
      if (repo.headBranch) {
        await gitOk(repoGit, gitDestination, ['checkout', '--quiet', repo.headBranch], '无法恢复原分支', signal)
      } else {
        await gitOk(repoGit, gitDestination, ['checkout', '--quiet', '--detach', expectedHead], '无法恢复分离 HEAD', signal)
      }
      const actualHead = await gitOk(repoGit, gitDestination, ['rev-parse', 'HEAD'], '无法核验恢复后的 Git HEAD', signal)
      if (actualHead !== expectedHead) throw fail('git_head_mismatch', `恢复后的 Git HEAD 与快照不一致：${repoRelative}`)
      if (repo.patchBlobId) {
        await gitOk(repoGit, gitDestination, ['-c', `core.autocrlf=${autocrlf}`, 'apply', '--binary', '--whitespace=nowarn', join(blobsDir, repo.patchBlobId)], `无法应用 ${repoRelative} 的未提交改动补丁`, signal)
      }
      })
      for (const untracked of repo.untrackedFiles ?? []) {
        const relative = assertSafeRelativePath(untracked.path)
        const target = join(destination, ...relative.split('/'))
        if (await lstatOrNull(target)) throw fail('restore_git_untracked_conflict', `未跟踪文件与仓库内容冲突：${relative}`)
        await mkdir(dirname(target), { recursive: true })
        await copyFile(join(blobsDir, untracked.blobId), target)
        await setMetadata(target, untracked)
      }
      for (const ignored of repo.ignoredFiles ?? []) {
        const relative = assertSafeRelativePath(ignored.path)
        const target = join(destination, ...relative.split('/'))
        if (await lstatOrNull(target)) throw fail('restore_git_ignored_conflict', `Git 忽略文件与仓库内容冲突：${relative}`)
        await mkdir(dirname(target), { recursive: true })
        await copyFile(join(blobsDir, ignored.blobId), target)
        await setMetadata(target, ignored)
      }
    }
  }
  await rm(bundleScratch, { recursive: true, force: true })
  return { treeDir, workspaceTrees }
}

async function ensureDirTracked(path, state) {
  const resolved = resolve(path)
  const missing = []
  let cursor = resolved
  while (true) {
    const info = await lstatOrNull(cursor)
    if (info) {
      if (info.isSymbolicLink() || !info.isDirectory()) throw fail('target_path_conflict', `目标路径的上级不是普通目录：${cursor}`)
      break
    }
    missing.push(cursor)
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  for (const dir of missing.reverse()) {
    try {
      await mkdir(dir)
      state.createdDirs.push(dir)
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      const info = await lstatOrNull(dir)
      if (!info || !info.isDirectory() || info.isSymbolicLink()) throw fail('target_path_conflict', '创建目标目录时遇到非目录冲突。')
    }
  }
}

async function checkDirectoryOrAbsent(path, { mustBeAbsent = false } = {}) {
  const info = await lstatOrNull(path)
  if (!info) return false
  if (mustBeAbsent) throw fail('target_git_conflict', `目标 Git 仓库路径已存在，Phase 1 不覆盖已有仓库：${path}`)
  if (info.isSymbolicLink() || !info.isDirectory()) throw fail('target_path_conflict', `目标路径冲突（不是普通目录）：${path}`)
  return true
}

function deletedPaths(workspace) {
  return [
    ...(Array.isArray(workspace.returnChanges?.deletedFiles) ? workspace.returnChanges.deletedFiles : []),
    ...(Array.isArray(workspace.sync?.deletedFiles) ? workspace.sync.deletedFiles : []),
  ]
}

async function preflight({ manifest, treeDir, dataDir }) {
  const roots = new Map()
  const rootList = []
  for (let wsIndex = 0; wsIndex < manifest.workspaces.length; wsIndex++) {
    const workspace = manifest.workspaces[wsIndex]
    const root = validateTargetRoot(workspace.targetRootPath)
    if (sameOrInside(root, dataDir) || sameOrInside(dataDir, root)) {
      throw fail('target_inside_plugin_data', `目标路径与插件数据目录重叠，已拒绝：${root}`)
    }
    for (const existing of rootList) {
      if (sameOrInside(existing, root) || sameOrInside(root, existing)) throw fail('target_root_overlap', '多个工作区的目标路径互相重叠，已拒绝恢复。')
    }
    rootList.push(root)
    roots.set(workspace.workspaceId, root)
    await checkDirectoryOrAbsent(root)
    const repoPaths = new Set()
    for (const repo of workspace.gitRepositories ?? []) {
      const rel = assertSafeRelativePath(repo.repoPath)
      repoPaths.add(rel)
      for (const other of repoPaths) {
        if (other !== rel && (other.startsWith(`${rel}/`) || rel.startsWith(`${other}/`))) throw fail('invalid_manifest', 'Git 仓库路径互相嵌套。')
      }
      const absolute = join(root, ...rel.split('/'))
      const parentInfo = await checkDirectoryOrAbsent(dirname(absolute))
      if (!parentInfo) {
        // If the parent does not exist, ensure no existing file blocks an ancestor.
        let cursor = root
        for (const part of rel.split('/').slice(0, -1)) {
          cursor = join(cursor, part)
          const info = await lstatOrNull(cursor)
          if (!info) break
          if (info.isSymbolicLink() || !info.isDirectory()) throw fail('target_path_conflict', 'Git 目标路径的上级不是普通目录。')
        }
      }
      if (repo.incremental === true) {
        const info = await lstatOrNull(absolute)
        if (!info || info.isSymbolicLink() || !info.isDirectory()) {
          throw fail('target_git_conflict', `仓库内增量更新需要目标端已有 Git 仓库：${rel}`)
        }
        if (!await lstatOrNull(join(absolute, '.git'))) {
          throw fail('target_git_conflict', `仓库内增量更新需要目标端已有 Git 仓库：${rel}`)
        }
      } else if (workspace.sync) {
        const info = await lstatOrNull(absolute)
        if (info) {
          if (info.isSymbolicLink() || !info.isDirectory()) {
            throw fail('target_git_conflict', `持续同步的 Git 目标路径存在但不能作为仓库替换：${rel}`)
          }
          if (!await lstatOrNull(join(absolute, '.git'))) {
            throw fail('target_path_conflict', `目标路径已存在但不是 Git 仓库，持续同步拒绝覆盖：${rel}`)
          }
        }
      } else {
        await checkDirectoryOrAbsent(absolute, { mustBeAbsent: true })
      }
    }
    for (const file of workspace.regularFiles ?? []) {
      const rel = assertSafeRelativePath(file.path)
      for (const repoPath of repoPaths) {
        if (rel === repoPath || rel.startsWith(`${repoPath}/`)) throw fail('invalid_manifest', '普通文件与 Git 仓库恢复路径冲突。')
      }
      await checkDirectoryOrAbsent(root)
      let cursor = root
      let blocked = false
      const parts = rel.split('/')
      for (const part of parts.slice(0, -1)) {
        cursor = join(cursor, part)
        const info = await lstatOrNull(cursor)
        if (!info) { blocked = true; break }
        if (info.isSymbolicLink() || !info.isDirectory()) throw fail('target_path_conflict', `目标路径的上级不是普通目录：${cursor}`)
      }
      if (blocked) continue
      const targetInfo = await lstatOrNull(join(root, ...parts))
      if (targetInfo && (targetInfo.isSymbolicLink() || !targetInfo.isFile())) {
        throw fail('target_file_conflict', `目标文件路径已存在且不是普通文件：${rel}`)
      }
    }
    for (const directory of workspace.directories ?? []) {
      const rel = assertSafeRelativePath(directory)
      if (repoPaths.has(rel)) continue
      let cursor = root
      for (const part of rel.split('/')) {
        cursor = join(cursor, part)
        const info = await lstatOrNull(cursor)
        if (!info) break
        if (info.isSymbolicLink() || !info.isDirectory()) throw fail('target_path_conflict', `目标目录路径冲突：${rel}`)
      }
    }
  }
  return { roots, rootList }
}

async function rollback(state) {
  const errors = []
  for (const applied of [...state.appliedFiles].reverse()) {
    try {
      if (applied.backupPath) {
        const previousMode = await relaxReadOnly(applied.target)
        try {
          await copyFile(applied.backupPath, applied.target)
          await setMetadata(applied.target, { mode: applied.mode, mtimeMs: applied.mtimeMs })
        } catch (error) {
          await restorePreviousMode(applied.target, previousMode)
          throw error
        }
      } else await rm(applied.target, { force: true })
    } catch (error) { errors.push(`file ${applied.target}: ${error?.code ?? error?.message ?? 'rollback failed'}`) }
  }
  for (const deleted of [...state.deletedFiles].reverse()) {
    try {
      if (deleted.backupPath) {
        await mkdir(dirname(deleted.target), { recursive: true })
        const previousMode = await relaxReadOnly(deleted.target)
        try {
          await copyFile(deleted.backupPath, deleted.target)
          await setMetadata(deleted.target, { mode: deleted.mode, mtimeMs: deleted.mtimeMs })
        } catch (error) {
          await restorePreviousMode(deleted.target, previousMode)
          throw error
        }
      }
    } catch (error) { errors.push(`deleted file ${deleted.target}: ${error?.code ?? error?.message ?? 'rollback failed'}`) }
  }
  for (const replaced of [...state.replacedRepos].reverse()) {
    try {
      await rm(replaced.target, { recursive: true, force: true })
      await cp(replaced.backupPath, replaced.target, { recursive: true, preserveTimestamps: true })
    } catch (error) {
      errors.push(`repo ${replaced.target}: ${error?.code ?? error?.message ?? 'rollback failed'}`)
    }
  }
  for (const repoPath of [...state.createdRepos].reverse()) {
    try { await rm(repoPath, { recursive: true, force: true }) } catch (error) { errors.push(`repo ${repoPath}: ${error?.code ?? error?.message ?? 'rollback failed'}`) }
  }
  for (const dir of [...state.createdDirs].reverse()) {
    try { await rmdir(dir) } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTEMPTY') errors.push(`dir ${dir}: ${error?.code ?? error?.message ?? 'cleanup failed'}`)
    }
  }
  return errors
}

/**
 * Apply a fully materialized tree to target paths with per-file backup and
 * rollback. Verification/materialization failures are thrown before any target
 * mutation; apply-stage failures return a structured failed result.
 */
export async function applyToTargets({
  manifest,
  treeDir,
  dataDir,
  jobId,
  blobsDir = null,
  gitExecutable = process.env.DSH_GIT_EXECUTABLE || 'git',
  gitLongPathExecutable = gitExecutable,
  sessionTarget = null,
  returnLedgerLookup = null,
  now = () => Date.now(),
  signal,
  onProgress = () => {},
  hooks = {},
}) {
  if (typeof jobId !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(jobId)) throw fail('invalid_job_id', '恢复任务 ID 无效。')
  const { roots } = await preflight({ manifest, treeDir, dataDir })
  if (signal?.aborted) throw fail('restore_cancelled', '恢复已取消。')
  const sessionTransaction = await prepareSessionRestore({ manifest, blobsDir, target: sessionTarget, returnLedgerLookup })
  const totalFiles = (manifest.workspaces ?? []).reduce((sum, workspace) =>
    sum + (workspace.regularFiles?.length ?? 0)
    + (workspace.gitRepositories ?? []).reduce((inner, repo) =>
      inner + (repo.incremental === true ? (repo.files?.length ?? 0) : 0), 0), 0)
  const totalSessions = sessionTransaction?.packages.length ?? 0
  const totalAttachments = sessionTransaction?.attachments.length ?? 0
  const needsFileBackup = (manifest.workspaces ?? []).some(workspace =>
    (workspace.regularFiles?.length ?? 0) > 0
    || (workspace.gitRepositories?.length ?? 0) > 0
    || deletedPaths(workspace).length > 0)
  // Session-only and other file-less batches do not mutate target files or
  // Git repositories. Do not create an empty backups/sync-* directory that
  // would churn backup retention without containing anything to restore.
  const backupDir = needsFileBackup ? join(dataDir, 'backups', `${jobId}-${now()}`) : null
  if (backupDir) await mkdir(join(backupDir, 'files'), { recursive: true })
  const backupRecords = []
  const repoBackups = []
  const repoBackupByTarget = new Map()
  const backupByTarget = new Map()
  const state = { createdDirs: [], appliedFiles: [], deletedFiles: [], createdRepos: [], replacedRepos: [] }
  let appliedBytes = 0
  let appliedFiles = 0
  let appliedRepos = 0
  let incrementalRepos = 0
  const incrementalBackups = []
  const reportApply = (stage, extra = {}) => onProgress({
    phase: 'restoring',
    stage,
    filesDone: appliedFiles,
    filesTotal: totalFiles,
    bytesDone: appliedBytes,
    bytesTotal: manifest.totals?.bytes ?? null,
    ...extra,
  })

  // Complete every backup before the first target mutation.
  reportApply('backup')
  for (let wsIndex = 0; wsIndex < manifest.workspaces.length; wsIndex++) {
    const workspace = manifest.workspaces[wsIndex]
    const root = roots.get(workspace.workspaceId)
    for (const file of workspace.regularFiles ?? []) {
      const rel = assertSafeRelativePath(file.path)
      const target = join(root, ...rel.split('/'))
      const info = await lstatOrNull(target)
      if (!info) continue
      if (info.isSymbolicLink() || !info.isFile()) throw fail('target_file_conflict', `备份前发现目标文件不是普通文件：${rel}`)
      const backupPath = join(backupDir, 'files', `ws-${String(wsIndex).padStart(3, '0')}`, ...rel.split('/'))
      await mkdir(dirname(backupPath), { recursive: true })
      await copyFile(target, backupPath)
      await setMetadata(backupPath, { mode: info.mode & 0o777, mtimeMs: info.mtimeMs })
      const record = { workspaceId: workspace.workspaceId, relativePath: rel, targetPath: target, backupPath, mode: info.mode & 0o777, mtimeMs: info.mtimeMs }
      backupRecords.push(record)
      backupByTarget.set(target, record)
    }
    for (const relative of deletedPaths(workspace)) {
      const rel = assertSafeRelativePath(relative)
      const target = join(root, ...rel.split('/'))
      const info = await lstatOrNull(target)
      if (!info) continue
      if (info.isSymbolicLink() || !info.isFile()) throw fail('target_file_conflict', `删除前发现目标路径不是普通文件：${rel}`)
      const backupPath = join(backupDir, 'files', `ws-${String(wsIndex).padStart(3, '0')}`, ...rel.split('/'))
      await mkdir(dirname(backupPath), { recursive: true })
      await copyFile(target, backupPath)
      await setMetadata(backupPath, { mode: info.mode & 0o777, mtimeMs: info.mtimeMs })
      const record = { workspaceId: workspace.workspaceId, relativePath: rel, targetPath: target, backupPath, mode: info.mode & 0o777, mtimeMs: info.mtimeMs, deleted: true }
      backupRecords.push(record)
      backupByTarget.set(target, record)
    }
    for (const repo of workspace.gitRepositories ?? []) {
      if (repo.incremental !== true) continue
      const repoRel = assertSafeRelativePath(repo.repoPath)
      const repoRoot = join(root, ...repoRel.split('/'))
      const summary = {
        workspaceId: workspace.workspaceId,
        relativePath: repoRel,
        files: (repo.files ?? []).map(item => `${repoRel}/${assertSafeRelativePath(item.path)}`),
        deletedFiles: (repo.deletedFiles ?? []).map(item => `${repoRel}/${assertSafeRelativePath(item.path)}`),
      }
      const prepare = async (item, deleted) => {
        const rel = assertSafeRelativePath(item.path)
        const target = join(repoRoot, ...rel.split('/'))
        const info = await lstatOrNull(target)
        if (!info) return
        if (info.isSymbolicLink() || !info.isFile()) {
          throw fail('target_file_conflict', `备份前发现目标仓库内路径不是普通文件：${repoRel}/${rel}`)
        }
        if (backupByTarget.has(target)) return
        const relative = `${repoRel}/${rel}`
        const backupPath = join(backupDir, 'files', `ws-${String(wsIndex).padStart(3, '0')}`, ...relative.split('/'))
        await mkdir(dirname(backupPath), { recursive: true })
        await copyFile(target, backupPath)
        await setMetadata(backupPath, { mode: info.mode & 0o777, mtimeMs: info.mtimeMs })
        const record = {
          workspaceId: workspace.workspaceId, relativePath: relative, targetPath: target, backupPath,
          mode: info.mode & 0o777, mtimeMs: info.mtimeMs, ...(deleted ? { deleted: true } : {}),
        }
        backupRecords.push(record)
        backupByTarget.set(target, record)
      }
      for (const item of repo.files ?? []) await prepare(item, false)
      for (const item of repo.deletedFiles ?? []) await prepare(item, true)
      incrementalBackups.push(summary)
    }
    for (const repo of workspace.gitRepositories ?? []) {
      if (!workspace.sync) continue
      if (repo.incremental === true) continue
      const rel = assertSafeRelativePath(repo.repoPath)
      const target = join(root, ...rel.split('/'))
      const info = await lstatOrNull(target)
      if (!info) continue
      if (info.isSymbolicLink() || !info.isDirectory()) throw fail('target_git_conflict', `同步前发现目标 Git 路径不是普通目录：${rel}`)
      const backupPath = join(backupDir, 'repos', `ws-${String(wsIndex).padStart(3, '0')}`, ...rel.split('/'))
      await mkdir(dirname(backupPath), { recursive: true })
      await cp(target, backupPath, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true })
      const record = { workspaceId: workspace.workspaceId, relativePath: rel, targetPath: target, backupPath }
      repoBackups.push(record)
      repoBackupByTarget.set(target, record)
    }
  }
  if (backupDir) {
    await writeFile(join(backupDir, 'backup-manifest.json'), JSON.stringify({
      jobId,
      createdAt: new Date(now()).toISOString(),
      targetRoots: [...roots.values()],
      overwrittenFiles: backupRecords.map(record => ({ relativePath: record.relativePath, backupPath: record.backupPath })),
      replacedRepositories: repoBackups.map(record => ({ relativePath: record.relativePath, backupPath: record.backupPath })),
      incrementalRepositories: incrementalBackups,
    }, null, 2), 'utf8')
  }

  try {
    for (let wsIndex = 0; wsIndex < manifest.workspaces.length; wsIndex++) {
      const workspace = manifest.workspaces[wsIndex]
      const root = roots.get(workspace.workspaceId)
      const wsTree = join(treeDir, `ws-${String(wsIndex).padStart(3, '0')}`)
      const repoPaths = new Set((workspace.gitRepositories ?? []).map(repo => assertSafeRelativePath(repo.repoPath)))
      await ensureDirTracked(root, state)
      for (const directory of workspace.directories ?? []) {
        const rel = assertSafeRelativePath(directory)
        if (repoPaths.has(rel)) continue
        await ensureDirTracked(join(root, ...rel.split('/')), state)
      }
      const files = [...(workspace.regularFiles ?? [])].sort((a, b) => a.path < b.path ? -1 : 1)
      for (const file of files) {
        if (signal?.aborted) throw fail('restore_cancelled', '恢复已取消。')
        const rel = assertSafeRelativePath(file.path)
        const target = join(root, ...rel.split('/'))
        const treeFile = join(wsTree, ...rel.split('/'))
        if (typeof hooks.beforeApplyFile === 'function') {
          await hooks.beforeApplyFile({ workspaceId: workspace.workspaceId, relativePath: rel, target })
        }
        await ensureDirTracked(dirname(target), state)
        const temp = join(dirname(target), `.lanm-${randomBytes(8).toString('hex')}.tmp`)
        await copyFile(treeFile, temp)
        await setMetadata(temp, file)
        const previousMode = await relaxReadOnly(target)
        try {
          await rename(temp, target)
        } catch (error) {
          await restorePreviousMode(target, previousMode)
          try { await rm(temp, { force: true }) } catch {}
          throw fail('apply_replace_failed', `无法原子替换目标文件 ${rel}：${error?.code ?? 'rename failed'}`)
        }
        const backup = backupByTarget.get(target)
        state.appliedFiles.push({ target, backupPath: backup?.backupPath ?? null, mode: backup?.mode, mtimeMs: backup?.mtimeMs })
        appliedFiles++
        appliedBytes += file.size
        reportApply('files')
      }
      for (const relative of deletedPaths(workspace)) {
        if (signal?.aborted) throw fail('restore_cancelled', '恢复已取消。')
        const rel = assertSafeRelativePath(relative)
        const target = join(root, ...rel.split('/'))
        const info = await lstatOrNull(target)
        if (!info) continue
        const backup = backupByTarget.get(target)
        await rm(target, { force: true })
        state.deletedFiles.push({ target, backupPath: backup?.backupPath ?? null, mode: backup?.mode, mtimeMs: backup?.mtimeMs })
      }
      for (const repo of workspace.gitRepositories ?? []) {
        if (signal?.aborted) throw fail('restore_cancelled', '恢复已取消。')
        const rel = assertSafeRelativePath(repo.repoPath)
        const target = join(root, ...rel.split('/'))
        if (typeof hooks.beforeApplyRepo === 'function') {
          await hooks.beforeApplyRepo({ workspaceId: workspace.workspaceId, repoPath: rel, target })
        }
        if (repo.incremental === true) {
          // Keep the repository's Git state untouched and apply only the
          // changed worktree files and deletions. The target must still hold
          // exactly the HEAD/refs/branch this batch was prepared against.
          if (!blobsDir) throw fail('restore_failed', `缺少仓库内增量更新的 blob 目录：${rel}`)
          const repoInfo = await lstatOrNull(target)
          if (!repoInfo || repoInfo.isSymbolicLink() || !repoInfo.isDirectory()) {
            throw fail('target_git_conflict', `仓库内增量更新需要目标端已有 Git 仓库：${rel}`)
          }
          if (!await lstatOrNull(join(target, '.git'))) {
            throw fail('target_git_conflict', `仓库内增量更新需要目标端已有 Git 仓库：${rel}`)
          }
          const repoGit = needsExtendedPath(target) ? gitLongPathExecutable : gitExecutable
          await withShortGitCwd(target, async gitCwd => {
            const actualHead = await gitOk(repoGit, gitCwd, ['rev-parse', '--verify', 'HEAD'], `无法读取目标仓库 ${rel} 的 HEAD`, signal)
            if (actualHead !== repo.headCommit) {
              throw fail('target_git_state_mismatch', `目标仓库 ${rel} 的 HEAD 与仓库内增量批次不一致，已拒绝原位更新。`)
            }
            const refsText = await gitOk(repoGit, gitCwd, ['for-each-ref', '--format=%(refname)%00%(objectname)', 'refs/heads', 'refs/tags'], `无法读取目标仓库 ${rel} 的引用`, signal)
            const actualRefs = refsText.split(/\r?\n/).filter(Boolean).sort()
            const expectedRefs = (repo.refs ?? []).map(item => `${item.name}\0${item.commit}`).sort()
            if (actualRefs.length !== expectedRefs.length || actualRefs.some((value, index) => value !== expectedRefs[index])) {
              throw fail('target_git_state_mismatch', `目标仓库 ${rel} 的分支或标签与仓库内增量批次不一致，已拒绝原位更新。`)
            }
            const branchResult = await runGit(repoGit, gitCwd, ['symbolic-ref', '--short', '-q', 'HEAD'], { signal })
            const actualBranch = branchResult.code === 0 ? branchResult.stdout.trim() : null
            if (actualBranch !== repo.headBranch) {
              throw fail('target_git_state_mismatch', `目标仓库 ${rel} 的当前分支与仓库内增量批次不一致，已拒绝原位更新。`)
            }
          })
          const files = [...(repo.files ?? [])].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
          for (const file of files) {
            if (signal?.aborted) throw fail('restore_cancelled', '恢复已取消。')
            const fileRel = assertSafeRelativePath(file.path)
            const fileTarget = join(target, ...fileRel.split('/'))
            await ensureDirTracked(dirname(fileTarget), state)
            const existing = await lstatOrNull(fileTarget)
            if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
              throw fail('target_file_conflict', `仓库内增量更新的目标路径不是普通文件：${rel}/${fileRel}`)
            }
            const temp = join(dirname(fileTarget), `.lanm-${randomBytes(8).toString('hex')}.tmp`)
            await copyFile(join(blobsDir, file.blobId), temp)
            const copied = await lstatOrNull(temp)
            if (!copied || copied.size !== file.size) {
              await rm(temp, { force: true }).catch(() => {})
              throw fail('pack_manifest_mismatch', `仓库内增量文件大小与清单不一致：${rel}/${fileRel}`)
            }
            await setMetadata(temp, file)
            const previousMode = await relaxReadOnly(fileTarget)
            try {
              await rename(temp, fileTarget)
            } catch (error) {
              await restorePreviousMode(fileTarget, previousMode)
              try { await rm(temp, { force: true }) } catch {}
              throw fail('apply_replace_failed', `无法原子替换仓库内文件 ${rel}/${fileRel}：${error?.code ?? 'rename failed'}`)
            }
            const backup = backupByTarget.get(fileTarget)
            state.appliedFiles.push({
              target: fileTarget,
              backupPath: backup?.backupPath ?? null,
              mode: backup?.mode,
              mtimeMs: backup?.mtimeMs,
            })
            appliedFiles++
            appliedBytes += file.size
            reportApply('files')
          }
          const deletions = [...(repo.deletedFiles ?? [])].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
          for (const deleted of deletions) {
            if (signal?.aborted) throw fail('restore_cancelled', '恢复已取消。')
            const fileRel = assertSafeRelativePath(deleted.path)
            const fileTarget = join(target, ...fileRel.split('/'))
            const existing = await lstatOrNull(fileTarget)
            if (!existing) continue
            if (existing.isSymbolicLink() || !existing.isFile()) {
              throw fail('target_file_conflict', `删除前发现仓库内目标路径不是普通文件：${rel}/${fileRel}`)
            }
            const backup = backupByTarget.get(fileTarget)
            await rm(fileTarget, { force: true })
            state.deletedFiles.push({
              target: fileTarget,
              backupPath: backup?.backupPath ?? null,
              mode: backup?.mode,
              mtimeMs: backup?.mtimeMs,
            })
          }
          appliedRepos++
          incrementalRepos++
          continue
        }
        await ensureDirTracked(dirname(target), state)
        let replacedBackup = null
        if (workspace.sync) {
          const existing = await lstatOrNull(target)
          if (existing) {
            if (existing.isSymbolicLink() || !existing.isDirectory()) {
              throw fail('target_git_conflict', `持续同步的 Git 目标路径不是普通目录：${rel}`)
            }
            const backup = repoBackupByTarget.get(target)
            if (!backup) throw fail('target_git_conflict', `持续同步缺少目标 Git 仓库的备份，拒绝替换：${rel}`)
            await rm(target, { recursive: true, force: true })
            replacedBackup = backup
            state.replacedRepos.push({ target, backupPath: backup.backupPath })
          }
        } else {
          await checkDirectoryOrAbsent(target, { mustBeAbsent: true })
        }
        const source = join(wsTree, ...rel.split('/'))
        await cp(source, target, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true })
        if (!replacedBackup) state.createdRepos.push(target)
        appliedRepos++
      }
    }
    const sessionApplied = sessionTransaction
      ? await sessionTransaction.apply({
          onProgress: progress => reportApply(progress.stage, {
            sessionsDone: progress.sessionsDone,
            sessionsTotal: progress.sessionsTotal ?? totalSessions,
            attachmentsDone: progress.attachmentsDone,
            attachmentsTotal: progress.attachmentsTotal ?? totalAttachments,
          }),
        })
      : { sessionMigration: null, createdSessions: 0, createdAttachments: 0 }
    const result = {
      status: 'done',
      jobId,
      appliedAt: new Date(now()).toISOString(),
      applied: {
        workspaces: manifest.workspaces.length,
        files: appliedFiles,
        gitRepositories: appliedRepos,
        incrementalGitRepositories: incrementalRepos,
        replacedGitRepositories: state.replacedRepos.length,
        sessions: sessionApplied.appliedSessions ?? sessionApplied.createdSessions,
        sessionAttachments: sessionApplied.createdAttachments,
        deletedFiles: state.deletedFiles.length,
        bytes: appliedBytes,
      },
      backupDir,
      overwrittenFiles: backupRecords.length,
      ...(sessionApplied.sessionMigration ? { sessionMigration: sessionApplied.sessionMigration } : {}),
    }
    await mkdir(join(dataDir, 'transfers', jobId), { recursive: true })
    if (sessionApplied.sessionMigration) {
      await writeFile(join(dataDir, 'transfers', jobId, 'session-mapping.json'), JSON.stringify(sessionApplied.sessionMigration, null, 2), 'utf8')
    }
    await writeFile(join(dataDir, 'transfers', jobId, 'restore-result.json'), JSON.stringify(result, null, 2), 'utf8')
    onProgress({ phase: 'done', result })
    return result
  } catch (error) {
    const sessionRollbackErrors = sessionTransaction ? await sessionTransaction.rollback() : []
    const rollbackErrors = [...sessionRollbackErrors, ...await rollback(state)]
    const result = {
      status: 'failed',
      jobId,
      failedAt: new Date(now()).toISOString(),
      code: error?.code ?? 'restore_failed',
      message: error?.message ?? '恢复失败',
      rollback: rollbackErrors.length === 0 ? 'succeeded' : 'failed',
      rollbackErrors: rollbackErrors.slice(0, 12),
      backupDir,
      appliedBeforeFailure: {
        files: state.appliedFiles.length,
        gitRepositories: state.createdRepos.length + state.replacedRepos.length,
        sessions: (sessionTransaction?.state.createdSessions.length ?? 0) + (sessionTransaction?.state.appendedSessions.length ?? 0),
        sessionAttachments: sessionTransaction?.state.createdAttachmentKeys.length ?? 0,
      },
    }
    try {
      await mkdir(join(dataDir, 'transfers', jobId), { recursive: true })
      await writeFile(join(dataDir, 'transfers', jobId, 'restore-result.json'), JSON.stringify(result, null, 2), 'utf8')
    } catch {}
    return result
  }
}
