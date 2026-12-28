/** Windows long-path boundary helpers. Canonical paths never contain the prefix. */
import { mkdtemp, rm, rmdir, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

export function longPath(value) {
  if (process.platform !== 'win32' || typeof value !== 'string' || value.startsWith('\\\\?\\')) return value
  if (value.length < 240) return value
  const absolute = resolve(value)
  if (absolute.startsWith('\\\\')) return `\\\\?\\UNC\\${absolute.slice(2)}`
  return `\\\\?\\${absolute}`
}

export function shortPath(value) {
  if (typeof value !== 'string') return value
  if (value.startsWith('\\\\?\\UNC\\')) return `\\\\${value.slice(8)}`
  if (value.startsWith('\\\\?\\')) return value.slice(4)
  return value
}

/** True when a path needs the extended-length form for ordinary fs calls. */
export function needsExtendedPath(value) {
  return process.platform === 'win32' && typeof value === 'string' && value.length >= 240 && !value.startsWith('\\\\?\\')
}

function aliasError(code, message) {
  const error = new Error(message)
  error.name = 'MigrationError'
  error.code = code
  return error
}

/**
 * Git (especially older Git for Windows) cannot chdir into or clone to a
 * repository path beyond MAX_PATH, even with core.longpaths. Run such Git
 * commands through a short directory-junction alias that targets the real
 * long path. The alias is removed non-recursively in finally; the target is
 * never deleted. Short paths are passed through unchanged.
 */
export async function withShortGitCwd(target, operation) {
  const absolute = resolve(target)
  if (!needsExtendedPath(absolute)) return operation(target)
  if (absolute.startsWith('\\\\')) {
    throw aliasError('git_long_path_unsupported', '长路径 Git 仓库位于网络 UNC 路径，无法创建本地短路径别名。')
  }
  let aliasRoot = null
  let alias = null
  let aliasRemoved = false
  try {
    aliasRoot = await mkdtemp(join(tmpdir(), 'dsh-lanm-git-'))
    alias = join(aliasRoot, 'repo')
    if (alias.length >= 200) {
      throw aliasError('git_long_path_unavailable', '系统临时目录路径过长，无法为 Git 仓库创建短路径别名。')
    }
    await symlink(absolute, alias, 'junction')
    return await operation(alias)
  } finally {
    if (alias) {
      try { await rmdir(alias); aliasRemoved = true } catch { aliasRemoved = false }
    } else {
      aliasRemoved = true
    }
    // Only remove the temporary parent once the junction entry is gone, so a
    // recursive cleanup can never traverse a link into the real repository.
    if (aliasRoot && aliasRemoved) {
      try { await rm(aliasRoot, { recursive: true, force: true }) } catch {}
    }
  }
}
