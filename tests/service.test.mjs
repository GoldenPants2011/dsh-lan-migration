import test from 'node:test'
import assert from 'node:assert/strict'
import dgram from 'node:dgram'
import net from 'node:net'
import { mkdtemp, mkdir, writeFile, rm, readdir, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MigrationService,
  PAIRING_CODE_TTL_MS,
  HEARTBEAT_TIMEOUT_MS,
  OFFLINE_FAILURE_THRESHOLD,
} from '../lib/service.js'
import {
  generatePairingCode,
  hashJson,
  normalizePairingCode,
  sealJson,
} from '../lib/protocol.js'
import { postJson } from '../lib/transport.js'
import { assertNoCaseInsensitiveCollisions } from '../lib/path-case.js'

async function file(root, relativePath, value) {
  const full = join(root, ...relativePath.split('/'))
  const slash = relativePath.lastIndexOf('/')
  const directory = slash > 0 ? join(root, ...relativePath.slice(0, slash).split('/')) : root
  await mkdir(directory, { recursive: true })
  await writeFile(full, value)
}

async function freeTcpPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      server.close(error => error ? reject(error) : resolve(port))
    })
  })
}

async function freeUdpPort() {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4')
    socket.once('error', reject)
    socket.bind(0, '127.0.0.1', () => {
      const port = socket.address().port
      socket.close(() => resolve(port))
    })
  })
}

function fakeRegistry(workspaces) {
  const environments = new Map()
  for (const workspace of workspaces) {
    environments.set(workspace.defaultEnvironmentId, {
      id: workspace.defaultEnvironmentId,
      resources: [{ kind: 'dir', path: workspace.path }],
    })
  }
  return {
    list: () => workspaces.map(workspace => ({
      id: workspace.id,
      title: workspace.title,
      defaultEnvironmentId: workspace.defaultEnvironmentId,
      sessionIds: Array.from({ length: workspace.sessionCount ?? 0 }, (_, index) => `session-${index}`),
    })),
    environments: { get: id => environments.get(id) },
  }
}

async function treeSnapshot(root) {
  const result = []
  async function walk(dir, prefix) {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name
      const info = await stat(join(dir, entry.name))
      result.push([relative, info.size])
      if (entry.isDirectory()) await walk(join(dir, entry.name), relative)
    }
  }
  await walk(root, '')
  return result
}

async function startIsolatedNode(t, name, root, options = {}) {
  const workspace = join(root, name)
  await file(workspace, 'notes.txt', `${name}-content`)
  const dataDir = options.dataDir ?? join(root, `${name.toLowerCase()}-data`)
  const service = new MigrationService({
    registry: fakeRegistry([{ id: `ws-${name}`, title: `WS ${name}`, defaultEnvironmentId: `env-${name}`, path: workspace }]),
    hostname: () => `${name}-PC`,
    platform: () => 'win32',
    discoveryPort: 0,
    dataDir,
    ...options,
  })
  t.after(async () => { await service.close() })
  const state = await service.startListening({ host: '127.0.0.1', port: 0, discoveryPort: 0 })
  return { service, port: state.listener.port }
}

// Pair in both directions so each machine has an approved outbound pairing to
// the other, exactly as when both users open a receiving panel and pair.
async function pairMutually(alpha, beta) {
  const betaCode = beta.service.getUiState().listener.pairingCode
  await alpha.service.pairWithTarget({ address: '127.0.0.1', port: beta.port, code: betaCode })
  const betaIncoming = beta.service.getUiState().incomingPairings.find(pair => pair.status === 'awaiting_target_approval')
  assert.ok(betaIncoming)
  beta.service.approvePairing(betaIncoming.pairingId)
  await alpha.service.refresh()

  const alphaCode = alpha.service.getUiState().listener.pairingCode
  await beta.service.pairWithTarget({ address: '127.0.0.1', port: alpha.port, code: alphaCode })
  const alphaIncoming = alpha.service.getUiState().incomingPairings.find(pair => pair.status === 'awaiting_target_approval')
  assert.ok(alphaIncoming)
  alpha.service.approvePairing(alphaIncoming.pairingId)
  await beta.service.refresh()
  return {
    alphaOut: alpha.service.getUiState().outgoingPairings.find(pair => pair.status === 'approved'),
    betaOut: beta.service.getUiState().outgoingPairings.find(pair => pair.status === 'approved'),
  }
}

async function waitUntil(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error('timed out waiting for condition')
}

async function pairOneWay(initiator, target) {
  const code = target.service.getUiState().listener.pairingCode
  await initiator.service.pairWithTarget({ address: '127.0.0.1', port: target.port, code })
  const incoming = target.service.getUiState().incomingPairings.find(pair => pair.status === 'awaiting_target_approval')
  assert.ok(incoming)
  target.service.approvePairing(incoming.pairingId)
  await initiator.service.refresh()
  const out = initiator.service.getUiState().outgoingPairings.find(pair => pair.status === 'approved')
  assert.ok(out)
  return out
}

