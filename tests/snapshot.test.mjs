import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir, stat, copyFile, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { scanWorkspaces, buildPlanFromInventory } from '../lib/inventory.js'
import { createSnapshot, fingerprintGitRepository, sanitizeRemoteUrl } from '../lib/snapshot.js'
import { verifyStagingBlobs, materializeTree, applyToTargets } from '../lib/restore.js'
import { hashJson } from '../lib/protocol.js'

const execFileAsync = promisify(execFile)
async function git(cwd, ...args) {
  const { stdout } = await execFileAsync('git', args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, windowsHide: true })
  return stdout.trim()
}
async function put(root, relative, content) {
  const full = join(root, ...relative.split('/'))
  const slash = relative.lastIndexOf('/')
  if (slash >= 0) await mkdir(join(root, ...relative.slice(0, slash).split('/')), { recursive: true })
  else await mkdir(root, { recursive: true })
  await writeFile(full, content)
}
async function digest(path) {
  const bytes = await readFile(path)
  return createHash('sha256').update(bytes).digest('hex')
}
function device() {
  return { instanceId: 'sender-test', name: 'Sender', platform: 'win32', fingerprint: 'AAAA-BBBB' }
}
async function planFor(source, workspaceId, largeDirBytes = 1024 ** 3) {
  const inventory = await scanWorkspaces([{
    id: workspaceId, title: 'Demo workspace', environmentId: 'env-demo', sessionCount: 2,
    directories: [{ path: source, role: 'primary' }],
  }], { largeDirBytes })
  return buildPlanFromInventory(inventory, {
    requestId: 'request-0001', migrationId: 'migration-0001', createdAt: '2026-12-27T00:00:00.000Z', senderDevice: device(),
  })
}

test('remote URLs drop embedded credentials before entering a manifest', () => {
  const sanitized = sanitizeRemoteUrl('https://user:super-secret@example.com/demo.git')
  assert.equal(sanitized.redacted, true)
  assert.equal(sanitized.url.includes('super-secret'), false)
  assert.equal(sanitized.url.includes('user@'), false)
  assert.equal(sanitized.url, 'https://example.com/demo.git')
  assert.deepEqual(sanitizeRemoteUrl('git@github.com:org/repo.git'), { url: 'git@github.com:org/repo.git', redacted: false })
})

