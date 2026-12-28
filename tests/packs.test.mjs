import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { scanWorkspaces, buildPlanFromInventory } from '../lib/inventory.js'
import { createSnapshot, resolveGitExecutable, resolveGitExecutables } from '../lib/snapshot.js'
import { verifyStagingBlobs, materializeTree, applyToTargets } from '../lib/restore.js'
import { hashJson } from '../lib/protocol.js'
import { PACK_MAX_BYTES, PACK_MAX_ENTRIES, SMALL_FILE_MAX_BYTES, decodePack, encodePack, verifyPackEntry } from '../lib/packs.js'
import { longPath, shortPath, withShortGitCwd } from '../lib/long-path.js'
import { MigrationService } from '../lib/service.js'

const sha256 = value => createHash('sha256').update(value).digest('hex')
const execFileAsync = promisify(execFile)

async function gitIn(cwd, ...args) {
  const { stdout } = await execFileAsync('git', args, {
    cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, windowsHide: true,
  })
  return stdout.trim()
}

async function put(root, relative, content) {
  const full = join(root, ...relative.split('/'))
  const slash = relative.lastIndexOf('/')
  if (slash >= 0) await mkdir(join(root, ...relative.slice(0, slash).split('/')), { recursive: true })
  else await mkdir(root, { recursive: true })
  await writeFile(longPath(full), content)
}

function smallEntry(path, value) {
  const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value)
  return { path, buffer, sha256: sha256(buffer), mode: 0o644, mtimeMs: 1700000000000 }
}

function craftHeader(encoded, mutate) {
  const headerLength = encoded.buffer.readUInt32LE(8)
  const start = 12
  const header = JSON.parse(encoded.buffer.subarray(start, start + headerLength).toString('utf8'))
  mutate(header)
  const next = Buffer.from(JSON.stringify(header), 'utf8')
  assert.ok(next.length <= headerLength, 'mutated header must fit the original slot')
  const padded = Buffer.concat([next, Buffer.alloc(headerLength - next.length, 0x20)])
  return Buffer.concat([encoded.buffer.subarray(0, start), padded, encoded.buffer.subarray(start + headerLength)])
}

test('pack format round-trips empty, unicode, and 64 KiB entries with verified slices', () => {
  const entries = [
    smallEntry('empty.txt', Buffer.alloc(0)),
    smallEntry('目录/说明-中文.txt', '你好，pack\n'),
    smallEntry('boundary-64k.bin', Buffer.alloc(SMALL_FILE_MAX_BYTES, 0x61)),
  ]
  const encoded = encodePack(entries)
  const decoded = decodePack(encoded.buffer)
  assert.deepEqual(decoded.entries, encoded.entries)
  assert.equal(decoded.byteLength, encoded.buffer.length)
  let expectedOffset = decoded.dataStart
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]
    assert.equal(encoded.entries[index].offset, expectedOffset)
    assert.equal(encoded.entries[index].length, entry.buffer.length)
    assert.equal(encoded.entries[index].sha256, entry.sha256)
    assert.deepEqual(verifyPackEntry(encoded.buffer, decoded, encoded.entries[index]), entry.buffer)
    expectedOffset += entry.buffer.length
  }
  assert.equal(expectedOffset, encoded.buffer.length)
  assert.equal(encoded.buffer.readUInt32LE(8), decoded.dataStart - 12)
  // Re-encoding the same input is deterministic.
  assert.deepEqual(encodePack(entries).buffer, encoded.buffer)
})