test('end-to-end Phase 0: discovery, pairing, encrypted plan, user-only approval, tamper and replay rejection', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-service-'))
  const alpha = join(root, 'alpha')
  const beta = join(root, 'beta')
  await file(alpha, 'README.md', 'alpha-content')
  await file(alpha, 'src/main.js', 'console.log("alpha")')
  await file(alpha, '_work/render.bin', Buffer.alloc(64, 7))
  await file(alpha, '.private/keystore.json', 'TOP_SECRET_CONTENT_MARKER-private')
  await file(alpha, 'node_modules/pkg/index.js', 'TOP_SECRET_CONTENT_MARKER-dependency')
  await file(beta, 'notes.txt', 'beta-content')
  const beforeAlpha = await treeSnapshot(alpha)
  const beforeBeta = await treeSnapshot(beta)
  const udpPort = await freeUdpPort()
  let sender
  let target
  t.after(async () => {
    if (sender) await sender.close()
    if (target) await target.close()
    await rm(root, { recursive: true, force: true })
  })

  target = new MigrationService({
    registry: fakeRegistry([]),
    hostname: () => 'Target-PC',
    platform: () => 'win32',
    discoveryPort: udpPort,
    dataDir: join(root, 'target-data'),
  })
  sender = new MigrationService({
    registry: fakeRegistry([
      { id: 'ws-alpha', title: '工作区 Alpha', defaultEnvironmentId: 'env-alpha', path: alpha, sessionCount: 2 },
      { id: 'ws-beta', title: '工作区 Beta', defaultEnvironmentId: 'env-beta', path: beta, sessionCount: 1 },
    ]),
    hostname: () => 'Sender-PC',
    platform: () => 'win32',
    largeDirBytes: 20,
    discoveryPort: udpPort,
    discoveryTargets: ['127.0.0.1'],
    dataDir: join(root, 'sender-data'),
  })

  // Receiving is off until the local user starts it.
  assert.equal(sender.getUiState().listener.active, false)
  assert.equal(target.getUiState().listener.active, false)
  const started = await target.startListening({ host: '127.0.0.1', port: 0, discoveryPort: udpPort })
  assert.equal(started.listener.active, true)
  assert.equal(started.listener.discoveryActive, true)
  const targetPort = started.listener.port
  assert.ok(Number.isInteger(targetPort) && targetPort > 0)
  const displayedCode = started.listener.pairingCode
  const rawCode = normalizePairingCode(displayedCode)
  assert.equal(rawCode.length, 24)
  assert.equal(started.listener.pairingCodeExpiresInMs > 0, true)

  // Discovery is only an unauthenticated address hint.
  const scanned = await sender.scanLan()
  assert.equal(scanned.discovered.length, 1)
  assert.equal(scanned.discovered[0].address, '127.0.0.1')
  assert.equal(scanned.discovered[0].port, targetPort)
  assert.equal(scanned.discovered[0].device.instanceId, target.device.instanceId)
  assert.equal(scanned.discovered[0].device.name, target.device.name)

  // A wrong code must fail before any pairing is created.
  let wrongCode = generatePairingCode()
  while (wrongCode === rawCode) wrongCode = generatePairingCode()
  await assert.rejects(
    sender.pairWithTarget({ address: '127.0.0.1', port: targetPort, code: wrongCode }),
    error => error.code === 'pairing_code_incorrect',
  )
  assert.equal(target.getUiState().incomingPairings.length, 0)
  assert.equal(sender.getUiState().outgoingPairings.length, 0)

  // Non-private addresses and malformed codes are rejected before networking.
  await assert.rejects(
    sender.pairWithTarget({ address: '8.8.8.8', port: targetPort, code: displayedCode }),
    error => error.code === 'invalid_target_address',
  )
  await assert.rejects(
    sender.pairWithTarget({ address: '127.0.0.1', port: targetPort, code: 'too-short' }),
    error => error.code === 'invalid_pairing_code',
  )

  renderPairing: {
    const paired = await sender.pairWithTarget({ address: '127.0.0.1', port: targetPort, code: displayedCode })
    assert.equal(paired.outgoingPairings.length, 1)
    assert.equal(paired.outgoingPairings[0].status, 'awaiting_target_approval')
    assert.equal(JSON.stringify(paired).includes('pairKey'), false, 'UI state must not expose derived keys')
    assert.equal(JSON.stringify(paired).includes('"c2s"'), false)
  }
  const senderPair = sender.getUiState().outgoingPairings[0]
  const targetPair = target.getUiState().incomingPairings[0]
  assert.equal(targetPair.status, 'awaiting_target_approval')
  assert.equal(targetPair.peer.device.instanceId, sender.device.instanceId)
  assert.equal(JSON.stringify(target.getUiState()).includes('keys'), false)
  assert.ok(targetPair.pairingId)
  const rotatedCode = target.getUiState().listener.pairingCode
  assert.notEqual(rotatedCode, displayedCode, 'a successful pairing consumes and rotates the one-time code')
  await assert.rejects(
    sender.pairWithTarget({ address: '127.0.0.1', port: targetPort, code: displayedCode }),
    error => error.code === 'pairing_code_incorrect',
  )

  // The agent projection never exposes the one-time code and has no approval action.
  const agentStatus = await target.readOnlyForAgent('status')
  assert.equal(JSON.stringify(agentStatus).includes(displayedCode), false)
  assert.equal(JSON.stringify(agentStatus).includes(rawCode), false)
  assert.equal('pairingCode' in agentStatus.listener, false)
  await assert.rejects(target.readOnlyForAgent('approveIncoming'), error => error.code === 'invalid_action')
  await assert.rejects(target.readOnlyForAgent('approveRequest'), error => error.code === 'invalid_action')
  const agentPairings = await target.readOnlyForAgent('pairings')
  assert.equal(JSON.stringify(agentPairings).includes('pairKey'), false)
  assert.equal(JSON.stringify(agentPairings).includes('c2s'), false)

  // Source cannot send a plan until the target user approves pairing in their own panel.
  await assert.rejects(sender.sendRequest(senderPair.pairingId), error => error.code === 'pairing_not_approved')
  target.approvePairing(targetPair.pairingId)
  assert.equal(target.getUiState().incomingPairings[0].status, 'approved')
  assert.equal(sender.getUiState().outgoingPairings[0].status, 'awaiting_target_approval')
  await sender.refresh()
  assert.equal(sender.getUiState().outgoingPairings[0].status, 'approved')

  // Send the read-only plan. Scanning is local-only; the target receives only reviewed metadata.
  const afterSend = await sender.sendRequest(senderPair.pairingId)
  assert.equal(afterSend.outgoingRequests.length, 1)
  assert.equal(afterSend.outgoingRequests[0].status, 'pending_target')
  const targetState = target.getUiState()
  assert.equal(targetState.incomingRequests.length, 1)
  const incoming = targetState.incomingRequests[0]
  assert.equal(incoming.status, 'awaiting_user')
  assert.equal(incoming.plan.readOnly, true)
  assert.equal(incoming.plan.features.transfer, false)
  assert.equal(incoming.plan.workspaces.length, 2)
  assert.equal(incoming.plan.workspaces[0].title, '工作区 Alpha')
  assert.equal(incoming.plan.workspaces[1].gitRepository, false)
  assert.equal(incoming.plan.workspaces[0].optionalEntries.some(entry => entry.relativePath === '_work'), true)
  const incomingTop = Object.fromEntries(incoming.plan.workspaces[0].directories[0].topLevel.map(entry => [entry.relativePath, entry]))
  assert.equal(incomingTop['_work'].optional, true)
  assert.equal(incomingTop['_work'].defaultSelected, false)
  assert.equal('node_modules' in incomingTop, false)
  assert.equal(incoming.plan.workspaces[0].directories[0].excludedTopLevel.some(entry => entry.relativePath === '.private'), true)
  assert.equal(JSON.stringify(incoming).includes('TOP_SECRET_CONTENT_MARKER'), false)
  assert.equal(incoming.planHash.length, 64)
  assert.equal(hashJson(incoming.plan), incoming.planHash)
  assert.equal(incoming.plan.senderDevice.instanceId, sender.device.instanceId)
  assert.equal(hashJson(target.getUiState().incomingRequests[0].plan), incoming.planHash, 'serving local UI state must not mutate the plan')
  assert.equal(incoming.targetChecks[alpha].exists, true)
  assert.equal(incoming.targetChecks[alpha].isDirectory, true)

  // Re-sending an unchanged read-only plan is idempotent while it is pending.
  const duplicatePending = await sender.sendRequest(senderPair.pairingId)
  assert.equal(duplicatePending.outgoingRequests.length, 1)
  assert.equal(duplicatePending.outgoingRequests[0].requestId, incoming.requestId)
  assert.equal(target.getUiState().incomingRequests.length, 1)

  // Raw tamper and replay attempts against the independent LAN endpoint.
  const senderKeys = sender.pairings.get(senderPair.pairingId).keys
  const requestId = incoming.requestId
  const planHash = incoming.planHash
  const replaySealed = sealJson(senderKeys.c2s, { plan: incoming.plan, planHash }, `dsh-lan-migration/v1/request|${senderPair.pairingId}|${requestId}|${planHash}`)
  const replay = await postJson({
    address: '127.0.0.1', port: targetPort, path: '/v1/requests', timeoutMs: 4000,
    headers: { 'x-dsh-pairing-id': senderPair.pairingId, 'x-dsh-request-id': requestId, 'x-dsh-plan-hash': planHash },
    body: { protocol: 1, sealed: replaySealed },
  })
  assert.equal(replay.status, 409)
  assert.equal(replay.body.error.code, 'replay_detected')
  assert.equal(target.getUiState().incomingRequests.length, 1)

  const tamperedId = 'tampered-request-12345678'
  const tamperedBase = sealJson(senderKeys.c2s, { plan: incoming.plan, planHash }, `dsh-lan-migration/v1/request|${senderPair.pairingId}|${tamperedId}|${planHash}`)
  const parts = tamperedBase.split('.')
  const tag = parts[3]
  parts[3] = (tag[0] === 'A' ? 'B' : 'A') + tag.slice(1)
  const tampered = await postJson({
    address: '127.0.0.1', port: targetPort, path: '/v1/requests', timeoutMs: 4000,
    headers: { 'x-dsh-pairing-id': senderPair.pairingId, 'x-dsh-request-id': tamperedId, 'x-dsh-plan-hash': planHash },
    body: { protocol: 1, sealed: parts.join('.') },
  })
  assert.equal(tampered.status, 400)
  assert.equal(tampered.body.error.code, 'invalid_sealed_plan')

  const mismatchId = 'mismatch-request-12345678'
  const wrongHash = '0'.repeat(64)
  const mismatchSealed = sealJson(senderKeys.c2s, { plan: incoming.plan, planHash }, `dsh-lan-migration/v1/request|${senderPair.pairingId}|${mismatchId}|${wrongHash}`)
  const mismatch = await postJson({
    address: '127.0.0.1', port: targetPort, path: '/v1/requests', timeoutMs: 4000,
    headers: { 'x-dsh-pairing-id': senderPair.pairingId, 'x-dsh-request-id': mismatchId, 'x-dsh-plan-hash': wrongHash },
    body: { protocol: 1, sealed: mismatchSealed },
  })
  assert.equal(mismatch.status, 400)
  assert.equal(mismatch.body.error.code, 'plan_hash_mismatch')
  assert.equal(target.getUiState().incomingRequests.length, 1)

  // Local user modification and approval. No selection can be made through the agent tool.
  const [wsAlpha, wsBeta] = incoming.plan.workspaces
  const optionalKey = wsAlpha.optionalEntries.find(entry => entry.relativePath === '_work').key
  assert.throws(
    () => target.approveIncoming(requestId, { [wsAlpha.workspaceId]: { included: false, optional: [] }, [wsBeta.workspaceId]: { included: false, optional: [] } }),
    error => error.code === 'empty_selection',
  )
  assert.throws(
    () => target.approveIncoming(requestId, { [wsAlpha.workspaceId]: { included: true, optional: ['not-in-plan'] }, [wsBeta.workspaceId]: { included: false, optional: [] } }),
    error => error.code === 'invalid_selection',
  )
  assert.throws(
    () => target.approveIncoming(requestId, { [wsAlpha.workspaceId]: { included: false, optional: [optionalKey] }, [wsBeta.workspaceId]: { included: false, optional: [] } }),
    error => error.code === 'invalid_selection',
  )
  assert.throws(
    () => target.approveIncoming(requestId, { [wsAlpha.workspaceId]: { included: true, optional: [] }, [wsBeta.workspaceId]: { included: false, optional: [] }, unknown: { included: true, optional: [] } }),
    error => error.code === 'invalid_selection',
  )
  const selective = {
    [wsAlpha.workspaceId]: { included: true, optional: [optionalKey] },
    [wsBeta.workspaceId]: { included: false, optional: [] },
  }
  const targetPathForAlpha = join(root, 'approved-target-alpha')
  const decided = target.approveIncoming(requestId, selective, { [wsAlpha.workspaceId]: targetPathForAlpha })
  assert.equal(decided.incomingRequests[0].status, 'approved')
  const decision = decided.incomingRequests[0].decision
  assert.equal(decision.approvedBy, 'local-user')
  assert.equal(decision.originalPlanHash, planHash)
  assert.deepEqual(decision.selection[wsAlpha.workspaceId], { included: true, optional: [optionalKey], sessions: false })
  assert.deepEqual(decision.selection[wsBeta.workspaceId], { included: false, optional: [], sessions: false })
  assert.equal(decision.pathMappings[wsAlpha.workspaceId], targetPathForAlpha)
  assert.equal(decision.selected.workspaces, 1)
  assert.equal(decision.selected.sessions, 0)
  assert.equal(decision.selected.bytes, wsAlpha.includedBytes + wsAlpha.optionalEntries.find(entry => entry.key === optionalKey).sizeBytes)
  assert.equal(decision.selected.files, wsAlpha.includedFiles + wsAlpha.optionalEntries.find(entry => entry.key === optionalKey).fileCount)
  assert.ok(decision.approvedPlanHash.length === 64)
  assert.equal(JSON.stringify(decided).includes('TOP_SECRET_CONTENT_MARKER'), false)

  // The decision is authenticated back to the source.
  await sender.refresh()
  const sourceRequest = sender.getUiState().outgoingRequests[0]
  assert.equal(sourceRequest.status, 'approved')
  assert.equal(sourceRequest.targetStatus, 'approved')
  assert.equal(sourceRequest.decision.originalPlanHash, planHash)
  assert.equal(sourceRequest.decision.approvedPlanHash, decision.approvedPlanHash)
  assert.deepEqual(sourceRequest.decision.selected, decision.selected)

  // Re-sending an already approved plan that has not started a transfer also
  // reuses the same card instead of asking the target to approve it again.
  const approvedResend = await sender.sendRequest(senderPair.pairingId)
  assert.equal(approvedResend.outgoingRequests.length, 1)
  assert.equal(approvedResend.outgoingRequests[0].requestId, requestId)
  assert.equal(approvedResend.outgoingRequests[0].status, 'approved')
  assert.equal(target.getUiState().incomingRequests.length, 1)

  // Second request: a changed inventory produces a distinct plan, and explicit
  // rejection propagates too.
  await file(alpha, 'dedupe-probe-b.txt', 'second plan\n')
  await sender.scanInventory()
  const fullInventoryState = sender.getUiState()
  assert.ok(fullInventoryState.inventory)
  const lightInventoryState = sender.getUiState({
    includeInventory: false,
    inventoryFinishedAt: fullInventoryState.inventory.finishedAt,
  })
  assert.equal(lightInventoryState.inventory, undefined, 'a poll with an unchanged inventory revision omits the large scan')
  assert.equal(lightInventoryState.inventoryFinishedAt, fullInventoryState.inventory.finishedAt)
  assert.ok(sender.getUiState({ includeInventory: false, inventoryFinishedAt: 'stale' }).inventory, 'a changed inventory revision is resent in full')
  await sender.sendRequest(senderPair.pairingId)
  await sender.refresh()
  assert.equal(sender.getUiState().outgoingRequests.length, 2)
  const secondIncoming = target.getUiState().incomingRequests.find(request => request.status === 'awaiting_user')
  assert.ok(secondIncoming)
  const rejected = target.rejectIncoming(secondIncoming.requestId)
  assert.equal(rejected.incomingRequests.find(request => request.requestId === secondIncoming.requestId).status, 'rejected')
  await sender.refresh()
  const secondOutgoing = sender.getUiState().outgoingRequests.find(request => request.requestId === secondIncoming.requestId)
  assert.equal(secondOutgoing.status, 'rejected')
  assert.equal(secondOutgoing.decision.rejectedBy, 'local-user')

  // Decisions need the receiver alive to return them to the source. A third
  // request remains pending but cannot be approved after receiving stops.
  await rm(join(alpha, 'dedupe-probe-b.txt'))
  await file(alpha, 'dedupe-probe-c.txt', 'third plan\n')
  await sender.scanInventory()
  await sender.sendRequest(senderPair.pairingId)
  const thirdIncoming = target.getUiState().incomingRequests.find(request => request.status === 'awaiting_user')
  assert.ok(thirdIncoming)

  // Simulate a mixed-version/older sender that still sends another wire request
  // for the same plan. The target must replace its pending card rather than
  // accumulate a second one, while keeping the old ID non-replayable.
  const duplicateId = 'duplicate-request-0001'
  const duplicatePlan = structuredClone(thirdIncoming.plan)
  duplicatePlan.requestId = duplicateId
  duplicatePlan.migrationId = 'duplicate-migration-0001'
  duplicatePlan.createdAt = new Date().toISOString()
  const duplicateHash = hashJson(duplicatePlan)
  const duplicateKeys = sender.pairings.get(senderPair.pairingId).keys
  const duplicateSealed = sealJson(
    duplicateKeys.c2s,
    { plan: duplicatePlan, planHash: duplicateHash },
    `dsh-lan-migration/v1/request|${senderPair.pairingId}|${duplicateId}|${duplicateHash}`,
  )
  const duplicateWire = await postJson({
    address: '127.0.0.1', port: targetPort, path: '/v1/requests', timeoutMs: 4000,
    headers: { 'x-dsh-pairing-id': senderPair.pairingId, 'x-dsh-request-id': duplicateId, 'x-dsh-plan-hash': duplicateHash },
    body: { protocol: 1, sealed: duplicateSealed },
  })
  assert.equal(duplicateWire.status, 200)
  assert.equal(duplicateWire.body.accepted, true)
  const dedupedIncoming = target.getUiState().incomingRequests
  assert.equal(dedupedIncoming.length, 3)
  assert.equal(dedupedIncoming.some(request => request.requestId === thirdIncoming.requestId), false)
  const latestIncoming = dedupedIncoming.find(request => request.requestId === duplicateId)
  assert.ok(latestIncoming)
  assert.equal(latestIncoming.status, 'awaiting_user')
  await rm(join(alpha, 'dedupe-probe-c.txt'))
  await sender.scanInventory()

  const stopped = await target.stopListening()
  assert.equal(stopped.listener.active, false)
  assert.equal(stopped.listener.pairingCode, null)
  assert.equal(stopped.incomingRequests.find(request => request.requestId === latestIncoming.requestId).status, 'awaiting_user')
  assert.throws(
    () => target.approveIncoming(latestIncoming.requestId, {
      [wsAlpha.workspaceId]: { included: true, optional: [] },
      [wsBeta.workspaceId]: { included: true, optional: [] },
    }),
    error => error.code === 'not_listening',
  )
  assert.throws(
    () => target.rejectIncoming(latestIncoming.requestId),
    error => error.code === 'not_listening',
  )

  // Dry-run is available to the agent as read-only data; nothing was written to either workspace.
  const dryRun = await sender.readOnlyForAgent('dry_run')
  assert.equal(dryRun.readOnly, true)
  assert.equal(dryRun.inventory.workspaces.length, 2)
  const agentRequests = await target.readOnlyForAgent('requests')
  assert.equal(agentRequests.incomingRequests.length, 3)
  assert.equal(JSON.stringify(agentRequests).includes('pairKey'), false)
  const agentOutgoing = await sender.readOnlyForAgent('requests')
  assert.equal(agentOutgoing.outgoingRequests.length, 3)
  assert.deepEqual(await treeSnapshot(alpha), beforeAlpha)
  assert.deepEqual(await treeSnapshot(beta), beforeBeta)

})

