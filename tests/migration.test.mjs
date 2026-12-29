import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MigrationService } from '../lib/service.js'
import { QuiesceController } from '../lib/quiesce.js'
import { postJson } from '../lib/transport.js'
import { normalizePairingCode, sealBytes, sealJson, sha256Hex } from '../lib/protocol.js'

const execFileAsync = promisify(execFile)
async function git(cwd, ...args) {
  const { stdout } = await execFileAsync('git', args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, windowsHide: true })
  return stdout.trim()
}
async function put(root, relative, content) {
  const full = join(root, ...relative.split('/'))
  const slash = relative.lastIndexOf('/')
  const directory = slash > 0 ? join(root, ...relative.slice(0, slash).split('/')) : root
  await mkdir(directory, { recursive: true })
  await writeFile(full, content)
}
function fakeRegistry(workspaces) {
  const envs = new Map(workspaces.map(workspace => [workspace.defaultEnvironmentId, {
    id: workspace.defaultEnvironmentId, resources: [{ kind: 'dir', path: workspace.path }],
  }]))
  return {
    list: () => workspaces.map(workspace => ({
      id: workspace.id, title: workspace.title, defaultEnvironmentId: workspace.defaultEnvironmentId,
      sessionIds: Array.from({ length: workspace.sessionCount ?? 0 }, (_, index) => `s${index}`),
    })),
    environments: { get: id => envs.get(id) },
  }
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
async function waitFor(read, done, label, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    last = read()
    if (done(last)) return last
    await delay(40)
  }
  throw new Error(`timed out waiting for ${label}: ${JSON.stringify(last?.status ?? last)}`)
}