test('pack decoder rejects corruption, overlap, trailing bytes, and oversized input', () => {
  const entries = [
    smallEntry('a.txt', Buffer.alloc(10, 0x41)),
    smallEntry('b.txt', Buffer.alloc(10, 0x42)),
    smallEntry('c.txt', Buffer.alloc(10, 0x43)),
    smallEntry('empty.txt', Buffer.alloc(0)),
  ]
  const encoded = encodePack(entries)
  const decoded = decodePack(encoded.buffer)

  const badMagic = Buffer.from(encoded.buffer)
  badMagic[0] ^= 0xff
  assert.throws(() => decodePack(badMagic), error => error.code === 'invalid_pack')

  const badLength = Buffer.from(encoded.buffer)
  badLength.writeUInt32LE(encoded.buffer.length, 8)
  assert.throws(() => decodePack(badLength), error => error.code === 'invalid_pack')

  assert.throws(() => decodePack(Buffer.concat([encoded.buffer, Buffer.from('x')])), error => error.code === 'invalid_pack')

  const overlap = craftHeader(encoded, header => { header.entries[1].offset = header.entries[0].offset })
  assert.throws(() => decodePack(overlap), error => error.code === 'invalid_pack')

  const gap = craftHeader(encoded, header => { header.entries[1].offset += 1 })
  assert.throws(() => decodePack(gap), error => error.code === 'invalid_pack')

  const flipped = Buffer.from(encoded.buffer)
  flipped[flipped.length - 1] ^= 0xff
  assert.equal(decodePack(flipped).entries.length, entries.length)
  assert.throws(() => verifyPackEntry(flipped, decoded, encoded.entries[2]), error => error.code === 'pack_file_hash_mismatch')

  assert.throws(
    () => verifyPackEntry(encoded.buffer, decoded, { ...encoded.entries[0], offset: encoded.entries[0].offset + 1 }),
    error => error.code === 'pack_manifest_mismatch',
  )

  const tooMany = Array.from({ length: PACK_MAX_ENTRIES + 1 }, (_, index) => smallEntry(`f${index}.txt`, 'x'))
  assert.throws(() => encodePack(tooMany), error => error.code === 'invalid_pack_entries')
  const tooLarge = Array.from({ length: Math.floor(PACK_MAX_BYTES / SMALL_FILE_MAX_BYTES) + 1 },
    (_, index) => smallEntry(`big${index}.bin`, Buffer.alloc(SMALL_FILE_MAX_BYTES, index & 0xff)))
  assert.throws(() => encodePack(tooLarge), error => error.code === 'pack_too_large')
  assert.throws(
    () => encodePack([smallEntry('oversize.bin', Buffer.alloc(SMALL_FILE_MAX_BYTES + 1))]),
    error => error.code === 'invalid_pack_entry',
  )
})

test('longPath adds Windows extended-length prefixes only for long absolute paths', () => {
  const short = 'C:\\short\\file.txt'
  const longLocal = `C:\\${'segment\\'.repeat(35)}file.txt`
  const longUnc = `\\\\server\\share\\${'segment\\'.repeat(35)}file.txt`
  if (process.platform !== 'win32') {
    assert.equal(longPath(longLocal), longLocal)
    assert.equal(longPath(longUnc), longUnc)
  } else {
    assert.equal(longPath(short), short)
    assert.equal(longPath(longLocal), `\\\\?\\${longLocal}`)
    assert.equal(shortPath(longPath(longLocal)), longLocal)
    assert.equal(longPath(longUnc), `\\\\?\\UNC\\${longUnc.slice(2)}`)
    assert.equal(shortPath(longPath(longUnc)), longUnc)
  }
})