test('service role interlock: an active flow rejects reverse plans, starts, retries, and transfers', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-role-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const alpha = await startIsolatedNode(t, 'Alpha', root)
  const beta = await startIsolatedNode(t, 'Beta', root)
  const { alphaOut, betaOut } = await pairMutually(alpha, beta)
  const A = alpha.service
  const B = beta.service

  // Alpha sends the first read-only plan: Sender claimed, Beta is Receiver.
  await A.sendRequest(alphaOut.pairingId)
  assert.equal(A.getUiState().outgoingRequests.length, 1)
  assert.equal(A.getUiState().outgoingRequests[0].status, 'pending_target')
  assert.equal(B.getUiState().incomingRequests.length, 1)
  const firstIncoming = B.getUiState().incomingRequests[0]
  assert.equal(firstIncoming.status, 'awaiting_user')

  // The Receiver cannot send its own plan while the incoming plan is active.
  await assert.rejects(B.sendRequest(betaOut.pairingId), error => error.code === 'role_locked_receiver')
  assert.equal(B.getUiState().outgoingRequests.length, 0)
  assert.equal(A.getUiState().incomingRequests.length, 0)

  // Beta rejects the plan. Beta's local role is released immediately, but
  // Alpha still sees the request as pending until it refreshes, so Alpha's
  // endpoint keeps rejecting a reverse plan in that window.
  B.rejectIncoming(firstIncoming.requestId)
  await assert.rejects(B.sendRequest(betaOut.pairingId), error => error.code === 'role_locked_sender')
  assert.equal(B.getUiState().outgoingRequests.length, 0)
  assert.equal(A.getUiState().incomingRequests.length, 0)

  // Once Alpha observes the rejection the flow is over and the roles can swap.
  await A.refresh()
  assert.equal(A.getUiState().outgoingRequests[0].status, 'rejected')
  const reversed = await B.sendRequest(betaOut.pairingId)
  assert.equal(reversed.outgoingRequests.length, 1)
  assert.equal(reversed.outgoingRequests[0].status, 'pending_target')
  assert.equal(A.getUiState().incomingRequests.length, 1)
  const reversedIncoming = A.getUiState().incomingRequests[0]
  assert.equal(reversedIncoming.status, 'awaiting_user')

  // Now Alpha is the Receiver and cannot send in the opposite direction.
  await assert.rejects(A.sendRequest(alphaOut.pairingId), error => error.code === 'role_locked_receiver')

  // Approve Beta's plan on Alpha so Beta holds an approved, not-yet-started
  // outgoing request (the Sender role).
  const plan = reversedIncoming.plan
  const selection = Object.fromEntries(plan.workspaces.map(workspace => [workspace.workspaceId, { included: true, optional: [] }]))
  const pathMappings = Object.fromEntries(plan.workspaces.map(workspace => [workspace.workspaceId, join(root, 'beta-target', workspace.workspaceId)]))
  A.approveIncoming(reversedIncoming.requestId, selection, pathMappings)
  await B.refresh()
  const approvedOut = B.getUiState().outgoingRequests[0]
  assert.equal(approvedOut.status, 'approved')
  assert.equal(approvedOut.transferId, undefined)

  // Defensive guards: even if an inherited/out-of-band active incoming record
  // exists next to an approved outbound request, starting or retrying the
  // outbound migration must be refused before any job state changes.
  const syntheticIncoming = {
    requestId: 'synthetic-incoming-0001',
    pairingId: reversedIncoming.pairingId,
    status: 'awaiting_user',
    receivedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    expiresAt: Date.now() + 60_000,
    planHash: reversedIncoming.planHash,
    plan: reversedIncoming.plan,
    decision: null,
    targetChecks: {},
  }
  B.incomingRequests.set(syntheticIncoming.requestId, syntheticIncoming)
  try {
    assert.throws(() => B.startMigration(approvedOut.requestId), error => error.code === 'role_locked_receiver')
    assert.equal(B._activeOutgoingJobId, null)
    assert.equal(B.transfers.size, 0)

    const jobId = approvedOut.plan.migrationId
    const outbound = B.outgoingRequests.get(approvedOut.requestId)
    outbound.transferId = jobId
    B.transfers.set(jobId, {
      jobId, direction: 'outgoing', requestId: approvedOut.requestId, pairingId: betaOut.pairingId,
      status: 'failed', phase: 'failed', resumable: true, progress: {}, totals: {},
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), error: null, result: null,
    })
    try {
      assert.throws(() => B.retryMigration(jobId), error => error.code === 'role_locked_receiver')
      assert.equal(B.transfers.get(jobId).status, 'failed', 'a refused retry leaves the job untouched')
    } finally {
      B.transfers.delete(jobId)
      delete outbound.transferId
    }
  } finally {
    B.incomingRequests.delete(syntheticIncoming.requestId)
  }

  // Beta is still the Sender; a legacy/bypassing peer that tries to start an
  // incoming transfer on Beta is rejected by the transfer-begin guard.
  const beginAttempt = await postJson({
    address: '127.0.0.1', port: beta.port, path: '/v1/transfers/begin', timeoutMs: 4000,
    headers: {
      'x-dsh-pairing-id': alphaOut.pairingId,
      'x-dsh-request-id': 'synthetic-transfer-request-0001',
      'x-dsh-migration-id': 'synthetic-transfer-job-0001',
      'x-dsh-manifest-hash': 'a'.repeat(64),
    },
    body: { protocol: 1, sealed: 'v1.x.y.z' },
  })
  assert.equal(beginAttempt.status, 409)
  assert.equal(beginAttempt.body.error.code, 'role_locked_sender')
})

