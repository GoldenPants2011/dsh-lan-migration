/**
 * Stable, content-addressed source snapshot for Phase 1 forward migration.
 *
 * The snapshot is created while the source is quiesced. Regular files are copied
 * into a local blob store and hashed; Git repositories are captured as a bundle
 * (all branches/tags/HEAD history), a binary patch for uncommitted tracked
 * changes, and the untracked non-ignored files. Sensitive/build exclusions are
 * applied to ordinary trees and untracked files; tracked sensitive paths abort
 * the snapshot rather than leaking them. After the snapshot is complete the
 * source can be unfrozen and transfer uses only this immutable blob store.
 */
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream as rawCreateReadStream, createWriteStream as rawCreateWriteStream, existsSync as rawExistsSync, readdirSync as rawReaddirSync } from 'node:fs'
import { lstat as rawLstat, mkdir as rawMkdir, readdir as rawReaddir, readFile as rawReadFile, readlink as rawReadlink, realpath as rawRealpath, rename as rawRename, rm as rawRm, stat as rawStat, writeFile as rawWriteFile } from 'node:fs/promises'
import { execFileSync, spawn } from 'node:child_process'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { classifyDirectoryName, classifyFileName } from './inventory.js'
import { hashJson } from './protocol.js'
import { longPath, needsExtendedPath, shortPath, withShortGitCwd } from './long-path.js'
import { PACK_MAX_BYTES, PACK_MAX_ENTRIES, SMALL_FILE_MAX_BYTES, encodePack } from './packs.js'
import {
  attachmentDigestOf,
  attachmentKey,
  attachmentRelativePaths,
  collectAttachmentRefs,
  MAX_SESSION_EXPORT_BYTES,
  generateTargetSessionId,
  makePathMapper,
  remapSessionExport,
  remapSessionSeqBetween,
  resolveSessionClosure,
  sessionExportChunks,
} from './sessions.js'

// v2 adds per-file small-file pack metadata. Receivers that only understand v1
// reject the manifest before writing, instead of copying whole packs as files.
export const SNAPSHOT_SCHEMA_VERSION = 2
export const SUPPORTED_SNAPSHOT_SCHEMA_VERSIONS = Object.freeze([1, 2])
export const DEFAULT_GIT_EXECUTABLE = 'git'

const createReadStream = (path, ...args) => rawCreateReadStream(longPath(path), ...args)
const createWriteStream = (path, ...args) => rawCreateWriteStream(longPath(path), ...args)
const existsSync = path => rawExistsSync(longPath(path))
const lstat = (path, ...args) => rawLstat(longPath(path), ...args)
const mkdir = (path, ...args) => rawMkdir(longPath(path), ...args)
const readdir = (path, ...args) => rawReaddir(longPath(path), ...args)
const readFile = (path, ...args) => rawReadFile(longPath(path), ...args)
const readlink = (path, ...args) => rawReadlink(longPath(path), ...args)
const realpath = async (path, ...args) => shortPath(await rawRealpath(longPath(path), ...args))
const rename = (from, to, ...args) => rawRename(longPath(from), longPath(to), ...args)
const rm = (path, ...args) => rawRm(longPath(path), ...args)
const stat = (path, ...args) => rawStat(longPath(path), ...args)
const writeFile = (path, ...args) => rawWriteFile(longPath(path), ...args)

function gitVersionParts(value) {
  if (typeof value !== 'string') return null
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(value)
  return match ? [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)] : null
}

function compareGitVersions(a, b) {
  const left = gitVersionParts(a) ?? [0, 0, 0]
  const right = gitVersionParts(b) ?? [0, 0, 0]
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index]
  }
  return 0
}

function probeGitVersion(executable) {
  try {
    const output = execFileSync(executable, ['--version'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const match = /git version\s+(\d+\.\d+(?:\.\d+)?)/i.exec(output)
    return match ? match[1] : null
  } catch {
    return null
  }
}

function isKnownLongPathGitRegression(version) {
  // Git for Windows 2.56.x has a long-path/junction regression: a new Git can
  // resolve a short junction back to its real >MAX_PATH path and then fail
  // with "Invalid path ... Filename too long". Keep a compatible older Git
  // for repositories whose absolute path needs long-path handling.
  return /^2\.56(?:\.|$)/.test(version)
}

/**
 * Pick the newest usable Git among known Windows installations. A standalone
 * Git install is not automatically newer than the Git bundled with GitHub
 * Desktop (for example an old 2.15 MinGit next to GitHub Desktop 3.7.0's Git
 * 2.56), so candidates are version-probed instead of taking the first path.
 * Explicit configuration still wins, and short/unusable candidates fall back
 * to PATH ("git"). `longPath` is the newest candidate unaffected by the known
 * 2.56.x long-path regression (or primary when no alternative exists).
 */
export function resolveGitExecutables(preferred, {
  env = process.env,
  platform = process.platform,
  exists = candidate => { try { return existsSync(candidate) } catch { return false } },
  readdir = (directory, options) => rawReaddirSync(directory, options),
  probe = probeGitVersion,
} = {}) {
  const explicit = value => ({ primary: value, longPath: value })
  if (typeof preferred === 'string' && preferred.trim() && preferred.trim().toLowerCase() !== 'git') return explicit(preferred.trim())
  const configured = env.DSH_GIT_EXECUTABLE
  if (typeof configured === 'string' && configured.trim()) return explicit(configured.trim())
  if (platform !== 'win32') return { primary: 'git', longPath: 'git' }

  const candidates = []
  const seen = new Set()
  const add = value => {
    if (typeof value !== 'string' || !value) return
    const key = value.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    candidates.push(value)
  }
  add('C:\\Program Files\\Git\\cmd\\git.exe')
  add('C:\\Program Files\\Git\\bin\\git.exe')
  add('C:\\Program Files (x86)\\Git\\cmd\\git.exe')
  if (env.LOCALAPPDATA) add(join(env.LOCALAPPDATA, 'Programs', 'Git', 'cmd', 'git.exe'))
  if (env.LOCALAPPDATA) {
    const desktopRoot = join(env.LOCALAPPDATA, 'GitHubDesktop')
    let entries = []
    try { entries = readdir(desktopRoot, { withFileTypes: true }) } catch {}
    const applications = [...entries]
      .filter(entry => entry.isDirectory() && /^app-\d/i.test(entry.name))
      .sort((a, b) => compareGitVersions(b.name.slice(4), a.name.slice(4)))
    for (const application of applications) {
      const gitRoot = join(desktopRoot, application.name, 'resources', 'app', 'git')
      add(join(gitRoot, 'cmd', 'git.exe'))
      add(join(gitRoot, 'bin', 'git.exe'))
    }
  }
  add('E:\\dsh-toolchain\\flutter\\bin\\mingit\\cmd\\git.exe')

  const existing = []
  for (const candidate of candidates) {
    try { if (exists(candidate)) existing.push(candidate) } catch {}
  }
  if (existing.length === 0) return { primary: 'git', longPath: 'git' }
  const installations = []
  for (const candidate of existing) {
    let version = null
    try { version = probe(candidate) } catch {}
    if (!gitVersionParts(version)) continue
    installations.push({ path: candidate, version })
  }
  if (installations.length === 0) return { primary: existing[0], longPath: existing[0] }
  installations.sort((a, b) => compareGitVersions(b.version, a.version))
  const primary = installations[0]
  const longPath = installations.find(item => !isKnownLongPathGitRegression(item.version)) ?? primary
  return { primary: primary.path, longPath: longPath.path }
}

export function resolveGitExecutable(preferred, options = {}) {
  return resolveGitExecutables(preferred, options).primary
}

function fail(code, message) {
  const error = new Error(message)
  error.name = 'MigrationError'
  error.code = code
  return error
}

function toPosix(value) {
  return value.split('\\').join('/')
}

/** Validate a relative POSIX path received from a plan/manifest. */
export function assertSafeRelativePath(value, { allowEmpty = false } = {}) {
  if (typeof value !== 'string') throw fail('invalid_relative_path', '相对路径无效。')
  if (allowEmpty && value === '') return ''
  if (value.length === 0 || value.length > 2048 || value.includes('\0') || value.includes('\\')) throw fail('invalid_relative_path', '相对路径无效。')
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value) || value.startsWith('\\')) throw fail('invalid_relative_path', '相对路径不能是绝对路径。')
  const parts = value.split('/')
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') throw fail('invalid_relative_path', '相对路径包含不安全的片段。')
  }
  return value
}

export function shouldExcludeGitPath(relativePath) {
  assertSafeRelativePath(relativePath)
  const parts = relativePath.split('/')
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]
    const isLast = index === parts.length - 1
    if (part === '.git') return 'git_metadata'
    const category = isLast ? classifyFileName(part) : classifyDirectoryName(part)
    if (category !== null) return category
  }
  return null
}

const GIT_IGNORED_PROTECTED_CATEGORIES = new Set([
  'private_material',
  'credentials',
  'machine_local',
  'git_metadata',
  'reparse_point',
  'special_file',
])

/**
 * Files excluded only by the repository's own ignore rules still carry
 * working-tree data (build output, local assets, generated inputs) and must
 * travel with the repository. Plugin safety exclusions for credentials,
 * private material, machine-local configuration and Git metadata still apply.
 * Cache/dependency/build/runtime directory names are deliberately allowed
 * here when Git ignores them, because the user's tree semantics, not only Git
 * history, are being mirrored.
 */
export function isGitIgnoredPathTransferable(relativePath) {
  const category = shouldExcludeGitPath(relativePath)
  return category === null || !GIT_IGNORED_PROTECTED_CATEGORIES.has(category)
}

/** Strip embedded credentials from remote URLs before recording them. */
export function sanitizeRemoteUrl(value) {
  if (typeof value !== 'string') return { url: '', redacted: false }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    try {
      const parsed = new URL(value)
      if (parsed.username || parsed.password) {
        parsed.username = ''
        parsed.password = ''
        return { url: parsed.toString(), redacted: true }
      }
    } catch {}
  }
  return { url: value, redacted: false }
}

async function sha256File(path, signal) {
  const hash = createHash('sha256')
  let bytes = 0
  for await (const chunk of createReadStream(path, { signal })) {
    hash.update(chunk)
    bytes += chunk.length
  }
  return { sha256: hash.digest('hex'), bytes }
}

async function pathExists(path) {
  try { await lstat(path); return true } catch { return false }
}

async function hasGitMarker(directory) {
  try {
    const entries = await readdir(directory, { withFileTypes: true })
    return entries.some(entry => entry.name === '.git' && (entry.isDirectory() || entry.isFile() || entry.isSymbolicLink()))
  } catch {
    return false
  }
}