test('Git resolver discovers GitHub Desktop and prefers the highest installed version', () => {
  const localAppData = join(tmpdir(), 'dsh-lanm-fake-localappdata')
  const env = { LOCALAPPDATA: localAppData }
  const programsGit = join(localAppData, 'Programs', 'Git', 'cmd', 'git.exe')
  const desktopRoot = join(localAppData, 'GitHubDesktop')
  const desktopOld = join(desktopRoot, 'app-3.6.11', 'resources', 'app', 'git', 'cmd', 'git.exe')
  const desktopNew = join(desktopRoot, 'app-3.7.0', 'resources', 'app', 'git', 'cmd', 'git.exe')
  const versions = new Map([
    [programsGit, '2.15.1'],
    [desktopOld, '2.45.1'],
    [desktopNew, '2.56.1'],
  ])
  const exists = candidate => versions.has(candidate)
  const readdir = directory => directory === desktopRoot
    ? [
        { name: 'app-3.6.11', isDirectory: () => true },
        { name: 'bin', isDirectory: () => false },
        { name: 'app-3.7.0', isDirectory: () => true },
      ]
    : []
  const probe = candidate => versions.get(candidate) ?? null
  const resolved = resolveGitExecutables('git', { env, platform: 'win32', exists, readdir, probe })
  assert.equal(resolved.primary, desktopNew, 'newest Git is preferred for ordinary repositories')
  assert.equal(resolved.longPath, desktopOld, 'Git 2.56.x is avoided for long-path junction repositories')
  assert.equal(
    resolveGitExecutable('git', { env, platform: 'win32', exists, readdir, probe }),
    desktopNew,
    'GitHub Desktop 3.7.0 Git 2.56.1 beats the old 2.15.1 MinGit',
  )
  versions.delete(desktopNew)
  assert.deepEqual(
    resolveGitExecutables('git', { env, platform: 'win32', exists, readdir, probe }),
    { primary: desktopOld, longPath: desktopOld },
  )
  assert.equal(
    resolveGitExecutable('git', { env, platform: 'win32', exists, readdir, probe }),
    desktopOld,
    'a missing new installation falls back to the next highest usable version',
  )
  let probes = 0
  assert.equal(
    resolveGitExecutable('git', {
      env: { ...env, DSH_GIT_EXECUTABLE: 'D:\\custom\\git.exe' },
      platform: 'win32',
      exists: () => { throw new Error('explicit configuration must win before probing') },
      readdir,
      probe: () => { probes += 1; return null },
    }),
    'D:\\custom\\git.exe',
  )
  assert.equal(probes, 0)
  assert.equal(
    resolveGitExecutable('C:\\explicit\\git.exe', { env, platform: 'win32', exists, readdir, probe }),
    'C:\\explicit\\git.exe',
  )
})

async function planAndDecision(source, targetRoot, { migrationId = 'migration-0001', returnSync = null, sessions = false } = {}) {
  const inventory = await scanWorkspaces([{
    id: 'ws-pack', title: 'Pack workspace', environmentId: 'env-pack', sessionCount: 0,
    directories: [{ path: source, role: 'primary' }],
  }], { largeDirBytes: 1024 ** 3 })
  const plan = await buildPlanFromInventory(inventory, {
    requestId: 'request-0001', migrationId, createdAt: '2026-12-27T00:00:00.000Z',
    senderDevice: { instanceId: 'sender-test', name: 'Sender', platform: 'win32', fingerprint: 'AAAA-BBBB' },
  })
  if (returnSync) plan.workspaces[0].returnSync = returnSync
  const workspaceId = plan.workspaces[0].workspaceId
  const selection = { [workspaceId]: { included: true, optional: [], sessions } }
  const decision = {
    approvedBy: 'local-user',
    originalPlanHash: hashJson(plan),
    approvedPlanHash: 'a'.repeat(64),
    selection,
    pathMappings: { [workspaceId]: targetRoot },
  }
  return { plan, decision }
}

async function snapshotFor(options) {
  const { source, dataDir, targetRoot, migrationId, returnSync } = options
  const { plan, decision } = await planAndDecision(source, targetRoot, { migrationId, returnSync })
  const snapshot = await createSnapshot({
    plan, decision, dataDir, now: () => Date.UTC(2026, 11, 27),
    ...(options.gitExecutable ? { gitExecutable: options.gitExecutable } : {}),
    ...(options.gitLongPathExecutable ? { gitLongPathExecutable: options.gitLongPathExecutable } : {}),
  })
  return { plan, decision, snapshot }
}