test('service role interlock: two simultaneous plans never let both sides become Sender', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-role-race-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const gamma = await startIsolatedNode(t, 'Gamma', root)
  const delta = await startIsolatedNode(t, 'Delta', root)
  const { alphaOut: gammaOut, betaOut: deltaOut } = await pairMutually(gamma, delta)
  const G = gamma.service
  const D = delta.service

  const [first, second] = await Promise.allSettled([
    G.sendRequest(gammaOut.pairingId),
    D.sendRequest(deltaOut.pairingId),
  ])
  const acceptedDirections = [G, D].filter(service =>
    service.getUiState().outgoingRequests.some(request => request.status === 'pending_target')).length
  assert.ok(acceptedDirections <= 1, 'at most one direction may become the active Sender')
  assert.equal(Number(first.status === 'fulfilled') + Number(second.status === 'fulfilled'), acceptedDirections)
  for (const [result, name] of [[first, 'Gamma'], [second, 'Delta']]) {
    if (result.status === 'rejected') {
      assert.ok(
        ['role_locked_receiver', 'role_locked_sender'].includes(result.reason.code),
        `${name} failed with an unexpected code: ${result.reason.code}`,
      )
    }
  }
  assert.equal(
    G.getUiState().incomingRequests.length + D.getUiState().incomingRequests.length,
    acceptedDirections,
    'only the accepted plan creates an incoming request, and never on the sender',
  )

  // If both attempts collided and were refused, retrying one fixed side works.
  // After a winner exists the other side is locked as Receiver locally.
  if (acceptedDirections === 0) await G.sendRequest(gammaOut.pairingId)
  const winner = G.getUiState().outgoingRequests.length === 1
    ? { sender: G, receiver: D, receiverOut: deltaOut }
    : { sender: D, receiver: G, receiverOut: gammaOut }
  assert.equal(winner.sender.getUiState().outgoingRequests.length, 1)
  assert.equal(winner.receiver.getUiState().incomingRequests.length, 1)
  assert.equal(winner.receiver.getUiState().outgoingRequests.length, 0)
  await assert.rejects(winner.receiver.sendRequest(winner.receiverOut.pairingId), error => error.code === 'role_locked_receiver')
  assert.equal(winner.receiver.getUiState().incomingRequests[0].status, 'awaiting_user')
  assert.equal(winner.receiver.getUiState().outgoingRequests.length, 0)
})