test('snapshot captures regular files, optional _work, and Git bundle/patch/untracked; restore verifies, backs up and overlays', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-phase1-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'source')
  const dataDir = join(root, 'data')
  const targetRoot = join(root, 'target', 'restored')
  await mkdir(source, { recursive: true })
  await put(source, 'README.md', 'source readme\n')
  await put(source, 'src/app.js', 'export const answer = 42\n')
  await put(source, 'src/local-source-only.txt', 'source file\n')
  await put(source, '_work/render.bin', Buffer.from([0, 1, 2, 3, 255]))
  await mkdir(join(source, 'empty-me'), { recursive: true })
  await put(source, '.private/secret.txt', 'DO_NOT_COPY')
  await put(source, 'node_modules/pkg/index.js', 'DO_NOT_COPY')
  await put(source, 'cache.tmp', 'DO_NOT_COPY')

  const repo = join(source, 'project')
  await mkdir(repo, { recursive: true })
  await git(repo, 'init')
  await git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/main')
  await git(repo, 'config', 'user.name', 'LAN Migration Test')
  await git(repo, 'config', 'user.email', 'lan-test@example.invalid')
  await git(repo, 'config', 'core.autocrlf', 'false')
  await put(repo, 'tracked.txt', 'base\n')
  await put(repo, '.gitignore', 'build/\n.env.local\n')
  await put(repo, 'src/base.txt', 'committed\n')
  await git(repo, 'add', '.')
  await git(repo, '-c', 'commit.gpgsign=false', 'commit', '-m', 'initial')
  const head = await git(repo, 'rev-parse', 'HEAD')
  await git(repo, 'branch', 'feature')
  await git(repo, 'tag', 'v1')
  await git(repo, 'remote', 'add', 'origin', 'https://user:super-secret@example.com/demo.git')
  await put(repo, 'tracked.txt', 'base\nmodified in worktree\n')
  await put(repo, 'staged.txt', 'staged new file\n')
  await git(repo, 'add', 'staged.txt')
  await put(repo, 'notes/untracked.txt', 'untracked payload\n')
  await put(repo, 'build/output.bin', 'IGNORED BUILD OUTPUT')
  await put(repo, 'build/empty.lock', Buffer.alloc(0))
  await put(repo, '.env.local', 'SECRET_FROM_UNTRACKED=do-not-copy')

  const plan = await planFor(source, 'ws-demo')
  const workspace = plan.workspaces[0]
  const optionalKeys = workspace.optionalEntries.map(entry => entry.key)
  assert.deepEqual(optionalKeys, ['0:_work'])
  const selection = { [workspace.workspaceId]: { included: true, optional: optionalKeys } }
  const decision = {
    approvedBy: 'local-user',
    originalPlanHash: hashJson(plan),
    approvedPlanHash: 'a'.repeat(64),
    selection,
    pathMappings: { [workspace.workspaceId]: targetRoot },
  }

  const progress = []
  const snapshot = await createSnapshot({ plan, decision, dataDir, now: () => Date.UTC(2026, 11, 27), onProgress: event => progress.push(event.phase) })
  assert.equal(snapshot.manifest.schemaVersion, 2)
  assert.equal(snapshot.manifest.migrationId, 'migration-0001')
  assert.equal(snapshot.manifest.planHash, decision.originalPlanHash)
  assert.equal(snapshot.manifestHash, hashJson(snapshot.manifest))
  assert.ok(progress.includes('snapshot_ready'))
  const manifest = snapshot.manifest
  assert.equal(manifest.workspaces.length, 1)
  const ws = manifest.workspaces[0]
  assert.equal(ws.targetRootPath, targetRoot)
  const regularPaths = ws.regularFiles.map(file => file.path)
  assert.deepEqual(regularPaths, ['README.md', '_work/render.bin', 'src/app.js', 'src/local-source-only.txt'])
  assert.equal(regularPaths.some(path => path.includes('.private') || path.includes('node_modules') || path.endsWith('.tmp')), false)
  assert.equal(ws.directories.includes('empty-me'), true)
  assert.equal(ws.directories.includes('src'), true)
  assert.equal(ws.gitRepositories.length, 1)
  const gitRepo = ws.gitRepositories[0]
  assert.equal(gitRepo.repoPath, 'project')
  assert.equal(gitRepo.headCommit, head)
  assert.equal(gitRepo.headBranch, 'main')
  assert.equal(gitRepo.detached, false)
  assert.ok(gitRepo.bundleBlobId)
  assert.ok(gitRepo.patchBlobId)
  assert.deepEqual(gitRepo.untrackedFiles.map(file => file.path), ['notes/untracked.txt'])
  assert.deepEqual(gitRepo.ignoredFiles.map(file => file.path), ['build/empty.lock', 'build/output.bin'])
  assert.equal(gitRepo.redactedRemoteCount, 1)
  assert.equal(gitRepo.remotes[0].name, 'origin')
  assert.equal(gitRepo.remotes[0].url, 'https://example.com/demo.git')
  assert.equal(JSON.stringify(manifest).includes('super-secret'), false)
  assert.equal(JSON.stringify(manifest).includes('DO_NOT_COPY'), false)
  assert.equal(JSON.stringify(manifest).includes('SECRET_FROM_UNTRACKED'), false)
  assert.equal(manifest.totals.gitRepositories, 1)
  assert.equal(manifest.totals.regularFiles, 4)
  assert.equal(manifest.totals.untrackedFiles, 1)
  assert.equal(manifest.totals.ignoredFiles, 2)
  for (const blob of manifest.blobs) {
    const info = await stat(join(snapshot.blobsDir, blob.id))
    assert.equal(info.size, blob.size)
    assert.equal(await digest(join(snapshot.blobsDir, blob.id)), blob.sha256)
  }

  // Verification rejects corrupted bytes and never exposes them to apply.
  assert.deepEqual(await verifyStagingBlobs(manifest, snapshot.blobsDir), { blobs: manifest.blobs.length })
  const corruptDir = join(root, 'corrupt-blobs')
  await mkdir(corruptDir, { recursive: true })
  const corruptId = '0'.repeat(64)
  await writeFile(join(corruptDir, corruptId), 'x')
  await assert.rejects(
    verifyStagingBlobs({ schemaVersion: 1, blobs: [{ id: corruptId, size: 1, sha256: corruptId }] }, corruptDir),
    error => error.code === 'blob_hash_mismatch',
  )

  // Target has one older file to overwrite and one local-only file that must survive.
  await put(targetRoot, 'README.md', 'old local readme\n')
  await put(targetRoot, 'src/local-target-only.txt', 'keep local extra\n')
  // Windows rejects rename over a read-only destination (EPERM). Git object
  // files copied into a workspace are commonly read-only, so replacing such a
  // target file must still work.
  await chmod(join(targetRoot, 'README.md'), 0o444)

  const treeDir = join(root, 'materialized')
  await materializeTree({ manifest, blobsDir: snapshot.blobsDir, treeDir })
  const result = await applyToTargets({
    manifest, treeDir, dataDir, jobId: 'migration-0001', now: () => Date.UTC(2026, 11, 27, 1),
  })
  assert.equal(result.status, 'done')
  assert.equal(result.applied.workspaces, 1)
  assert.equal(result.applied.files, 4)
  assert.equal(result.applied.gitRepositories, 1)
  assert.equal(result.overwrittenFiles, 1)
  assert.equal(await readFile(join(targetRoot, 'README.md'), 'utf8'), 'source readme\n')
  assert.equal(await readFile(join(targetRoot, 'src/app.js'), 'utf8'), 'export const answer = 42\n')
  assert.deepEqual([...await readFile(join(targetRoot, '_work/render.bin'))], [0, 1, 2, 3, 255])
  assert.equal(await readFile(join(targetRoot, 'src/local-target-only.txt'), 'utf8'), 'keep local extra\n')
  assert.equal((await stat(join(targetRoot, 'empty-me'))).isDirectory(), true)
  await assert.rejects(stat(join(targetRoot, '.private')))
  await assert.rejects(stat(join(targetRoot, 'node_modules')))
  assert.equal(await readFile(join(result.backupDir, 'files', 'ws-000', 'README.md'), 'utf8'), 'old local readme\n')
  const backupManifest = JSON.parse(await readFile(join(result.backupDir, 'backup-manifest.json'), 'utf8'))
  assert.equal(backupManifest.overwrittenFiles.length, 1)

  const restoredRepo = join(targetRoot, 'project')
  assert.equal(await git(restoredRepo, 'rev-parse', 'HEAD'), head)
  assert.equal(await git(restoredRepo, 'symbolic-ref', '--short', 'HEAD'), 'main')
  assert.match(await git(restoredRepo, 'branch', '--list', 'feature'), /feature/)
  assert.match(await git(restoredRepo, 'tag'), /v1/)
  assert.equal(await git(restoredRepo, 'remote', 'get-url', 'origin'), 'https://example.com/demo.git')
  assert.equal(await readFile(join(restoredRepo, 'tracked.txt'), 'utf8'), 'base\nmodified in worktree\n')
  assert.equal(await readFile(join(restoredRepo, 'staged.txt'), 'utf8'), 'staged new file\n')
  assert.equal(await readFile(join(restoredRepo, 'notes/untracked.txt'), 'utf8'), 'untracked payload\n')
  assert.equal(await readFile(join(restoredRepo, 'src/base.txt'), 'utf8'), 'committed\n')
  assert.equal(await readFile(join(restoredRepo, 'build/output.bin'), 'utf8'), 'IGNORED BUILD OUTPUT')
  assert.equal((await stat(join(restoredRepo, 'build/empty.lock'))).size, 0)
  await assert.rejects(stat(join(restoredRepo, '.env.local')))
  const restoredResult = JSON.parse(await readFile(join(dataDir, 'transfers', 'migration-0001', 'restore-result.json'), 'utf8'))
  assert.equal(restoredResult.status, 'done')

  // Apply-stage failure rolls back overwritten files and removes newly created files/directories.
  const rollbackTarget = join(root, 'target', 'rollback')
  await put(rollbackTarget, 'README.md', 'original before failure\n')
  await put(rollbackTarget, 'src/local-target-only.txt', 'keep local before failure\n')
  const rollbackManifest = structuredClone(manifest)
  rollbackManifest.workspaces[0].targetRootPath = rollbackTarget
  rollbackManifest.workspaces[0].regularFiles.find(file => file.path === 'README.md').mode = 0o444
  const failing = await applyToTargets({
    manifest: rollbackManifest, treeDir, dataDir, jobId: 'rollback-0001', now: () => Date.UTC(2026, 11, 27, 2),
    hooks: {
      beforeApplyFile({ relativePath }) {
        if (relativePath === 'src/app.js') {
          const error = new Error('injected disk failure')
          error.code = 'INJECTED_FAILURE'
          throw error
        }
      },
    },
  })
  assert.equal(failing.status, 'failed')
  assert.equal(failing.code, 'INJECTED_FAILURE')
  assert.equal(failing.rollback, 'succeeded')
  assert.equal(await readFile(join(rollbackTarget, 'README.md'), 'utf8'), 'original before failure\n')
  assert.equal(await readFile(join(rollbackTarget, 'src/local-target-only.txt'), 'utf8'), 'keep local before failure\n')
  await assert.rejects(stat(join(rollbackTarget, '_work/render.bin')))
  await assert.rejects(stat(join(rollbackTarget, '_work')))
  await assert.rejects(stat(join(rollbackTarget, 'project')))
  assert.equal(await readFile(join(failing.backupDir, 'files', 'ws-000', 'README.md'), 'utf8'), 'original before failure\n')
})