test('Phase 1 end-to-end: user-approved mapped migration resumes after upload failure and rejects overwriting an existing Git repo', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-phase1e2e-'))
  const source = join(root, 'source')
  const targetRoot = join(root, 'restored')
  const senderData = join(root, 'sender-data')
  const targetData = join(root, 'target-data')
  const customSnapshotsRoot = join(root, 'custom-snapshots')
  const customTransfersRoot = join(root, 'custom-transfers')
  let sender
  let target
  t.after(async () => {
    if (sender) await sender.close()
    if (target) await target.close()
    await rm(root, { recursive: true, force: true })
  })

  const bigContent = '0123456789abcdef'.repeat(80) + '\n'
  await put(source, 'README.md', 'phase one source\n')
  await put(source, 'big.txt', bigContent)
  await put(source, '.private/secret.txt', 'MUST_NOT_TRANSFER')
  const repo = join(source, 'project')
  await mkdir(repo, { recursive: true })
  await git(repo, 'init')
  await git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/main')
  await git(repo, 'config', 'user.name', 'Phase One Test')
  await git(repo, 'config', 'user.email', 'phase1@example.invalid')
  await git(repo, 'config', 'core.autocrlf', 'false')
  await put(repo, 'app.txt', 'committed\n')
  await git(repo, 'add', '.')
  await git(repo, '-c', 'commit.gpgsign=false', 'commit', '-m', 'base')
  await put(repo, 'app.txt', 'committed\nworktree edit\n')
  await put(repo, 'untracked/new.txt', 'fresh worktree file\n')
  await put(targetRoot, 'README.md', 'target old content\n')
  await put(targetRoot, 'local-only.txt', 'keep target local\n')

  let chunkAttempts = 0
  let injected = false
  async function postJsonWithInjectedFailure(options) {
    if (options.path === '/v1/transfers/chunk') {
      chunkAttempts++
      if (!injected && chunkAttempts === 2) {
        injected = true
        const error = new Error('injected upload disconnect')
        error.code = 'ETIMEDOUT'
        throw error
      }
    }
    return postJson(options)
  }

  target = new MigrationService({
    registry: fakeRegistry([]),
    hostname: () => 'Phase1-Target',
    platform: () => 'win32',
    discoveryPort: 0,
    dataDir: targetData,
    transfersRoot: customTransfersRoot,
    chunkBytes: 256,
  })
  const quiesce = new QuiesceController({
    agents: { list: () => [] },
    sessions: { list: () => [], flush: async () => {} },
    sessionPersistence: null,
  })
  const realAcquire = quiesce.acquire.bind(quiesce)
  let failFreezeOnce = true
  quiesce.acquire = async options => {
    if (failFreezeOnce) {
      failFreezeOnce = false
      const error = new Error('injected pre-snapshot freeze timeout')
      error.name = 'MigrationError'
      error.code = 'quiesce_timeout'
      throw error
    }
    return realAcquire(options)
  }
  sender = new MigrationService({
    registry: fakeRegistry([{ id: 'ws-phase1', title: 'Phase 1 workspace', defaultEnvironmentId: 'env-p1', path: source, sessionCount: 1 }]),
    hostname: () => 'Phase1-Source',
    platform: () => 'win32',
    discoveryPort: 0,
    dataDir: senderData,
    snapshotsRoot: customSnapshotsRoot,
    chunkBytes: 256,
    quiesce,
    postJson: postJsonWithInjectedFailure,
  })

  const targetStarted = await target.startListening({ host: '127.0.0.1', port: 0, discoveryPort: 0 })
  const targetPort = targetStarted.listener.port
  const code = targetStarted.listener.pairingCode
  assert.ok(normalizePairingCode(code))
  const pairedState = await sender.pairWithTarget({ address: '127.0.0.1', port: targetPort, code })
  const pairingId = pairedState.outgoingPairings[0].pairingId
  const targetPair = target.getUiState().incomingPairings[0]
  target.approvePairing(targetPair.pairingId)
  await sender.refresh()
  assert.equal(sender.getUiState().outgoingPairings[0].status, 'approved')

  const afterSend = await sender.sendRequest(pairingId)
  const outgoingPlan = afterSend.outgoingRequests[0]
  const requestId = outgoingPlan.requestId
  const incoming = target.getUiState().incomingRequests[0]
  assert.equal(incoming.plan.readOnly, true)
  const wsPlan = incoming.plan.workspaces[0]
  // Approval without explicit target paths is rejected.
  assert.throws(
    () => target.approveIncoming(requestId, { [wsPlan.workspaceId]: { included: true, optional: [] } }),
    error => error.code === 'invalid_target_path',
  )
  target.approveIncoming(requestId, { [wsPlan.workspaceId]: { included: true, optional: [] } }, { [wsPlan.workspaceId]: targetRoot })
  await sender.refresh()
  assert.equal(sender.getUiState().outgoingRequests.find(item => item.requestId === requestId).status, 'approved')

  // Agent tool cannot start/retry/cancel; those are local UI operations only.
  await assert.rejects(sender.readOnlyForAgent('startMigration'), error => error.code === 'invalid_action')
  await assert.rejects(sender.readOnlyForAgent('cancelMigration'), error => error.code === 'invalid_action')

  const jobId = outgoingPlan.plan.migrationId
  sender.startMigration(requestId)
  const freezeFailed = await waitFor(
    () => sender.getUiState().transfers.find(job => job.jobId === jobId),
    job => job.status === 'failed',
    'injected pre-snapshot freeze timeout',
  )
  assert.equal(freezeFailed.error.code, 'quiesce_timeout')
  assert.equal(freezeFailed.resumable, true)
  assert.equal(freezeFailed.manifest ?? null, null)
  assert.equal(target.getUiState().transfers.some(job => job.jobId === jobId), false)
  sender.retryMigration(jobId)
  assert.ok(['queued', 'freezing', 'snapshotting', 'uploading', 'verifying'].includes(sender.getUiState().transfers.find(job => job.jobId === jobId).status))
  const failed = await waitFor(
    () => sender.getUiState().transfers.find(job => job.jobId === jobId),
    job => job.status === 'failed' || job.status === 'done',
    'injected upload failure',
  )
  assert.equal(failed.status, 'failed')
  assert.equal(failed.error.code, 'target_unreachable')
  assert.equal(failed.resumable, true)
  assert.ok(failed.progress.bytesDone > 0)
  const targetJobFailed = await waitFor(
    () => target.getUiState().transfers.find(job => job.jobId === jobId),
    job => Boolean(job) && job.status === 'receiving',
    'target receiving state',
  )
  assert.equal(targetJobFailed.progress.bytesDone > 0, true)
  assert.equal(quiesce.getState().active, false)
  assert.equal(failed.snapshotDir, join(customSnapshotsRoot, jobId), 'sender job uses and advertises the configured snapshot root')
  assert.equal(targetJobFailed.receiveDir, join(customTransfersRoot, jobId), 'receiver job uses and advertises the configured receive root')
  assert.equal(sender.getUiState().paths.snapshotsDir, customSnapshotsRoot)
  assert.equal(target.getUiState().paths.transfersDir, customTransfersRoot)

  // A correctly addressed but hash-invalid chunk is rejected and leaves staging progress untouched.
  const pair = sender.pairings.get(pairingId)
  const firstBlob = target.transfers.get(jobId).manifest.blobs[0]
  const progressBeforeBadChunk = structuredClone(target.transfers.get(jobId).progressMap)
  const badChunkAad = `dsh-lan-migration/v1/transfer-chunk|${pairingId}|${jobId}|${firstBlob.id}|0`
  const badSealed = sealJson(pair.keys.c2s, {
    protocol: 1,
    data: Buffer.from('evil bytes').toString('base64'),
    sha256: '0'.repeat(64),
  }, badChunkAad)
  const badChunk = await postJson({
    address: '127.0.0.1', port: targetPort, path: '/v1/transfers/chunk', timeoutMs: 4000,
    headers: {
      'x-dsh-pairing-id': pairingId,
      'x-dsh-migration-id': jobId,
      'x-dsh-blob-id': firstBlob.id,
      'x-dsh-offset': '0',
    },
    body: { protocol: 1, sealed: badSealed },
  })
  assert.equal(badChunk.status, 400)
  assert.equal(badChunk.body.error.code, 'invalid_transfer_chunk')
  assert.deepEqual(target.transfers.get(jobId).progressMap, progressBeforeBadChunk)

  // The binary chunk path authenticates AAD and still checks the declared SHA-256.
  const binaryPlain = Buffer.from('evil bytes')
  const wrongSha = sha256Hex(Buffer.from('other bytes'))
  const binaryAad = `dsh-lan-migration/v1/transfer-chunk|${pairingId}|${jobId}|${firstBlob.id}|0|${wrongSha}`
  const badBinary = sealBytes(pair.keys.c2s, binaryPlain, binaryAad)
  const badBinaryResponse = await postJson({
    address: '127.0.0.1', port: targetPort, path: '/v1/transfers/chunk', timeoutMs: 4000,
    headers: {
      'x-dsh-pairing-id': pairingId, 'x-dsh-migration-id': jobId, 'x-dsh-blob-id': firstBlob.id,
      'x-dsh-offset': '0', 'x-dsh-protocol': '1', 'x-dsh-chunk-sha256': wrongSha,
    },
    body: badBinary,
  })
  assert.equal(badBinaryResponse.status, 400)
  assert.equal(badBinaryResponse.body.error.code, 'invalid_transfer_chunk')
  assert.deepEqual(target.transfers.get(jobId).progressMap, progressBeforeBadChunk)

  // Retry resumes from the target's received offsets rather than restarting every chunk.
  const targetManifest = target.transfers.get(jobId).manifest
  const totalChunks = targetManifest.blobs.reduce((sum, blob) => sum + Math.ceil(blob.size / 256), 0)
  const beforeRetry = chunkAttempts
  sender.retryMigration(jobId)
  const completed = await waitFor(
    () => sender.getUiState().transfers.find(job => job.jobId === jobId),
    job => job.status === 'done' || job.status === 'failed',
    'resumed migration completion',
    90_000,
  )
  assert.equal(completed.status, 'done', JSON.stringify(completed.error))
  assert.equal(completed.result.status, 'done')
  assert.equal(completed.result.applied.gitRepositories, 1)
  assert.equal(completed.result.applied.files, 2)
  assert.equal(chunkAttempts - beforeRetry, totalChunks - 1, 'retry skipped the chunk already persisted by the target')
  assert.equal(quiesce.getState().active, false)
  assert.equal(await readFile(join(targetRoot, 'README.md'), 'utf8'), 'phase one source\n')
  assert.equal(await readFile(join(targetRoot, 'big.txt'), 'utf8'), bigContent)
  assert.equal(await readFile(join(targetRoot, 'local-only.txt'), 'utf8'), 'keep target local\n')
  assert.equal(await readFile(join(targetRoot, 'project/app.txt'), 'utf8'), 'committed\nworktree edit\n')
  assert.equal(await readFile(join(targetRoot, 'project/untracked/new.txt'), 'utf8'), 'fresh worktree file\n')
  await assert.rejects(stat(join(targetRoot, '.private')))
  assert.equal(await readFile(join(completed.result.backupDir, 'files', 'ws-000', 'README.md'), 'utf8'), 'target old content\n')
  const targetFinal = target.getUiState().transfers.find(job => job.jobId === jobId)
  assert.equal(targetFinal.status, 'done')
  const metrics = completed.metrics
  assert.ok(metrics, 'sender job exposes metrics')
  assert.equal(metrics.chunkBytes, 256)
  assert.equal(metrics.upload.failedChunks, 1)
  assert.equal(metrics.upload.chunks, totalChunks)
  assert.equal(metrics.upload.bytes, targetManifest.totals.bytes)
  assert.ok(metrics.upload.resumedBytes > 0)
  assert.ok(Number.isFinite(metrics.phases.snapshotMs) && metrics.phases.snapshotMs >= 0)
  assert.ok(Number.isFinite(metrics.phases.uploadMs) && metrics.phases.uploadMs >= 0)
  assert.ok(Number.isFinite(metrics.phases.completeMs) && metrics.phases.completeMs >= 0)
  assert.ok(Number.isFinite(metrics.upload.avgChunkMs) && metrics.upload.avgChunkMs >= 0)
  assert.ok(Number.isFinite(metrics.totalMs) && metrics.totalMs >= 0)
  assert.ok(metrics.target, 'sender job receives target metrics')
  assert.equal(metrics.target.receive.chunks, totalChunks)
  assert.ok(Number.isFinite(metrics.target.phases.verifyMs) && metrics.target.phases.verifyMs >= 0)
  assert.ok(Number.isFinite(metrics.target.phases.materializeMs) && metrics.target.phases.materializeMs >= 0)
  assert.ok(Number.isFinite(metrics.target.phases.applyMs) && metrics.target.phases.applyMs >= 0)
  assert.equal(targetFinal.metrics.receive.chunks, totalChunks)
  assert.ok(Number.isFinite(targetFinal.metrics.phases.verifyMs) && targetFinal.metrics.phases.verifyMs >= 0)
  assert.ok(Number.isFinite(targetFinal.metrics.receive.throughputMiBps) && targetFinal.metrics.receive.throughputMiBps >= 0)
  assert.equal(target.getUiState().incomingRequests.find(request => request.requestId === requestId).transferId, jobId)
  const statusForAgent = await sender.readOnlyForAgent('status')
  assert.equal(statusForAgent.counts.transfersDone >= 1, true)
  assert.equal(JSON.stringify(statusForAgent).includes('c2s'), false)

  // A second approved attempt to the same path must fail before any write because a Git repo already exists.
  const afterSecondSend = await sender.sendRequest(pairingId)
  const secondOutgoing = afterSecondSend.outgoingRequests.find(item => item.requestId !== requestId)
  assert.ok(secondOutgoing)
  const secondIncoming = await waitFor(
    () => target.getUiState().incomingRequests.find(request => request.requestId === secondOutgoing.requestId),
    request => Boolean(request) && request.status === 'awaiting_user',
    'second incoming request',
  )
  target.approveIncoming(secondIncoming.requestId, { [wsPlan.workspaceId]: { included: true, optional: [] } }, { [wsPlan.workspaceId]: targetRoot })
  await sender.refresh()
  sender.startMigration(secondOutgoing.requestId)
  const secondJobId = secondOutgoing.plan.migrationId
  const conflict = await waitFor(
    () => sender.getUiState().transfers.find(job => job.jobId === secondJobId),
    job => job.status === 'done' || job.status === 'failed',
    'existing git repository conflict',
    90_000,
  )
  assert.equal(conflict.status, 'failed')
  assert.equal(conflict.error.code, 'target_git_conflict')
  assert.equal(conflict.result.status, 'failed')
  assert.equal(conflict.result.rollback, 'not_started')
  assert.equal(conflict.resumable, false)
  assert.equal(await readFile(join(targetRoot, 'README.md'), 'utf8'), 'phase one source\n')
  assert.equal(await readFile(join(targetRoot, 'project/app.txt'), 'utf8'), 'committed\nworktree edit\n')
  assert.equal(await readFile(join(targetRoot, 'big.txt'), 'utf8'), bigContent)

  await target.stopListening()
  const incomingStateRead = target.getUiState()
  assert.equal(incomingStateRead.listener.active, false)
})