test('service offline detection: the sender resets the panel after the receiver becomes unreachable', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-offline-sender-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const alpha = await startIsolatedNode(t, 'Alpha', root)
  const beta = await startIsolatedNode(t, 'Beta', root)
  const A = alpha.service
  const B = beta.service
  const out = await pairOneWay(alpha, beta)
  await A.sendRequest(out.pairingId)
  assert.equal(B.getUiState().incomingRequests.length, 1)

  // The receiver's DSH exits: its listener closes.
  await B.stopListening()
  await A.refresh()
  let state = A.getUiState()
  assert.equal(state.outgoingPairings.length, 1, 'one failed probe must not reset the panel')
  assert.equal(state.outgoingRequests.length, 1)
  assert.ok(state.outgoingRequests[0].error)
  for (let index = 1; index < OFFLINE_FAILURE_THRESHOLD; index++) await A.refresh()

  state = A.getUiState()
  assert.equal(state.lastReset?.reason, 'peer_offline')
  assert.equal(state.lastReset?.deviceName, 'Beta-PC · DSH')
  assert.equal(state.listener.active, false)
  assert.equal(state.outgoingPairings.length + state.incomingPairings.length, 0)
  assert.equal(state.outgoingRequests.length + state.incomingRequests.length, 0)

  // Starting to receive again dismisses the offline notice and opens the panel for a new pairing.
  const restarted = await A.startListening({ host: '127.0.0.1', port: 0, discoveryPort: 0 })
  assert.equal(restarted.lastReset, null)
  assert.equal(restarted.listener.active, true)
})