test('snapshot refuses Git repositories tracking sensitive paths and workspace-root Git repos', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-gitguard-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dataDir = join(root, 'data')

  const sensitiveWorkspace = join(root, 'sensitive-workspace')
  const badRepo = join(sensitiveWorkspace, 'bad-repo')
  await mkdir(badRepo, { recursive: true })
  await git(badRepo, 'init')
  await git(badRepo, 'symbolic-ref', 'HEAD', 'refs/heads/main')
  await git(badRepo, 'config', 'user.name', 'LAN Migration Test')
  await git(badRepo, 'config', 'user.email', 'lan-test@example.invalid')
  await git(badRepo, 'config', 'core.autocrlf', 'false')
  await put(badRepo, '.credentials.yaml', 'token: TOP_SECRET')
  await git(badRepo, 'add', '.')
  await git(badRepo, '-c', 'commit.gpgsign=false', 'commit', '-m', 'track secret')
  const sensitivePlan = await planFor(sensitiveWorkspace, 'ws-sensitive')
  const sensitiveDecision = {
    originalPlanHash: hashJson(sensitivePlan),
    approvedPlanHash: 'b'.repeat(64),
    selection: { 'ws-sensitive': { included: true, optional: [] } },
    pathMappings: { 'ws-sensitive': join(root, 'unused-target') },
  }
  await assert.rejects(
    createSnapshot({ plan: sensitivePlan, decision: sensitiveDecision, dataDir }),
    error => error.code === 'git_tracked_sensitive',
  )

  // A secret committed once and later removed from the index is still carried
  // by the --all bundle; the history scan must reject it before bundling.
  const historyWorkspace = join(root, 'history-sensitive-workspace')
  const historyRepo = join(historyWorkspace, 'repo')
  await mkdir(historyRepo, { recursive: true })
  await git(historyRepo, 'init')
  await git(historyRepo, 'symbolic-ref', 'HEAD', 'refs/heads/main')
  await git(historyRepo, 'config', 'user.name', 'LAN Migration Test')
  await git(historyRepo, 'config', 'user.email', 'lan-test@example.invalid')
  await git(historyRepo, 'config', 'core.autocrlf', 'false')
  await put(historyRepo, '.credentials.yaml', 'token: TOP_SECRET')
  await put(historyRepo, 'README.md', 'history guard\n')
  await git(historyRepo, 'add', '.')
  await git(historyRepo, '-c', 'commit.gpgsign=false', 'commit', '-m', 'track secret')
  await git(historyRepo, 'rm', '.credentials.yaml')
  await git(historyRepo, '-c', 'commit.gpgsign=false', 'commit', '-m', 'remove secret from index')
  const historyPlan = await planFor(historyWorkspace, 'ws-history')
  const historyDecision = {
    originalPlanHash: hashJson(historyPlan),
    approvedPlanHash: 'd'.repeat(64),
    selection: { 'ws-history': { included: true, optional: [] } },
    pathMappings: { 'ws-history': join(root, 'unused-target-history') },
  }
  await assert.rejects(
    createSnapshot({ plan: historyPlan, decision: historyDecision, dataDir }),
    error => error.code === 'git_history_sensitive',
  )

  const rootRepoWorkspace = join(root, 'root-repo-workspace')
  await mkdir(rootRepoWorkspace, { recursive: true })
  await git(rootRepoWorkspace, 'init')
  await git(rootRepoWorkspace, 'symbolic-ref', 'HEAD', 'refs/heads/main')
  await git(rootRepoWorkspace, 'config', 'user.name', 'LAN Migration Test')
  await git(rootRepoWorkspace, 'config', 'user.email', 'lan-test@example.invalid')
  await git(rootRepoWorkspace, 'config', 'core.autocrlf', 'false')
  await put(rootRepoWorkspace, 'README.md', 'root repo\n')
  await git(rootRepoWorkspace, 'add', '.')
  await git(rootRepoWorkspace, '-c', 'commit.gpgsign=false', 'commit', '-m', 'root')
  const rootPlan = await planFor(rootRepoWorkspace, 'ws-root')
  const rootDecision = {
    originalPlanHash: hashJson(rootPlan),
    approvedPlanHash: 'c'.repeat(64),
    selection: { 'ws-root': { included: true, optional: [] } },
    pathMappings: { 'ws-root': join(root, 'unused-target-2') },
  }
  await assert.rejects(
    createSnapshot({ plan: rootPlan, decision: rootDecision, dataDir }),
    error => error.code === 'git_root_unsupported',
  )

  // A changed approval hash is rejected before touching the snapshot store.
  assert.notEqual(sensitiveDecision.originalPlanHash, '0'.repeat(64))
  await assert.rejects(
    createSnapshot({ plan: sensitivePlan, decision: { ...sensitiveDecision, originalPlanHash: '0'.repeat(64) }, dataDir }),
    error => error.code === 'approval_mismatch',
  )
})