test('snapshot packs small files, keeps large files as blobs, and restore verifies before overwriting', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-packs-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'source')
  const dataDir = join(root, 'data')
  const targetRoot = join(root, 'target')

  await put(source, 'empty.txt', Buffer.alloc(0))
  await put(source, 'home.md', '# packed home\n')
  await put(source, 'small/a.txt', 'alpha\n')
  await put(source, 'small/z.txt', 'zeta\n')
  await put(source, '目录/笔记.txt', '中文小文件内容\n')
  await put(source, 'boundary-64k.bin', Buffer.alloc(SMALL_FILE_MAX_BYTES, 0x62))
  const large = Buffer.alloc(SMALL_FILE_MAX_BYTES + 1, 0x63)
  await put(source, 'large-65537.bin', large)

  const { snapshot } = await snapshotFor({ source, dataDir, targetRoot })
  const manifest = snapshot.manifest
  const ws = manifest.workspaces[0]
  const byPath = new Map(ws.regularFiles.map(file => [file.path, file]))
  const smallPaths = [...byPath.keys()].filter(path => byPath.get(path).size <= SMALL_FILE_MAX_BYTES).sort()
  assert.equal(smallPaths.length, 6)
  for (const path of smallPaths) {
    const file = byPath.get(path)
    assert.equal(file.packLength, file.size)
    assert.ok(Number.isInteger(file.packOffset) && file.packOffset >= 0)
    assert.equal(file.sha256, sha256(await readFile(join(source, ...path.split('/')))))
  }
  const largeRecord = byPath.get('large-65537.bin')
  assert.equal(largeRecord.packOffset, undefined)
  assert.equal(largeRecord.blobId, sha256(large))
  assert.equal(largeRecord.sha256, sha256(large))

  const packBlobs = manifest.blobs.filter(blob => blob.kinds.includes('file-pack'))
  assert.equal(packBlobs.length, 1)
  const decoded = decodePack(await readFile(join(snapshot.blobsDir, packBlobs[0].id)))
  assert.deepEqual(decoded.entries.map(entry => entry.path).sort(), smallPaths)
  assert.equal(manifest.blobs.some(blob => blob.id === sha256(large) && blob.kinds.includes('file')), true)
  assert.deepEqual(await verifyStagingBlobs(manifest, snapshot.blobsDir), { blobs: manifest.blobs.length })

  await put(targetRoot, 'home.md', 'old local home\n')
  await put(targetRoot, 'small/a.txt', 'old local alpha\n')
  await put(targetRoot, 'local-extra.md', 'keep me\n')
  const treeDir = join(root, 'materialized')
  await materializeTree({ manifest, blobsDir: snapshot.blobsDir, treeDir })
  const materialized = join(treeDir, 'ws-000')
  assert.equal(await readFile(join(materialized, 'small/z.txt'), 'utf8'), 'zeta\n')
  assert.deepEqual(await readFile(join(materialized, 'large-65537.bin')), large)

  const result = await applyToTargets({ manifest, treeDir, dataDir, jobId: 'migration-0001', now: () => Date.UTC(2026, 11, 27, 1) })
  assert.equal(result.status, 'done')
  assert.equal(result.applied.files, ws.regularFiles.length)
  assert.equal(result.overwrittenFiles, 2)
  for (const path of [...byPath.keys()]) {
    assert.deepEqual(await readFile(join(targetRoot, ...path.split('/'))), await readFile(join(source, ...path.split('/'))))
  }
  assert.equal(await readFile(join(targetRoot, 'local-extra.md'), 'utf8'), 'keep me\n')
  assert.equal(await readFile(join(result.backupDir, 'files', 'ws-000', 'home.md'), 'utf8'), 'old local home\n')
  assert.equal(await readFile(join(result.backupDir, 'files', 'ws-000', 'small', 'a.txt'), 'utf8'), 'old local alpha\n')
})