test('service offline detection: the receiver resets when the sender heartbeat stops arriving', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-offline-receiver-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  let betaNow = Date.now()
  const alpha = await startIsolatedNode(t, 'Alpha', root)
  const beta = await startIsolatedNode(t, 'Beta', root, { now: () => betaNow })
  const A = alpha.service
  const B = beta.service
  const out = await pairOneWay(alpha, beta)
  await A.sendRequest(out.pairingId)
  // New senders carry heartbeat headers on their pair/request status polls.
  await A.refresh()
  assert.equal(B.getUiState().incomingRequests.length, 1)

  // Before the timeout the receiver keeps waiting.
  betaNow += HEARTBEAT_TIMEOUT_MS - 1000
  await B.refresh()
  let state = B.getUiState()
  assert.equal(state.listener.active, true)
  assert.equal(state.incomingPairings.length, 1)
  assert.equal(state.incomingRequests.length, 1)

  // The sender's DSH exits: no more heartbeats reach the receiver.
  betaNow += 2000
  await B.refresh()
  state = B.getUiState()
  assert.equal(state.lastReset?.reason, 'peer_offline')
  assert.equal(state.lastReset?.deviceName, 'Alpha-PC · DSH')
  assert.equal(state.listener.active, false)
  assert.equal(state.incomingPairings.length, 0)
  assert.equal(state.incomingRequests.length, 0)
})

test('service offline detection: a fresh pair heartbeat covers the request-heartbeat gap during snapshot', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-heartbeat-snapshot-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const alpha = await startIsolatedNode(t, 'Alpha', root)
  const beta = await startIsolatedNode(t, 'Beta', root)
  const A = alpha.service
  const B = beta.service
  const out = await pairOneWay(alpha, beta)
  await A.sendRequest(out.pairingId)
  const incoming = [...B.incomingRequests.values()][0]
  const plan = incoming.plan
  const selection = Object.fromEntries(plan.workspaces.map(workspace => [workspace.workspaceId, { included: true, optional: [] }]))
  const pathMappings = Object.fromEntries(plan.workspaces.map(workspace => [workspace.workspaceId, join(root, 'beta-target', workspace.workspaceId)]))
  B.approveIncoming(incoming.requestId, selection, pathMappings)
  await A.refresh()
  assert.equal([...A.outgoingRequests.values()][0].status, 'approved')
  assert.equal(incoming.status, 'approved')

  // The Sender starts its snapshot: request-status polls stop while pair-status
  // heartbeats continue. The Receiver must not expire the request on its own.
  incoming.lastSeenAt = B.now() - HEARTBEAT_TIMEOUT_MS - 1000
  const pair = B.pairings.get(incoming.pairingId)
  assert.ok(B.now() - pair.lastSeenAt <= HEARTBEAT_TIMEOUT_MS, 'the pairing heartbeat is still fresh')
  await B.refresh()
  let state = B.getUiState()
  assert.equal(state.listener.active, true, 'a fresh pair heartbeat keeps the receiver panel alive')
  assert.equal(state.lastReset, null)
  assert.equal(state.incomingRequests.length, 1)

  // Once the pairing heartbeat also stops, the receiver still detects the
  // offline sender and resets.
  pair.lastSeenAt = B.now() - HEARTBEAT_TIMEOUT_MS - 1000
  await B.refresh()
  state = B.getUiState()
  assert.equal(state.lastReset?.reason, 'peer_offline')
  assert.equal(state.listener.active, false)
  assert.equal(state.incomingRequests.length, 0)
})

test('service transfer begin authenticates sealed manifests larger than the old 4 MiB control-message cap', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-big-manifest-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const alpha = await startIsolatedNode(t, 'Alpha', root)
  const beta = await startIsolatedNode(t, 'Beta', root)
  const out = await pairOneWay(alpha, beta)
  const A = alpha.service
  const B = beta.service
  assert.equal(B.getUiState().paths.dataDir, B.dataDir)
  assert.equal(B.getUiState().paths.transfersDir, join(B.dataDir, 'transfers'))
  await A.sendRequest(out.pairingId)
  const incoming = [...B.incomingRequests.values()][0]
  const plan = incoming.plan
  const selection = Object.fromEntries(plan.workspaces.map(workspace => [workspace.workspaceId, { included: true, optional: [] }]))
  const pathMappings = Object.fromEntries(plan.workspaces.map(workspace => [workspace.workspaceId, join(root, 'beta-target', workspace.workspaceId)]))
  B.approveIncoming(incoming.requestId, selection, pathMappings)
  await A.refresh()
  const outgoingRequest = [...A.outgoingRequests.values()][0]
  assert.equal(outgoingRequest.status, 'approved')
  const pair = [...A.pairings.values()].find(item => item.direction === 'outgoing')
  assert.ok(pair)
  const jobId = plan.migrationId
  const manifestHash = 'b'.repeat(64)
  // Deliberately not a valid manifest: reaching manifest_hash_mismatch proves
  // the receiver authenticated the oversized ciphertext instead of rejecting
  // it with invalid_transfer_manifest before decryption.
  const manifest = { padding: 'x'.repeat(4 * 1024 * 1024) }
  const aad = `dsh-lan-migration/v1/transfer-begin|${pair.pairingId}|${outgoingRequest.requestId}|${jobId}|${manifestHash}`
  const sealed = sealJson(pair.keys.c2s, { protocol: 1, manifest }, aad)
  assert.ok(sealed.length > 4 * 1024 * 1024, 'sealed manifest exceeds the old envelope cap')
  const response = await postJson({
    address: '127.0.0.1', port: beta.port, path: '/v1/transfers/begin', timeoutMs: 8000,
    headers: {
      'x-dsh-pairing-id': pair.pairingId,
      'x-dsh-request-id': outgoingRequest.requestId,
      'x-dsh-migration-id': jobId,
      'x-dsh-manifest-hash': manifestHash,
    },
    body: { protocol: 1, sealed },
  })
  assert.equal(response.status, 400)
  assert.equal(response.body.error.code, 'manifest_hash_mismatch')
})