/**
 * Discover nested Git repositories beneath a workspace root, mirroring the
 * snapshot traversal (skip symlinks, .git metadata and default-excluded names).
 * A Git repository itself is not descended into: the plugin captures the outer
 * repository only.
 * @param {string} rootAbs absolute workspace root
 * @returns {Promise<string[]>} sorted repository paths relative to the root
 */
export async function discoverGitRepositories(rootAbs) {
  if (await hasGitMarker(rootAbs)) {
    throw fail('git_root_unsupported', '工作区本身是 Git 仓库根目录；暂不支持工作区根级 Git 仓库的切换校验。')
  }
  const repos = []
  const visit = async (absDir, relDir) => {
    let entries
    try { entries = await readdir(absDir, { withFileTypes: true }) } catch { return }
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      if (entry.name === '.git' || classifyDirectoryName(entry.name) !== null) continue
      const abs = join(absDir, entry.name)
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name
      if (await hasGitMarker(abs)) {
        repos.push(rel)
        continue
      }
      await visit(abs, rel)
    }
  }
  await visit(rootAbs, '')
  return repos.sort()
}

/**
 * Compute a target-side fingerprint of one nested Git repository after the
 * plugin has restored it. The fingerprint covers HEAD, all heads/tags, tracked
 * worktree files, non-ignored untracked files, and Git-ignored files that are
 * actually transferred by the snapshot (sensitive/excluded paths stay out).
 * Both the baseline and the cutover recheck are computed by this same function
 * on the same target, so a transferred ignored file changed on the standby is
 * detected while protected target-local files still cannot cause a mismatch.
 * @param {string} repoAbsPath absolute repository path
 * @param {{ gitExecutable?: string, gitLongPathExecutable?: string, signal?: AbortSignal, legacy?: boolean }} [options]
 *   `legacy: true` reproduces the pre-0.16.13 fingerprint (no ignored files,
 *   all default-excluded names skipped) so an existing relationship can still
 *   verify its old baseline once after an upgrade.
 * @returns {Promise<{ digest: string, headCommit: string, refs: number, files: number }>}
 */