test('restore rejects a manifest/pack mismatch before touching the target', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-pack-tamper-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'source')
  const dataDir = join(root, 'data')
  const targetRoot = join(root, 'target')
  await put(source, 'a.txt', 'alpha\n')
  await put(source, 'b.txt', 'bravo\n')
  const { snapshot } = await snapshotFor({ source, dataDir, targetRoot })
  const manifest = structuredClone(snapshot.manifest)
  const target = manifest.workspaces[0].regularFiles[0]
  target.sha256 = sha256('not the packed bytes')
  await put(targetRoot, target.path, 'original target\n')
  await assert.rejects(
    materializeTree({ manifest, blobsDir: snapshot.blobsDir, treeDir: join(root, 'tree-manifest') }),
    error => error.code === 'pack_manifest_mismatch',
  )
  assert.equal(await readFile(join(targetRoot, target.path), 'utf8'), 'original target\n')

  const tamperedBlobs = join(root, 'tampered-blobs')
  await cp(snapshot.blobsDir, tamperedBlobs, { recursive: true })
  const packBlob = manifest.blobs.find(blob => blob.kinds.includes('file-pack'))
  const bytes = await readFile(join(tamperedBlobs, packBlob.id))
  bytes[bytes.length - 1] ^= 0xff
  await writeFile(join(tamperedBlobs, packBlob.id), bytes)
  await assert.rejects(
    materializeTree({ manifest: snapshot.manifest, blobsDir: tamperedBlobs, treeDir: join(root, 'tree-bytes') }),
    error => error.code === 'pack_file_hash_mismatch',
  )
  await assert.rejects(
    verifyStagingBlobs(snapshot.manifest, tamperedBlobs),
    error => error.code === 'blob_hash_mismatch',
  )
})

test('incremental return skips unchanged small and large files and packs only changed or added files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-pack-incremental-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'source')
  const dataDir = join(root, 'data')
  const targetRoot = join(root, 'target')
  const oldKeep = 'unchanged small\n'
  const oldChange = 'older small\n'
  const keepBig = Buffer.alloc(70000, 0x64)
  const newChange = 'newer small content\n'
  const newAdded = 'newly added\n'
  const removed = 'was deleted\n'
  await put(source, 'keep-small.txt', oldKeep)
  await put(source, 'change-small.txt', newChange)
  await put(source, 'added-small.txt', newAdded)
  await put(source, 'keep-big.bin', keepBig)
  const baselineFiles = [
    { path: 'keep-small.txt', size: Buffer.byteLength(oldKeep), sha256: sha256(oldKeep) },
    { path: 'change-small.txt', size: Buffer.byteLength(oldChange), sha256: sha256(oldChange) },
    { path: 'keep-big.bin', size: keepBig.length, sha256: sha256(keepBig) },
    { path: 'removed.txt', size: Buffer.byteLength(removed), sha256: sha256(removed) },
  ]
  const { snapshot } = await snapshotFor({
    source, dataDir, targetRoot,
    returnSync: { incremental: true, lineageId: 'lineage-1', baselineFiles },
  })
  const ws = snapshot.manifest.workspaces[0]
  assert.deepEqual(ws.regularFiles.map(file => file.path), ['added-small.txt', 'change-small.txt'])
  assert.ok(ws.regularFiles.every(file => Number.isInteger(file.packOffset)))
  const packBlobs = snapshot.manifest.blobs.filter(blob => blob.kinds.includes('file-pack'))
  assert.equal(packBlobs.length, 1)
  assert.equal(snapshot.manifest.blobs.length, 1, 'unchanged files and the unchanged large file are not uploaded')
  const decoded = decodePack(await readFile(join(snapshot.blobsDir, packBlobs[0].id)))
  assert.deepEqual(decoded.entries.map(entry => entry.path), ['added-small.txt', 'change-small.txt'])
  assert.deepEqual(ws.returnBaselineFiles.map(file => file.path), ['added-small.txt', 'change-small.txt', 'keep-big.bin', 'keep-small.txt'])
  const baseline = new Map(ws.returnBaselineFiles.map(file => [file.path, file]))
  assert.equal(baseline.get('keep-small.txt').sha256, sha256(oldKeep))
  assert.equal(baseline.get('keep-big.bin').sha256, sha256(keepBig))
  assert.equal(baseline.get('change-small.txt').sha256, sha256(newChange))
  assert.equal(baseline.get('added-small.txt').sha256, sha256(newAdded))
  assert.deepEqual(ws.returnChanges.deletedFiles, ['removed.txt'])
})