test('service transfer manifest accepts an explicitly selected opt-in directory', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-optional-manifest-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const targetRoot = join(root, 'restored')
  const service = new MigrationService({
    registry: fakeRegistry([]),
    hostname: () => 'Optional-Target',
    platform: () => 'win32',
    discoveryPort: 0,
    dataDir: join(root, 'target-data'),
  })
  t.after(() => service.close())
  const plan = {
    workspaces: [{
      workspaceId: 'ws-optional',
      directories: [{
        role: 'primary',
        topLevel: [
          { relativePath: 'big', kind: 'directory', optional: true, defaultSelected: false },
          { relativePath: 'small', kind: 'directory', optional: false, defaultSelected: true },
          { relativePath: 'skip', kind: 'directory', optional: false, defaultSelected: false },
        ],
      }],
    }],
  }
  const planHash = 'p'.repeat(64)
  const request = {
    planHash,
    status: 'approved',
    plan,
    decision: {
      originalPlanHash: planHash,
      pathMappings: { 'ws-optional': targetRoot },
      selection: { 'ws-optional': { included: true, optional: ['0:big'], sessions: false } },
    },
  }
  const blobId = 'a'.repeat(64)
  const buildManifest = (files, directories) => ({
    schemaVersion: 1,
    migrationId: 'job-optional-0001',
    requestId: 'request-optional-0001',
    planHash,
    workspaces: [{
      workspaceId: 'ws-optional', targetRootPath: targetRoot, directories,
      regularFiles: files, gitRepositories: [],
    }],
    blobs: [{ id: blobId, sha256: blobId, size: 1, kinds: ['file'] }],
    sessionAttachments: [],
  })
  const manifest = buildManifest([{ path: 'big/inside.txt', blobId, sha256: blobId, size: 1 }], ['big/sub'])
  const result = service._validateTransferManifest(manifest, {
    request,
    pairingId: 'a'.repeat(32),
    requestId: manifest.requestId,
    jobId: manifest.migrationId,
    manifestHash: hashJson(manifest),
  })
  assert.equal(result.totalBytes, 1)
  const unselected = buildManifest([{ path: 'skip/nope.txt', blobId, sha256: blobId, size: 1 }], [])
  assert.throws(() => service._validateTransferManifest(unselected, {
    request,
    pairingId: 'a'.repeat(32),
    requestId: unselected.requestId,
    jobId: unselected.migrationId,
    manifestHash: hashJson(unselected),
  }), error => error.code === 'invalid_transfer_manifest')

  const validate = candidate => service._validateTransferManifest(candidate, {
    request,
    pairingId: 'a'.repeat(32),
    requestId: candidate.requestId,
    jobId: candidate.migrationId,
    manifestHash: hashJson(candidate),
  })
  const wrongFileSize = structuredClone(manifest)
  wrongFileSize.workspaces[0].regularFiles[0].size = 2
  assert.throws(() => validate(wrongFileSize), error => error.code === 'invalid_transfer_manifest')
  const wrongFileHash = structuredClone(manifest)
  wrongFileHash.workspaces[0].regularFiles[0].sha256 = 'b'.repeat(64)
  assert.throws(() => validate(wrongFileHash), error => error.code === 'invalid_transfer_manifest')
  const missingFileHash = structuredClone(manifest)
  delete missingFileHash.workspaces[0].regularFiles[0].sha256
  assert.throws(() => validate(missingFileHash), error => error.code === 'invalid_transfer_manifest')
  if (process.platform === 'win32') {
    const colliding = buildManifest([
      { path: 'big/inside.txt', blobId, sha256: blobId, size: 1 },
      { path: 'big/INSIDE.txt', blobId, sha256: blobId, size: 1 },
    ], ['big/sub'])
    assert.throws(() => validate(colliding), error => error.code === 'invalid_transfer_manifest')
  }
})

test('service persists selectable snapshot and receive staging roots and rejects unsafe settings', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-storage-roots-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dataDir = join(root, 'data')
  const snapshotsRoot = join(root, 'staging', 'snapshots')
  const transfersRoot = join(root, 'staging', 'transfers')
  const makeService = () => new MigrationService({
    registry: fakeRegistry([]), hostname: () => 'Roots-PC', platform: () => 'win32',
    discoveryPort: 0, dataDir,
  })
  const service = makeService()
  t.after(() => service.close())
  assert.equal(service.getUiState().paths.snapshotsDir, join(dataDir, 'snapshots'))
  assert.equal(service.getUiState().paths.defaultTransfersDir, join(dataDir, 'transfers'))
  const state = await service.setStorageRoots({ snapshotsRoot, transfersRoot })
  assert.equal(state.paths.snapshotsDir, snapshotsRoot)
  assert.equal(state.paths.transfersDir, transfersRoot)
  assert.equal((await stat(snapshotsRoot)).isDirectory(), true)
  assert.equal((await stat(transfersRoot)).isDirectory(), true)
  const reloaded = makeService()
  t.after(() => reloaded.close())
  assert.equal(reloaded.getUiState().paths.snapshotsDir, snapshotsRoot, 'configured snapshot root survives a service restart')
  assert.equal(reloaded.getUiState().paths.transfersDir, transfersRoot, 'configured receive root survives a service restart')
  await assert.rejects(
    () => service.setStorageRoots({ snapshotsRoot: 'relative\\folder' }),
    error => error.code === 'invalid_storage_root',
  )
  await assert.rejects(
    () => service.setStorageRoots({ snapshotsRoot: transfersRoot, transfersRoot }),
    error => error.code === 'storage_root_overlap',
  )
  await service.setStorageRoots({ snapshotsRoot: join(root, 'source-workspace', 'snapshots') })
  assert.throws(
    () => service._assertSnapshotRootSafeForPlan({ workspaces: [{ directories: [{ path: join(root, 'source-workspace') }] }] }),
    error => error.code === 'snapshot_root_inside_source',
  )
  await service.setStorageRoots({ transfersRoot: join(root, 'restore-target', 'incoming') })
  assert.throws(
    () => service._assertTransferRootSafeForDecision({ pathMappings: { workspace: join(root, 'restore-target') } }),
    error => error.code === 'transfer_root_inside_target',
  )
  const reset = await service.setStorageRoots({ snapshotsRoot: '', transfersRoot: '' })
  assert.equal(reset.paths.snapshotsDir, join(dataDir, 'snapshots'))
  assert.equal(reset.paths.transfersDir, join(dataDir, 'transfers'))
  const reloadedDefaults = makeService()
  t.after(() => reloadedDefaults.close())
  assert.equal(reloadedDefaults.getUiState().paths.snapshotsDir, join(dataDir, 'snapshots'))
  assert.equal(reloadedDefaults.getUiState().paths.transfersDir, join(dataDir, 'transfers'))
})

test('service persists warm-standby backup retention and opens only plugin-managed directories', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-retention-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dataDir = join(root, 'data')
  const opened = []
  const makeService = (openDirectoryImpl = async directory => { opened.push(directory) }) => new MigrationService({
    registry: fakeRegistry([]),
    hostname: () => 'Retention-PC',
    platform: () => 'win32',
    discoveryPort: 0,
    dataDir,
    openDirectoryImpl,
  })
  const service = makeService()
  t.after(() => service.close())
  const initial = service.getUiState().paths
  assert.equal(initial.syncBackupRetention, 10)
  assert.equal(initial.defaultSyncBackupRetention, 10)
  assert.equal(initial.backupsDir, join(dataDir, 'backups'))
  assert.equal(initial.syncDir, join(dataDir, 'sync'))
  const saved = await service.setStorageRoots({ syncBackupRetention: 3 })
  assert.equal(saved.paths.syncBackupRetention, 3)
  assert.equal(JSON.parse(await readFile(join(dataDir, 'storage-roots.json'), 'utf8')).syncBackupRetention, 3)
  await service.setStorageRoots({ snapshotsRoot: join(root, 'staging', 'snapshots') })
  assert.equal(service.getUiState().paths.syncBackupRetention, 3, 'saving another root keeps the retention setting')
  const reloaded = makeService()
  t.after(() => reloaded.close())
  assert.equal(reloaded.getUiState().paths.syncBackupRetention, 3)
  for (const value of [0, 101, 1.5, '3', null]) {
    await assert.rejects(
      () => service.setStorageRoots({ syncBackupRetention: value }),
      error => error.code === 'invalid_sync_backup_retention',
    )
  }
  const expected = new Map([
    ['data', dataDir],
    ['backups', join(dataDir, 'backups')],
    ['snapshots', service.getUiState().paths.snapshotsDir],
    ['transfers', service.getUiState().paths.transfersDir],
  ])
  for (const [kind, directory] of expected) {
    const state = await service.openDirectory(kind)
    assert.equal(state.paths.dataDir, dataDir)
    assert.equal((await stat(directory)).isDirectory(), true)
  }
  assert.deepEqual(opened, [...expected.values()])
  const callsBefore = opened.length
  for (const kind of ['sync', '..', '../data', '', undefined]) {
    await assert.rejects(
      () => service.openDirectory(kind),
      error => error.code === 'invalid_directory_kind',
    )
  }
  assert.equal(opened.length, callsBefore, 'disallowed or arbitrary directory kinds never reach the OS opener')
  const failing = makeService(async () => { throw new Error('no desktop') })
  t.after(() => failing.close())
  await assert.rejects(
    () => failing.openDirectory('data'),
    error => error.code === 'directory_open_failed',
  )
})

