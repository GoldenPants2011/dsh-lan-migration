import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, readdir, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildPlanFromInventory,
  classifyDirectoryName,
  classifyFileName,
  scanDirectory,
  scanWorkspaces,
} from '../lib/inventory.js'

async function write(root, relativePath, content) {
  const full = join(root, ...relativePath.split('/'))
  const slash = relativePath.lastIndexOf('/')
  const directory = slash > 0 ? join(root, ...relativePath.slice(0, slash).split('/')) : root
  await mkdir(directory, { recursive: true })
  await writeFile(full, content)
}

async function snapshotTree(root) {
  const result = []
  async function walk(dir, prefix) {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name
      const info = await stat(join(dir, entry.name), { bigint: true })
      result.push([relative, info.size.toString(), info.mtimeNs.toString()])
      if (entry.isDirectory()) await walk(join(dir, entry.name), relative)
    }
  }
  await walk(root, '')
  return result
}

test('classification covers sensitive, rebuildable, machine-local, and temporary entries', () => {
  for (const name of ['.private', '.ssh', '.cache', '.gradle', '.dsh-pilot', 'node_modules', 'build', '.git', 'tmp']) {
    assert.ok(classifyDirectoryName(name), name)
  }
  for (const name of ['.credentials.yaml', '.env.local', '.private.zip', 'passphrase.dpapi', 'keystore.properties', 'local.properties', 'id_ed25519', 'release.keystore', 'release.p12', 'notes.tmp', '~$document.docx', 'Thumbs.db']) {
    assert.ok(classifyFileName(name), name)
  }
  assert.equal(classifyFileName('README.md'), null)
  assert.equal(classifyFileName('main.kt'), null)
  assert.equal(classifyDirectoryName('src'), null)
})

test('dry-run inventories all registered directories as metadata only and honors default exclusions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-inventory-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const alpha = join(root, 'alpha')
  const beta = join(root, 'beta')
  const missing = join(root, 'missing')
  await mkdir(join(alpha, 'src'), { recursive: true })
  await write(alpha, 'src/main.kt', 'TOP_SECRET_CONTENT_MARKER-do-not-read')
  await write(alpha, 'README.md', 'hello')
  await write(alpha, '_work/render.bin', Buffer.alloc(30, 1))
  await write(alpha, 'assets/big.bin', Buffer.alloc(48, 2))
  await write(alpha, 'assets/small.txt', 'tiny')
  await write(alpha, '.git/config', '[core]\n')
  await write(alpha, '.git/objects/pack.bin', Buffer.alloc(99, 3))
  await write(alpha, '.private/keystore.txt', 'TOP_SECRET_CONTENT_MARKER-private')
  await write(alpha, '.ssh/id_rsa', 'TOP_SECRET_CONTENT_MARKER-key')
  await write(alpha, '.cache/cache.bin', Buffer.alloc(40, 4))
  await write(alpha, '.gradle/x', 'x')
  await write(alpha, '.dsh-pilot/state.json', '{}')
  await write(alpha, 'node_modules/pkg/index.js', 'x')
  await write(alpha, 'app/build/output.apk', Buffer.alloc(50, 5))
  await write(alpha, 'app/src/ok.java', 'ok')
  await write(alpha, '.credentials.yaml', 'token: TOP_SECRET_CONTENT_MARKER-token')
  await write(alpha, '.env.local', 'TOKEN=TOP_SECRET_CONTENT_MARKER-env')
  await write(alpha, 'keystore.properties', 'storeFile=C:\\secret')
  await write(alpha, 'local.properties', 'sdk.dir=E:\\android')
  await write(alpha, 'passphrase.dpapi', 'TOP_SECRET_CONTENT_MARKER-dpapi')
  await write(alpha, 'release.keystore', 'TOP_SECRET_CONTENT_MARKER-store')
  await write(alpha, '.private.zip', 'TOP_SECRET_CONTENT_MARKER-zip')
  await write(alpha, 'notes.tmp', 'temp')
  await write(alpha, '~$draft.docx', 'temp')
  await write(beta, 'plan.txt', 'beta')
  await mkdir(missing, { recursive: true })
  await rm(missing, { recursive: true, force: true })

  const beforeAlpha = await snapshotTree(alpha)
  const descriptors = [
    { id: 'ws-alpha', title: 'Alpha', environmentId: 'env-a', sessionCount: 2, directories: [{ path: alpha, role: 'primary' }] },
    { id: 'ws-beta', title: 'Beta', environmentId: 'env-b', sessionCount: 1, directories: [{ path: beta, role: 'primary' }] },
    { id: 'ws-missing', title: 'Missing', environmentId: 'env-m', sessionCount: 0, directories: [{ path: missing, role: 'primary' }] },
  ]

  const inventory = await scanWorkspaces(descriptors, { largeDirBytes: 40 })
  assert.equal(inventory.readOnly, true)
  assert.equal(inventory.totals.workspaces, 3)
  assert.equal(inventory.workspaces.length, 3)
  const alphaResult = inventory.workspaces[0]
  const betaResult = inventory.workspaces[1]
  const missingResult = inventory.workspaces[2]

  assert.equal(alphaResult.gitRepository, true)
  assert.equal(betaResult.gitRepository, false)
  assert.equal(missingResult.directories[0].exists, false)
  assert.equal(missingResult.totalBytes, 0)
  assert.ok(missingResult.warnings >= 1)

  const top = Object.fromEntries(alphaResult.directories[0].topLevel.map(entry => [entry.relativePath, entry]))
  assert.deepEqual(Object.keys(top).sort(), ['README.md', '_work', 'app', 'assets', 'src'])
  assert.equal(top['README.md'].sizeBytes, 5)
  assert.equal(top['_work'].optional, true)
  assert.equal(top['_work'].defaultSelected, false)
  assert.equal(top['_work'].optionalReason, 'large_named_folder')
  assert.equal(top['assets'].optional, true)
  assert.equal(top['assets'].optionalReason, 'large_directory')
  assert.equal(top['assets'].fileCount, 2)
  assert.equal(top['assets'].sizeBytes, 52)
  assert.equal(top['src'].optional, false)
  assert.equal(top['src'].sizeBytes, 'TOP_SECRET_CONTENT_MARKER-do-not-read'.length)
  // app/build is excluded, so only app/src/ok.java contributes.
  assert.equal(top.app.sizeBytes, 2)
  assert.equal(top.app.fileCount, 1)

  const excludedNames = new Set(alphaResult.directories[0].excludedTopLevel.map(entry => entry.relativePath))
  for (const name of ['.git', '.private', '.ssh', '.cache', '.gradle', '.dsh-pilot', 'node_modules', '.credentials.yaml', '.env.local', 'keystore.properties', 'local.properties', 'passphrase.dpapi', 'release.keystore', '.private.zip', 'notes.tmp', '~$draft.docx']) {
    assert.ok(excludedNames.has(name), `top-level exclusion ${name}`)
  }
  assert.equal(excludedNames.has('app/build'), false, 'nested exclusion is counted, not listed as top-level')
  assert.ok(alphaResult.excludedCounts.build_output >= 1)
  assert.ok(alphaResult.excludedCounts.private_material >= 3)
  assert.ok(alphaResult.excludedCounts.credentials >= 5)
  assert.ok(alphaResult.excludedCounts.cache >= 2)
  assert.ok(alphaResult.excludedCounts.dependencies >= 1)

  // Total bytes include opt-in directories, while the default plan excludes them.
  const optionalBytes = alphaResult.optionalEntries.reduce((sum, entry) => sum + entry.sizeBytes, 0)
  assert.equal(optionalBytes, top['_work'].sizeBytes + top.assets.sizeBytes)
  assert.equal(alphaResult.includedBytes, alphaResult.totalBytes - optionalBytes)
  assert.equal(alphaResult.includedFiles, alphaResult.totalFiles - top['_work'].fileCount - top.assets.fileCount)
  assert.equal(alphaResult.optionalEntries.length, 2)
  assert.equal(alphaResult.optionalEntries.some(entry => entry.relativePath === '_work'), true)

  const serialized = JSON.stringify(inventory)
  assert.equal(serialized.includes('TOP_SECRET_CONTENT_MARKER'), false, 'scanner output never includes file contents')
  assert.deepEqual(await snapshotTree(alpha), beforeAlpha, 'inventory must not modify the source tree')

  const plan = buildPlanFromInventory(inventory, {
    requestId: 'request-12345678',
    migrationId: 'migration-12345678',
    createdAt: '2026-12-27T00:00:00.000Z',
    senderDevice: { instanceId: 'sender', name: 'Sender', platform: 'win32', fingerprint: 'AAAA-BBBB' },
  })
  assert.equal(plan.readOnly, true)
  assert.equal(plan.baseSnapshotId, null)
  assert.deepEqual(plan.features, { transfer: false, profile: false, sessions: false, attachments: false, toolchainInstall: false })
  assert.equal(plan.workspaces.length, 3)
  assert.equal(plan.workspaces[0].included, true)
  assert.equal(plan.workspaces[0].optionalEntries.length, 2)
  assert.equal(plan.workspaces[0].includedBytes, alphaResult.includedBytes)
  assert.equal(plan.totals.proposedBytes, inventory.totals.proposedBytes)
  assert.equal(JSON.stringify(plan).includes('TOP_SECRET_CONTENT_MARKER'), false)
  assert.equal('scanId' in plan, false)
})