export async function fingerprintGitRepository(repoAbsPath, options = {}) {
  const gitExecutable = options.gitExecutable ?? process.env.DSH_GIT_EXECUTABLE ?? DEFAULT_GIT_EXECUTABLE
  const gitLongPathExecutable = options.gitLongPathExecutable ?? gitExecutable
  const signal = options.signal
  const legacy = options.legacy === true
  const repoRunGit = gitRunner(needsExtendedPath(repoAbsPath) ? gitLongPathExecutable : gitExecutable)
  return await withShortGitCwd(repoAbsPath, async gitCwd => {
    const headResult = await repoRunGit(gitCwd, ['rev-parse', '--verify', 'HEAD'], { signal })
    if (headResult.code !== 0) throw fail('git_fingerprint_failed', '无法读取 Git 仓库 HEAD，仓库可能缺失或损坏。')
    const headCommit = headResult.stdout.toString('utf8').trim()
    if (!/^[a-f0-9]{40,64}$/.test(headCommit)) throw fail('git_fingerprint_failed', 'Git HEAD 校验值无效。')
    const refsResult = await repoRunGit(gitCwd, ['for-each-ref', '--format=%(refname)%00%(objectname)', 'refs/heads', 'refs/tags'], { signal })
    if (refsResult.code !== 0) throw fail('git_fingerprint_failed', '无法读取 Git 分支与标签。')
    const refs = refsResult.stdout.toString('utf8').split(/\r?\n/).filter(Boolean).sort()
    const trackedResult = await repoRunGit(gitCwd, ['ls-files', '-z'], { signal })
    if (trackedResult.code !== 0) throw fail('git_fingerprint_failed', '无法列出 Git 已跟踪文件。')
    const untrackedResult = await repoRunGit(gitCwd, ['ls-files', '--others', '--exclude-standard', '-z'], { signal })
    if (untrackedResult.code !== 0) throw fail('git_fingerprint_failed', '无法列出 Git 未跟踪文件。')
    const ignoredResult = await repoRunGit(gitCwd, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z'], { signal })
    if (ignoredResult.code !== 0) throw fail('git_fingerprint_failed', '无法列出 Git 忽略文件。')
    const paths = new Set()
    for (const raw of trackedResult.stdout.toString('utf8').split('\0')) {
      if (!raw) continue
      const relative = raw.replaceAll('\\', '/')
      const category = shouldExcludeGitPath(relative)
      if (legacy ? category !== null : (category !== null && GIT_IGNORED_PROTECTED_CATEGORIES.has(category))) continue
      paths.add(relative)
    }
    for (const raw of untrackedResult.stdout.toString('utf8').split('\0')) {
      if (!raw) continue
      const relative = raw.replaceAll('\\', '/')
      if (shouldExcludeGitPath(relative) !== null) continue
      paths.add(relative)
    }
    if (!legacy) {
      for (const raw of ignoredResult.stdout.toString('utf8').split('\0')) {
        if (!raw) continue
        const relative = raw.replaceAll('\\', '/')
        if (!isGitIgnoredPathTransferable(relative)) continue
        paths.add(relative)
      }
    }
    const files = []
    for (const relative of [...paths].sort()) {
      const absolute = join(repoAbsPath, ...relative.split('/'))
      let info
      try { info = await lstat(absolute) } catch { files.push({ path: relative, state: 'missing' }); continue }
      if (info.isSymbolicLink()) {
        let target = null
        try { target = await readlink(absolute) } catch {}
        files.push({ path: relative, state: 'symlink', target })
        continue
      }
      if (!info.isFile()) { files.push({ path: relative, state: 'other' }); continue }
      const hashed = await sha256File(absolute, signal)
      files.push({ path: relative, sha256: hashed.sha256, size: hashed.bytes, mode: info.mode & 0o777 })
    }
    return {
      digest: hashJson({ headCommit, refs, files }),
      headCommit,
      refs: refs.length,
      files: files.length,
      fileRecords: files,
    }
  })
}

/**
 * Cheap source-side Git change marker. Unlike fingerprintGitRepository (used
 * to verify an applied target), this never hashes file contents: Git state and
 * each transferable worktree path's metadata are enough to decide whether the
 * repository must be captured and replaced again. The digest is only kept on
 * the source; target verification still uses the content fingerprint.
 */
export async function probeGitRepository(repoAbsPath, options = {}) {
  const gitExecutable = options.gitExecutable ?? process.env.DSH_GIT_EXECUTABLE ?? DEFAULT_GIT_EXECUTABLE
  const gitLongPathExecutable = options.gitLongPathExecutable ?? gitExecutable
  const signal = options.signal
  const repoRunGit = gitRunner(needsExtendedPath(repoAbsPath) ? gitLongPathExecutable : gitExecutable)
  return await withShortGitCwd(repoAbsPath, async gitCwd => {
    const headResult = await repoRunGit(gitCwd, ['rev-parse', '--verify', 'HEAD'], { signal })
    if (headResult.code !== 0) throw fail('git_probe_failed', '无法读取 Git 仓库 HEAD，仓库可能缺失或损坏。')
    const headCommit = headResult.stdout.toString('utf8').trim()
    if (!/^[a-f0-9]{40,64}$/.test(headCommit)) throw fail('git_probe_failed', 'Git HEAD 校验值无效。')
    const refsResult = await repoRunGit(gitCwd, ['for-each-ref', '--format=%(refname)%00%(objectname)', 'refs/heads', 'refs/tags'], { signal })
    if (refsResult.code !== 0) throw fail('git_probe_failed', '无法读取 Git 分支与标签。')
    const refs = refsResult.stdout.toString('utf8').split(/\r?\n/).filter(Boolean).sort()
    const branchResult = await repoRunGit(gitCwd, ['symbolic-ref', '--short', '-q', 'HEAD'], { signal })
    const headBranch = branchResult.code === 0 ? branchResult.stdout.toString('utf8').trim() : null
    const autocrlfResult = await repoRunGit(gitCwd, ['config', '--get', 'core.autocrlf'], { signal })
    const autocrlfValue = autocrlfResult.code === 0 ? autocrlfResult.stdout.toString('utf8').trim().toLowerCase() : 'false'
    const coreAutocrlf = ['true', 'false', 'input'].includes(autocrlfValue) ? autocrlfValue : 'false'
    const configResult = await repoRunGit(gitCwd, ['config', '--local', '--get-regexp', '^remote\\..*\\.url$'], { signal })
    const remotes = []
    if (configResult.code === 0) {
      for (const line of configResult.stdout.toString('utf8').split(/\r?\n/)) {
        if (!line) continue
        const space = line.indexOf(' ')
        if (space < 1) continue
        const key = line.slice(0, space)
        const url = line.slice(space + 1)
        const name = key.slice('remote.'.length, -'.url'.length)
        if (!name || !url) continue
        remotes.push({ name, url: sanitizeRemoteUrl(url).url })
      }
    } else if (configResult.code !== 1) throw fail('git_probe_failed', '无法读取 Git remote 配置。')
    remotes.sort((a, b) => a.name.localeCompare(b.name) || a.url.localeCompare(b.url))
    const lists = await Promise.all([
      repoRunGit(gitCwd, ['ls-files', '-z'], { signal }),
      repoRunGit(gitCwd, ['ls-files', '--others', '--exclude-standard', '-z'], { signal }),
      repoRunGit(gitCwd, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z'], { signal }),
    ])
    if (lists.some(result => result.code !== 0)) throw fail('git_probe_failed', '无法列出 Git 工作树文件。')
    const diffResult = await repoRunGit(gitCwd, ['diff', '--name-only', '--no-renames', '-z', 'HEAD'], { signal })
    if (diffResult.code !== 0) throw fail('git_probe_failed', '无法列出 Git 未提交改动。')
    const stagedResult = await repoRunGit(gitCwd, ['diff', '--cached', '--name-only', '--no-renames', '-z', 'HEAD'], { signal })
    if (stagedResult.code !== 0) throw fail('git_probe_failed', '无法列出 Git 已暂存改动。')
    const unmergedResult = await repoRunGit(gitCwd, ['ls-files', '--unmerged', '-z'], { signal })
    if (unmergedResult.code !== 0) throw fail('git_probe_failed', '无法检查 Git 未合并路径。')
    const paths = new Set()
    for (const raw of lists[0].stdout.toString('utf8').split('\0')) {
      if (raw) paths.add(toPosix(raw))
    }
    for (const raw of lists[1].stdout.toString('utf8').split('\0')) {
      if (!raw) continue
      const relative = toPosix(raw)
      if (shouldExcludeGitPath(relative) === null) paths.add(relative)
    }
    for (const raw of lists[2].stdout.toString('utf8').split('\0')) {
      if (!raw) continue
      const relative = toPosix(raw)
      if (isGitIgnoredPathTransferable(relative)) paths.add(relative)
    }
    const files = []
    const stats = new Map()
    for (const relative of [...paths].sort()) {
      const absolute = join(repoAbsPath, ...relative.split('/'))
      let info
      try { info = await lstat(absolute) } catch { files.push({ path: relative, state: 'missing' }); stats.set(relative, { state: 'missing' }); continue }
      if (info.isSymbolicLink()) {
        let target = null
        try { target = await readlink(absolute) } catch {}
        files.push({ path: relative, state: 'symlink', target })
        stats.set(relative, { state: 'symlink', target })
      } else if (info.isFile()) {
        const record = {
          path: relative,
          size: info.size,
          mtimeMs: info.mtimeMs,
          ctimeMs: info.ctimeMs,
          mode: info.mode & 0o777,
        }
        files.push(record)
        stats.set(relative, { state: 'file', ...record })
      } else {
        files.push({ path: relative, state: 'other' })
        stats.set(relative, { state: 'other' })
      }
    }
    // A file-level overlay of the working tree that can be mirrored without
    // replacing the whole repository: uncommitted tracked changes, plus the
    // non-ignored and Git-ignored files that are part of the snapshot. Paths
    // whose state cannot be represented as a regular file or a deletion make
    // the caller fall back to the full bundle/patch/replace path.
    const overlayMap = new Map()
    let overlayUnsupported = false
    const addOverlay = (relative, kind) => {
      if (overlayMap.has(relative)) return
      const stat = stats.get(relative)
      if (!stat) { overlayUnsupported = true; return }
      if (stat.state === 'file') {
        overlayMap.set(relative, {
          path: relative, kind, size: stat.size, mtimeMs: stat.mtimeMs,
          ctimeMs: stat.ctimeMs, mode: stat.mode,
        })
      } else if (stat.state === 'missing' && kind === 'tracked') {
        overlayMap.set(relative, { path: relative, kind, state: 'missing' })
      } else {
        overlayUnsupported = true
      }
    }
    const dirtyTracked = diffResult.stdout.toString('utf8').split('\0').filter(Boolean).map(toPosix)
    for (const relative of dirtyTracked) {
      // A tracked path in a protected category would already make the full
      // capture fail; do not attempt an incremental path for it.
      if (!isGitIgnoredPathTransferable(relative)) { overlayUnsupported = true; continue }
      addOverlay(relative, 'tracked')
    }
    for (const raw of lists[1].stdout.toString('utf8').split('\0')) {
      if (!raw) continue
      const relative = toPosix(raw)
      if (shouldExcludeGitPath(relative) === null) addOverlay(relative, 'untracked')
    }
    for (const raw of lists[2].stdout.toString('utf8').split('\0')) {
      if (!raw) continue
      const relative = toPosix(raw)
      if (isGitIgnoredPathTransferable(relative)) addOverlay(relative, 'ignored')
    }
    const refEntries = []
    for (const line of refs) {
      const [name, commit] = line.split('\0')
      if (name && commit) refEntries.push({ name, commit })
    }
    return {
      digest: hashJson({ headCommit, headBranch, refs, coreAutocrlf, remotes, files }),
      headCommit,
      headBranch,
      refs: refs.length,
      files: files.length,
      refEntries,
      coreAutocrlf,
      remotes,
      gitStateDigest: hashJson({ headCommit, headBranch, refs, coreAutocrlf, remotes }),
      overlay: [...overlayMap.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
      overlayUnsupported,
      // Mirrored in place only when the target's index can stay equal to the
      // source index. Any staged difference or unmerged index entry falls
      // back to the full clone + patch path below.
      indexDirty: stagedResult.stdout.length > 0 || unmergedResult.stdout.length > 0,
    }
  })
}

/**
 * Decide without quiescing or reading file contents whether a sync barrier is
 * warranted. Regular files are compared by the size/mtime/mode baseline kept
 * in outgoing.json; nested Git repositories use their cheap probe digest.
 * A true result is conservative: the full snapshot still performs the exact
 * content comparison and upload only of changed entries.
 */
export async function probeSyncSourceChanges({
  plan,
  decision,
  record,
  gitExecutable = process.env.DSH_GIT_EXECUTABLE || DEFAULT_GIT_EXECUTABLE,
  gitLongPathExecutable = gitExecutable,
  signal,
} = {}) {
  if (!plan || !Array.isArray(plan.workspaces) || !decision?.selection || !record) {
    return { changed: true, reason: 'invalid_state' }
  }
  const baselines = new Map((record.workspaces ?? []).map(workspace => [workspace.workspaceId, workspace]))
  for (const workspace of plan.workspaces) {
    const selection = decision.selection[workspace.workspaceId]
    if (!selection || selection.included !== true) continue
    const directory = workspace.directories?.[0]
    const sourceRoot = directory?.path
    if (typeof sourceRoot !== 'string' || !sourceRoot) return { changed: true, reason: 'workspace_missing' }
    const baseline = baselines.get(workspace.workspaceId)
    if (!baseline || !Array.isArray(baseline.files) || !Array.isArray(baseline.directories)) {
      return { changed: true, reason: 'baseline_missing' }
    }
    const baselineFiles = new Map(baseline.files.map(file => [String(file.path), file]))
    const baselineDirectories = baseline.directories.map(String).sort()
    const baselineRepos = new Map((baseline.gitRepositories ?? []).map(repo => [String(repo.repoPath), repo]))
    const selectedOptionals = new Set(Array.isArray(selection.optional) ? selection.optional : [])
    const seenDirectories = new Set()
    const directories = []
    const files = new Set()
    const addDirectory = relative => {
      if (!relative || seenDirectories.has(relative)) return
      seenDirectories.add(relative)
      directories.push(relative)
    }
    const sameFile = (base, info) => base
      && base.size === info.size
      && base.mtimeMs === info.mtimeMs
      && (base.mode === undefined || base.mode === (info.mode & 0o777))
    async function repositoryChanged(absolute, relative) {
      let probe
      try {
        probe = await probeGitRepository(absolute, { gitExecutable, gitLongPathExecutable, signal })
      } catch {
        return true
      }
      const base = baselineRepos.get(relative)
      return !(base && typeof base.probeDigest === 'string' && base.probeDigest === probe.digest)
    }
    async function walkRegularDirectory(absoluteDirectory, relativeDirectory) {
      let entries
      try { entries = await readdir(absoluteDirectory, { withFileTypes: true }) } catch { return true }
      entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
      for (const entry of entries) {
        if (signal?.aborted) throw fail('snapshot_cancelled', '快照已取消。')
        if (entry.isSymbolicLink()) continue
        const absolute = join(absoluteDirectory, entry.name)
        const relative = `${relativeDirectory}/${entry.name}`
        if (entry.isDirectory()) {
          if (entry.name === '.git' || classifyDirectoryName(entry.name) !== null) continue
          addDirectory(relative)
          if (await hasGitMarker(absolute)) {
            if (await repositoryChanged(absolute, relative)) return true
          } else if (await walkRegularDirectory(absolute, relative)) return true
          continue
        }
        if (!entry.isFile() || classifyFileName(entry.name) !== null) continue
        let info
        try { info = await lstat(absolute) } catch { return true }
        if (!sameFile(baselineFiles.get(relative), info)) return true
        files.add(relative)
      }
      return false
    }
    for (const entry of directory.topLevel ?? []) {
      if (signal?.aborted) throw fail('snapshot_cancelled', '快照已取消。')
      const relative = assertSafeRelativePath(toPosix(entry.relativePath))
      if (entry.optional === true) {
        if (!selectedOptionals.has(`0:${relative}`)) continue
      } else if (entry.defaultSelected === false) continue
      const absolute = join(sourceRoot, ...relative.split('/'))
      let info
      try { info = await lstat(absolute) } catch { return { changed: true, reason: 'top_level_missing' } }
      if (entry.kind === 'directory') {
        if (!info.isDirectory()) return { changed: true, reason: 'top_level_changed' }
        addDirectory(relative)
        if (await hasGitMarker(absolute)) {
          if (await repositoryChanged(absolute, relative)) return { changed: true, reason: 'git_repository' }
        } else if (await walkRegularDirectory(absolute, relative)) {
          return { changed: true, reason: 'regular_file' }
        }
      } else if (entry.kind === 'file') {
        if (!info.isFile()) return { changed: true, reason: 'top_level_changed' }
        if (!sameFile(baselineFiles.get(relative), info)) return { changed: true, reason: 'regular_file' }
        files.add(relative)
      }
    }
    if (files.size !== baselineFiles.size) return { changed: true, reason: 'file_set' }
    directories.sort()
    if (directories.length !== baselineDirectories.length
      || directories.some((value, index) => value !== baselineDirectories[index])) {
      return { changed: true, reason: 'directories' }
    }
  }
  return { changed: false, reason: 'unchanged' }
}

function gitRunner(gitExecutable) {
  return function runGit(cwd, args, { signal, maxStdoutBytes = 256 * 1024 * 1024 } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(fail('snapshot_cancelled', '快照已取消。')); return }
      const child = spawn(gitExecutable, ['-c', 'core.longpaths=true', ...args], {
        cwd,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' },
      })
      const stdout = []
      const stderr = []
      let outBytes = 0
      let killed = false
      const onAbort = () => { killed = true; try { child.kill() } catch {} }
      if (signal) signal.addEventListener('abort', onAbort, { once: true })
      child.stdout.on('data', chunk => {
        outBytes += chunk.length
        if (outBytes > maxStdoutBytes) { killed = true; try { child.kill() } catch {}; reject(fail('git_output_too_large', 'Git 输出超过快照内存上限。')); return }
        stdout.push(chunk)
      })
      child.stderr.on('data', chunk => { if (stderr.length < 64) stderr.push(chunk) })
      child.on('error', error => {
        if (signal) signal.removeEventListener('abort', onAbort)
        if (error?.code === 'ENOENT') reject(fail('git_unavailable', '找不到 Git 可执行文件；请先安装 Git 或配置 DSH_GIT_EXECUTABLE。'))
        else reject(fail('git_spawn_failed', `无法启动 Git：${error?.code ?? 'unknown'}`))
      })
      child.on('close', (code, termSignal) => {
        if (signal) signal.removeEventListener('abort', onAbort)
        if (killed) { reject(fail(signal?.aborted ? 'snapshot_cancelled' : 'git_failed', 'Git 命令被中止。')); return }
        resolve({ code: code ?? -1, signal: termSignal ?? null, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString('utf8').trim().slice(0, 1000) })
      })
    })
  }
}