test('real Windows deep paths over 260 characters survive pack, staging, backup, overwrite and rollback', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-longpath-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'source')
  const dataDir = join(root, 'data')
  const targetRoot = join(root, 'target')
  const segments = Array.from({ length: 6 }, (_, index) => `目录段${index}-${'x'.repeat(36)}`)
  const relativeDir = ['deep', ...segments].join('/')
  const deepA = `${relativeDir}/中文-长路径小文件.txt`
  const deepB = `${relativeDir}/中文-第二文件.md`
  const deepSourceA = join(source, ...deepA.split('/'))
  assert.ok(deepSourceA.length > 300, `test path must be far beyond MAX_PATH, got ${deepSourceA.length}`)
  await put(source, deepA, '长路径小文件内容 v1\n')
  await put(source, deepB, '长路径第二个文件\n')
  await put(source, 'top.txt', 'top level\n')

  const { snapshot } = await snapshotFor({ source, dataDir, targetRoot })
  const ws = snapshot.manifest.workspaces[0]
  const record = ws.regularFiles.find(file => file.path === deepA)
  assert.ok(record, 'deep file is in the manifest under its canonical relative path')
  assert.ok(Number.isInteger(record.packOffset) && record.packLength === record.size)
  assert.equal(ws.regularFiles.some(file => file.path.includes('\\\\?\\') || /^[A-Za-z]:/.test(file.path)), false)
  assert.equal(JSON.stringify(snapshot.manifest).includes('\\\\?\\'), false)

  await put(targetRoot, deepA, '本机旧版内容\n')
  const treeDir = join(root, 'materialized')
  await materializeTree({ manifest: snapshot.manifest, blobsDir: snapshot.blobsDir, treeDir })
  assert.equal(await readFile(longPath(join(treeDir, 'ws-000', ...deepA.split('/'))), 'utf8'), '长路径小文件内容 v1\n')

  const result = await applyToTargets({ manifest: snapshot.manifest, treeDir, dataDir, jobId: 'longpath-0001', now: () => Date.UTC(2026, 11, 27, 3) })
  assert.equal(result.status, 'done')
  assert.equal(await readFile(longPath(join(targetRoot, ...deepA.split('/'))), 'utf8'), '长路径小文件内容 v1\n')
  assert.equal(await readFile(longPath(join(targetRoot, ...deepB.split('/'))), 'utf8'), '长路径第二个文件\n')
  assert.equal(await readFile(longPath(join(result.backupDir, 'files', 'ws-000', ...deepA.split('/'))), 'utf8'), '本机旧版内容\n')

  const rollbackTarget = join(root, 'target-rollback')
  await put(rollbackTarget, deepA, '回滚前旧内容\n')
  const rollbackManifest = structuredClone(snapshot.manifest)
  rollbackManifest.workspaces[0].targetRootPath = rollbackTarget
  const failing = await applyToTargets({
    manifest: rollbackManifest, treeDir, dataDir, jobId: 'longpath-0002', now: () => Date.UTC(2026, 11, 27, 4),
    hooks: {
      beforeApplyFile({ relativePath }) {
        if (relativePath === 'top.txt') {
          const error = new Error('injected long-path failure')
          error.code = 'INJECTED_LONG_PATH_FAILURE'
          throw error
        }
      },
    },
  })
  assert.equal(failing.status, 'failed')
  assert.equal(failing.rollback, 'succeeded')
  assert.equal(await readFile(longPath(join(rollbackTarget, ...deepA.split('/'))), 'utf8'), '回滚前旧内容\n')
  await assert.rejects(readFile(longPath(join(rollbackTarget, ...deepB.split('/')))))
  assert.equal(await readFile(longPath(join(failing.backupDir, 'files', 'ws-000', ...deepA.split('/'))), 'utf8'), '回滚前旧内容\n')
})