test('service stopPlan notifies the peer, resets both panels, keeps job history, and refuses during a transfer', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-stop-plan-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const alpha = await startIsolatedNode(t, 'Alpha', root)
  const beta = await startIsolatedNode(t, 'Beta', root)
  const A = alpha.service
  const B = beta.service
  const { alphaOut } = await pairMutually(alpha, beta)
  await A.sendRequest(alphaOut.pairingId)
  assert.equal(B.getUiState().incomingRequests.length, 1)
  const stamp = new Date().toISOString()

  // An active transfer protects the plan from being reset.
  A.transfers.set('active-job', {
    jobId: 'active-job', direction: 'outgoing', requestId: 'active-request', pairingId: alphaOut.pairingId,
    status: 'uploading', phase: 'uploading', createdAt: stamp, updatedAt: stamp,
    progress: {}, totals: {}, target: null, resumable: false, error: null, result: null,
  })
  await assert.rejects(A.stopPlan(), error => error.code === 'migration_busy')
  assert.equal(A.getUiState().outgoingPairings.length, 1)
  assert.equal(B.getUiState().incomingRequests.length, 1)
  A.transfers.delete('active-job')

  // Finished or failed jobs stay visible as history, but retry is disabled
  // because the pairing and request records are cleared.
  A.transfers.set('historic-job', {
    jobId: 'historic-job', direction: 'outgoing', requestId: 'hist-request', pairingId: alphaOut.pairingId,
    status: 'failed', phase: 'failed', createdAt: stamp, updatedAt: stamp,
    progress: {}, totals: {}, target: null, resumable: true, error: { code: 'upload_failed' }, result: null,
  })
  const reset = await A.stopPlan()
  assert.equal(reset.lastReset?.reason, 'local_stop')
  assert.equal(reset.lastReset?.deviceName, null)
  assert.equal(reset.listener.active, false)
  assert.equal(reset.outgoingPairings.length + reset.incomingPairings.length, 0)
  assert.equal(reset.outgoingRequests.length + reset.incomingRequests.length, 0)
  assert.equal(reset.inventory, null)
  const historic = reset.transfers.find(job => job.jobId === 'historic-job')
  assert.ok(historic, 'finished job history is preserved')
  assert.equal(historic.resumable, false)
  assert.equal(historic.flowDetached, true)

  // The peer is notified and resets its own panel too.
  await waitUntil(() => B.getUiState().lastReset?.reason === 'peer_stopped')
  const peer = B.getUiState()
  assert.equal(peer.lastReset?.deviceName, 'Alpha-PC · DSH')
  assert.equal(peer.listener.active, false)
  assert.equal(peer.outgoingPairings.length + peer.incomingPairings.length, 0)
  assert.equal(peer.outgoingRequests.length + peer.incomingRequests.length, 0)
})

test('pairing windows rotate, expire, and state never exposes the one-time code to the agent', async t => {
  let now = Date.now()
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-clock-'))
  const target = new MigrationService({
    registry: fakeRegistry([]),
    now: () => now,
    discoveryPort: 0,
    hostname: () => 'Clock-PC',
    dataDir: join(root, 'data'),
  })
  t.after(async () => {
    await target.close()
    await rm(root, { recursive: true, force: true })
  })
  let state = await target.startListening({ host: '127.0.0.1', port: 0, discoveryPort: 0 })
  const oldCode = normalizePairingCode(state.listener.pairingCode)
  const oldWindowExpiry = Date.parse(state.listener.pairingCodeExpiresAt)
  assert.equal(oldWindowExpiry - now, PAIRING_CODE_TTL_MS)

  state = target.rotatePairingCode()
  assert.notEqual(normalizePairingCode(state.listener.pairingCode), oldCode)
  assert.equal(state.listener.pairingCodeExpiresAt, new Date(now + PAIRING_CODE_TTL_MS).toISOString())

  now += PAIRING_CODE_TTL_MS + 1
  state = target.getUiState()
  assert.ok(state.listener.pairingCode)
  assert.equal(state.listener.pairingCodeExpiresAt, new Date(now + PAIRING_CODE_TTL_MS).toISOString())
  assert.equal(now - Date.parse(state.listener.pairingCodeExpiresAt) + PAIRING_CODE_TTL_MS, 0)

  const agentView = await target.readOnlyForAgent('status')
  assert.equal(JSON.stringify(agentView).includes(state.listener.pairingCode), false)
})

test('service exposes the configured plugin version in the panel state', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-version-'))
  const service = new MigrationService({
    registry: fakeRegistry([]),
    discoveryPort: 0,
    dataDir: join(root, 'data'),
    pluginVersion: '9.8.7',
  })
  t.after(async () => {
    await service.close()
    await rm(root, { recursive: true, force: true })
  })
  assert.equal(service.getUiState().pluginVersion, '9.8.7')
})

test('case-insensitive target rejects path-case collisions and rename tombstones', () => {
  const check = (paths, caseInsensitive = true) => {
    try {
      assertNoCaseInsensitiveCollisions(paths, reason => {
        const error = new Error(reason)
        error.code = 'invalid_transfer_manifest'
        throw error
      }, { caseInsensitive })
      return null
    } catch (error) {
      return error.code
    }
  }
  assert.equal(check({ files: ['docs/Readme.md', 'docs/README.md'] }), 'invalid_transfer_manifest')
  assert.equal(check({
    files: ['docs/README.md'], directories: ['docs'], deleted: ['docs/Readme.md'],
  }), 'invalid_transfer_manifest', 'a case-only rename cannot be a write plus a delete on Windows')
  assert.equal(check({
    files: ['docs/README.md'], directories: ['docs'], deleted: ['other.txt'],
  }), null)
  assert.equal(check({ files: ['a'], directories: ['A'] }), 'invalid_transfer_manifest')
  assert.equal(check({ files: ['docs/Readme.md', 'docs/README.md'] }, false), null, 'POSIX stays case-sensitive')
})

test('service allows sealed sync status responses larger than the old 2 MiB default', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-status-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  let seen = null
  const { service } = await startIsolatedNode(t, 'StatusLimit', root, {
    postJson: async options => {
      seen = options
      return { status: 200, headers: {}, body: { sealed: 'large-response' } }
    },
  })
  const result = await service._postTarget('127.0.0.1', 42819, '/v1/sync/status', { protocol: 1, sealed: 'x' }, {}, 10_000)
  assert.equal(result.status, 200)
  assert.equal(typeof seen.maxResponseBytes, 'number')
  assert.ok(seen.maxResponseBytes >= 16 * 1024 * 1024, 'a multi-workspace encrypted sync status envelope must fit the client response limit')
})