async function gitText(runGit, cwd, args, options) {
  const result = await runGit(cwd, args, options)
  if (result.code !== 0) {
    throw fail('git_failed', `Git 命令 ${args[0] ?? ''} 失败（退出码 ${result.code}）。${result.stderr ? ` ${result.stderr}` : ''}`.trim())
  }
  return result.stdout.toString('utf8')
}

export async function createSnapshot({
  plan,
  decision,
  dataDir,
  snapshotsRoot = null,
  gitExecutable = process.env.DSH_GIT_EXECUTABLE || DEFAULT_GIT_EXECUTABLE,
  gitLongPathExecutable = gitExecutable,
  now = () => Date.now(),
  signal,
  onProgress = () => {},
  sessionSource = null,
  sync = null,
}) {
  if (!plan || plan.readOnly !== true || plan.protocol !== 1) throw fail('invalid_plan', '快照缺少有效的只读计划。')
  if (!decision || !decision.selection || decision.originalPlanHash === undefined) throw fail('approval_missing', '缺少目标端用户批准的决策。')
  if (decision.originalPlanHash !== hashJson(plan)) throw fail('approval_mismatch', '目标端批准的计划哈希与当前计划不一致。')
  if (typeof plan.migrationId !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(plan.migrationId)) throw fail('invalid_migration_id', '迁移 ID 无效。')
  const syncMode = sync !== null && sync !== undefined
  const gitFileIncremental = syncMode && sync.gitFileIncremental === true
  if (syncMode) {
    if (!sync || typeof sync !== 'object' || Array.isArray(sync)) throw fail('invalid_sync_snapshot', '持续同步快照参数无效。')
    if (typeof sync.syncId !== 'string' || sync.syncId.length === 0 || sync.syncId.length > 80) throw fail('invalid_sync_snapshot', '持续同步标识无效。')
    if (!Number.isSafeInteger(sync.batchSeq) || sync.batchSeq < 1) throw fail('invalid_sync_snapshot', '持续同步批次序号无效。')
    if (typeof sync.batchId !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(sync.batchId)) throw fail('invalid_sync_snapshot', '持续同步批次标识无效。')
    if (typeof sync.includeFiles !== 'boolean') throw fail('invalid_sync_snapshot', '持续同步文件开关无效。')
    if (!Array.isArray(sync.baselineFiles)) throw fail('invalid_sync_snapshot', '持续同步文件基线无效。')
    if (!(sync.sessionBaseline instanceof Map)) throw fail('invalid_sync_snapshot', '持续同步会话基线无效。')
        if (sync.workspaceBaselines !== undefined && !(sync.workspaceBaselines instanceof Map)) throw fail('invalid_sync_snapshot', '持续同步工作区基线无效。')
        if (sync.activeSessionIds !== undefined && !(sync.activeSessionIds instanceof Set)) throw fail('invalid_sync_snapshot', '持续同步活动会话集合无效。')
        if (sync.reuseTargetIds !== undefined && !(sync.reuseTargetIds instanceof Map)) throw fail('invalid_sync_snapshot', '持续同步复用映射无效。')
        if (sync.gitFileIncremental !== undefined && typeof sync.gitFileIncremental !== 'boolean') throw fail('invalid_sync_snapshot', '持续同步仓库内增量参数无效。')
  }
  const baseRoot = snapshotsRoot ?? (typeof dataDir === 'string' && dataDir ? join(dataDir, 'snapshots') : null)
  if (!baseRoot) throw fail('snapshot_root_unavailable', '未提供可用的快照暂存根目录。')
  const snapshotIdentity = syncMode ? sync.batchId : plan.migrationId
  const snapshotRoot = join(baseRoot, snapshotIdentity)
  const blobsDir = join(snapshotRoot, 'blobs')
  const tmpDir = join(snapshotRoot, 'tmp')
  await rm(snapshotRoot, { recursive: true, force: true })
  await mkdir(blobsDir, { recursive: true })
  await mkdir(tmpDir, { recursive: true })

  const blobs = new Map()
  let bytesDone = 0
  let filesDone = 0
  let packBatch = []
  let packBytes = 0

  async function progress(current) {
    onProgress({ phase: 'snapshotting', filesDone, bytesDone, bytesTotal: null, current })
  }

  async function registerBlob(id, size, kind) {
    const existing = blobs.get(id)
    if (existing) {
      existing.kinds.add(kind)
      if (existing.size !== size) throw fail('blob_size_conflict', '内容寻址存储出现大小冲突。')
      return existing
    }
    const record = { id, size, sha256: id, kinds: new Set([kind]) }
    blobs.set(id, record)
    return record
  }

  async function addGeneratedFile(tempPath, kind) {
    const info = await lstat(tempPath)
    if (!info.isFile()) throw fail('snapshot_failed', '生成的 Git 快照不是普通文件。')
    const { sha256, bytes } = await sha256File(tempPath, signal)
    if (bytes !== info.size) throw fail('snapshot_failed', '生成的 Git 快照大小不一致。')
    const destination = join(blobsDir, sha256)
    if (!(await pathExists(destination))) await rename(tempPath, destination)
    else await rm(tempPath, { force: true })
    await registerBlob(sha256, bytes, kind)
    bytesDone += bytes
    return { id: sha256, size: bytes }
  }

  async function addGeneratedBuffer(buffer, kind) {
    const tempPath = join(tmpDir, `generated-${randomBytes(8).toString('hex')}`)
    await writeFile(tempPath, buffer, { flag: 'wx' })
    return addGeneratedFile(tempPath, kind)
  }

  async function addSessionExport(header, events, sequenceStart = 0) {
    const tempPath = join(tmpDir, `generated-${randomBytes(8).toString('hex')}`)
    try {
      await pipeline(Readable.from(sessionExportChunks(header, events, MAX_SESSION_EXPORT_BYTES, { sequenceStart })), rawCreateWriteStream(tempPath, { flags: 'wx' }))
    } catch (error) {
      await rawRm(tempPath, { force: true }).catch(() => {})
      throw error
    }
    return addGeneratedFile(tempPath, 'session-log')
  }

  async function flushPack() {
    if (packBatch.length === 0) return
    packBatch.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    const encoded = encodePack(packBatch.map(item => ({
      path: item.path,
      buffer: item.buffer,
      sha256: item.sha256,
      mode: item.mode,
      mtimeMs: item.mtimeMs,
    })))
    const added = await addGeneratedBuffer(encoded.buffer, 'file-pack')
    for (let index = 0; index < packBatch.length; index += 1) {
      const item = packBatch[index]
      const indexEntry = encoded.entries[index]
      Object.assign(item.record, {
        blobId: added.id,
        packOffset: indexEntry.offset,
        packLength: indexEntry.length,
      })
    }
    packBatch = []
    packBytes = 0
  }

  async function addSourceFile(sourcePath, relativePath, kind, incrementalBaseline = null) {
    const before = await lstat(sourcePath)
    if (!before.isFile()) throw fail('snapshot_source_changed', `源条目不是普通文件：${relativePath}`)
    const mode = before.mode & 0o777
    // The baseline records source metadata. When size/mtime/ctime/mode all
    // still match, the file cannot have lost or gained bytes without a
    // metadata change; skip opening it during an otherwise unrelated barrier.
    // Files whose metadata differs still take the exact hash path below, and
    // an old baseline without ctime simply hashes once to establish it.
    const sameMetadata = kind === 'file' && incrementalBaseline
      && typeof incrementalBaseline.sha256 === 'string'
      && incrementalBaseline.size === before.size
      && Number.isFinite(incrementalBaseline.mtimeMs) && incrementalBaseline.mtimeMs === before.mtimeMs
      && Number.isFinite(incrementalBaseline.ctimeMs) && incrementalBaseline.ctimeMs === before.ctimeMs
      && (incrementalBaseline.mode === undefined || incrementalBaseline.mode === mode)
    if (sameMetadata) {
      const after = await lstat(sourcePath)
      if (after.size === before.size && after.mtimeMs === before.mtimeMs && after.ctimeMs === before.ctimeMs) {
        return {
          blobId: null,
          sha256: incrementalBaseline.sha256,
          size: before.size,
          mtimeMs: before.mtimeMs,
          ctimeMs: before.ctimeMs,
          mode,
          skipped: true,
        }
      }
    }
    if (kind === 'file' && before.size <= SMALL_FILE_MAX_BYTES) {
      const buffer = await readFile(sourcePath, { signal })
      const after = await lstat(sourcePath)
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || buffer.length !== before.size) {
        throw fail('snapshot_source_changed', `冻结期间源文件发生变化：${relativePath}`)
      }
      const sha256 = createHash('sha256').update(buffer).digest('hex')
      const mode = before.mode & 0o777
      if (incrementalBaseline && sha256 === incrementalBaseline.sha256 && buffer.length === incrementalBaseline.size
        && (incrementalBaseline.mode === undefined || incrementalBaseline.mode === mode)) {
        return { blobId: null, sha256, size: buffer.length, mtimeMs: before.mtimeMs, ctimeMs: before.ctimeMs, mode, skipped: true }
      }
      if (packBatch.length > 0 && (packBatch.length >= PACK_MAX_ENTRIES || packBytes + buffer.length > PACK_MAX_BYTES)) {
        await flushPack()
      }
      const record = { path: relativePath, blobId: null, sha256, size: buffer.length, mtimeMs: before.mtimeMs, mode, packOffset: null, packLength: null }
      packBatch.push({ path: relativePath, buffer, sha256, mode, mtimeMs: before.mtimeMs, record })
      packBytes += buffer.length
      filesDone++
      await progress(relativePath)
      return { ...record, ctimeMs: before.ctimeMs, record }
    }
    const tempPath = join(tmpDir, `copy-${randomBytes(8).toString('hex')}`)
    const hash = createHash('sha256')
    let bytes = 0
    const meter = new Transform({
      transform(chunk, _encoding, callback) {
        hash.update(chunk)
        bytes += chunk.length
        callback(null, chunk)
      },
    })
    try {
      await pipeline(createReadStream(sourcePath, { signal }), meter, createWriteStream(tempPath, { flags: 'wx' }))
      const after = await lstat(sourcePath)
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || bytes !== before.size) {
        throw fail('snapshot_source_changed', `冻结期间源文件发生变化：${relativePath}`)
      }
      const sha256 = hash.digest('hex')
      const mode = before.mode & 0o777
      if (incrementalBaseline && sha256 === incrementalBaseline.sha256 && bytes === incrementalBaseline.size
        && (incrementalBaseline.mode === undefined || incrementalBaseline.mode === mode)) {
        await rm(tempPath, { force: true })
        return { blobId: sha256, sha256, size: bytes, mtimeMs: before.mtimeMs, ctimeMs: before.ctimeMs, mode, skipped: true }
      }
      const destination = join(blobsDir, sha256)
      if (!(await pathExists(destination))) await rename(tempPath, destination)
      else await rm(tempPath, { force: true })
      await registerBlob(sha256, bytes, kind)
      bytesDone += bytes
      filesDone++
      await progress(relativePath)
      return { blobId: sha256, sha256, size: bytes, mtimeMs: before.mtimeMs, ctimeMs: before.ctimeMs, mode }
    } catch (error) {
      try { await rm(tempPath, { force: true }) } catch {}
      throw error
    }
  }

  function gitBaselineFiles(probe, hashes = null) {
    return probe.overlay.map(entry => entry.state === 'missing'
      ? { path: entry.path, kind: entry.kind, state: 'missing' }
      : {
        path: entry.path,
        kind: entry.kind,
        size: entry.size,
        mtimeMs: entry.mtimeMs,
        ctimeMs: entry.ctimeMs,
        mode: entry.mode,
        ...(hashes?.get(entry.path) ? { sha256: hashes.get(entry.path) } : {}),
      })
  }

  function fullGitBaseline(probe, captured) {
    const hashes = new Map()
    for (const item of [...(captured.untrackedFiles ?? []), ...(captured.ignoredFiles ?? [])]) {
      if (typeof item.path === 'string' && typeof item.blobId === 'string') hashes.set(item.path, item.blobId)
    }
    return {
      probeDigest: probe.digest,
      version: 2,
      gitStateDigest: probe.gitStateDigest,
      files: gitBaselineFiles(probe, hashes),
    }
  }

  // Mirror only Worktree file changes while HEAD, branches, tags, remotes and
  // core.autocrlf stay identical. The target keeps its existing repository and
  // updates these files in place. Any Git state change falls back to the full
  // bundle + patch replacement below.
  async function captureGitIncremental(repoAbsPath, repoRelativePath, previous, probe) {
    const previousFiles = new Map((previous.files ?? []).map(item => [String(item.path), item]))
    const current = new Map(probe.overlay.map(item => [String(item.path), item]))
    const files = []
    const deletedFiles = []
    const baselineFiles = []
    const prefix = repoRelativePath ? `${repoRelativePath}/` : ''
    const upload = relative => addSourceFile(
      join(repoAbsPath, ...relative.split('/')),
      `${prefix}${relative}`,
      'git-worktree',
    )
    for (const [relative, entry] of current) {
      const before = previousFiles.get(relative)
      if (entry.state === 'missing') {
        if (!before || before.state !== 'missing') deletedFiles.push({ path: relative, kind: entry.kind })
        baselineFiles.push({ path: relative, kind: entry.kind, state: 'missing' })
        continue
      }
      const sameMetadata = before && before.state !== 'missing'
        && before.size === entry.size
        && before.mtimeMs === entry.mtimeMs
        && before.ctimeMs === entry.ctimeMs
        && (before.mode === undefined || before.mode === entry.mode)
      if (sameMetadata) {
        baselineFiles.push({
          path: relative, kind: entry.kind, size: entry.size, mtimeMs: entry.mtimeMs,
          ctimeMs: entry.ctimeMs, mode: entry.mode,
          ...(typeof before.sha256 === 'string' ? { sha256: before.sha256 } : {}),
        })
        continue
      }
      const added = await upload(relative)
      const sha256 = added.sha256 ?? added.blobId
      const sameContent = before && before.state !== 'missing' && typeof before.sha256 === 'string'
        && before.sha256 === sha256 && (before.mode === undefined || before.mode === entry.mode)
      if (!sameContent) {
        files.push({
          path: relative, kind: entry.kind, blobId: added.blobId, sha256,
          size: added.size, mtimeMs: added.mtimeMs, mode: added.mode,
          ...(Number.isFinite(added.ctimeMs) ? { ctimeMs: added.ctimeMs } : {}),
        })
      }
      baselineFiles.push({
        path: relative, kind: entry.kind, size: entry.size, mtimeMs: entry.mtimeMs,
        ctimeMs: entry.ctimeMs, mode: entry.mode, sha256,
      })
    }
    // Paths that left the dirty/untracked/ignored set: a tracked file that is
    // now clean must be sent again so the target stops holding the old dirty
    // bytes; everything else is removed from the target working tree.
    for (const [relative, before] of previousFiles) {
      if (current.has(relative)) continue
      if (before.kind === 'tracked') {
        let info = null
        try { info = await lstat(join(repoAbsPath, ...relative.split('/'))) } catch {}
        if (info && info.isFile() && !info.isSymbolicLink()) {
          const added = await upload(relative)
          const sha256 = added.sha256 ?? added.blobId
          const sameContent = typeof before.sha256 === 'string' && before.sha256 === sha256
            && (before.mode === undefined || before.mode === (info.mode & 0o777))
          if (!sameContent) {
            files.push({
              path: relative, kind: 'tracked', blobId: added.blobId, sha256,
              size: added.size, mtimeMs: added.mtimeMs, mode: added.mode,
              ...(Number.isFinite(added.ctimeMs) ? { ctimeMs: added.ctimeMs } : {}),
            })
          }
          continue
        }
      }
      if (before.state !== 'missing') deletedFiles.push({ path: relative, kind: before.kind })
    }
    files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
    deletedFiles.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
    baselineFiles.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
    return {
      repoPath: repoRelativePath,
      incremental: true,
      headCommit: probe.headCommit,
      headBranch: probe.headBranch,
      detached: probe.headBranch === null,
      refs: probe.refEntries,
      coreAutocrlf: probe.coreAutocrlf,
      remotes: probe.remotes,
      redactedRemoteCount: 0,
      files,
      deletedFiles,
      probeDigest: probe.digest,
      baseline: { gitStateDigest: probe.gitStateDigest, files: baselineFiles },
    }
  }

  async function captureGitRepoIfChanged(repoAbsPath, repoRelativePath, baseline, incremental) {
    const probe = await probeGitRepository(repoAbsPath, { gitExecutable, gitLongPathExecutable, signal })
    const previous = baseline.get(repoRelativePath)
    if (previous && typeof previous.probeDigest === 'string' && previous.probeDigest === probe.digest) {
      return null
    }
    if (incremental === true && !probe.overlayUnsupported && probe.indexDirty !== true && previous?.version === 2
      && Array.isArray(previous.files) && typeof previous.gitStateDigest === 'string'
      && previous.gitStateDigest === probe.gitStateDigest) {
      return await captureGitIncremental(repoAbsPath, repoRelativePath, previous, probe)
    }
    const captured = await captureGitRepo(repoAbsPath, repoRelativePath)
    captured.probeDigest = probe.digest
    if (incremental === true && !probe.overlayUnsupported && probe.indexDirty !== true) {
      captured.baseline = fullGitBaseline(probe, captured)
    }
    return captured
  }

  async function captureGitRepo(repoAbsPath, repoRelativePath) {
    if (signal?.aborted) throw fail('snapshot_cancelled', '快照已取消。')
    // Use the long-path-compatible Git only for repositories that need the
    // short junction alias; normal repositories keep the newest Git.
    const repoRunGit = gitRunner(needsExtendedPath(repoAbsPath) ? gitLongPathExecutable : gitExecutable)
    return await withShortGitCwd(repoAbsPath, async gitCwd => {
    const rootText = (await gitText(repoRunGit, gitCwd, ['rev-parse', '--show-toplevel'], { signal })).trim()
    const rootActual = await realpath(repoAbsPath)
    const topActual = await realpath(rootText)
    if (toPosix(rootActual).toLowerCase() !== toPosix(topActual).toLowerCase()) {
      throw fail('git_root_unsupported', `Git 仓库 ${repoRelativePath || '.'} 跨出当前目录；Phase 1 暂不支持工作区根级 Git 仓库。`)
    }
    const inside = (await gitText(repoRunGit, gitCwd, ['rev-parse', '--is-inside-work-tree'], { signal })).trim()
    if (inside !== 'true') throw fail('git_not_worktree', `不是 Git 工作树：${repoRelativePath || '.'}`)
    const stage = await repoRunGit(gitCwd, ['ls-files', '--stage', '-z'], { signal })
    if (stage.code !== 0) throw fail('git_failed', '无法列出 Git 已跟踪文件。')
    const stageEntries = stage.stdout.toString('utf8').split('\0').filter(Boolean)
    if (stageEntries.some(entry => entry.startsWith('160000 '))) {
      throw fail('git_submodules_unsupported', `Git 仓库 ${repoRelativePath || '.'} 含子模块，Phase 1 暂不支持。`)
    }
    const trackedResult = await repoRunGit(gitCwd, ['ls-files', '-z'], { signal })
    if (trackedResult.code !== 0) throw fail('git_failed', '无法检查 Git 已跟踪路径。')
    for (const tracked of trackedResult.stdout.toString('utf8').split('\0').filter(Boolean)) {
      const category = shouldExcludeGitPath(tracked)
      if (category === 'private_material' || category === 'credentials' || category === 'machine_local') {
        throw fail('git_tracked_sensitive', `Git 仓库 ${repoRelativePath || '.'} 跟踪了默认禁止迁移的敏感路径（${category}）；已停止快照，未上传其历史。`)
      }
    }
    const headResult = await repoRunGit(gitCwd, ['rev-parse', '--verify', 'HEAD'], { signal })
    if (headResult.code !== 0) throw fail('git_empty_repo', `Git 仓库 ${repoRelativePath || '.'} 尚无提交，Phase 1 暂不支持空仓库。`)
    const headCommit = headResult.stdout.toString('utf8').trim()
    // The bundle carries every branch/tag and HEAD, so a credential file that
    // was committed once and later removed from the index is still in the
    // exported history. Check all reachable commit trees, not just the current
    // index, before creating the bundle.
    const historyResult = await repoRunGit(gitCwd, ['log', '--all', 'HEAD', '--format=', '--name-only', '-z'], { signal })
    if (historyResult.code !== 0) throw fail('git_failed', '无法检查 Git 历史路径。')
    const historyPaths = new Set(historyResult.stdout.toString('utf8').split('\0').filter(Boolean))
    for (const historical of historyPaths) {
      const category = shouldExcludeGitPath(toPosix(historical))
      if (category === 'private_material' || category === 'credentials' || category === 'machine_local') {
        throw fail('git_history_sensitive',
          `Git 仓库 ${repoRelativePath || '.'} 的历史提交包含默认禁止迁移的敏感路径（${category}：${historical}）；已停止快照，未生成或上传其历史。`)
      }
    }
    const branchResult = await repoRunGit(gitCwd, ['symbolic-ref', '--short', '-q', 'HEAD'], { signal })
    const headBranch = branchResult.code === 0 ? branchResult.stdout.toString('utf8').trim() : null
    const refsResult = await repoRunGit(gitCwd, ['for-each-ref', '--format=%(refname)%00%(objectname)', 'refs/heads', 'refs/tags'], { signal })
    if (refsResult.code !== 0) throw fail('git_failed', '无法读取 Git 分支与标签。')
    const refs = []
    for (const line of refsResult.stdout.toString('utf8').split(/\r?\n/)) {
      if (!line) continue
      const [name, commit] = line.split('\0')
      if (!name || !/^refs\/(heads|tags)\//.test(name) || !commit || !/^[a-f0-9]{40,64}$/.test(commit)) {
        throw fail('git_ref_invalid', `Git 引用格式无效：${repoRelativePath || '.'}`)
      }
      refs.push({ name, commit })
    }
    const autocrlfResult = await repoRunGit(gitCwd, ['config', '--get', 'core.autocrlf'], { signal })
    const autocrlfValue = autocrlfResult.code === 0 ? autocrlfResult.stdout.toString('utf8').trim().toLowerCase() : 'false'
    const coreAutocrlf = ['true', 'false', 'input'].includes(autocrlfValue) ? autocrlfValue : 'false'
    const configResult = await repoRunGit(gitCwd, ['config', '--local', '--get-regexp', '^remote\\..*\\.url$'], { signal })
    const remotes = []
    let redactedRemoteCount = 0
    if (configResult.code === 0) {
      for (const line of configResult.stdout.toString('utf8').split(/\r?\n/)) {
        if (!line) continue
        const space = line.indexOf(' ')
        if (space < 1) continue
        const key = line.slice(0, space)
        const url = line.slice(space + 1)
        const name = key.slice('remote.'.length, -'.url'.length)
        if (!name || !url) continue
        const sanitized = sanitizeRemoteUrl(url)
        if (sanitized.redacted) redactedRemoteCount++
        remotes.push({ name, url: sanitized.url })
      }
    } else if (configResult.code !== 1) {
      throw fail('git_failed', '无法读取 Git remote 配置。')
    }

    const bundlePath = join(tmpDir, `bundle-${randomBytes(8).toString('hex')}.bundle`)
    const bundleResult = await repoRunGit(gitCwd, ['bundle', 'create', bundlePath, '--all', 'HEAD'], { signal })
    if (bundleResult.code !== 0) {
      await rm(bundlePath, { force: true })
      throw fail('git_bundle_failed', `无法为 ${repoRelativePath || '.'} 生成 Git bundle：${bundleResult.stderr || `退出码 ${bundleResult.code}`}`)
    }
    const bundle = await addGeneratedFile(bundlePath, 'git-bundle')

    const diffResult = await repoRunGit(gitCwd, ['diff', '--binary', 'HEAD'], { signal })
    if (diffResult.code !== 0) throw fail('git_patch_failed', `无法为 ${repoRelativePath || '.'} 生成未提交改动补丁。`)
    let patch = null
    if (diffResult.stdout.length > 0) patch = await addGeneratedBuffer(diffResult.stdout, 'git-patch')

    const untrackedResult = await repoRunGit(gitCwd, ['ls-files', '--others', '--exclude-standard', '-z'], { signal })
    if (untrackedResult.code !== 0) throw fail('git_failed', '无法列出 Git 未跟踪文件。')
    const untrackedFiles = []
    for (const raw of untrackedResult.stdout.toString('utf8').split('\0').filter(Boolean)) {
      const relative = toPosix(raw)
      if (shouldExcludeGitPath(relative) !== null) continue
      const absolute = join(repoAbsPath, ...relative.split('/'))
      let info
      try { info = await lstat(absolute) } catch { throw fail('snapshot_source_changed', `未跟踪文件在快照期间消失：${relative}`) }
      if (!info.isFile() || info.isSymbolicLink()) continue
      const added = await addSourceFile(absolute, `${repoRelativePath ? `${repoRelativePath}/` : ''}${relative}`, 'git-untracked')
      untrackedFiles.push({ path: relative, size: added.size, mtimeMs: added.mtimeMs, mode: added.mode, blobId: added.blobId })
    }
    // Git ignore rules describe what belongs in a commit, not what is
    // unimportant to the user's working tree. Mirror ignored files as well,
    // while retaining the plugin's safety exclusions for secrets, private
    // material, machine-local configuration and Git metadata.
    const ignoredResult = await repoRunGit(gitCwd, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z'], { signal })
    if (ignoredResult.code !== 0) throw fail('git_failed', '无法列出 Git 忽略文件。')
    const ignoredFiles = []
    for (const raw of ignoredResult.stdout.toString('utf8').split('\0').filter(Boolean)) {
      const relative = toPosix(raw)
      if (!isGitIgnoredPathTransferable(relative)) continue
      const absolute = join(repoAbsPath, ...relative.split('/'))
      let info
      try { info = await lstat(absolute) } catch { throw fail('snapshot_source_changed', `Git 忽略文件在快照期间消失：${relative}`) }
      if (!info.isFile() || info.isSymbolicLink()) continue
      const added = await addSourceFile(absolute, `${repoRelativePath ? `${repoRelativePath}/` : ''}${relative}`, 'git-ignored')
      ignoredFiles.push({ path: relative, size: added.size, mtimeMs: added.mtimeMs, mode: added.mode, blobId: added.blobId })
    }
    await progress(repoRelativePath || '.')

    return {
      repoPath: repoRelativePath,
      headCommit,
      headBranch,
      detached: headBranch === null,
      refs,
      coreAutocrlf,
      remotes,
      redactedRemoteCount,
      bundleBlobId: bundle.id,
      patchBlobId: patch ? patch.id : null,
      untrackedFiles,
      ignoredFiles,
    }
    })
  }

  const manifestWorkspaces = []
  const selectedPathPairs = []
  for (const workspace of plan.workspaces) {
    const selection = decision.selection[workspace.workspaceId]
    if (!selection || selection.included !== true) continue
    const source = workspace.directories?.[0]?.path
    const target = decision.pathMappings?.[workspace.workspaceId]
    if (typeof source === 'string' && typeof target === 'string') selectedPathPairs.push({ source, target })
  }
  const pathMapper = makePathMapper(selectedPathPairs)
  const sessionIdMap = new Map()
  const manifestAttachments = new Map()
  const hasSessionSelection = plan.workspaces.some(workspace => {
    const selection = decision.selection[workspace.workspaceId]
    return selection?.included === true && selection?.sessions === true
  })
  if (hasSessionSelection && !sessionSource) throw fail('session_source_unavailable', '源端会话持久化或工作区服务不可用，无法迁移会话历史。')
  const sessionSnapshots = hasSessionSelection ? await sessionSource.listSnapshots() : []

  async function captureSessionAttachment(kind, ref) {
    const record = collectAttachmentRefs([{ type: kind, attachment: ref }])[0]
    if (!record) return
    const key = attachmentKey(record)
    if (manifestAttachments.has(key)) return
    if (!sessionSource.home) throw fail('session_attachment_store_unavailable', '源端附件存储没有可读取的宿主目录，无法捕获会话附件。')
    const hostPath = await sessionSource.resolveAttachment(kind, ref)
    if (typeof hostPath !== 'string' || !hostPath) throw fail('session_attachment_missing', `源端缺少会话附件 ${record.attachmentId}。`)
    const added = await addSourceFile(hostPath, `session-attachment/${record.attachmentId}`, 'session-attachment')
    const digest = attachmentDigestOf(record.attachmentId, kind)
    if (added.blobId !== digest || added.size !== record.bytes) {
      throw fail('session_attachment_corrupt', `源端会话附件 ${record.attachmentId} 的内容校验失败。`)
    }
    const relative = attachmentRelativePaths(record)
    manifestAttachments.set(key, {
      key,
      kind,
      attachmentId: record.attachmentId,
      ...(record.name ? { name: record.name } : {}),
      bytes: added.size,
      blobId: added.blobId,
      relativePath: relative.alias,
      ...(relative.canonical !== relative.alias ? { objectPath: relative.canonical } : {}),
    })
  }

  for (const workspace of plan.workspaces) {
    if (signal?.aborted) throw fail('snapshot_cancelled', '快照已取消。')
    const selection = decision.selection[workspace.workspaceId]
    if (!selection || selection.included !== true) continue
    if (!Array.isArray(workspace.directories) || workspace.directories.length !== 1) {
      throw fail('multiple_directories_unsupported', `工作区「${workspace.title}」的 DSH 环境含多个目录；Phase 1 暂只支持单一主目录。`)
    }
    const directory = workspace.directories[0]
    if (!directory || directory.role !== 'primary') throw fail('multiple_directories_unsupported', 'Phase 1 需要单一主目录资源。')
    const targetRootPath = decision.pathMappings?.[workspace.workspaceId]
    if (typeof targetRootPath !== 'string' || !targetRootPath.trim()) {
      throw fail('target_path_missing', `目标端没有为工作区「${workspace.title}」提供恢复路径。`)
    }
    const sourceRoot = directory.path
    if (!(await pathExists(sourceRoot))) throw fail('source_missing', `源目录不存在：${sourceRoot}`)
    if (await hasGitMarker(sourceRoot)) {
      throw fail('git_root_unsupported', `工作区「${workspace.title}」本身是 Git 仓库根目录；Phase 1 暂只支持工作区内的嵌套 Git 仓库。`)
    }
    const selectedOptionals = new Set(Array.isArray(selection.optional) ? selection.optional : [])
    const filesIncluded = !syncMode || sync.includeFiles !== false
    packBatch = []
    packBytes = 0
    const workspaceRecord = {
      workspaceId: workspace.workspaceId,
      title: workspace.title,
      sourcePrimaryPath: sourceRoot,
      targetRootPath,
      ...(workspace.returnSync ? { returnSync: workspace.returnSync } : {}),
      regularFiles: [],
      directories: [],
      gitRepositories: [],
      sessions: [],
    }
    const returnSessions = new Map((workspace.returnSync?.sessions ?? []).map(item => [item.sourceSessionId, item]))
    const workspaceSyncBaseline = syncMode && sync.workspaceBaselines instanceof Map
      ? sync.workspaceBaselines.get(workspace.workspaceId)
      : null
    const syncBaseline = syncMode && filesIncluded
      ? new Map((workspaceSyncBaseline?.baselineFiles ?? sync.baselineFiles ?? []).map(item => [item.path, item]))
      : null
    const incrementalBaseline = workspace.returnSync?.incremental === true
      ? new Map((workspace.returnSync.baselineFiles ?? []).map(item => [item.path, item]))
      : syncBaseline
    const gitBaseline = syncMode && filesIncluded && workspaceSyncBaseline?.gitBaseline instanceof Map
      ? workspaceSyncBaseline.gitBaseline
      : new Map()
    const presentRegular = new Set()
    // Once a relationship has a file baseline, a missing approved top-level
    // entry is a deletion (its baseline files become tombstones through the
    // difference below), not a source-change error. The first seed keeps the
    // stricter check so an entry disappearing before anything was captured is
    // still reported as snapshot_source_changed.
    const canTombstoneTopLevel = syncMode ? sync.batchSeq > 1 : Boolean(incrementalBaseline)
    const returnBaselineFiles = []
    const syncBaselineFiles = []
    const seenDirectories = new Set()
    const addDirectory = rel => {
      if (!rel || seenDirectories.has(rel)) return
      seenDirectories.add(rel)
      workspaceRecord.directories.push(rel)
    }

    async function walkRegularDirectory(absDir, relativeDir) {
      const entries = await readdir(absDir, { withFileTypes: true })
      entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
      for (const entry of entries) {
        if (signal?.aborted) throw fail('snapshot_cancelled', '快照已取消。')
        if (entry.isSymbolicLink()) continue
        const absolute = join(absDir, entry.name)
        const relative = `${relativeDir}/${entry.name}`
        if (entry.isDirectory()) {
          if (entry.name === '.git' || classifyDirectoryName(entry.name) !== null) continue
          addDirectory(relative)
          if (await hasGitMarker(absolute)) {
            const repo = await captureGitRepoIfChanged(absolute, relative, gitBaseline, gitFileIncremental)
            if (repo) workspaceRecord.gitRepositories.push(repo)
          } else {
            await walkRegularDirectory(absolute, relative)
          }
          continue
        }
        if (entry.isFile()) {
          if (classifyFileName(entry.name) !== null) continue
          presentRegular.add(relative)
          const added = await addSourceFile(absolute, relative, 'file', incrementalBaseline?.get(relative) ?? null)
          if (incrementalBaseline) {
            const baselineRecord = {
              path: relative, size: added.size, sha256: added.sha256 ?? added.blobId,
              ...(added.mode !== undefined ? { mode: added.mode } : {}),
            }
            if (syncMode) syncBaselineFiles.push({
              ...baselineRecord,
              mtimeMs: added.mtimeMs,
              ...(Number.isFinite(added.ctimeMs) ? { ctimeMs: added.ctimeMs } : {}),
            })
            else returnBaselineFiles.push(baselineRecord)
          }
          if (!added.skipped) workspaceRecord.regularFiles.push(added.record ?? { path: relative, ...added })
        }
      }
    }

    const topEntries = filesIncluded ? [...directory.topLevel] : []
    for (const entry of topEntries) {
      if (signal?.aborted) throw fail('snapshot_cancelled', '快照已取消。')
      const relative = assertSafeRelativePath(toPosix(entry.relativePath))
      if (entry.optional === true) {
        const key = `0:${relative}`
        if (!selectedOptionals.has(key)) continue
      } else if (entry.defaultSelected === false) {
        continue
      }
      const absolute = join(sourceRoot, ...relative.split('/'))
      if (entry.kind === 'directory') {
        if (!(await pathExists(absolute))) {
          if (canTombstoneTopLevel) continue
          throw fail('snapshot_source_changed', `计划中的目录已不存在：${relative}`)
        }
        addDirectory(relative)
        if (await hasGitMarker(absolute)) {
          const repo = await captureGitRepoIfChanged(absolute, relative, gitBaseline, gitFileIncremental)
          if (repo) workspaceRecord.gitRepositories.push(repo)
        }
        else await walkRegularDirectory(absolute, relative)
      } else if (entry.kind === 'file') {
        if (!(await pathExists(absolute))) {
          if (canTombstoneTopLevel) continue
          throw fail('snapshot_source_changed', `计划中的文件已不存在：${relative}`)
        }
        presentRegular.add(relative)
        const added = await addSourceFile(absolute, relative, 'file', incrementalBaseline?.get(relative) ?? null)
        if (incrementalBaseline) {
          const baselineRecord = {
            path: relative, size: added.size, sha256: added.sha256 ?? added.blobId,
            ...(added.mode !== undefined ? { mode: added.mode } : {}),
          }
          if (syncMode) syncBaselineFiles.push({
            ...baselineRecord,
            mtimeMs: added.mtimeMs,
            ...(Number.isFinite(added.ctimeMs) ? { ctimeMs: added.ctimeMs } : {}),
          })
          else returnBaselineFiles.push(baselineRecord)
        }
        if (!added.skipped) workspaceRecord.regularFiles.push(added.record ?? { path: relative, ...added })
      }
    }
    await flushPack()
    workspaceRecord.regularFiles.sort((a, b) => a.path < b.path ? -1 : 1)
    workspaceRecord.directories.sort()
    workspaceRecord.gitRepositories.sort((a, b) => a.repoPath < b.repoPath ? -1 : 1)
    if (syncMode) {
      if (filesIncluded) {
        syncBaselineFiles.sort((a, b) => a.path < b.path ? -1 : 1)
        const unselectedOptionalPrefixes = (workspace.optionalEntries ?? [])
          .filter(entry => !selectedOptionals.has(entry.key))
          .map(entry => `${assertSafeRelativePath(toPosix(entry.relativePath)).replace(/\/+$/, '')}/`)
        const deletedFiles = [...syncBaseline.keys()]
          .filter(relative => !presentRegular.has(relative)
            && !unselectedOptionalPrefixes.some(prefix => relative.startsWith(prefix)))
          .sort()
        workspaceRecord.sync = { includeFiles: true, deletedFiles, baselineFiles: syncBaselineFiles }
      } else {
        workspaceRecord.sync = { includeFiles: false, deletedFiles: [], baselineFiles: [] }
      }
    } else if (incrementalBaseline) {
      returnBaselineFiles.sort((a, b) => a.path < b.path ? -1 : 1)
      const unselectedOptionalPrefixes = (workspace.optionalEntries ?? [])
        .filter(entry => !selectedOptionals.has(entry.key))
        .map(entry => `${assertSafeRelativePath(toPosix(entry.relativePath)).replace(/\/+$/, '')}/`)
      const deletedFiles = [...incrementalBaseline.keys()]
        .filter(relative => !presentRegular.has(relative)
          && !unselectedOptionalPrefixes.some(prefix => relative.startsWith(prefix)))
        .sort()
      workspaceRecord.returnChanges = { deletedFiles }
      workspaceRecord.returnBaselineFiles = returnBaselineFiles
    }
    if (selection.sessions === true) {
      const rootIds = await sessionSource.getWorkspaceRoots(workspace.workspaceId)
      const closure = resolveSessionClosure(rootIds, sessionSnapshots, { strict: true })
      if (closure.rootSessionIds.length === 0 || closure.sessions.length === 0) {
        throw fail('session_history_empty', `工作区「${workspace.title}」没有可迁移的历史会话。`)
      }
      if (syncMode) {
        const baseline = workspaceSyncBaseline?.sessionBaseline instanceof Map
          ? workspaceSyncBaseline.sessionBaseline
          : sync.sessionBaseline
        const activeIds = sync.activeSessionIds instanceof Set ? sync.activeSessionIds : new Set()
        const archiveSupported = typeof sessionSource.getArchivedSessionIds === 'function'
        const archivedIds = new Set(archiveSupported
          ? (await sessionSource.getArchivedSessionIds()).map(String)
          : [])
        const sourceById = new Map(closure.sessions.map(item => [item.snapshot.header.id, item]))
        const targetIdMap = new Map()
        const reuseIds = sync.reuseTargetIds instanceof Map ? sync.reuseTargetIds : null
        for (const item of closure.sessions) {
          const sourceId = item.snapshot.header.id
          const base = baseline.get(sourceId)
          if (base?.targetSessionId) targetIdMap.set(sourceId, base.targetSessionId)
          else if (reuseIds) {
            const reused = reuseIds.get(`${workspace.workspaceId}\0${sourceId}`)
            if (typeof reused === 'string' && reused.length > 0) targetIdMap.set(sourceId, reused)
          }
        }
        const candidates = []
        for (const item of closure.sessions) {
          const sourceId = item.snapshot.header.id
          if (activeIds.has(sourceId)) continue
          const base = baseline.get(sourceId)
          if (base && Number.isSafeInteger(item.snapshot.eventCount) && item.snapshot.eventCount === base.sourceEvents) continue
          candidates.push(item)
        }
        for (const item of candidates) {
          const sourceId = item.snapshot.header.id
          if (!targetIdMap.has(sourceId)) targetIdMap.set(sourceId, generateTargetSessionId())
        }
        // In a hot (non-quiesced) batch, a new child whose ancestor is still
        // active has no target parent yet. Defer it until the next barrier
        // instead of creating a dangling child on the target.
        const eligible = []
        for (const item of candidates) {
          let parent = item.snapshot.header.parentSession
          let ok = true
          while (parent) {
            if (!targetIdMap.has(parent)) { ok = false; break }
            parent = sourceById.get(parent)?.snapshot.header.parentSession
          }
          if (ok) eligible.push(item)
        }
        // Archive state lives in DSH's workspace registry, not in session logs.
        // A session whose events did not change but whose archive flag did still
        // needs a batch; it travels as a small archive change and causes no
        // session-content rewrite on the target.
        const archiveChanges = []
        const addArchiveChange = item => {
          if (!archiveSupported) return
          const sourceId = item.snapshot.header.id
          if (activeIds.has(sourceId)) return
          const base = baseline.get(sourceId)
          if (!base) return
          const archived = archivedIds.has(sourceId)
          if (archived === (base.archived === true)) return
          const targetId = targetIdMap.get(sourceId)
          if (typeof targetId !== 'string') return
          if (archiveChanges.some(change => change.sourceSessionId === sourceId)) return
          archiveChanges.push({ sourceSessionId: sourceId, targetSessionId: targetId, archived })
        }
        const candidateIds = new Set(candidates.map(item => item.snapshot.header.id))
        const eligibleIds = new Set(eligible.map(item => item.snapshot.header.id))
        for (const item of closure.sessions) {
          const sourceId = item.snapshot.header.id
          if (!candidateIds.has(sourceId) || !eligibleIds.has(sourceId)) addArchiveChange(item)
        }
        const reads = new Map()
        for (const item of eligible) {
          const sourceId = item.snapshot.header.id
          const read = await sessionSource.readSession(sourceId)
          if (String(read.header?.id) !== sourceId) throw fail('session_source_changed', `读取到的会话身份 ${String(read.header?.id)} 与已选会话 ${sourceId} 不一致。`)
          reads.set(sourceId, read)
        }
        for (const item of eligible) {
          const sourceId = item.snapshot.header.id
          const read = reads.get(sourceId)
          const base = baseline.get(sourceId)
          const targetId = targetIdMap.get(sourceId)
          const sourceEventsHash = hashJson(read.events)
          let mode = 'create'
          let sequenceStart = 0
          let eventsForExport = read.events
          const sourceMarkerPositions = Array.isArray(base?.sourceMarkerPositions)
            ? base.sourceMarkerPositions.filter(value => Number.isSafeInteger(value) && value >= 0).sort((a, b) => a - b)
            : []
          if (base) {
            if (read.events.length < base.sourceEvents) {
              throw fail('sync_session_history_diverged', `会话 ${sourceId} 的历史短于上次同步基线，持续同步已停止；请重新建立同步。`)
            }
            if (read.events.length === base.sourceEvents) {
              if (sourceEventsHash === base.sourceHash) { addArchiveChange(item); continue }
              throw fail('sync_session_history_diverged', `会话 ${sourceId} 在相同事件数下内容发生变化，无法安全追加；请重新建立同步。`)
            }
            if (hashJson(read.events.slice(0, base.sourceEvents)) !== base.sourceHash) {
              throw fail('sync_session_history_diverged', `会话 ${sourceId} 的已有历史与上次同步基线不一致，无法安全追加；请重新建立同步。`)
            }
            mode = 'append'
            // A relationship that has been through an ownership flip may have
            // source-local end-seed markers inherited from its old target role.
            // They are not shared content: they occupy source sequence numbers
            // but are skipped when exporting, so the target keeps receiving
            // canonical (marker-free) coordinates exactly as it does for its
            // own target-local markers.
            sequenceStart = base.sourceEvents - sourceMarkerPositions.length
            eventsForExport = read.events.slice(base.sourceEvents)
            if (sourceMarkerPositions.length > 0) {
              eventsForExport = remapSessionSeqBetween(eventsForExport, sourceMarkerPositions, [])
            }
          }
          if (eventsForExport.length === 0) { addArchiveChange(item); continue }
          const mapped = remapSessionExport({
            header: read.header,
            events: eventsForExport,
            targetId,
            idMap: targetIdMap,
            mapPath: pathMapper.strict,
            mapOptionalPath: pathMapper.optional,
            sequenceStart,
          })
          for (const ref of collectAttachmentRefs(mapped.events)) await captureSessionAttachment(ref.kind, ref.ref)
          let added
          try {
            added = await addSessionExport(mapped.header, mapped.events, sequenceStart)
          } catch (error) {
            if (error?.code !== 'session_export_too_large') throw error
            throw fail('session_export_too_large',
              `会话 ${sourceId} 的导出超过 ${Math.floor(MAX_SESSION_EXPORT_BYTES / 1024 / 1024)} MiB 上限，持续同步未能生成批次；请先归档或拆分该会话。`)
          }
          workspaceRecord.sessions.push({
            sourceSessionId: sourceId,
            targetSessionId: targetId,
            root: item.root,
            ...(archiveSupported ? { archived: archivedIds.has(sourceId) } : {}),
            events: mapped.events.length,
            sourceEventsHash,
            size: added.size,
            blobId: added.id,
            sync: {
              version: 1,
              mode,
              sequenceStart,
              targetBaselineEvents: base?.targetEvents ?? 0,
              targetBaselineHash: base?.targetHash ?? null,
              sourceEvents: read.events.length,
              sourceHash: sourceEventsHash,
              markerPositions: Array.isArray(base?.markerPositions) ? base.markerPositions.slice() : [],
              sourceMarkerPositions,
            },
          })
        }
        if (archiveChanges.length > 0) workspaceRecord.sync.archiveChanges = archiveChanges
        manifestWorkspaces.push(workspaceRecord)
        continue
      }
      const reads = new Map()
      for (const item of closure.sessions) {
        const sourceId = item.snapshot.header.id
        const read = await sessionSource.readSession(sourceId)
        if (String(read.header?.id) !== sourceId) throw fail('session_source_changed', `读取到的会话身份 ${String(read.header?.id)} 与已选会话 ${sourceId} 不一致。`)
        reads.set(sourceId, read)
      }
      // An incremental return omits an entire conversation family when every
      // bound session still matches the receiver's persisted remote baseline.
      // A changed family ships full logs because the local copy may have
      // diverged and need a complete new branch.
      const unchangedFamily = workspace.returnSync?.incremental === true && closure.sessions.every(item => {
        const sourceId = item.snapshot.header.id
        const baseline = returnSessions.get(sourceId)
        const read = reads.get(sourceId)
        return baseline && read.events.length === baseline.baselineEvents && hashJson(read.events) === baseline.baselineHash
      })
      if (!unchangedFamily) {
        const localIdMap = new Map()
        const plannedIds = []
        for (const item of closure.sessions) {
          const sourceId = item.snapshot.header.id
          if (sessionIdMap.has(sourceId)) throw fail('session_overlap', `会话 ${sourceId} 同时属于多个已选工作区；已拒绝重复迁移。`)
          const targetId = generateTargetSessionId()
          sessionIdMap.set(sourceId, targetId)
          localIdMap.set(sourceId, targetId)
          plannedIds.push({ sourceId, targetId, item })
        }
        for (const { sourceId, targetId, item } of plannedIds) {
          const read = reads.get(sourceId)
          const sourceEventsHash = hashJson(read.events)
          for (const ref of collectAttachmentRefs(read.events)) await captureSessionAttachment(ref.kind, ref.ref)
          const mapped = remapSessionExport({
            header: read.header,
            events: read.events,
            targetId,
            idMap: localIdMap,
            mapPath: pathMapper.strict,
            mapOptionalPath: pathMapper.optional,
          })
          let added
          try {
            added = await addSessionExport(mapped.header, mapped.events)
          } catch (error) {
            if (error?.code !== 'session_export_too_large') throw error
            // The exporter only knows the freshly generated target session ID;
            // name the real source session so the user can act on it.
            throw fail('session_export_too_large',
              `历史会话 ${sourceId} 的导出超过 ${Math.floor(MAX_SESSION_EXPORT_BYTES / 1024 / 1024)} MiB 上限，本次迁移尚未开始上传。`
              + `请在目标端批准计划时为该工作区取消勾选“同时迁移历史会话”，或先归档/拆分该会话后重新发送计划。`)
          }
          workspaceRecord.sessions.push({
            sourceSessionId: sourceId,
            targetSessionId: targetId,
            root: item.root,
            events: mapped.events.length,
            sourceEventsHash,
            ...(returnSessions.has(sourceId)
              ? {
                  returnLineageId: workspace.returnSync.lineageId,
                  returnOriginalSessionId: returnSessions.get(sourceId).originalSessionId,
                  returnBaselineEvents: returnSessions.get(sourceId).baselineEvents,
                }
              : {}),
            size: added.size,
            blobId: added.id,
          })
        }
      }
    }
    manifestWorkspaces.push(workspaceRecord)
  }

  if (manifestWorkspaces.length === 0) throw fail('empty_selection', '没有可快照的工作区。')
  const blobList = [...blobs.values()]
    .map(blob => ({ id: blob.id, size: blob.size, sha256: blob.sha256, kinds: [...blob.kinds].sort() }))
    .sort((a, b) => a.id < b.id ? -1 : 1)
  const totalBytes = blobList.reduce((sum, blob) => sum + blob.size, 0)
  const sessionAttachments = [...manifestAttachments.values()].sort((a, b) => a.key < b.key ? -1 : 1)
  for (const attachment of sessionAttachments) {
    if (!blobs.has(attachment.blobId)) throw fail('session_attachment_blob_missing', '会话附件没有进入快照 blob 清单。')
  }
  const manifest = {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    migrationId: syncMode ? (sync.requestId ?? sync.batchId) : plan.migrationId,
    requestId: syncMode ? (sync.requestId ?? sync.batchId) : plan.requestId,
    planHash: hashJson(plan),
    approvedPlanHash: decision.approvedPlanHash ?? null,
    createdAt: new Date(now()).toISOString(),
    sourceDevice: plan.senderDevice,
    workspaces: manifestWorkspaces,
    ...(syncMode
      ? {
          sync: {
            version: 1,
            syncId: sync.syncId,
            batchId: sync.batchId,
            batchSeq: sync.batchSeq,
            includeFiles: sync.includeFiles,
          },
        }
      : {}),
    ...(manifestWorkspaces.some(workspace => workspace.sessions.length > 0)
      ? {
          sessionMigration: {
            version: 1,
            sessions: manifestWorkspaces.reduce((sum, workspace) => sum + workspace.sessions.length, 0),
            rootSessions: manifestWorkspaces.reduce((sum, workspace) => sum + workspace.sessions.filter(item => item.root).length, 0),
            attachments: sessionAttachments.length,
          },
          sessionAttachments,
        }
      : {}),
    blobs: blobList,
    totals: {
      workspaces: manifestWorkspaces.length,
      regularFiles: manifestWorkspaces.reduce((sum, workspace) => sum + workspace.regularFiles.length, 0),
      gitRepositories: manifestWorkspaces.reduce((sum, workspace) => sum + workspace.gitRepositories.length, 0),
      untrackedFiles: manifestWorkspaces.reduce((sum, workspace) => sum + workspace.gitRepositories.reduce((inner, repo) => inner + (repo.untrackedFiles?.length ?? 0), 0), 0),
      ignoredFiles: manifestWorkspaces.reduce((sum, workspace) => sum + workspace.gitRepositories.reduce((inner, repo) => inner + (repo.ignoredFiles?.length ?? 0), 0), 0),
      gitIncrementalFiles: manifestWorkspaces.reduce((sum, workspace) => sum + workspace.gitRepositories.reduce((inner, repo) => inner + (repo.incremental === true ? repo.files.length : 0), 0), 0),
      gitIncrementalDeletedFiles: manifestWorkspaces.reduce((sum, workspace) => sum + workspace.gitRepositories.reduce((inner, repo) => inner + (repo.incremental === true ? repo.deletedFiles.length : 0), 0), 0),
      sessions: manifestWorkspaces.reduce((sum, workspace) => sum + workspace.sessions.length, 0),
      sessionAttachments: sessionAttachments.length,
      blobs: blobList.length,
      bytes: totalBytes,
    },
  }
  const manifestHash = hashJson(manifest)
  await writeFile(join(snapshotRoot, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
  await rm(tmpDir, { recursive: true, force: true })
  onProgress({ phase: 'snapshot_ready', filesDone, bytesDone, bytesTotal: totalBytes, current: null })
  return { manifest, manifestHash, snapshotDir: snapshotRoot, blobsDir }
}