test('missing paths are reported but never created and scan limits truncate counts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-limit-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const target = join(root, 'does-not-exist')
  const scan = await scanDirectory(target)
  assert.equal(scan.exists, false)
  assert.equal(scan.errors[0].code, 'ENOENT')
  await assert.rejects(stat(target))

  const real = join(root, 'real')
  await write(real, 'a.txt', 'a')
  await write(real, 'b.txt', 'b')
  await write(real, 'c.txt', 'c')
  const truncated = await scanDirectory(real, { maxFiles: 1 })
  assert.equal(truncated.truncated, true)
  assert.ok(truncated.fileCount <= 1)
})

test('symlinks and junctions are excluded without following them', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-link-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const outside = join(root, 'outside')
  const workspace = join(root, 'workspace')
  await mkdir(outside, { recursive: true })
  await write(outside, 'outside-secret.txt', 'TOP_SECRET_CONTENT_MARKER-outside')
  await mkdir(workspace, { recursive: true })
  await write(workspace, 'inside.txt', 'in')
  let linked = true
  try {
    await symlink(outside, join(workspace, 'linked-dir'), 'junction')
  } catch {
    linked = false
  }
  if (!linked) {
    t.diagnostic('junction creation was not permitted; symlink behavior left to platform tests')
    return
  }
  const scan = await scanDirectory(workspace)
  assert.equal(scan.topLevel.some(entry => entry.relativePath === 'linked-dir'), false)
  assert.equal(scan.excludedTopLevel.some(entry => entry.relativePath === 'linked-dir' && entry.category === 'reparse_point'), true)
  assert.ok(scan.excludedCounts.reparse_point >= 1)
  assert.equal(JSON.stringify(scan).includes('TOP_SECRET_CONTENT_MARKER'), false)
})