test('service manifest validation accepts packed files and rejects malformed or overlapping pack metadata', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-pack-validate-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'source')
  const dataDir = join(root, 'data')
  const targetRoot = join(root, 'target')
  await put(source, 'a.txt', 'alpha\n')
  await put(source, 'b.txt', 'bravo\n')
  const { plan, decision, snapshot } = await snapshotFor({ source, dataDir, targetRoot })
  const service = new MigrationService({
    registry: { list: () => [], environments: { get: () => undefined } },
    dataDir: join(root, 'service'),
  })
  const validate = manifest => service._validateTransferManifest(manifest, {
    request: { status: 'approved', decision, plan, planHash: decision.originalPlanHash },
    pairingId: 'pack-pairing', requestId: snapshot.manifest.requestId,
    jobId: snapshot.manifest.migrationId, manifestHash: hashJson(manifest),
  })
  const valid = structuredClone(snapshot.manifest)
  assert.ok(validate(valid).totalBytes > 0)
  assert.ok(valid.workspaces[0].regularFiles.every(file => Number.isInteger(file.packOffset)))

  const badOffset = structuredClone(valid)
  badOffset.workspaces[0].regularFiles[0].packOffset = -1
  assert.throws(() => validate(badOffset), error => error.code === 'invalid_transfer_manifest')

  const badLength = structuredClone(valid)
  badLength.workspaces[0].regularFiles[0].packLength += 1
  assert.throws(() => validate(badLength), error => error.code === 'invalid_transfer_manifest')

  const badHash = structuredClone(valid)
  badHash.workspaces[0].regularFiles[0].sha256 = 'not-a-hash'
  assert.throws(() => validate(badHash), error => error.code === 'invalid_transfer_manifest')

  const overlap = structuredClone(valid)
  const files = overlap.workspaces[0].regularFiles
  assert.equal(files[0].packLength, files[1].packLength, 'test fixtures are equal-sized files')
  files[1].packOffset = files[0].packOffset
  assert.throws(() => validate(overlap), error => error.code === 'invalid_transfer_manifest')
})

