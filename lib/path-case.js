/**
 * Windows targets resolve paths case-insensitively. A manifest that keeps
 * `docs/README.md` while deleting `docs/Readme.md` (or sends both `Foo` and
 * `foo`) would otherwise let a write and a later delete address the same
 * physical file. Reject such a batch at manifest validation before any
 * mutation; POSIX targets keep their case-sensitive rules.
 */

/**
 * @param {{ files?: string[], directories?: string[], deleted?: string[] }} paths
 * @param {(reason: string) => never} invalid - manifest validation failure callback.
 * @param {{ caseInsensitive?: boolean }} [options]
 */
export function assertNoCaseInsensitiveCollisions(paths, invalid, options = {}) {
  const caseInsensitive = options.caseInsensitive ?? (process.platform === 'win32')
  if (!caseInsensitive) return
  const fold = value => String(value).toLowerCase()
  const fileKeys = new Map()
  for (const file of paths.files ?? []) {
    const key = fold(file)
    if (fileKeys.has(key)) invalid('case-insensitive duplicate file path')
    fileKeys.set(key, file)
  }
  const directoryKeys = new Map()
  for (const directory of paths.directories ?? []) {
    const key = fold(directory)
    if (directoryKeys.has(key)) invalid('case-insensitive duplicate directory path')
    directoryKeys.set(key, directory)
  }
  const deletedKeys = new Map()
  for (const deleted of paths.deleted ?? []) {
    const key = fold(deleted)
    if (deletedKeys.has(key)) invalid('case-insensitive duplicate deleted path')
    if (fileKeys.has(key) || directoryKeys.has(key)) {
      invalid('case-insensitive deleted path conflicts with a kept file or directory')
    }
    deletedKeys.set(key, deleted)
  }
  for (const key of fileKeys.keys()) {
    if (directoryKeys.has(key)) invalid('case-insensitive file and directory path collision')
  }
}