test('Git fingerprint covers transferred ignored files but not protected ignored secrets', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-fingerprint-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const repo = join(root, 'repo')
  await mkdir(repo, { recursive: true })
  await git(repo, 'init')
  await git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/main')
  await git(repo, 'config', 'user.name', 'LAN Migration Test')
  await git(repo, 'config', 'user.email', 'lan-test@example.invalid')
  await git(repo, 'config', 'core.autocrlf', 'false')
  await put(repo, '.gitignore', 'build/\n.env.local\nnode_modules/\n')
  await put(repo, 'tracked.txt', 'tracked\n')
  await git(repo, 'add', '.gitignore', 'tracked.txt')
  await git(repo, '-c', 'commit.gpgsign=false', 'commit', '-m', 'initial')
  await put(repo, 'build/output.bin', 'generated v1\n')
  await put(repo, 'node_modules/pkg/index.js', 'dependency v1\n')
  await put(repo, '.env.local', 'SECRET=v1\n')

  const options = { gitExecutable: 'git', gitLongPathExecutable: 'git' }
  const initial = await fingerprintGitRepository(repo, options)
  assert.equal(initial.files, 4, 'tracked files plus ignored build and dependency files are fingerprinted')
  const legacy = await fingerprintGitRepository(repo, { ...options, legacy: true })
  assert.equal(legacy.files, 2, 'the legacy upgrade-compatible fingerprint keeps its old file set')

  await put(repo, 'build/output.bin', 'generated v2\n')
  const changedBuild = await fingerprintGitRepository(repo, options)
  assert.notEqual(changedBuild.digest, initial.digest, 'a changed ignored build file must be detected')
  const legacyAfterBuild = await fingerprintGitRepository(repo, { ...options, legacy: true })
  assert.equal(legacyAfterBuild.digest, legacy.digest, 'an old baseline keeps the old fingerprint semantics during upgrade')

  await put(repo, '.env.local', 'SECRET=v2\n')
  const changedSecret = await fingerprintGitRepository(repo, options)
  assert.equal(changedSecret.digest, changedBuild.digest, 'a protected ignored secret is not part of the transfer fingerprint')

  await put(repo, 'node_modules/pkg/index.js', 'dependency v2\n')
  const changedDependency = await fingerprintGitRepository(repo, options)
  assert.notEqual(changedDependency.digest, changedBuild.digest, 'a transferred ignored dependency file must be detected')
})

test('staging verification creates missing zero-byte blobs but still rejects missing data blobs', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-empty-blob-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const blobsDir = join(root, 'blobs')
  await mkdir(blobsDir, { recursive: true })
  const emptyId = createHash('sha256').update('').digest('hex')
  assert.deepEqual(
    await verifyStagingBlobs({ schemaVersion: 1, blobs: [{ id: emptyId, size: 0, sha256: emptyId }] }, blobsDir),
    { blobs: 1 },
  )
  assert.equal((await stat(join(blobsDir, emptyId))).size, 0)
  const missingId = '1'.repeat(64)
  await assert.rejects(
    verifyStagingBlobs({ schemaVersion: 1, blobs: [{ id: missingId, size: 1, sha256: missingId }] }, blobsDir),
    error => error.code === 'blob_missing',
  )
})