test('real long-path nested Git repository snapshots and restores through short junction aliases', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-longpath-git-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'source')
  const dataDir = join(root, 'data')
  const targetRoot = join(root, 'target')
  const segments = Array.from({ length: 6 }, (_, index) => `仓库段${index}-${'y'.repeat(34)}`)
  const repoRelative = ['deep', ...segments, 'repo'].join('/')
  const repoAbs = join(source, ...repoRelative.split('/'))
  assert.ok(repoAbs.length > 300, `Git repository path must exceed 300 characters, got ${repoAbs.length}`)
  await mkdir(longPath(repoAbs), { recursive: true })
  const trackedPath = join(repoAbs, 'tracked.txt')
  const untrackedRelative = 'notes/长路径未跟踪.txt'
  let headCommit
  await withShortGitCwd(repoAbs, async gitCwd => {
    await gitIn(gitCwd, 'init')
    await gitIn(gitCwd, 'symbolic-ref', 'HEAD', 'refs/heads/main')
    await gitIn(gitCwd, 'config', 'user.name', 'Long Path Test')
    await gitIn(gitCwd, 'config', 'user.email', 'lan-test@example.invalid')
    await gitIn(gitCwd, 'config', 'core.autocrlf', 'false')
    await writeFile(longPath(trackedPath), 'base\n')
    await gitIn(gitCwd, 'add', '.')
    await gitIn(gitCwd, '-c', 'commit.gpgsign=false', 'commit', '-m', 'initial')
    headCommit = await gitIn(gitCwd, 'rev-parse', 'HEAD')
    await gitIn(gitCwd, 'branch', 'feature')
    await gitIn(gitCwd, 'tag', 'v1')
    await writeFile(longPath(trackedPath), 'base\nmodified in worktree\n')
    await mkdir(longPath(join(repoAbs, 'notes')), { recursive: true })
    await writeFile(longPath(join(repoAbs, ...untrackedRelative.split('/'))), 'untracked long\n')
  })

  const gitInstallations = resolveGitExecutables('git')
  const { snapshot } = await snapshotFor({
    source, dataDir, targetRoot, migrationId: 'longpath-git-0001',
    gitExecutable: gitInstallations.primary, gitLongPathExecutable: gitInstallations.longPath,
  })
  const ws = snapshot.manifest.workspaces[0]
  assert.equal(ws.gitRepositories.length, 1)
  const repo = ws.gitRepositories[0]
  assert.equal(repo.repoPath, repoRelative)
  assert.equal(repo.headCommit, headCommit)
  assert.equal(repo.headBranch, 'main')
  assert.ok(repo.bundleBlobId)
  assert.ok(repo.patchBlobId)
  assert.deepEqual(repo.untrackedFiles.map(file => file.path), [untrackedRelative])
  assert.deepEqual(repo.refs.map(ref => ref.name).sort(), ['refs/heads/feature', 'refs/heads/main', 'refs/tags/v1'])

  const treeDir = join(root, 'materialized')
  await materializeTree({
    manifest: snapshot.manifest, blobsDir: snapshot.blobsDir, treeDir,
    gitExecutable: gitInstallations.primary, gitLongPathExecutable: gitInstallations.longPath,
  })
  const materializedRepo = join(treeDir, 'ws-000', ...repoRelative.split('/'))
  assert.ok(materializedRepo.length > 300, 'materialized repository must also be beyond MAX_PATH')
  assert.equal(await readFile(longPath(join(materializedRepo, 'tracked.txt')), 'utf8'), 'base\nmodified in worktree\n')
  assert.equal(await readFile(longPath(join(materializedRepo, ...untrackedRelative.split('/'))), 'utf8'), 'untracked long\n')
  await withShortGitCwd(materializedRepo, async gitCwd => {
    assert.equal(await gitIn(gitCwd, 'rev-parse', 'HEAD'), headCommit)
    assert.equal(await gitIn(gitCwd, 'symbolic-ref', '--short', 'HEAD'), 'main')
    assert.match(await gitIn(gitCwd, 'branch', '--list', 'feature'), /feature/)
    assert.match(await gitIn(gitCwd, 'tag'), /v1/)
  })

  const result = await applyToTargets({ manifest: snapshot.manifest, treeDir, dataDir, jobId: 'longpath-git-0001', now: () => Date.UTC(2026, 11, 27, 5) })
  assert.equal(result.status, 'done')
  assert.equal(result.applied.gitRepositories, 1)
  const appliedRepo = join(targetRoot, ...repoRelative.split('/'))
  assert.ok(appliedRepo.length > 300, 'applied repository must remain beyond MAX_PATH')
  assert.equal(await readFile(longPath(join(appliedRepo, 'tracked.txt')), 'utf8'), 'base\nmodified in worktree\n')
  assert.equal(await readFile(longPath(join(appliedRepo, ...untrackedRelative.split('/'))), 'utf8'), 'untracked long\n')
  await withShortGitCwd(appliedRepo, async gitCwd => {
    assert.equal(await gitIn(gitCwd, 'rev-parse', 'HEAD'), headCommit)
    assert.equal(await gitIn(gitCwd, 'symbolic-ref', '--short', 'HEAD'), 'main')
    assert.match(await gitIn(gitCwd, 'branch', '--list', 'feature'), /feature/)
    assert.match(await gitIn(gitCwd, 'tag'), /v1/)
  })
})
