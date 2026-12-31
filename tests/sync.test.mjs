import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, stat, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { MigrationService } from '../lib/service.js'
import { QuiesceController } from '../lib/quiesce.js'
import { fingerprintGitRepository } from '../lib/snapshot.js'

const execFileAsync = promisify(execFile)

async function git(cwd, ...args) {
  const { stdout } = await execFileAsync('git', args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, windowsHide: true })
  return stdout.trim()
}

async function put(root, relative, content) {
  const full = join(root, ...relative.split('/'))
  await mkdir(join(full, '..'), { recursive: true })
  await writeFile(full, content)
}

function fakeRegistry(workspaces) {
  const environments = new Map(workspaces.map(workspace => [workspace.defaultEnvironmentId, {
    id: workspace.defaultEnvironmentId,
    resources: [{ kind: 'dir', path: workspace.path }],
  }]))
  return {
    list: () => workspaces.map(workspace => ({
      id: workspace.id,
      title: workspace.title,
      defaultEnvironmentId: workspace.defaultEnvironmentId,
      sessionIds: workspace.sessionIds ?? [],
      sessionCount: workspace.sessionCount ?? 0,
    })),
    environments: { get: id => environments.get(id) },
  }
}

function stopAutoSync(service) {
  const sync = service.sync
  if (sync._timer) { clearInterval(sync._timer); sync._timer = null }
  if (sync._trigger) { clearTimeout(sync._trigger); sync._trigger = null }
  sync._stopWatcher()
  sync._lastReconcileAt = service.now() + 10_000_000
}

function sessionBridge(home, sourceSessions, { target = false } = {}) {
  const bridge = {
    home,
    sessions: sourceSessions,
    workspaces: new Map(),
    archived: new Set(),
    sequence: 0,
    async listSnapshots() {
      return [...this.sessions.values()].map(item => ({ header: item.header, eventCount: item.events.length, sizeBytes: 100 }))
    },
    async getWorkspaceRoots(workspaceId) {
      return [...(this.workspaces.get(workspaceId)?.sessionIds ?? [])]
    },
    async getArchivedSessionIds() { return [...this.archived] },
    async setSessionArchived(id, archived) {
      if (archived) this.archived.add(id)
      else this.archived.delete(id)
    },
    async readSession(id) {
      const found = this.sessions.get(id)
      if (!found) throw Object.assign(new Error('missing'), { code: 'not_found' })
      return structuredClone(found)
    },
    async sessionExists(id) { return this.sessions.has(id) },
    async createSession(header, events) {
      assert.equal(this.sessions.has(header.id), false)
      this.sessions.set(header.id, { header: structuredClone(header), events: structuredClone(events) })
      return { inheritedEventCount: 0 }
    },
    async appendSession(id, events) {
      const found = this.sessions.get(id)
      if (!found) throw Object.assign(new Error('missing'), { code: 'not_found' })
      if (events.length > 0 && events[0].seq !== found.events.length) {
        throw new Error(`non-contiguous sync append: expected ${found.events.length}, got ${events[0].seq}`)
      }
      const actual = structuredClone(events)
      if (this.rewriteAppendTime === true) {
        // Simulate DSH's live Session.append(), which re-envelopes inputs with
        // fresh sequence numbers and timestamps. The real bridge returns those
        // actual events so the sync baseline can hash what was really stored.
        const base = this.rewriteAppendTimeBase ?? (this.rewriteAppendTimeBase = Date.now())
        actual.forEach((event, index) => { event.time = base + index })
      }
      found.events.push(...actual)
      return this.rewriteAppendTime === true ? actual : undefined
    },
    async canAppendSession() { return target },
    async checkpointSession(id) {
      const found = this.sessions.get(id)
      return { id, header: structuredClone(found.header), events: structuredClone(found.events), directory: `virtual:${id}` }
    },
    async restoreSessionCheckpoint(checkpoint) {
      this.sessions.set(checkpoint.id, { header: structuredClone(checkpoint.header), events: structuredClone(checkpoint.events) })
    },
    async discardSessionCheckpoint() {},
    async deleteSession(id) { this.sessions.delete(id) },
    async findWorkspacesByRoot(path) {
      return [...this.workspaces.values()].filter(item => item.root === path)
        .map(item => ({ id: item.id, title: item.title, defaultEnvironmentId: item.defaultEnvironmentId }))
    },
    async createWorkspace(path, title) {
      const id = `workspace-sync-target-${++this.sequence}`
      const workspace = { id, title, defaultEnvironmentId: `env-sync-target-${this.sequence}`, root: path, sessionIds: [] }
      this.workspaces.set(id, workspace)
      return { id, title, defaultEnvironmentId: workspace.defaultEnvironmentId }
    },
    async deleteWorkspace(id) { this.workspaces.delete(id) },
    async attachSession(workspaceId, sessionId) {
      const workspace = this.workspaces.get(workspaceId)
      if (workspace && !workspace.sessionIds.includes(sessionId)) workspace.sessionIds.unshift(sessionId)
    },
    async detachSession(workspaceId, sessionId) {
      const workspace = this.workspaces.get(workspaceId)
      if (workspace) workspace.sessionIds = workspace.sessionIds.filter(id => id !== sessionId)
    },
  }
  return bridge
}

test('M1 continuous sync seeds files and sessions, hot-appends an inactive session, then catches up active work under a barrier', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-sync-'))
  const sourceRoot = join(root, 'source')
  const targetRoot = join(root, 'target')
  const sourceHome = join(root, 'source-home')
  const targetHome = join(root, 'target-home')
  await mkdir(sourceRoot, { recursive: true })
  await mkdir(targetRoot, { recursive: true })
  await mkdir(sourceHome, { recursive: true })
  await mkdir(targetHome, { recursive: true })
  await put(sourceRoot, 'README.md', 'sync initial\n')
  await put(sourceRoot, 'docs/keep.txt', 'keep me\n')
  await put(sourceRoot, '.private/secret.txt', 'MUST_NOT_SYNC\n')

  // DSH session ids are UUID-shaped. The reverse half of M2/M3 uses the
  // original source session id as its target id and manifest validation
  // enforces that shape.
  const sourceRootId = 'session-11111111-1111-4111-8111-111111111111'
  const sourceChildId = 'session-sync-source-child'
  const rootHeader = { version: 4, id: sourceRootId, createdAt: 1000, cwd: sourceRoot, isSeeded: false, delegationDepth: 0, agentPreset: 'minimal' }
  const childHeader = {
    version: 4, id: sourceChildId, createdAt: 1001, cwd: sourceRoot,
    parentSession: sourceRootId, origin: 'subagent', isSeeded: false, delegationDepth: 1, agentPreset: 'minimal',
  }
  const rootEvents = [
    { type: 'session/title', seq: 0, time: 1002, data: { title: 'Sync source root' } },
    { type: 'user/message', seq: 1, time: 1003, data: { role: 'user', source: { kind: 'user' }, id: 'sync-root-message', content: [{ type: 'text', text: 'initial root' }] } },
  ]
  const childEvents = [
    { type: 'session/title', seq: 0, time: 1004, data: { title: 'Sync source child' } },
  ]
  const sourceSessions = new Map([
    [sourceRootId, { header: rootHeader, events: rootEvents }],
    [sourceChildId, { header: childHeader, events: childEvents }],
  ])
  const activeAgents = []
  let sender
  let receiver
  t.after(async () => {
    if (sender) await sender.close()
    if (receiver) await receiver.close()
    await rm(root, { recursive: true, force: true })
  })

  const senderQuiesce = new QuiesceController({
    agents: { list: () => activeAgents },
    sessions: { list: () => [], flush: async () => {} },
    sessionPersistence: null,
  })
  const receiverQuiesce = new QuiesceController({
    agents: { list: () => [] },
    sessions: { list: () => [], flush: async () => {} },
    sessionPersistence: null,
  })
  const sourceBridge = sessionBridge(sourceHome, sourceSessions)
  sourceBridge.getWorkspaceRoots = async () => [sourceRootId]
  const targetBridge = sessionBridge(targetHome, new Map(), { target: true })
  const receiverData = join(targetHome, 'lan-migration')
  receiver = new MigrationService({
    registry: fakeRegistry([]),
    hostname: () => 'Sync-Target',
    platform: () => 'win32',
    discoveryPort: 0,
    dataDir: receiverData,
    chunkBytes: 512,
    quiesce: receiverQuiesce,
    sessionBridge: targetBridge,
  })
  sender = new MigrationService({
    registry: fakeRegistry([{
      id: 'ws-sync', title: 'Sync workspace', defaultEnvironmentId: 'env-sync',
      path: sourceRoot, sessionIds: [sourceRootId], sessionCount: 1,
    }]),
    hostname: () => 'Sync-Source',
    platform: () => 'win32',
    discoveryPort: 0,
    dataDir: join(sourceHome, 'lan-migration'),
    chunkBytes: 512,
    quiesce: senderQuiesce,
    sessionBridge: sourceBridge,
  })

  const started = await receiver.startListening({ host: '127.0.0.1', port: 0, discoveryPort: 0 })
  const paired = await sender.pairWithTarget({ address: '127.0.0.1', port: started.listener.port, code: started.listener.pairingCode })
  const pairingId = paired.outgoingPairings[0].pairingId
  receiver.approvePairing(receiver.getUiState().incomingPairings[0].pairingId)
  await sender.refresh()
  const proposed = await sender.sendRequest(pairingId, { continuous: true })
  const outgoingPlan = proposed.outgoingRequests[0]
  assert.deepEqual(outgoingPlan.plan.syncProposal, { version: 1 })
  const incoming = receiver.getUiState().incomingRequests[0]
  assert.deepEqual(incoming.plan.syncProposal, { version: 1 })
  const workspaceId = incoming.plan.workspaces[0].workspaceId
  assert.throws(
    () => receiver.approveIncoming(incoming.requestId, {
      [workspaceId]: { included: true, optional: [], sessions: false },
    }, { [workspaceId]: targetRoot }),
    error => error.code === 'sync_sessions_required',
  )
  receiver.approveIncoming(incoming.requestId, {
    [workspaceId]: { included: true, optional: [], sessions: true },
  }, { [workspaceId]: targetRoot })
  await sender.refresh()
  const syncState = await sender.startContinuousSync(outgoingPlan.requestId)
  stopAutoSync(sender)
  assert.equal(syncState.sync.outgoing.role, 'source')
  assert.equal(receiver.getUiState().sync.incoming.role, 'target')
  assert.equal(receiver.getUiState().sync.incoming.targetRoot, targetRoot)

  // The completed target batch must trigger retention cleanup. Fake older
  // sync-* backups prove the trigger while a non-sync backup stays untouched.
  await receiver.setStorageRoots({ syncBackupRetention: 2 })
  for (const name of ['sync-olda-100', 'sync-oldb-200', 'sync-oldc-300']) {
    await mkdir(join(receiverData, 'backups', name, 'files'), { recursive: true })
  }
  await mkdir(join(receiverData, 'backups', '2ce91a05-d201-4b52-b484-05798450d42f-1798330190062', 'files'), { recursive: true })
  let pruneCallsAfterBatch = 0
  const originalPrune = receiver.sync.pruneBackups.bind(receiver.sync)
  receiver.sync.pruneBackups = (...args) => {
    pruneCallsAfterBatch += 1
    return originalPrune(...args)
  }

  await sender.sync.tick()
  let sourceSync = sender.getUiState().sync.outgoing
  let targetSync = receiver.getUiState().sync.incoming
  assert.equal(sourceSync.batchSeq, 1, JSON.stringify({ error: sourceSync.lastError, status: sourceSync.status, pending: sourceSync.pendingBatch }))
  assert.equal(targetSync.batchSeq, 1)
  assert.ok(pruneCallsAfterBatch >= 1, 'a completed target batch automatically requests backup cleanup')
  if (receiver.sync._pruning) await receiver.sync._pruning
  const retainedBackups = (await readdir(join(receiverData, 'backups'), { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && /^sync-[A-Za-z0-9]+-\d+$/.test(entry.name))
    .map(entry => entry.name)
  assert.equal(retainedBackups.length, 2, 'the completed batch leaves only the newest two sync backups')
  assert.equal(retainedBackups.includes('sync-oldc-300'), true)
  assert.equal(retainedBackups.includes('sync-olda-100'), false)
  assert.equal(retainedBackups.includes('sync-oldb-200'), false)
  assert.equal((await stat(join(receiverData, 'backups', '2ce91a05-d201-4b52-b484-05798450d42f-1798330190062'))).isDirectory(), true)
  assert.equal(await readFile(join(targetRoot, 'README.md'), 'utf8'), 'sync initial\n')
  assert.equal(await readFile(join(targetRoot, 'docs', 'keep.txt'), 'utf8'), 'keep me\n')
  await assert.rejects(stat(join(targetRoot, '.private', 'secret.txt')))
  assert.equal(targetSync.sessionCount, 2)
  assert.equal(targetBridge.sessions.size, 2)
  assert.equal([...targetBridge.workspaces.values()][0].sessionIds.length, 1)
  const targetRootId = [...targetBridge.sessions.keys()].find(id => targetBridge.sessions.get(id).header.cwd === targetRoot
    && targetBridge.sessions.get(id).header.parentSession === undefined)
  assert.ok(targetRootId)
  assert.equal(targetBridge.sessions.get(targetRootId).events.length, 2)

  // A different live session keeps running: only the inactive child is eligible
  // for the session-only hot batch, and no global quiesce is taken.
  activeAgents.push({ id: sourceRootId, status: 'running', whenIdle: async () => {} })
  const acquire = senderQuiesce.acquire.bind(senderQuiesce)
  let quiesceCalls = 0
  senderQuiesce.acquire = async options => { quiesceCalls++; return acquire(options) }
  sourceSessions.get(sourceChildId).events.push({
    type: 'user/message', seq: 1, time: 1005,
    data: { role: 'user', source: { kind: 'user' }, id: 'sync-child-hot', content: [{ type: 'text', text: 'hot child while root running' }] },
  })
  await sender.sync.tick()
  assert.equal(quiesceCalls, 0, 'hot session batch does not freeze the Host')
  sourceSync = sender.getUiState().sync.outgoing
  targetSync = receiver.getUiState().sync.incoming
  assert.equal(sourceSync.batchSeq, 2, JSON.stringify({ error: sourceSync.lastError, status: sourceSync.status, pending: sourceSync.pendingBatch }))
  assert.equal(targetSync.batchSeq, 2)
  const targetChild = [...targetBridge.sessions.values()].find(item => item.header.parentSession === targetRootId)
  assert.ok(targetChild)
  assert.equal(targetChild.events.length, 2)
  assert.equal(targetChild.events[1].data.id, 'sync-child-hot')
  assert.equal(targetBridge.sessions.get(targetRootId).events.length, 2)

  // Once all agents are idle, the barrier catches up the active session and
  // the changed/deleted files in one batch.
  activeAgents.length = 0
  const childTargetId = [...targetBridge.sessions.entries()].find(([, item]) => item.header.parentSession === targetRootId)?.[0]
  sourceSessions.get(sourceRootId).events.push({
    type: 'user/message', seq: 2, time: 1006,
    data: { role: 'user', source: { kind: 'user' }, id: 'sync-root-after-idle', content: [{ type: 'text', text: 'root after idle' }] },
  })
  await put(sourceRoot, 'README.md', 'sync updated\n')
  await put(sourceRoot, 'docs/new.md', 'new file\n')
  await rm(join(sourceRoot, 'docs', 'keep.txt'))
  sender.sync._markFileDirty()
  await sender.sync.tick()
  sourceSync = sender.getUiState().sync.outgoing
  targetSync = receiver.getUiState().sync.incoming
  assert.equal(sourceSync.batchSeq, 3)
  assert.equal(targetSync.batchSeq, 3)
  assert.ok(quiesceCalls >= 1, 'barrier batch takes the normal quiesce path')
  assert.equal(await readFile(join(targetRoot, 'README.md'), 'utf8'), 'sync updated\n')
  assert.equal(await readFile(join(targetRoot, 'docs', 'new.md'), 'utf8'), 'new file\n')
  await assert.rejects(stat(join(targetRoot, 'docs', 'keep.txt')))
  assert.equal(targetBridge.sessions.get(targetRootId).events.length, 3)
  assert.equal(targetBridge.sessions.get(targetRootId).events[2].data.id, 'sync-root-after-idle')
  assert.equal(targetBridge.sessions.get(childTargetId).events.length, 2)
  const rootState = sender.getUiState().sync.outgoing
  assert.equal(rootState.targetWorkspaceId, [...targetBridge.workspaces.values()][0].id)
  assert.ok(rootState.lastSuccessAt)
  assert.equal(rootState.lastError, null)
})

test('M1 sync tombstones deleted top-level files and whole top-level directories once a baseline exists', async t => {
  const h = await createSyncHarness(t, {
    files: { 'README.md': 'sync v1\n', 'docs/keep.txt': 'keep me\n', 'top.txt': 'top\n' },
  })
  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  stopAutoSync(h.sender)
  assert.equal(h.sender.getUiState().sync.outgoing.batchSeq, 1)
  assert.equal(await readFile(join(h.targetRoot, 'top.txt'), 'utf8'), 'top\n')
  assert.equal(await readFile(join(h.targetRoot, 'docs', 'keep.txt'), 'utf8'), 'keep me\n')

  await rm(join(h.sourceRoot, 'top.txt'))
  await rm(join(h.sourceRoot, 'docs'), { recursive: true, force: true })
  h.sender.sync._markFileDirty()
  await h.sender.sync.tick()
  const outgoing = h.sender.getUiState().sync.outgoing
  assert.equal(outgoing.batchSeq, 2, JSON.stringify({ error: outgoing.lastError, pending: outgoing.pendingBatch }))
  assert.equal(outgoing.lastError, null)
  await assert.rejects(stat(join(h.targetRoot, 'top.txt')))
  await assert.rejects(stat(join(h.targetRoot, 'docs', 'keep.txt')))
  assert.equal(h.receiver.getUiState().sync.incoming.batchSeq, 2)
})

test('M1 sync propagates a permission-only change without a content change', async t => {
  const h = await createSyncHarness(t)
  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  stopAutoSync(h.sender)
  const sourceFile = join(h.sourceRoot, 'README.md')
  const targetFile = join(h.targetRoot, 'README.md')
  assert.equal((await stat(targetFile)).mode & 0o777, (await stat(sourceFile)).mode & 0o777)

  await chmod(sourceFile, 0o444)
  h.sender.sync._markFileDirty()
  await h.sender.sync.tick()
  let outgoing = h.sender.getUiState().sync.outgoing
  assert.equal(outgoing.batchSeq, 2, JSON.stringify({ error: outgoing.lastError, pending: outgoing.pendingBatch }))
  assert.equal(outgoing.lastError, null)
  assert.equal((await stat(targetFile)).mode & 0o777, 0o444, 'read-only mode is propagated even when content is unchanged')

  await chmod(sourceFile, 0o644)
  h.sender.sync._markFileDirty()
  await h.sender.sync.tick()
  outgoing = h.sender.getUiState().sync.outgoing
  assert.equal(outgoing.batchSeq, 3, JSON.stringify({ error: outgoing.lastError, pending: outgoing.pendingBatch }))
  assert.ok(((await stat(targetFile)).mode & 0o222) !== 0, 'restoring the write bit is propagated too')
})

test('M1 target state persistence failure is not acknowledged and the source recovers from target status', async t => {
  const h = await createSyncHarness(t)
  await enrollContinuousSync(h)
  const originalSave = h.receiver.sync._saveIncoming.bind(h.receiver.sync)
  let failSaves = true
  h.receiver.sync._saveIncoming = async () => {
    if (failSaves) throw Object.assign(new Error('simulated disk full'), { code: 'ENOSPC' })
    return originalSave()
  }
  await h.sender.sync.tick()
  stopAutoSync(h.sender)
  stopAutoSync(h.receiver)
  const sourceAfterFailure = h.sender.getUiState().sync.outgoing
  assert.equal(sourceAfterFailure.batchSeq, 0)
  assert.ok(sourceAfterFailure.pendingBatch, 'source keeps the pending batch instead of confirming it')
  assert.equal(sourceAfterFailure.lastError?.code, 'sync_target_state_persist_failed')
  assert.equal(h.receiver.getUiState().sync.incoming.batchSeq, 1, 'target applied the batch in memory')
  assert.equal(h.receiver.getUiState().sync.incoming.lastError?.code, 'sync_target_state_persist_failed')

  failSaves = false
  h.sender.sync.outgoing.retryAt = 0
  await h.sender.sync.tick()
  stopAutoSync(h.sender)
  const recovered = h.sender.getUiState().sync.outgoing
  assert.equal(recovered.batchSeq, 1, JSON.stringify({ error: recovered.lastError, pending: recovered.pendingBatch }))
  assert.equal(recovered.lastError, null)
  assert.equal(recovered.pendingBatch, null)
  assert.equal(h.receiver.getUiState().sync.incoming.batchSeq, 1)
  const incomingPath = join(h.targetHome, 'lan-migration', 'sync', 'incoming.json')
  let persisted
  for (let attempt = 0; attempt < 40; attempt++) {
    persisted = JSON.parse(await readFile(incomingPath, 'utf8'))
    if (persisted.batchSeq === 1) break
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  assert.equal(persisted.batchSeq, 1, 'the target retries persistence in the background after recovery')
})

async function createSyncHarness(t, { files = { 'README.md': 'sync v1\n' }, workspaceTitle = 'Sync workspace', returnReceipt = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-sync-'))
  const sourceRoot = join(root, 'source')
  const targetRoot = join(root, 'target')
  const sourceHome = join(root, 'source-home')
  const targetHome = join(root, 'target-home')
  for (const dir of [sourceRoot, targetRoot, sourceHome, targetHome]) await mkdir(dir, { recursive: true })
  for (const [relative, content] of Object.entries(files)) await put(sourceRoot, relative, content)
  // DSH session ids are UUID-shaped. The reverse half of M2/M3 uses the
  // original source session id as its target id and manifest validation
  // enforces that shape.
  const sourceRootId = 'session-11111111-1111-4111-8111-111111111111'
  const rootHeader = { version: 4, id: sourceRootId, createdAt: 1000, cwd: sourceRoot, isSeeded: false, delegationDepth: 0, agentPreset: 'minimal' }
  const rootEvents = [
    { type: 'session/title', seq: 0, time: 1002, data: { title: 'Sync source root' } },
    { type: 'user/message', seq: 1, time: 1003, data: { role: 'user', source: { kind: 'user' }, id: 'sync-root-message', content: [{ type: 'text', text: 'initial root' }] } },
  ]
  const sourceSessions = new Map([[sourceRootId, { header: rootHeader, events: rootEvents }]])
  const activeAgents = []
  const senderQuiesce = new QuiesceController({
    agents: { list: () => activeAgents },
    sessions: { list: () => [], flush: async () => {} },
    sessionPersistence: null,
  })
  const receiverQuiesce = new QuiesceController({
    agents: { list: () => [] },
    sessions: { list: () => [], flush: async () => {} },
    sessionPersistence: null,
  })
  const sourceBridge = sessionBridge(sourceHome, sourceSessions)
  sourceBridge.getWorkspaceRoots = async () => [sourceRootId]
  const targetBridge = sessionBridge(targetHome, new Map(), { target: true })
  if (returnReceipt) {
    // Simulate a workspace restored by an earlier forward migration: its
    // receipt marks it as return-sync capable, but a continuous proposal must
    // not become a return-sync batch.
    const receiptsDir = join(sourceHome, 'lan-migration', 'receipts')
    await mkdir(receiptsDir, { recursive: true })
    await writeFile(join(receiptsDir, 'lineage-sync-test.json'), JSON.stringify({
      version: 1,
      lineageId: 'lineage-sync-test',
      workspaces: [{
        targetWorkspaceId: 'ws-sync',
        targetRootPath: sourceRoot,
        originalWorkspaceId: 'ws-original',
        originalRootPath: 'F:\\original-workspace',
        files: [],
      }],
      sessions: [],
    }))
  }
  const registry = fakeRegistry([{
    id: 'ws-sync', title: workspaceTitle, defaultEnvironmentId: 'env-sync',
    path: sourceRoot, sessionIds: [sourceRootId], sessionCount: 1,
  }])
  const buildReceiver = () => new MigrationService({
    registry: fakeRegistry([]),
    hostname: () => 'Sync-Target',
    platform: () => 'win32',
    discoveryPort: 0,
    dataDir: join(targetHome, 'lan-migration'),
    chunkBytes: 512,
    quiesce: receiverQuiesce,
    sessionBridge: targetBridge,
  })
  const buildSender = () => new MigrationService({
    registry,
    hostname: () => 'Sync-Source',
    platform: () => 'win32',
    discoveryPort: 0,
    dataDir: join(sourceHome, 'lan-migration'),
    chunkBytes: 512,
    quiesce: senderQuiesce,
    sessionBridge: sourceBridge,
  })
  const harness = {
    root, sourceRoot, targetRoot, sourceHome, targetHome,
    sourceSessions, sourceRootId, targetBridge, activeAgents,
    senderQuiesce, receiverQuiesce,
    receiver: buildReceiver(), sender: buildSender(), buildReceiver, buildSender,
  }
  t.after(async () => {
    for (const service of [harness.sender, harness.receiver]) {
      try { await service?.close() } catch {}
    }
    await rm(root, { recursive: true, force: true })
  })
  return harness
}

async function enrollContinuousSync(h) {
  const started = await h.receiver.startListening({ host: '127.0.0.1', port: 0, discoveryPort: 0 })
  const paired = await h.sender.pairWithTarget({ address: '127.0.0.1', port: started.listener.port, code: started.listener.pairingCode })
  const pairingId = paired.outgoingPairings[0].pairingId
  h.receiver.approvePairing(h.receiver.getUiState().incomingPairings[0].pairingId)
  await h.sender.refresh()
  const proposed = await h.sender.sendRequest(pairingId, { continuous: true })
  const outgoingPlan = proposed.outgoingRequests[0]
  h.lastProposalPlan = outgoingPlan.plan
  assert.equal(outgoingPlan.plan.syncProposal?.version, 1)
  assert.throws(
    () => h.sender.startMigration(outgoingPlan.requestId),
    error => error.code === 'sync_proposal_requires_continuous',
    'a continuous proposal cannot be started through the one-shot migration path',
  )
  const incoming = h.receiver.getUiState().incomingRequests[0]
  const workspaceId = incoming.plan.workspaces[0].workspaceId
  h.receiver.approveIncoming(incoming.requestId, {
    [workspaceId]: { included: true, optional: [], sessions: true },
  }, { [workspaceId]: h.targetRoot })
  await h.sender.refresh()
  await h.sender.startContinuousSync(outgoingPlan.requestId)
  stopAutoSync(h.sender)
  return h.sender.getUiState().sync.outgoing.syncId
}

const waitUntil = async (read, done, label, timeoutMs = 10_000) => {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    last = read()
    if (done(last)) return last
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`timed out waiting for ${label}: ${JSON.stringify(last)}`)
}

test('M1 continuous sync adopts a committed batch after the completion response is lost', async t => {
  const h = await createSyncHarness(t)
  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  assert.equal(h.sender.getUiState().sync.outgoing.batchSeq, 1)
  await put(h.sourceRoot, 'README.md', 'sync v2\n')
  h.sender.sync._markFileDirty()
  const originalPost = h.sender._postTarget.bind(h.sender)
  let lost = false
  h.sender._postTarget = async (address, port, path, body, headers, timeoutMs) => {
    const response = await originalPost(address, port, path, body, headers, timeoutMs)
    if (path === '/v1/sync/complete' && !lost) {
      lost = true
      throw Object.assign(new Error('simulated lost response'), { code: 'ETIMEDOUT' })
    }
    return response
  }
  await h.sender.sync.tick()
  h.sender._postTarget = originalPost
  assert.equal(lost, true)
  // The target committed batch 2, but the source never saw the response.
  assert.equal(h.receiver.getUiState().sync.incoming.batchSeq, 2)
  assert.equal(await readFile(join(h.targetRoot, 'README.md'), 'utf8'), 'sync v2\n')
  let sourceSync = h.sender.getUiState().sync.outgoing
  assert.equal(sourceSync.batchSeq, 1)
  assert.equal(sourceSync.pendingBatch?.batchSeq, 2)
  assert.equal(sourceSync.lastError?.code, 'sync_complete_failed')
  assert.equal(sourceSync.status, 'retrying')
  assert.ok(h.sender.sync.outgoing.retryAt > 0)
  // The next attempt asks the target for its cursor and adopts the committed batch.
  h.sender.sync.outgoing.retryAt = 0
  await h.sender.sync.tick()
  sourceSync = h.sender.getUiState().sync.outgoing
  assert.equal(sourceSync.batchSeq, 2)
  assert.equal(sourceSync.pendingBatch, null)
  assert.equal(sourceSync.lastError, null)
  assert.equal(sourceSync.status, 'synced')
  assert.equal(h.receiver.getUiState().sync.incoming.batchSeq, 2)
})

test('M1 continuous sync backs off while the target is paused and catches up after resume', async t => {
  const h = await createSyncHarness(t)
  const syncId = await enrollContinuousSync(h)
  await h.sender.sync.tick()
  assert.equal(h.sender.getUiState().sync.outgoing.batchSeq, 1)
  await h.receiver.setSyncPaused(syncId, true)
  assert.equal(h.receiver.getUiState().sync.incoming.status, 'paused')
  await put(h.sourceRoot, 'README.md', 'sync v3\n')
  h.sender.sync._markFileDirty()
  await h.sender.sync.tick()
  let sourceSync = h.sender.getUiState().sync.outgoing
  assert.equal(sourceSync.batchSeq, 1)
  assert.equal(sourceSync.lastError?.code, 'sync_paused')
  assert.equal(sourceSync.status, 'retrying')
  assert.equal(h.receiver.getUiState().sync.incoming.batchSeq, 1)
  assert.equal(await readFile(join(h.targetRoot, 'README.md'), 'utf8'), 'sync v1\n')
  await h.receiver.setSyncPaused(syncId, false)
  h.sender.sync.outgoing.retryAt = 0
  await h.sender.sync.tick()
  sourceSync = h.sender.getUiState().sync.outgoing
  assert.equal(sourceSync.batchSeq, 2)
  assert.equal(sourceSync.lastError, null)
  assert.equal(h.receiver.getUiState().sync.incoming.batchSeq, 2)
  assert.equal(await readFile(join(h.targetRoot, 'README.md'), 'utf8'), 'sync v3\n')
})

test('M1 continuous sync relationships, keys and cursors survive a service restart', async t => {
  const h = await createSyncHarness(t)
  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  assert.equal(h.sender.getUiState().sync.outgoing.batchSeq, 1)
  await put(h.sourceRoot, 'README.md', 'sync after restart\n')
  await h.sender.close()
  await h.receiver.close()
  // Recreate both services on the same data directories. The target resumes
  // its saved listener and the source re-reads its cursor and keys.
  h.receiver = h.buildReceiver()
  h.receiver.startBackground()
  h.sender = h.buildSender()
  h.sender.startBackground()
  stopAutoSync(h.sender)
  await waitUntil(() => h.receiver.getUiState().listener, listener => listener.active === true, 'target listener')
  assert.equal(h.receiver.getUiState().sync.incoming.batchSeq, 1)
  assert.equal(h.sender.getUiState().sync.outgoing.batchSeq, 1)
  assert.equal(h.sender.getUiState().sync.outgoing.status, 'dirty')
  await h.sender.sync.tick()
  const sourceSync = h.sender.getUiState().sync.outgoing
  assert.equal(sourceSync.batchSeq, 2)
  assert.equal(sourceSync.lastError, null)
  assert.equal(h.receiver.getUiState().sync.incoming.batchSeq, 2)
  assert.equal(await readFile(join(h.targetRoot, 'README.md'), 'utf8'), 'sync after restart\n')
})

test('M1 continuous sync captures and updates nested Git repositories and backs up the target repository before replacement', async t => {
  const h = await createSyncHarness(t, { files: { 'README.md': 'sync v1\n' } })
  const sourceRepo = join(h.sourceRoot, 'project')
  const targetRepo = join(h.targetRoot, 'project')
  await mkdir(sourceRepo, { recursive: true })
  await git(sourceRepo, 'init')
  await git(sourceRepo, 'symbolic-ref', 'HEAD', 'refs/heads/main')
  await git(sourceRepo, 'config', 'user.name', 'Sync Git Test')
  await git(sourceRepo, 'config', 'user.email', 'sync-git@example.invalid')
  await git(sourceRepo, 'config', 'core.autocrlf', 'false')
  await put(sourceRepo, 'tracked.txt', 'base\n')
  await git(sourceRepo, 'add', '.')
  await git(sourceRepo, '-c', 'commit.gpgsign=false', 'commit', '-m', 'initial')
  const firstHead = await git(sourceRepo, 'rev-parse', 'HEAD')
  await git(sourceRepo, 'branch', 'feature')
  await git(sourceRepo, 'tag', 'v1')
  await put(sourceRepo, 'notes/untracked.txt', 'untracked from source\n')
  await put(sourceRepo, 'tracked.txt', 'base\nworktree modification\n')

  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  let sourceSync = h.sender.getUiState().sync.outgoing
  assert.equal(sourceSync.batchSeq, 1, JSON.stringify(sourceSync.lastError))
  assert.equal(sourceSync.lastError, null)
  assert.equal(await readFile(join(targetRepo, 'tracked.txt'), 'utf8'), 'base\nworktree modification\n')
  assert.equal(await readFile(join(targetRepo, 'notes', 'untracked.txt'), 'utf8'), 'untracked from source\n')
  assert.equal(await git(targetRepo, 'rev-parse', 'HEAD'), firstHead)
  assert.equal(await git(targetRepo, 'branch', '--list', 'feature').then(value => value.trim()), 'feature')

  stopAutoSync(h.sender)
  await put(sourceRepo, 'tracked.txt', 'committed v2\n')
  await put(sourceRepo, 'new-file.txt', 'new in second commit\n')
  await git(sourceRepo, 'add', '.')
  await git(sourceRepo, '-c', 'commit.gpgsign=false', 'commit', '-m', 'second')
  const secondHead = await git(sourceRepo, 'rev-parse', 'HEAD')
  await put(sourceRepo, 'notes/untracked.txt', 'untracked updated\n')
  h.sender.sync._markFileDirty()
  await h.sender.sync.tick()
  sourceSync = h.sender.getUiState().sync.outgoing
  assert.equal(sourceSync.batchSeq, 2, JSON.stringify(sourceSync.lastError))
  assert.equal(sourceSync.lastError, null)
  assert.equal(await git(targetRepo, 'rev-parse', 'HEAD'), secondHead)
  assert.equal(await readFile(join(targetRepo, 'tracked.txt'), 'utf8'), 'committed v2\n')
  assert.equal(await readFile(join(targetRepo, 'new-file.txt'), 'utf8'), 'new in second commit\n')
  assert.equal(await readFile(join(targetRepo, 'notes', 'untracked.txt'), 'utf8'), 'untracked updated\n')

  const backupRoot = join(h.targetHome, 'lan-migration', 'backups')
  const backupDirs = (await readdir(backupRoot, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name)
  let repoBackupFound = false
  for (const name of backupDirs) {
    let manifest
    try {
      manifest = JSON.parse(await readFile(join(backupRoot, name, 'backup-manifest.json'), 'utf8'))
    } catch { continue }
    if ((manifest.replacedRepositories ?? []).some(record => record.relativePath === 'project')) {
      repoBackupFound = true
      const backupPath = manifest.replacedRepositories.find(record => record.relativePath === 'project').backupPath
      assert.equal(await readFile(join(backupPath, 'tracked.txt'), 'utf8'), 'base\nworktree modification\n')
    }
  }
  assert.equal(repoBackupFound, true, 'the replaced target Git repository is backed up before a later sync replacement')
})

test('M1 idle ticks and periodic reconcile skip freeze, snapshot and backups when nothing changed', async t => {
  const h = await createSyncHarness(t)
  await seedNestedGitRepo(h)
  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  assert.equal(h.sender.getUiState().sync.outgoing.batchSeq, 1)
  const outgoing = JSON.parse(await readFile(join(h.sourceHome, 'lan-migration', 'sync', 'outgoing.json'), 'utf8'))
  assert.equal(outgoing.workspaces[0].gitRepositories?.length, 1, 'the source remembers the captured Git probe baseline')
  assert.match(outgoing.workspaces[0].gitRepositories[0].probeDigest, /^[a-f0-9]{64}$/)
  await new Promise(resolve => setTimeout(resolve, 200))

  const backupRoot = join(h.targetHome, 'lan-migration', 'backups')
  const backupsBefore = (await readdir(backupRoot)).sort()
  let quiesceAcquires = 0
  const originalAcquire = h.senderQuiesce.acquire.bind(h.senderQuiesce)
  h.senderQuiesce.acquire = async (...args) => {
    quiesceAcquires += 1
    return await originalAcquire(...args)
  }
  let snapshots = 0
  const originalCreateSnapshot = h.sender._createSnapshot.bind(h.sender)
  h.sender._createSnapshot = async spec => {
    snapshots += 1
    return await originalCreateSnapshot(spec)
  }

  await h.sender.sync.tick()
  assert.equal(snapshots, 0, 'an idle tick does not serialize an empty session-only snapshot')
  // A watcher notification may be stale by the time the loop runs; the probe
  // must clear it without freezing the source or creating another snapshot.
  h.sender.sync._markFileDirty()
  await h.sender.sync.tick()
  assert.equal(quiesceAcquires, 0, 'an unchanged watcher notification does not acquire the tool guard')
  // Simulate the five-minute reconcile interval that used to force a barrier.
  h.sender.sync._lastReconcileAt = h.sender.now() - 6 * 60_000
  await h.sender.sync.tick()
  assert.equal(quiesceAcquires, 0, 'periodic reconciliation of unchanged sources does not freeze tools')
  assert.equal(snapshots, 0, 'periodic reconciliation does not create a snapshot when metadata and Git probes match')
  assert.equal(h.sender.getUiState().sync.outgoing.batchSeq, 1)
  assert.deepEqual((await readdir(backupRoot)).sort(), backupsBefore, 'no target backup directory is created for an unchanged reconcile')
  const snapshotDirs = (await readdir(h.sender.snapshotsRoot, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && entry.name.startsWith('sync-'))
  assert.equal(snapshotDirs.length, 0, 'no unused sync snapshot is left behind')
})

test('M1 changing a regular file does not resend or back up unchanged nested Git repositories', async t => {
  const h = await createSyncHarness(t)
  await seedNestedGitRepo(h)
  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  assert.equal(h.sender.getUiState().sync.outgoing.batchSeq, 1)
  await new Promise(resolve => setTimeout(resolve, 150))
  const incomingPath = join(h.targetHome, 'lan-migration', 'sync', 'incoming.json')
  const before = JSON.parse(await readFile(incomingPath, 'utf8'))
  const beforeDigest = before.workspaces[0].gitRepositories[0].digest
  const backupRoot = join(h.targetHome, 'lan-migration', 'backups')
  const backupsBefore = new Set(await readdir(backupRoot))

  await put(h.sourceRoot, 'README.md', 'sync changed outside the repository\n')
  h.sender.sync._markFileDirty()
  await h.sender.sync.tick()
  const outgoing = h.sender.getUiState().sync.outgoing
  assert.equal(outgoing.batchSeq, 2, JSON.stringify(outgoing.lastError))
  const addedBackups = (await readdir(backupRoot)).filter(name => !backupsBefore.has(name))
  assert.equal(addedBackups.length, 1)
  const backup = JSON.parse(await readFile(join(backupRoot, addedBackups[0], 'backup-manifest.json'), 'utf8'))
  assert.deepEqual(backup.overwrittenFiles.map(record => record.relativePath).sort(), ['README.md'])
  assert.deepEqual(backup.replacedRepositories, [], 'the unchanged repository is not replaced or backed up')
  const incoming = JSON.parse(await readFile(incomingPath, 'utf8'))
  assert.equal(incoming.workspaces[0].gitRepositories?.length, 1)
  assert.equal(incoming.workspaces[0].gitRepositories[0].digest, beforeDigest,
    'the target keeps the verified Git baseline without re-fingerprinting every repository')
  assert.equal(await readFile(join(h.targetRoot, 'repo', 'README.md'), 'utf8'), 'git repo v1\n')
})

test('M1 source snapshot cleanup removes only unreferenced sync directories and keeps a pending batch', async t => {
  const h = await createSyncHarness(t)
  await enrollContinuousSync(h)
  const orphan = join(h.sender.snapshotsRoot, `sync-${'a'.repeat(24)}`)
  const pending = join(h.sender.snapshotsRoot, `sync-${'b'.repeat(24)}`)
  await mkdir(orphan, { recursive: true })
  await mkdir(pending, { recursive: true })
  await writeFile(join(orphan, 'manifest.json'), '{}')
  await writeFile(join(pending, 'manifest.json'), '{}')
  h.sender.sync.outgoing.pendingBatch = { snapshotDir: pending }
  const result = await h.sender.sync.pruneOrphanSnapshots()
  assert.equal(result.removed, 1)
  await assert.rejects(stat(orphan))
  await stat(pending)
})

test('M1 a session-only batch appends history without creating an empty target backup directory', async t => {
  const h = await createSyncHarness(t)
  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  assert.equal(h.sender.getUiState().sync.outgoing.batchSeq, 1)
  const backupRoot = join(h.targetHome, 'lan-migration', 'backups')
  const backupsBefore = (await readdir(backupRoot)).sort()
  h.sourceSessions.get(h.sourceRootId).events.push({
    type: 'user/message', seq: 2, time: 1004,
    data: { role: 'user', source: { kind: 'user' }, id: 'session-only-append', content: [{ type: 'text', text: 'session-only delta' }] },
  })
  await h.sender.sync.tick()
  const outgoing = h.sender.getUiState().sync.outgoing
  assert.equal(outgoing.batchSeq, 2, JSON.stringify(outgoing.lastError))
  assert.equal(h.receiver.getUiState().sync.incoming.batchSeq, 2)
  assert.deepEqual((await readdir(backupRoot)).sort(), backupsBefore,
    'a batch with no target file or repository mutation does not allocate a backup directory')
})

test('M1 changing one nested Git repository does not resend or back up an unchanged sibling', async t => {
  const h = await createSyncHarness(t)
  await seedNestedGitRepo(h, 'first', 'first.txt', 'first v1\n')
  await seedNestedGitRepo(h, 'second', 'second.txt', 'second v1\n')
  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  assert.equal(h.sender.getUiState().sync.outgoing.batchSeq, 1)
  await new Promise(resolve => setTimeout(resolve, 150))
  const incomingPath = join(h.targetHome, 'lan-migration', 'sync', 'incoming.json')
  const before = new Map(JSON.parse(await readFile(incomingPath, 'utf8')).workspaces[0].gitRepositories.map(item => [item.repoPath, item.digest]))
  const backupRoot = join(h.targetHome, 'lan-migration', 'backups')
  const backupsBefore = new Set(await readdir(backupRoot))

  await put(h.sourceRoot, 'first/first.txt', 'first v2\n')
  h.sender.sync._markFileDirty()
  await h.sender.sync.tick()
  const outgoing = h.sender.getUiState().sync.outgoing
  assert.equal(outgoing.batchSeq, 2, JSON.stringify(outgoing.lastError))
  const addedBackups = (await readdir(backupRoot)).filter(name => !backupsBefore.has(name))
  assert.equal(addedBackups.length, 1)
  const backup = JSON.parse(await readFile(join(backupRoot, addedBackups[0], 'backup-manifest.json'), 'utf8'))
  assert.deepEqual(backup.replacedRepositories, [],
    'a worktree-only change updates the existing repository instead of replacing it')
  assert.deepEqual(backup.overwrittenFiles.map(record => record.relativePath), ['first/first.txt'])
  assert.deepEqual(backup.incrementalRepositories.map(record => record.relativePath), ['first'])
  const incoming = new Map(JSON.parse(await readFile(incomingPath, 'utf8')).workspaces[0].gitRepositories.map(item => [item.repoPath, item.digest]))
  assert.notEqual(incoming.get('first'), before.get('first'))
  assert.equal(incoming.get('second'), before.get('second'), 'the unchanged sibling keeps its target baseline')
  assert.equal(await readFile(join(h.targetRoot, 'first', 'first.txt'), 'utf8'), 'first v2\n')
  assert.equal(await readFile(join(h.targetRoot, 'second', 'second.txt'), 'utf8'), 'second v1\n')
})

test('M1 a legacy source Git baseline is adopted from the target without recapturing unchanged repositories', async t => {
  const h = await createSyncHarness(t)
  await seedNestedGitRepo(h, 'first', 'first.txt', 'first v1\n')
  await seedNestedGitRepo(h, 'second', 'second.txt', 'second v1\n')
  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  assert.equal(h.sender.getUiState().sync.outgoing.batchSeq, 1)
  await new Promise(resolve => setTimeout(resolve, 150))

  // Simulate an outgoing relationship written by 0.16.16: it has no source
  // probe baseline or bootstrap marker, while the target already has verified
  // content fingerprints for both repositories.
  for (const workspace of h.sender.sync.outgoing.workspaces) delete workspace.gitRepositories
  delete h.sender.sync.outgoing.gitBaselineVersion
  await h.sender.sync._saveOutgoing()
  h.sender.sync._lastGitBootstrapAttemptAt = 0

  const backupRoot = join(h.targetHome, 'lan-migration', 'backups')
  const backupsBefore = (await readdir(backupRoot)).sort()
  let quiesceAcquires = 0
  const originalAcquire = h.senderQuiesce.acquire.bind(h.senderQuiesce)
  h.senderQuiesce.acquire = async (...args) => {
    quiesceAcquires += 1
    return await originalAcquire(...args)
  }
  h.sender.sync._markFileDirty()
  await h.sender.sync.tick()
  assert.equal(quiesceAcquires, 0, 'matching target fingerprints avoid a needless full barrier')
  assert.equal(h.sender.getUiState().sync.outgoing.batchSeq, 1)
  assert.deepEqual((await readdir(backupRoot)).sort(), backupsBefore)
  const adopted = h.sender.sync.outgoing.workspaces[0].gitRepositories ?? []
  assert.equal(adopted.length, 2)
  assert.equal(adopted.every(repo => typeof repo.probeDigest === 'string'), true)
  assert.equal(adopted.every(repo => repo.version === 2 && Array.isArray(repo.files)), true,
    'an unchanged repository gets its per-file worktree baseline without reading file contents')
  assert.equal(h.sender.sync.outgoing.gitBaselineVersion, 1)

  await put(h.sourceRoot, 'first/first.txt', 'first v2\n')
  h.sender.sync._markFileDirty()
  await h.sender.sync.tick()
  assert.equal(h.sender.getUiState().sync.outgoing.batchSeq, 2, JSON.stringify(h.sender.getUiState().sync.outgoing.lastError))
  const addedBackups = (await readdir(backupRoot)).filter(name => !backupsBefore.includes(name))
  assert.equal(addedBackups.length, 1)
  const backup = JSON.parse(await readFile(join(backupRoot, addedBackups[0], 'backup-manifest.json'), 'utf8'))
  assert.deepEqual(backup.replacedRepositories, [])
  assert.deepEqual(backup.overwrittenFiles.map(record => record.relativePath), ['first/first.txt'])
  assert.deepEqual(backup.incrementalRepositories.map(record => record.relativePath), ['first'])
  assert.equal(await readFile(join(h.targetRoot, 'second', 'second.txt'), 'utf8'), 'second v1\n')
})

test('M1 hot session append stops safely when the standby target session was used locally', async t => {
  const h = await createSyncHarness(t)
  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  assert.equal(h.sender.getUiState().sync.outgoing.batchSeq, 1)
  const targetRootId = [...h.targetBridge.sessions.keys()][0]
  assert.equal(h.targetBridge.sessions.get(targetRootId).events.length, 2)
  // Someone continued the session on the standby target. The next source
  // suffix must not overwrite it and must stop for re-establishment.
  h.targetBridge.sessions.get(targetRootId).events.push({
    type: 'user/message', seq: 2, time: 2000,
    data: { role: 'user', source: { kind: 'user' }, id: 'target-local-use', content: [{ type: 'text', text: 'edited on target' }] },
  })
  h.sourceSessions.get(h.sourceRootId).events.push({
    type: 'user/message', seq: 2, time: 2001,
    data: { role: 'user', source: { kind: 'user' }, id: 'source-after-target-use', content: [{ type: 'text', text: 'new source event' }] },
  })
  await h.sender.sync.tick()
  const sourceSync = h.sender.getUiState().sync.outgoing
  assert.equal(sourceSync.batchSeq, 1)
  assert.equal(sourceSync.status, 'blocked')
  assert.equal(sourceSync.paused, true)
  assert.equal(sourceSync.lastError?.code, 'sync_target_session_diverged')
  assert.equal(h.receiver.getUiState().sync.incoming.batchSeq, 1)
  assert.equal(h.receiver.getUiState().sync.incoming.lastError?.code, 'sync_target_session_diverged')
  // The target's local event is preserved, not overwritten or truncated.
  assert.equal(h.targetBridge.sessions.get(targetRootId).events.length, 3)
  assert.equal(h.targetBridge.sessions.get(targetRootId).events[2].data.id, 'target-local-use')
})

test('M1 enrollment reuses persisted pending keys after the target committed but the reply was lost', async t => {
  const h = await createSyncHarness(t)
  const started = await h.receiver.startListening({ host: '127.0.0.1', port: 0, discoveryPort: 0 })
  const paired = await h.sender.pairWithTarget({ address: '127.0.0.1', port: started.listener.port, code: started.listener.pairingCode })
  const pairingId = paired.outgoingPairings[0].pairingId
  h.receiver.approvePairing(h.receiver.getUiState().incomingPairings[0].pairingId)
  await h.sender.refresh()
  const proposed = await h.sender.sendRequest(pairingId, { continuous: true })
  const requestId = proposed.outgoingRequests[0].requestId
  const incoming = h.receiver.getUiState().incomingRequests[0]
  const workspaceId = incoming.plan.workspaces[0].workspaceId
  h.receiver.approveIncoming(incoming.requestId, {
    [workspaceId]: { included: true, optional: [], sessions: true },
  }, { [workspaceId]: h.targetRoot })
  await h.sender.refresh()
  const originalPost = h.sender._postTarget.bind(h.sender)
  let lost = false
  h.sender._postTarget = async (address, port, path, body, headers, timeoutMs) => {
    const response = await originalPost(address, port, path, body, headers, timeoutMs)
    if (path === '/v1/sync/enroll' && !lost) {
      lost = true
      throw Object.assign(new Error('simulated lost enrollment reply'), { code: 'ETIMEDOUT' })
    }
    return response
  }
  await assert.rejects(
    () => h.sender.startContinuousSync(requestId),
    error => error.code === 'sync_enroll_failed',
  )
  h.sender._postTarget = originalPost
  assert.equal(lost, true)
  assert.equal(h.sender.getUiState().sync.outgoing, null)
  assert.ok(h.receiver.getUiState().sync.incoming, 'target already committed the enrollment')
  const pending = JSON.parse(await readFile(join(h.sourceHome, 'lan-migration', 'sync', 'enrollment.json'), 'utf8'))
  const state = await h.sender.startContinuousSync(requestId)
  stopAutoSync(h.sender)
  assert.equal(state.sync.outgoing.syncId, pending.syncId)
  assert.equal(h.receiver.getUiState().sync.incoming.syncId, pending.syncId)
  await assert.rejects(stat(join(h.sourceHome, 'lan-migration', 'sync', 'enrollment.json')))
  await h.sender.sync.tick()
  assert.equal(h.sender.getUiState().sync.outgoing.batchSeq, 1)
  assert.equal(h.receiver.getUiState().sync.incoming.batchSeq, 1)
  assert.equal(await readFile(join(h.targetRoot, 'README.md'), 'utf8'), 'sync v1\n')
})

test('M1 continuous sync proposal strips historical return-sync receipts and its batches pass validation', async t => {
  const h = await createSyncHarness(t, { returnReceipt: true })
  await enrollContinuousSync(h)
  assert.equal(h.lastProposalPlan.workspaces.length, 1)
  assert.equal(h.lastProposalPlan.workspaces[0].returnSync, undefined)
  await h.sender.sync.tick()
  assert.equal(h.sender.getUiState().sync.outgoing.batchSeq, 1)
  assert.equal(h.receiver.getUiState().sync.incoming.batchSeq, 1)
  assert.equal(h.sender.getUiState().sync.outgoing.lastError, null)
})

test('M2/M3 cutover drains the source, flips ownership and direction, fences the old source, and supports switching back', async t => {
  const h = await createSyncHarness(t, { files: { 'README.md': 'initial\n', 'docs/keep.txt': 'keep\n' } })
  const sourceBridge = h.sender._session
  // The original workspace already exists on the old source; a switch back
  // must attach reverse session appends to that workspace instead of making a
  // duplicate one.
  sourceBridge.workspaces.set('ws-sync', {
    id: 'ws-sync', title: 'Sync workspace', defaultEnvironmentId: 'env-sync',
    root: h.sourceRoot, sessionIds: [h.sourceRootId],
  })
  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  assert.equal(h.sender.getUiState().sync.outgoing.batchSeq, 1)
  assert.equal(h.receiver.getUiState().sync.incoming.batchSeq, 1)

  // This delta is produced only after the cutover was requested; it must be
  // included in the final barrier batch before ownership changes.
  await put(h.sourceRoot, 'README.md', 'written before final cutover\n')
  h.sourceSessions.get(h.sourceRootId).events.push({
    type: 'user/message', seq: 2, time: 1006,
    data: { role: 'user', source: { kind: 'user' }, id: 'before-cutover-final', content: [{ type: 'text', text: 'final delta' }] },
  })
  h.sender.sync._markFileDirty()
  // Simulate a turn still running at the source. Cutover approval must not
  // change ownership until that turn becomes idle.
  let releaseAgent
  const idle = new Promise(resolve => { releaseAgent = resolve })
  h.activeAgents.push({ id: 'agent-cutover', status: 'running', whenIdle: () => idle })
  const syncId = h.sender.getUiState().sync.outgoing.syncId
  await h.sender.requestCutover(syncId)
  assert.equal(h.sender.getUiState().sync.outgoing.cutover.state, 'pending')
  assert.equal(h.receiver.getUiState().sync.incoming.cutover.state, 'pending')
  await h.receiver.setCutoverDecision(syncId, true)
  assert.equal(h.receiver.getUiState().sync.incoming.cutover.state, 'approved')

  const finalizing = h.sender.sync.tick()
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(h.sender.quiesce.getState().active, true, 'source tools are fenced while draining')
  assert.ok(h.receiver.getUiState().sync.incoming, 'target remains a standby target while the source drains')
  assert.equal(h.receiver.getUiState().sync.outgoing, null, 'target does not become active before the final barrier')
  h.activeAgents.length = 0
  releaseAgent()
  await finalizing
  stopAutoSync(h.receiver)
  stopAutoSync(h.sender)

  let oldSource = h.sender.getUiState().sync
  let newSource = h.receiver.getUiState().sync
  assert.equal(oldSource.outgoing, null, 'former source is no longer primary')
  assert.equal(newSource.incoming, null, 'former target is no longer a standby target')
  assert.equal(oldSource.incoming.ownershipGeneration, 2)
  assert.equal(newSource.outgoing.ownershipGeneration, 2)
  assert.equal(oldSource.incoming.keyDirection, 'reverse')
  assert.equal(newSource.outgoing.keyDirection, 'reverse')
  assert.equal(oldSource.incoming.fenced, true)
  assert.equal(oldSource.incoming.fenceActive, true, 'former source is held behind the DSH tool fence')
  assert.equal(newSource.outgoing.fenced, false)
  assert.equal(newSource.outgoing.flipPending, false)
  assert.equal(newSource.outgoing.paused, false)
  assert.equal(await readFile(join(h.targetRoot, 'README.md'), 'utf8'), 'written before final cutover\n')
  assert.equal(h.sender.listener.active, true, 'old source keeps a listener for its new standby role')
  const targetRootId = [...h.targetBridge.sessions.keys()].find(id => h.targetBridge.sessions.get(id).header.cwd === h.targetRoot
    && h.targetBridge.sessions.get(id).header.parentSession === undefined)
  assert.ok(targetRootId)
  assert.equal(h.targetBridge.sessions.get(targetRootId).events.length, 3)
  assert.equal(h.targetBridge.sessions.get(targetRootId).events[2].data.id, 'before-cutover-final')

  // Both ends keep their new roles across a restart: the new source resumes
  // from its outgoing cursor and the old source auto-resumes listening and
  // reacquires its standby fence.
  await h.sender.close()
  await h.receiver.close()
  h.receiver = h.buildReceiver()
  h.receiver.startBackground()
  stopAutoSync(h.receiver)
  h.sender = h.buildSender()
  h.sender.startBackground()
  stopAutoSync(h.sender)
  await waitUntil(() => h.receiver.getUiState().sync.outgoing, value => Boolean(value), 'rebuilt new source relation')
  await waitUntil(() => h.sender.getUiState().listener, value => value.active === true, 'rebuilt old source listener')
  await waitUntil(() => h.sender.getUiState().sync.incoming, value => value.fenceActive === true, 'rebuilt old source fence')
  assert.equal(h.sender.getUiState().sync.incoming.ownershipGeneration, 2)
  assert.equal(h.receiver.getUiState().sync.outgoing.ownershipGeneration, 2)
  assert.equal(h.receiver.getUiState().sync.outgoing.keyDirection, 'reverse')
  assert.equal(h.sender.getUiState().sync.incoming.keyDirection, 'reverse')
  sourceBridge.canAppendSession = async () => true

  // M3: the former target is now the only writer. Its changes must flow back
  // over the reversed key direction and append to the old source's original
  // session, while the old source stays fenced.
  h.targetBridge.sessions.get(targetRootId).events.push({
    type: 'user/message', seq: 3, time: 1007,
    data: { role: 'user', source: { kind: 'user' }, id: 'after-flip-reverse', content: [{ type: 'text', text: 'reverse delta' }] },
  })
  await put(h.targetRoot, 'README.md', 'reverse direction file\n')
  await put(h.targetRoot, 'docs/new-after-flip.txt', 'created on the new primary\n')
  h.receiver.sync._markFileDirty()
  await h.receiver.sync.tick()
  stopAutoSync(h.receiver)
  const reverseOut = h.receiver.getUiState().sync.outgoing
  const reverseIn = h.sender.getUiState().sync.incoming
  assert.equal(reverseOut.batchSeq, 3, JSON.stringify({ error: reverseOut.lastError, status: reverseOut.status }))
  assert.equal(reverseIn.batchSeq, 3)
  assert.equal(h.sourceSessions.get(h.sourceRootId).events.length, 4)
  assert.equal(h.sourceSessions.get(h.sourceRootId).events[3].data.id, 'after-flip-reverse')
  assert.equal(await readFile(join(h.sourceRoot, 'README.md'), 'utf8'), 'reverse direction file\n')
  assert.equal(await readFile(join(h.sourceRoot, 'docs', 'new-after-flip.txt'), 'utf8'), 'created on the new primary\n')
  assert.equal(h.sender.getUiState().sync.incoming.fenced, true)
  assert.equal(h.sender.quiesce.getState().active, true, 'standby fence survives incoming reverse batches')

  // Rollback is another ownership cutover. It flips generations and key
  // direction again, restoring the original source as the writer.
  await h.receiver.requestCutover(reverseOut.syncId)
  await h.sender.setCutoverDecision(reverseOut.syncId, true)
  await h.receiver.sync.tick()
  stopAutoSync(h.receiver)
  stopAutoSync(h.sender)
  const rolledBackSource = h.sender.getUiState().sync
  const rolledBackTarget = h.receiver.getUiState().sync
  assert.equal(rolledBackSource.outgoing.ownershipGeneration, 3)
  assert.equal(rolledBackSource.outgoing.keyDirection, 'forward')
  assert.equal(rolledBackSource.outgoing.flipPending, false)
  assert.equal(rolledBackSource.outgoing.paused, false)
  assert.equal(rolledBackTarget.incoming.ownershipGeneration, 3)
  assert.equal(rolledBackTarget.incoming.keyDirection, 'forward')
  assert.equal(rolledBackTarget.incoming.fenced, true)
  assert.equal(rolledBackTarget.outgoing, null)
  assert.equal(rolledBackSource.incoming, null)
  assert.equal(h.receiver.quiesce.getState().active, true, 'rolled-back target is fenced')

  await put(h.sourceRoot, 'docs/rollback-forward.txt', 'original source writes again\n')
  h.sender.sync._markFileDirty()
  await h.sender.sync.tick()
  assert.equal(await readFile(join(h.targetRoot, 'docs', 'rollback-forward.txt'), 'utf8'), 'original source writes again\n')
  assert.equal(h.receiver.getUiState().sync.incoming.batchSeq, 4)
})

test('M2 cutover rejection keeps roles unchanged and target verification failure never flips ownership', async t => {
  const h = await createSyncHarness(t)
  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  const syncId = h.sender.getUiState().sync.outgoing.syncId

  await h.sender.requestCutover(syncId)
  await h.receiver.setCutoverDecision(syncId, false)
  assert.equal(h.receiver.getUiState().sync.incoming.cutover.state, 'rejected')
  await h.sender.sync.tick()
  assert.equal(h.sender.getUiState().sync.outgoing.cutover.state, 'rejected')
  assert.equal(h.receiver.getUiState().sync.outgoing, null)
  await h.sender.cancelCutover(syncId)
  assert.equal(h.sender.getUiState().sync.outgoing.cutover, null)
  assert.equal(h.receiver.getUiState().sync.incoming.cutover, null)

  // A target-side local edit makes the live bytes diverge from the confirmed
  // baseline. Target approval alone is not sufficient: commit must verify
  // actual files before changing ownership.
  await h.sender.requestCutover(syncId)
  await h.receiver.setCutoverDecision(syncId, true)
  await put(h.targetRoot, 'README.md', 'tampered on standby\n')
  await h.sender.sync.tick()
  stopAutoSync(h.sender)
  const source = h.sender.getUiState().sync.outgoing
  const target = h.receiver.getUiState().sync.incoming
  assert.ok(source, 'source keeps its role after refused takeover')
  assert.equal(source.ownershipGeneration, 1)
  assert.equal(source.cutover.state, 'failed')
  assert.equal(source.cutover.lastError.code, 'sync_cutover_verify_failed')
  assert.ok(target, 'target never flipped')
  assert.equal(target.ownershipGeneration, 1)
  assert.equal(target.cutover, null, 'failed takeover aborts the target-side cutover request')
  assert.equal(h.receiver.getUiState().sync.outgoing, null)
  assert.equal(h.sender.quiesce.getState().active, false, 'source fence is released after pre-commit failure')
})

test('M2 cutover rejects a target workspace whose attached root sessions no longer match the baseline', async t => {
  const h = await createSyncHarness(t)
  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  const syncId = h.sender.getUiState().sync.outgoing.syncId
  const targetWorkspace = [...h.targetBridge.workspaces.values()][0]
  const [baselineRootId] = targetWorkspace.sessionIds
  assert.ok(baselineRootId)
  targetWorkspace.sessionIds = [
    'session-99999999-9999-4999-8999-999999999999',
    ...targetWorkspace.sessionIds.filter(id => id !== baselineRootId),
  ]
  await h.sender.requestCutover(syncId)
  await h.receiver.setCutoverDecision(syncId, true)
  await h.sender.sync.tick()
  stopAutoSync(h.sender)
  const source = h.sender.getUiState().sync.outgoing
  assert.equal(source.ownershipGeneration, 1)
  assert.equal(source.cutover.state, 'failed')
  assert.equal(source.cutover.lastError.code, 'sync_cutover_verify_failed')
  const target = h.receiver.getUiState().sync.incoming
  assert.ok(target, 'target never flipped')
  assert.equal(target.ownershipGeneration, 1)
  assert.equal(target.cutover, null)
  assert.equal(h.receiver.getUiState().sync.outgoing, null)
})

test('M2 target can withdraw approval before commit and the source keeps its role', async t => {
  const h = await createSyncHarness(t)
  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  const syncId = h.sender.getUiState().sync.outgoing.syncId
  await h.sender.requestCutover(syncId)
  await h.receiver.setCutoverDecision(syncId, true)
  assert.equal(h.receiver.getUiState().sync.incoming.cutover.state, 'approved')
  await h.receiver.setCutoverDecision(syncId, false)
  assert.equal(h.receiver.getUiState().sync.incoming.cutover.state, 'rejected')
  await h.sender.sync.tick()
  stopAutoSync(h.sender)
  const source = h.sender.getUiState().sync.outgoing
  assert.equal(source.ownershipGeneration, 1)
  assert.equal(source.cutover.state, 'rejected')
  assert.ok(h.receiver.getUiState().sync.incoming, 'target keeps its standby role')
  assert.equal(h.receiver.getUiState().sync.incoming.ownershipGeneration, 1)
  assert.equal(h.receiver.getUiState().sync.outgoing, null)
})

test('M2 lost commit acknowledgement is recovered idempotently without split ownership', async t => {
  const h = await createSyncHarness(t)
  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  const syncId = h.sender.getUiState().sync.outgoing.syncId
  await h.sender.requestCutover(syncId)
  await h.receiver.setCutoverDecision(syncId, true)
  const originalPost = h.sender._postTarget.bind(h.sender)
  let dropped = false
  h.sender._postTarget = async (address, port, path, body, headers, timeoutMs) => {
    const response = await originalPost(address, port, path, body, headers, timeoutMs)
    if (path === '/v1/sync/cutover/commit' && !dropped) {
      dropped = true
      throw Object.assign(new Error('simulated lost cutover commit ack'), { code: 'ETIMEDOUT' })
    }
    return response
  }
  await h.sender.sync.tick()
  stopAutoSync(h.receiver)
  assert.equal(dropped, true, JSON.stringify({
    sourceCutover: h.sender.getUiState().sync.outgoing?.cutover,
    sourceError: h.sender.getUiState().sync.outgoing?.lastError,
    targetCutover: h.receiver.getUiState().sync.incoming?.cutover,
  }))
  const sourceBeforeRetry = h.sender.getUiState().sync.outgoing
  const targetAfterCommit = h.receiver.getUiState().sync
  assert.equal(sourceBeforeRetry.ownershipGeneration, 1, 'source does not pretend the flip finished before learning the outcome')
  assert.equal(sourceBeforeRetry.cutover.state, 'committing')
  assert.ok(targetAfterCommit.outgoing, 'target committed and kept its new source role')
  assert.equal(targetAfterCommit.incoming, null)
  assert.equal(targetAfterCommit.outgoing.flipPending, true, 'new source waits for the old source to confirm its fence and flip')
  assert.equal(targetAfterCommit.outgoing.paused, true)
  assert.equal(h.sender.quiesce.getState().active, true, 'old source stays fenced while retrying')

  h.sender._postTarget = originalPost
  h.sender.sync.outgoing.retryAt = 0
  h.sender.sync.outgoing.cutover.lastError = null
  await h.sender.sync.tick()
  stopAutoSync(h.receiver)
  stopAutoSync(h.sender)
  assert.equal(h.sender.getUiState().sync.outgoing, null)
  assert.equal(h.sender.getUiState().sync.incoming.ownershipGeneration, 2)
  assert.equal(h.receiver.getUiState().sync.outgoing.ownershipGeneration, 2)
  assert.equal(h.receiver.getUiState().sync.outgoing.flipPending, false)
  assert.equal(h.receiver.getUiState().sync.outgoing.paused, false)
  assert.equal(h.sender.getUiState().sync.incoming.fenced, true)
})

test('continuous sync heartbeats expose peer online, paused and offline state without confusing local pending work', async t => {
  const h = await createSyncHarness(t)
  const syncId = await enrollContinuousSync(h)
  await h.sender.sync.tick()
  const oldAttempt = '2000-01-01T00:00:00.000Z'
  assert.equal(h.sender.getUiState().sync.outgoing.peerOnline, true, 'new relationship starts with a known target contact')
  assert.equal(h.receiver.getUiState().sync.incoming.peerOnline, true, 'enrollment records source contact')
  assert.equal(h.sender.getUiState().sync.outgoing.peerStatus, 'online')
  assert.equal(h.receiver.getUiState().sync.incoming.peerStatus, 'online')

  // Pausing the target does not stop the authenticated ping; the source can
  // still distinguish "target reachable but paused" from "target offline".
  await h.receiver.setSyncPaused(syncId, true)
  h.sender.sync.outgoing.lastPeerAttemptAt = oldAttempt
  await h.sender.sync._heartbeat()
  let source = h.sender.getUiState().sync.outgoing
  let target = h.receiver.getUiState().sync.incoming
  assert.equal(source.peerOnline, true)
  assert.equal(source.peerPaused, true)
  assert.notEqual(source.status, 'offline')
  assert.equal(target.peerOnline, true)
  assert.equal(target.sourcePaused, false)
  await h.receiver.setSyncPaused(syncId, false)

  // A paused source still announces its state; the target remains online but
  // can tell that new batches are intentionally paused.
  await h.sender.setSyncPaused(syncId, true)
  h.sender.sync.outgoing.lastPeerAttemptAt = oldAttempt
  await h.sender.sync._heartbeat()
  source = h.sender.getUiState().sync.outgoing
  target = h.receiver.getUiState().sync.incoming
  assert.equal(source.peerOnline, true)
  assert.equal(source.peerPaused, false)
  assert.equal(target.peerOnline, true)
  assert.equal(target.sourcePaused, true)
  await h.sender.setSyncPaused(syncId, false)

  // Simulate the target DSH being closed. The next heartbeat marks the peer
  // unreachable and changes the source's primary status to offline even when
  // no batch is being attempted.
  await put(h.sourceRoot, 'README.md', 'local pending change while peer is offline\n')
  h.sender.sync._markFileDirty()
  const originalPost = h.sender._postTarget.bind(h.sender)
  h.sender._postTarget = async (address, port, path, body, headers, timeoutMs) => {
    if (path === '/v1/sync/ping') {
      throw Object.assign(new Error('simulated peer DSH closed'), { code: 'target_unreachable' })
    }
    return originalPost(address, port, path, body, headers, timeoutMs)
  }
  h.sender.sync.outgoing.lastPeerAttemptAt = oldAttempt
  await h.sender.sync._heartbeat()
  source = h.sender.getUiState().sync.outgoing
  assert.equal(source.peerOnline, true, 'one failed heartbeat must not flap the online indicator')
  assert.notEqual(source.status, 'offline')
  assert.equal(source.peerError?.code, 'target_unreachable')
  assert.ok(source.peerLastContactAt, 'the last successful contact time is retained')
  // Once no authenticated contact has arrived for the whole stale window, the
  // peer is confirmed offline and local dirty work must not look like online
  // syncing anymore.
  h.sender.sync.outgoing.lastPeerContactAt = oldAttempt
  source = h.sender.getUiState().sync.outgoing
  assert.equal(source.peerOnline, false)
  assert.equal(source.peerStatus, 'offline')
  assert.equal(source.status, 'offline')

  // A later successful heartbeat restores online state without restarting the
  // relationship or losing the local pending change.
  h.sender._postTarget = originalPost
  h.sender.sync.outgoing.lastPeerAttemptAt = oldAttempt
  await h.sender.sync._heartbeat()
  source = h.sender.getUiState().sync.outgoing
  assert.equal(source.peerOnline, true)
  assert.equal(source.peerStatus, 'online')
  assert.equal(source.peerError, null)
  assert.notEqual(source.status, 'offline')

  // The target derives source-offline from heartbeat age, independently of any
  // local target status. It never becomes primary just because the source is
  // missing.
  h.receiver.sync.incoming.lastSourceContactAt = oldAttempt
  target = h.receiver.getUiState().sync.incoming
  assert.equal(target.peerOnline, false)
  assert.equal(target.peerStatus, 'offline')
  assert.equal(target.status, 'offline')
  assert.equal(target.peerLastContactAt, oldAttempt)
  assert.equal(h.receiver.getUiState().sync.outgoing, null)

  h.sender.sync.outgoing.lastPeerAttemptAt = oldAttempt
  await h.sender.sync._heartbeat()
  target = h.receiver.getUiState().sync.incoming
  assert.equal(target.peerOnline, true)
  assert.equal(target.peerStatus, 'online')
  assert.equal(target.status, 'ready')
})

test('continuous sync skips probes, freeze and snapshots while the target cannot be detected', async t => {
  const h = await createSyncHarness(t)
  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  assert.equal(h.sender.getUiState().sync.outgoing.batchSeq, 1)
  stopAutoSync(h.sender)

  const originalPost = h.sender._postTarget.bind(h.sender)
  let pingAttempts = 0
  h.sender._postTarget = async (address, port, path, body, headers, timeoutMs) => {
    if (path === '/v1/sync/ping') {
      pingAttempts += 1
      throw Object.assign(new Error('simulated target offline'), { code: 'target_unreachable' })
    }
    return originalPost(address, port, path, body, headers, timeoutMs)
  }
  let freezeCalls = 0
  const acquire = h.senderQuiesce.acquire.bind(h.senderQuiesce)
  h.senderQuiesce.acquire = async options => { freezeCalls += 1; return acquire(options) }
  let snapshots = 0
  const createSnapshot = h.sender._createSnapshot.bind(h.sender)
  h.sender._createSnapshot = async spec => { snapshots += 1; return createSnapshot(spec) }

  // Barrier path: a changed file while no Agent is running. The target must
  // answer before the source takes the tool freeze or snapshots anything.
  await put(h.sourceRoot, 'README.md', 'changed while target is offline\n')
  h.sender.sync._markFileDirty()
  await h.sender.sync.tick()
  let outgoing = h.sender.getUiState().sync.outgoing
  assert.equal(pingAttempts, 1, 'the source actively confirms the target before entering the freeze')
  assert.equal(freezeCalls, 0, 'an undetected target never freezes source tools')
  assert.equal(snapshots, 0, 'an undetected target never creates a barrier snapshot')
  assert.equal(outgoing.batchSeq, 1)
  assert.equal(outgoing.progress, null, 'no freeze or snapshot progress is exposed')
  assert.equal(outgoing.peerError?.code, 'target_unreachable')
  assert.equal(outgoing.lastError, null, 'a missing target is reported as peer state, not a failed batch')
  assert.equal(outgoing.pendingBatch, null)

  // The failed contact is fresh: another tick does not ping again or probe the
  // source until the heartbeat retries the target.
  await h.sender.sync.tick()
  assert.equal(pingAttempts, 1, 'the offline target is not probed on every source tick')
  assert.equal(freezeCalls, 0)
  assert.equal(snapshots, 0)

  // Hot-session path: another Agent is running while an inactive Session
  // gains an event. It must also skip the session snapshot and upload.
  h.activeAgents.push({ id: 'other-running-agent', status: 'running', whenIdle: async () => {} })
  h.sourceSessions.get(h.sourceRootId).events.push({
    type: 'user/message', seq: 2, time: 1007,
    data: { role: 'user', source: { kind: 'user' }, id: 'hot-while-offline', content: [{ type: 'text', text: 'hot while offline' }] },
  })
  await h.sender.sync.tick()
  outgoing = h.sender.getUiState().sync.outgoing
  assert.equal(pingAttempts, 1)
  assert.equal(freezeCalls, 0)
  assert.equal(snapshots, 0, 'an undetected target never creates a session-only snapshot')
  assert.equal(outgoing.batchSeq, 1)

  // Recovery: after the periodic heartbeat authenticates the target again,
  // both retained local changes are delivered. The session-only batch still
  // avoids a freeze; the retained file change then takes the barrier path.
  h.sender._postTarget = originalPost
  h.sender.sync.outgoing.lastPeerAttemptAt = '2000-01-01T00:00:00.000Z'
  await h.sender.sync._heartbeat()
  assert.equal(h.sender.getUiState().sync.outgoing.peerError, null)
  await h.sender.sync.tick()
  outgoing = h.sender.getUiState().sync.outgoing
  assert.equal(outgoing.batchSeq, 2, JSON.stringify({ error: outgoing.lastError, pending: outgoing.pendingBatch }))
  assert.equal(snapshots, 1)
  assert.equal(freezeCalls, 0, 'the hot-session batch after recovery still does not freeze tools')

  h.activeAgents.length = 0
  await h.sender.sync.tick()
  outgoing = h.sender.getUiState().sync.outgoing
  assert.equal(outgoing.batchSeq, 3, JSON.stringify({ error: outgoing.lastError, pending: outgoing.pendingBatch }))
  assert.equal(snapshots, 2)
  assert.ok(freezeCalls >= 1, 'the delayed file change takes the ordinary barrier path after recovery')
  assert.equal(await readFile(join(h.targetRoot, 'README.md'), 'utf8'), 'changed while target is offline\n')
})

test('warm-standby backup retention removes only older sync backups and skips an in-flight apply', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-retention-prune-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dataDir = join(root, 'data')
  const backups = join(dataDir, 'backups')
  await mkdir(backups, { recursive: true })
  const service = new MigrationService({
    registry: fakeRegistry([]),
    hostname: () => 'Retention-Target',
    platform: () => 'win32',
    discoveryPort: 0,
    dataDir,
  })
  t.after(() => service.close())
  const syncNames = [
    ['sync-olda-100', 100],
    ['sync-oldb-200', 200],
    ['sync-oldc-300', 300],
    ['sync-oldd-400', 400],
    ['sync-olde-500', 500],
  ]
  for (const [name] of syncNames) {
    await mkdir(join(backups, name, 'files'), { recursive: true })
    await writeFile(join(backups, name, 'backup-manifest.json'), '{}')
  }
  const untouched = [
    '2ce91a05-d201-4b52-b484-05798450d42f-1798330190062',
    'sync-manual',
    'sync-abc-123-extra',
  ]
  for (const name of untouched) await mkdir(join(backups, name, 'files'), { recursive: true })
  await writeFile(join(backups, 'sync-000-1'), 'a regular file with a backup-like name')

  await service.setStorageRoots({ syncBackupRetention: 2 })
  const afterSave = (await readdir(backups, { withFileTypes: true }))
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
  assert.deepEqual(
    afterSave.filter(name => /^sync-[A-Za-z0-9]+-\d+$/.test(name)).sort(),
    ['sync-oldd-400', 'sync-olde-500'],
    'saving the retention value cleans older sync backups immediately',
  )
  for (const name of untouched) assert.equal(afterSave.includes(name), true, `non-sync backup ${name} is preserved`)
  assert.equal((await stat(join(backups, 'sync-000-1'))).isFile(), true, 'a file with a sync-like name is never removed')

  await mkdir(join(backups, 'sync-busy-900', 'files'), { recursive: true })
  await mkdir(join(backups, 'sync-stale-50', 'files'), { recursive: true })
  service.sync._incomingBatch = { status: 'applying' }
  const skipped = await service.sync.pruneBackups()
  assert.equal(skipped.skipped, true)
  assert.equal(skipped.reason, 'sync_apply_in_progress')
  assert.equal((await stat(join(backups, 'sync-stale-50'))).isDirectory(), true, 'cleanup never races an applying batch')
  service.sync._incomingBatch = null
  const pruned = await service.sync.pruneBackups()
  assert.equal(pruned.retention, 2)
  assert.deepEqual(pruned.removed.sort(), ['sync-oldd-400', 'sync-stale-50'])
  assert.deepEqual(pruned.kept, ['sync-busy-900', 'sync-olde-500'])
  await assert.rejects(() => stat(join(backups, 'sync-stale-50')), error => error.code === 'ENOENT')
  for (const name of untouched) assert.equal((await stat(join(backups, name))).isDirectory(), true)
})

test('continuous sync supports multiple differently titled workspaces while same-titled workspaces remain mutually exclusive', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-sync-multi-'))
  const alphaDir = join(root, 'alpha')
  const duplicateDir = join(root, 'alpha-duplicate')
  const betaDir = join(root, 'beta')
  const alphaTarget = join(root, 'target-alpha')
  const duplicateTarget = join(root, 'target-alpha-duplicate')
  const betaTarget = join(root, 'target-beta')
  const sourceHome = join(root, 'source-home')
  const targetHome = join(root, 'target-home')
  for (const dir of [alphaDir, duplicateDir, betaDir, sourceHome, targetHome]) await mkdir(dir, { recursive: true })
  await put(alphaDir, 'alpha.txt', 'alpha v1\n')
  await put(duplicateDir, 'duplicate.txt', 'must not sync\n')
  await put(betaDir, 'nested/beta.txt', 'beta v1\n')

  const alphaSession = 'session-aaaaaaaa-1111-4111-8111-111111111111'
  const duplicateSession = 'session-bbbbbbbb-2222-4222-8222-222222222222'
  const betaSession = 'session-cccccccc-3333-4333-8333-333333333333'
  const header = (id, cwd) => ({ version: 4, id, createdAt: 1000, cwd, isSeeded: false, delegationDepth: 0, agentPreset: 'minimal' })
  const events = title => [
    { type: 'session/title', seq: 0, time: 1002, data: { title } },
    { type: 'user/message', seq: 1, time: 1003, data: { role: 'user', source: { kind: 'user' }, id: `${title}-message`, content: [{ type: 'text', text: title }] } },
  ]
  const sourceSessions = new Map([
    [alphaSession, { header: header(alphaSession, alphaDir), events: events('Alpha') }],
    [duplicateSession, { header: header(duplicateSession, duplicateDir), events: events('Alpha duplicate') }],
    [betaSession, { header: header(betaSession, betaDir), events: events('Beta') }],
  ])
  const alphaWorkspace = 'ws-alpha-one'
  const duplicateWorkspace = 'ws-alpha-two'
  const betaWorkspace = 'ws-beta-one'
  const workspaceRoots = new Map([
    [alphaWorkspace, [alphaSession]],
    [duplicateWorkspace, [duplicateSession]],
    [betaWorkspace, [betaSession]],
  ])
  const sourceBridge = sessionBridge(sourceHome, sourceSessions)
  sourceBridge.getWorkspaceRoots = async workspaceId => workspaceRoots.get(workspaceId) ?? []
  const targetBridge = sessionBridge(targetHome, new Map(), { target: true })
  const senderQuiesce = new QuiesceController({
    agents: { list: () => [] },
    sessions: { list: () => [], flush: async () => {} },
    sessionPersistence: null,
  })
  const receiverQuiesce = new QuiesceController({
    agents: { list: () => [] },
    sessions: { list: () => [], flush: async () => {} },
    sessionPersistence: null,
  })
  const sender = new MigrationService({
    registry: fakeRegistry([
      { id: alphaWorkspace, title: 'Alpha', defaultEnvironmentId: 'env-alpha', path: alphaDir, sessionIds: [alphaSession], sessionCount: 1 },
      { id: duplicateWorkspace, title: 'Alpha', defaultEnvironmentId: 'env-alpha-two', path: duplicateDir, sessionIds: [duplicateSession], sessionCount: 1 },
      { id: betaWorkspace, title: 'Beta', defaultEnvironmentId: 'env-beta', path: betaDir, sessionIds: [betaSession], sessionCount: 1 },
    ]),
    hostname: () => 'Multi-Source',
    platform: () => 'win32',
    discoveryPort: 0,
    dataDir: join(sourceHome, 'lan-migration'),
    chunkBytes: 512,
    quiesce: senderQuiesce,
    sessionBridge: sourceBridge,
  })
  const receiver = new MigrationService({
    registry: fakeRegistry([]),
    hostname: () => 'Multi-Target',
    platform: () => 'win32',
    discoveryPort: 0,
    dataDir: join(targetHome, 'lan-migration'),
    chunkBytes: 512,
    quiesce: receiverQuiesce,
    sessionBridge: targetBridge,
  })
  t.after(async () => {
    for (const service of [sender, receiver]) {
      try { await service.close() } catch {}
    }
    await rm(root, { recursive: true, force: true })
  })

  const started = await receiver.startListening({ host: '127.0.0.1', port: 0, discoveryPort: 0 })
  const paired = await sender.pairWithTarget({ address: '127.0.0.1', port: started.listener.port, code: started.listener.pairingCode })
  const pairingId = paired.outgoingPairings[0].pairingId
  receiver.approvePairing(receiver.getUiState().incomingPairings[0].pairingId)
  await sender.refresh()
  const proposed = await sender.sendRequest(pairingId, { continuous: true })
  const outgoingRequest = proposed.outgoingRequests[0]
  const incoming = receiver.getUiState().incomingRequests[0]

  assert.throws(
    () => receiver.approveIncoming(incoming.requestId, {
      [alphaWorkspace]: { included: true, optional: [], sessions: true },
      [duplicateWorkspace]: { included: true, optional: [], sessions: true },
      [betaWorkspace]: { included: false, optional: [], sessions: false },
    }, { [alphaWorkspace]: alphaTarget, [duplicateWorkspace]: duplicateTarget }),
    error => error.code === 'sync_duplicate_workspace_title',
    'two same-titled workspaces cannot both be approved',
  )
  assert.throws(
    () => receiver.approveIncoming(incoming.requestId, {
      [alphaWorkspace]: { included: true, optional: [], sessions: false },
      [duplicateWorkspace]: { included: false, optional: [], sessions: false },
      [betaWorkspace]: { included: false, optional: [], sessions: false },
    }, { [alphaWorkspace]: alphaTarget }),
    error => error.code === 'sync_sessions_required',
  )
  receiver.approveIncoming(incoming.requestId, {
    [alphaWorkspace]: { included: true, optional: [], sessions: true },
    [duplicateWorkspace]: { included: false, optional: [], sessions: false },
    [betaWorkspace]: { included: true, optional: [], sessions: true },
  }, { [alphaWorkspace]: alphaTarget, [betaWorkspace]: betaTarget })
  await sender.refresh()
  await sender.startContinuousSync(outgoingRequest.requestId)
  stopAutoSync(sender)

  let sourceSync = sender.getUiState().sync.outgoing
  let targetSync = receiver.getUiState().sync.incoming
  assert.equal(sourceSync.workspaces.length, 2)
  assert.equal(targetSync.workspaces.length, 2)
  assert.equal(sourceSync.workspaceCount, 2)
  assert.equal(sourceSync.cutoverSupported, true)
  assert.equal(targetSync.cutoverSupported, true)
  assert.deepEqual(sourceSync.workspaces.map(item => item.sourceRoot).sort(), [alphaDir, betaDir].sort())
  assert.equal(sourceSync.workspaces.some(item => item.sourceRoot === duplicateDir), false)

  await sender.sync.tick()
  sourceSync = sender.getUiState().sync.outgoing
  targetSync = receiver.getUiState().sync.incoming
  assert.equal(sourceSync.batchSeq, 1, JSON.stringify(sourceSync.lastError))
  assert.equal(targetSync.batchSeq, 1, JSON.stringify(targetSync.lastError))
  assert.equal(sourceSync.fileCount, 2)
  assert.equal(sourceSync.sessionCount, 2)
  assert.equal(targetSync.fileCount, 2)
  assert.equal(targetSync.sessionCount, 2)
  assert.equal(await readFile(join(alphaTarget, 'alpha.txt'), 'utf8'), 'alpha v1\n')
  assert.equal(await readFile(join(betaTarget, 'nested', 'beta.txt'), 'utf8'), 'beta v1\n')
  await assert.rejects(() => stat(duplicateTarget), error => error.code === 'ENOENT')
  assert.equal(targetBridge.sessions.size, 2)
  assert.equal(targetBridge.workspaces.size, 2)
  assert.equal(sourceSync.workspaces.every(item => Boolean(item.targetWorkspaceId)), true)

  await put(alphaDir, 'alpha.txt', 'alpha v2\n')
  await put(betaDir, 'nested/beta.txt', 'beta v2\n')
  sender.sync._markFileDirty()
  await sender.sync.tick()
  sourceSync = sender.getUiState().sync.outgoing
  targetSync = receiver.getUiState().sync.incoming
  assert.equal(sourceSync.batchSeq, 2, JSON.stringify(sourceSync.lastError))
  assert.equal(targetSync.batchSeq, 2)
  assert.equal(await readFile(join(alphaTarget, 'alpha.txt'), 'utf8'), 'alpha v2\n')
  assert.equal(await readFile(join(betaTarget, 'nested', 'beta.txt'), 'utf8'), 'beta v2\n')

  const persisted = JSON.parse(await readFile(join(sourceHome, 'lan-migration', 'sync', 'outgoing.json'), 'utf8'))
  assert.equal(persisted.workspaces.length, 2)
  assert.equal(persisted.workspaces.every(item => item.files.length > 0 && item.sessions.length > 0), true)
})

test('M1 continuous sync waits through target chunk rate limiting and completes the same batch', async t => {
  const payload = 'chunked payload line\n'.repeat(200)
  const h = await createSyncHarness(t, { files: { 'README.md': payload } })

  // The bulk chunk endpoint must not throttle a normal large seed at the old
  // 400-chunks-per-minute ceiling.
  const originalNow = h.receiver._now
  h.receiver._now = () => 1_000_000
  for (let index = 0; index < 401; index += 1) {
    h.receiver._checkRate('203.0.113.7', 'sync-chunk-default-limit-test', h.receiver._syncChunkRateLimit)
  }
  h.receiver._now = originalNow

  // Force several 429 responses in a short window so the sender must wait and
  // resend the same offsets instead of failing the whole snapshot.
  h.receiver._syncChunkRateLimit = 2
  h.receiver._rateWindowMs = 200
  await enrollContinuousSync(h)

  const originalPost = h.sender._postTarget.bind(h.sender)
  let chunkRequests = 0
  let limitedResponses = 0
  h.sender._postTarget = async (address, port, path, body, headers, timeoutMs) => {
    const response = await originalPost(address, port, path, body, headers, timeoutMs)
    if (path === '/v1/sync/chunk') {
      chunkRequests += 1
      if (response.status === 429 && response.body?.error?.code === 'rate_limited') limitedResponses += 1
    }
    return response
  }
  try {
    await h.sender.sync.tick()
  } finally {
    h.sender._postTarget = originalPost
  }

  const sourceSync = h.sender.getUiState().sync.outgoing
  assert.ok(limitedResponses >= 1, `expected at least one 429 response, got ${limitedResponses} after ${chunkRequests} chunk requests`)
  assert.ok(chunkRequests > limitedResponses, 'rate-limited chunks are resent after the wait window')
  assert.equal(sourceSync.batchSeq, 1)
  assert.equal(sourceSync.paused, false)
  assert.equal(sourceSync.status, 'synced')
  assert.equal(sourceSync.lastError, null)
  assert.equal(h.receiver.getUiState().sync.incoming.batchSeq, 1)
  assert.equal(await readFile(join(h.targetRoot, 'README.md'), 'utf8'), payload)
})

test('rebuilding a relationship reuses the target sessions from the persistent lineage instead of duplicating them', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-lineage-'))
  const sourceRoot = join(root, 'source')
  const targetRoot = join(root, 'target')
  const sourceHome = join(root, 'source-home')
  const targetHome = join(root, 'target-home')
  await mkdir(sourceRoot, { recursive: true })
  await mkdir(targetRoot, { recursive: true })
  await mkdir(sourceHome, { recursive: true })
  await mkdir(targetHome, { recursive: true })
  await put(sourceRoot, 'README.md', 'lineage v1\n')
  const sourceRootId = 'session-22222222-2222-4222-8222-222222222222'
  const rootHeader = { version: 4, id: sourceRootId, createdAt: 1000, cwd: sourceRoot, isSeeded: false, delegationDepth: 0, agentPreset: 'minimal' }
  const rootEvents = [
    { type: 'session/title', seq: 0, time: 1002, data: { title: 'Lineage source root' } },
    { type: 'user/message', seq: 1, time: 1003, data: { role: 'user', source: { kind: 'user' }, id: 'lineage-root-message', content: [{ type: 'text', text: 'initial root' }] } },
  ]
  const sourceSessions = new Map([[sourceRootId, { header: rootHeader, events: rootEvents }]])
  let sender
  let receiver
  t.after(async () => {
    if (sender) await sender.close().catch(() => {})
    if (receiver) await receiver.close().catch(() => {})
    await rm(root, { recursive: true, force: true })
  })
  const senderQuiesce = new QuiesceController({
    agents: { list: () => [] },
    sessions: { list: () => [], flush: async () => {} },
    sessionPersistence: null,
  })
  const receiverQuiesce = new QuiesceController({
    agents: { list: () => [] },
    sessions: { list: () => [], flush: async () => {} },
    sessionPersistence: null,
  })
  const sourceBridge = sessionBridge(sourceHome, sourceSessions)
  sourceBridge.getWorkspaceRoots = async () => [sourceRootId]
  const targetBridge = sessionBridge(targetHome, new Map(), { target: true })
  const senderData = join(sourceHome, 'lan-migration')
  const receiverData = join(targetHome, 'lan-migration')
  sender = new MigrationService({
    registry: fakeRegistry([{
      id: 'ws-lineage', title: 'Lineage workspace', defaultEnvironmentId: 'env-lineage',
      path: sourceRoot, sessionIds: [sourceRootId], sessionCount: 1,
    }]),
    hostname: () => 'Lineage-Source',
    platform: () => 'win32',
    discoveryPort: 0,
    dataDir: senderData,
    chunkBytes: 512,
    quiesce: senderQuiesce,
    sessionBridge: sourceBridge,
  })
  receiver = new MigrationService({
    registry: fakeRegistry([]),
    hostname: () => 'Lineage-Target',
    platform: () => 'win32',
    discoveryPort: 0,
    dataDir: receiverData,
    chunkBytes: 512,
    quiesce: receiverQuiesce,
    sessionBridge: targetBridge,
  })
  const started = await receiver.startListening({ host: '127.0.0.1', port: 0, discoveryPort: 0 })

  const establish = async () => {
    const paired = await sender.pairWithTarget({ address: '127.0.0.1', port: started.listener.port, code: receiver.getUiState().listener.pairingCode })
    const pairing = paired.outgoingPairings.find(pair => pair.status === 'awaiting_target_approval')
      ?? paired.outgoingPairings[paired.outgoingPairings.length - 1]
    receiver.approvePairing(receiver.getUiState().incomingPairings.find(pair => pair.status === 'awaiting_target_approval').pairingId)
    await sender.refresh()
    const proposed = await sender.sendRequest(pairing.pairingId, { continuous: true })
    const incoming = receiver.getUiState().incomingRequests[0]
    const workspaceId = incoming.plan.workspaces[0].workspaceId
    receiver.approveIncoming(incoming.requestId, {
      [workspaceId]: { included: true, optional: [], sessions: true },
    }, { [workspaceId]: targetRoot })
    await sender.refresh()
    await sender.startContinuousSync(proposed.outgoingRequests[0].requestId)
    stopAutoSync(sender)
    await sender.sync.tick()
  }

  await establish()
  assert.equal(sender.getUiState().sync.outgoing.batchSeq, 1)
  assert.equal(receiver.getUiState().sync.incoming.batchSeq, 1)
  const targetSessionIdsBefore = [...targetBridge.sessions.keys()].sort()
  assert.equal(targetSessionIdsBefore.length, 1, 'the first relationship created exactly one target session')
  const firstTargetWorkspaceId = receiver.getUiState().sync.incoming.targetWorkspaceId
  const firstLineage = JSON.parse(await readFile(join(senderData, 'sync', 'session-lineage.json'), 'utf8'))
  assert.equal(firstLineage.sessions.length, 1)
  assert.equal(firstLineage.sessions[0].targetSessionId, targetSessionIdsBefore[0])
  // Windows target roots are case-insensitive and users may re-enter them with
  // different case or slash direction; lineage matching must still hit.
  const lineageRecord = sender.sync.outgoing
  const originalTargetRoot = lineageRecord.workspaces[0].targetRoot
  lineageRecord.workspaces[0].targetRoot = `${originalTargetRoot.replaceAll('\\', '/').toUpperCase()}/`
  const variantSpec = sender.sync._snapshotSyncSpec(lineageRecord, 'batch-lineage-variant', true, new Set())
  assert.equal(
    variantSpec.reuseTargetIds.get(`${lineageRecord.workspaces[0].workspaceId}\0${sourceRootId}`),
    targetSessionIdsBefore[0],
    'lineage lookup normalizes drive case, slash direction and trailing separators',
  )
  lineageRecord.workspaces[0].targetRoot = originalTargetRoot
  // Simulate the target DSH restoring the copied session and appending its
  // local lifecycle marker; the rebuilt relationship must still reuse it and
  // continue with a sequence offset.
  targetBridge.sessions.get(targetSessionIdsBefore[0]).events.push({
    type: 'session/end-seed', seq: 2, time: 1006, data: {},
  })

  // Remove the relationship on both sides. Target files, workspace and sessions stay.
  await sender.removeSync(sender.getUiState().sync.outgoing.syncId)
  await receiver.removeSync(receiver.getUiState().sync.incoming.syncId)
  assert.equal(sender.getUiState().sync.outgoing, null)
  assert.equal(receiver.getUiState().sync.incoming, null)
  assert.equal(targetBridge.sessions.size, 1)
  assert.ok(await readFile(join(senderData, 'sync', 'session-lineage.json'), 'utf8'), 'the lineage file survives removal')

  // Pair and establish a new relationship for the same device pair and target root.
  await establish()
  const secondSync = sender.getUiState().sync.outgoing
  assert.equal(secondSync.batchSeq, 1, JSON.stringify(secondSync.lastError))
  assert.equal(secondSync.lastError, null)
  assert.equal(receiver.getUiState().sync.incoming.batchSeq, 1)
  assert.deepEqual([...targetBridge.sessions.keys()].sort(), targetSessionIdsBefore, 'the rebuilt relationship reused the existing target session ID and created no duplicate')
  assert.equal(receiver.getUiState().sync.incoming.workspaces[0].sessionCount, 1)
  assert.equal(receiver.getUiState().sync.incoming.targetWorkspaceId, firstTargetWorkspaceId, 'the same target workspace is reused')
  assert.equal(targetBridge.workspaces.size, 1, 'no second workspace was created')
  assert.equal(targetBridge.sessions.get(targetSessionIdsBefore[0]).events.length, sourceSessions.get(sourceRootId).events.length + 1, 'the target-local end-seed marker is preserved')
  assert.deepEqual(receiver.sync.incoming.workspaces[0].sessions[0].markerPositions, [2])

  // Further changes continue to append to the same reused target session.
  sourceSessions.get(sourceRootId).events.push({
    type: 'user/message', seq: 2, time: 1005,
    data: { role: 'user', source: { kind: 'user' }, id: 'lineage-root-message-2', content: [{ type: 'text', text: 'follow-up' }] },
  })
  await sender.sync.tick()
  assert.equal(sender.getUiState().sync.outgoing.batchSeq, 2)
  assert.equal(receiver.getUiState().sync.incoming.batchSeq, 2)
  assert.deepEqual([...targetBridge.sessions.keys()].sort(), targetSessionIdsBefore)
  const targetAfterMarker = targetBridge.sessions.get(targetSessionIdsBefore[0]).events
  assert.equal(targetAfterMarker.length, 4)
  assert.equal(targetAfterMarker[2].type, 'session/end-seed')
  assert.equal(targetAfterMarker[3].seq, 3)
  assert.equal(targetAfterMarker[3].type, 'user/message')
  assert.deepEqual(sender.sync.outgoing.workspaces[0].sessions[0].markerPositions, [2])
  assert.equal(sender.sync.outgoing.workspaces[0].sessions[0].sourceEvents, 3)
  assert.equal(sender.sync.outgoing.workspaces[0].sessions[0].targetEvents, 4)
})

test('continuous sync tolerates target-local end-seed markers with sequence offsets and remaps internal seq references', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-seqoffset-'))
  const sourceRoot = join(root, 'source')
  const targetRoot = join(root, 'target')
  const sourceHome = join(root, 'source-home')
  const targetHome = join(root, 'target-home')
  await mkdir(sourceRoot, { recursive: true })
  await mkdir(targetRoot, { recursive: true })
  await mkdir(sourceHome, { recursive: true })
  await mkdir(targetHome, { recursive: true })
  await put(sourceRoot, 'README.md', 'offset sync\n')
  const sourceRootId = 'session-44444444-4444-4444-8444-444444444444'
  const rootHeader = { version: 4, id: sourceRootId, createdAt: 1000, cwd: sourceRoot, isSeeded: false, delegationDepth: 0, agentPreset: 'minimal' }
  const rootEvents = [
    { type: 'user/message', seq: 0, time: 1000, data: { role: 'user', content: [{ type: 'text', text: 'initial' }] }, surfaceOp: 'append' },
    { type: 'session/title', seq: 1, time: 1001, data: { title: 'Offset session', messageSeqs: [0] } },
    { type: 'assistant/message', seq: 2, time: 1002, data: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } },
  ]
  const sourceSessions = new Map([[sourceRootId, { header: rootHeader, events: rootEvents }]])
  let sender
  let receiver
  t.after(async () => {
    if (sender) await sender.close().catch(() => {})
    if (receiver) await receiver.close().catch(() => {})
    await rm(root, { recursive: true, force: true })
  })
  const senderQuiesce = new QuiesceController({ agents: { list: () => [] }, sessions: { list: () => [], flush: async () => {} }, sessionPersistence: null })
  const receiverQuiesce = new QuiesceController({ agents: { list: () => [] }, sessions: { list: () => [], flush: async () => {} }, sessionPersistence: null })
  const sourceBridge = sessionBridge(sourceHome, sourceSessions)
  sourceBridge.getWorkspaceRoots = async () => [sourceRootId]
  const targetBridge = sessionBridge(targetHome, new Map(), { target: true })
  sender = new MigrationService({
    registry: fakeRegistry([{
      id: 'ws-offset', title: 'Offset workspace', defaultEnvironmentId: 'env-offset',
      path: sourceRoot, sessionIds: [sourceRootId], sessionCount: 1,
    }]),
    hostname: () => 'Offset-Source',
    platform: () => 'win32',
    discoveryPort: 0,
    dataDir: join(sourceHome, 'lan-migration'),
    chunkBytes: 512,
    quiesce: senderQuiesce,
    sessionBridge: sourceBridge,
  })
  receiver = new MigrationService({
    registry: fakeRegistry([]),
    hostname: () => 'Offset-Target',
    platform: () => 'win32',
    discoveryPort: 0,
    dataDir: join(targetHome, 'lan-migration'),
    chunkBytes: 512,
    quiesce: receiverQuiesce,
    sessionBridge: targetBridge,
  })
  const started = await receiver.startListening({ host: '127.0.0.1', port: 0, discoveryPort: 0 })
  const paired = await sender.pairWithTarget({ address: '127.0.0.1', port: started.listener.port, code: started.listener.pairingCode })
  const pairing = paired.outgoingPairings.find(pair => pair.status === 'awaiting_target_approval')
  receiver.approvePairing(receiver.getUiState().incomingPairings.find(pair => pair.status === 'awaiting_target_approval').pairingId)
  await sender.refresh()
  const proposed = await sender.sendRequest(pairing.pairingId, { continuous: true })
  const incoming = receiver.getUiState().incomingRequests[0]
  const workspaceId = incoming.plan.workspaces[0].workspaceId
  receiver.approveIncoming(incoming.requestId, {
    [workspaceId]: { included: true, optional: [], sessions: true },
  }, { [workspaceId]: targetRoot })
  await sender.refresh()
  await sender.startContinuousSync(proposed.outgoingRequests[0].requestId)
  stopAutoSync(sender)
  await sender.sync.tick()
  assert.equal(sender.getUiState().sync.outgoing.batchSeq, 1)
  const targetId = [...targetBridge.sessions.keys()][0]
  const targetLocal = targetBridge.sessions.get(targetId)
  assert.equal(targetLocal.events.length, 3)

  // Simulate the target DSH restoring/opening the copied standby session.
  targetLocal.events.push({ type: 'session/end-seed', seq: targetLocal.events.length, time: 10000, data: {} })
  sourceSessions.get(sourceRootId).events.push({
    type: 'tool/result', seq: 3, time: 10010,
    data: { message: { content: [{ type: 'text', text: 'r1' }] }, step: 1, turn: 1 },
    surfaceOp: 'append', sourceEventSeqs: [0, 1, 2],
  })
  await sender.sync.tick()
  assert.equal(sender.getUiState().sync.outgoing.batchSeq, 2, JSON.stringify(sender.getUiState().sync.outgoing.lastError))
  assert.equal(targetLocal.events.length, 5)
  assert.equal(targetLocal.events[4].seq, 4)
  assert.equal(targetLocal.events[4].type, 'tool/result')
  assert.deepEqual(targetLocal.events[4].sourceEventSeqs, [0, 1, 2])
  const outgoingSession = sender.sync.outgoing.workspaces[0].sessions.find(item => item.sourceSessionId === sourceRootId)
  const incomingSession = receiver.sync.incoming.workspaces[0].sessions.find(item => item.sourceSessionId === sourceRootId)
  assert.equal(outgoingSession.sourceEvents, 4)
  assert.equal(outgoingSession.targetEvents, 5)
  assert.deepEqual(outgoingSession.markerPositions, [3])
  assert.deepEqual(incomingSession.markerPositions, [3])

  sourceSessions.get(sourceRootId).events.push(
    {
      type: 'tool/result', seq: 4, time: 10020,
      data: { message: { content: [{ type: 'text', text: 'r2' }] }, step: 2, turn: 1 },
      surfaceOp: 'append', sourceEventSeqs: [3],
    },
    {
      type: 'developer/message', seq: 5, time: 10021,
      data: { message: { content: [{ type: 'text', text: 'dev' }] }, step: 2, turn: 1, headerSeq: 3 },
    },
  )
  await sender.sync.tick()
  assert.equal(sender.getUiState().sync.outgoing.batchSeq, 3, JSON.stringify(sender.getUiState().sync.outgoing.lastError))
  assert.equal(targetLocal.events.length, 7)
  assert.equal(targetLocal.events[5].seq, 5)
  assert.deepEqual(targetLocal.events[5].sourceEventSeqs, [4], 'a reference into the shifted suffix maps to the target sequence number')
  assert.equal(targetLocal.events[6].seq, 6)
  assert.equal(targetLocal.events[6].data.headerSeq, 4)
  assert.deepEqual(outgoingSession.markerPositions, [3])

  // A second restore marker shifts everything by two from now on.
  targetLocal.events.push({ type: 'session/end-seed', seq: targetLocal.events.length, time: 10030, data: {} })
  sourceSessions.get(sourceRootId).events.push({
    type: 'session/title', seq: 6, time: 10040, data: { title: 'Updated title', messageSeqs: [3, 4, 5] },
  })
  await sender.sync.tick()
  assert.equal(sender.getUiState().sync.outgoing.batchSeq, 4, JSON.stringify(sender.getUiState().sync.outgoing.lastError))
  assert.equal(targetLocal.events.length, 9)
  assert.equal(targetLocal.events[8].seq, 8)
  assert.deepEqual(targetLocal.events[8].data.messageSeqs, [4, 5, 6])
  const outgoingAfterFour = sender.sync.outgoing.workspaces[0].sessions.find(item => item.sourceSessionId === sourceRootId)
  const incomingAfterFour = receiver.sync.incoming.workspaces[0].sessions.find(item => item.sourceSessionId === sourceRootId)
  assert.deepEqual(outgoingAfterFour.markerPositions, [3, 6])
  assert.equal(outgoingAfterFour.sourceEvents, 7)
  assert.equal(outgoingAfterFour.targetEvents, 9)
  assert.deepEqual(incomingAfterFour.markerPositions, [3, 6])
})

test('M2/M3 multi-workspace cutover verifies every workspace, tolerates standby end-seed markers, syncs back and rolls back', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-sync-multi-cut-'))
  const alphaDir = join(root, 'alpha')
  const betaDir = join(root, 'beta')
  const alphaTarget = join(root, 'target-alpha')
  const betaTarget = join(root, 'target-beta')
  const sourceHome = join(root, 'source-home')
  const targetHome = join(root, 'target-home')
  for (const dir of [alphaDir, betaDir, sourceHome, targetHome]) await mkdir(dir, { recursive: true })
  await put(alphaDir, 'alpha.txt', 'alpha v1\n')
  await put(betaDir, 'nested/beta.txt', 'beta v1\n')

  const alphaSession = 'session-aaaaaaaa-1111-4111-8111-111111111111'
  const betaSession = 'session-bbbbbbbb-3333-4333-8333-333333333333'
  const header = (id, cwd) => ({ version: 4, id, createdAt: 1000, cwd, isSeeded: false, delegationDepth: 0, agentPreset: 'minimal' })
  const events = title => [
    { type: 'session/title', seq: 0, time: 1002, data: { title } },
    { type: 'user/message', seq: 1, time: 1003, data: { role: 'user', source: { kind: 'user' }, id: `${title}-message`, content: [{ type: 'text', text: title }] } },
  ]
  const sourceSessions = new Map([
    [alphaSession, { header: header(alphaSession, alphaDir), events: events('Alpha') }],
    [betaSession, { header: header(betaSession, betaDir), events: events('Beta') }],
  ])
  const alphaWorkspace = 'ws-alpha-multi'
  const betaWorkspace = 'ws-beta-multi'
  const sourceBridge = sessionBridge(sourceHome, sourceSessions)
  sourceBridge.workspaces.set(alphaWorkspace, {
    id: alphaWorkspace, title: 'Alpha', defaultEnvironmentId: 'env-alpha', root: alphaDir, sessionIds: [alphaSession],
  })
  sourceBridge.workspaces.set(betaWorkspace, {
    id: betaWorkspace, title: 'Beta', defaultEnvironmentId: 'env-beta', root: betaDir, sessionIds: [betaSession],
  })
  const targetBridge = sessionBridge(targetHome, new Map(), { target: true })
  const senderQuiesce = new QuiesceController({
    agents: { list: () => [] },
    sessions: { list: () => [], flush: async () => {} },
    sessionPersistence: null,
  })
  const receiverQuiesce = new QuiesceController({
    agents: { list: () => [] },
    sessions: { list: () => [], flush: async () => {} },
    sessionPersistence: null,
  })
  const sender = new MigrationService({
    registry: fakeRegistry([
      { id: alphaWorkspace, title: 'Alpha', defaultEnvironmentId: 'env-alpha', path: alphaDir, sessionIds: [alphaSession], sessionCount: 1 },
      { id: betaWorkspace, title: 'Beta', defaultEnvironmentId: 'env-beta', path: betaDir, sessionIds: [betaSession], sessionCount: 1 },
    ]),
    hostname: () => 'Multi-Cut-Source',
    platform: () => 'win32',
    discoveryPort: 0,
    dataDir: join(sourceHome, 'lan-migration'),
    chunkBytes: 512,
    quiesce: senderQuiesce,
    sessionBridge: sourceBridge,
  })
  const receiver = new MigrationService({
    registry: fakeRegistry([]),
    hostname: () => 'Multi-Cut-Target',
    platform: () => 'win32',
    discoveryPort: 0,
    dataDir: join(targetHome, 'lan-migration'),
    chunkBytes: 512,
    quiesce: receiverQuiesce,
    sessionBridge: targetBridge,
  })
  t.after(async () => {
    for (const service of [sender, receiver]) {
      try { await service.close() } catch {}
    }
    await rm(root, { recursive: true, force: true })
  })

  const started = await receiver.startListening({ host: '127.0.0.1', port: 0, discoveryPort: 0 })
  const paired = await sender.pairWithTarget({ address: '127.0.0.1', port: started.listener.port, code: started.listener.pairingCode })
  const pairingId = paired.outgoingPairings[0].pairingId
  receiver.approvePairing(receiver.getUiState().incomingPairings[0].pairingId)
  await sender.refresh()
  const proposed = await sender.sendRequest(pairingId, { continuous: true })
  const outgoingRequest = proposed.outgoingRequests[0]
  const incoming = receiver.getUiState().incomingRequests[0]
  receiver.approveIncoming(incoming.requestId, {
    [alphaWorkspace]: { included: true, optional: [], sessions: true },
    [betaWorkspace]: { included: true, optional: [], sessions: true },
  }, { [alphaWorkspace]: alphaTarget, [betaWorkspace]: betaTarget })
  await sender.refresh()
  await sender.startContinuousSync(outgoingRequest.requestId)
  stopAutoSync(sender)
  await sender.sync.tick()
  assert.equal(sender.getUiState().sync.outgoing.batchSeq, 1, JSON.stringify(sender.getUiState().sync.outgoing.lastError))
  assert.equal(receiver.getUiState().sync.incoming.batchSeq, 1)
  const syncId = sender.getUiState().sync.outgoing.syncId

  let alphaTargetSession = null
  let betaTargetSession = null
  for (const [id, item] of targetBridge.sessions) {
    if (item.header.cwd === alphaTarget && item.header.parentSession === undefined) alphaTargetSession = id
    if (item.header.cwd === betaTarget && item.header.parentSession === undefined) betaTargetSession = id
  }
  assert.ok(alphaTargetSession && betaTargetSession, 'both workspaces were seeded with root sessions')
  // Opening only the standby alpha session makes DSH append a target-local
  // end-seed marker. The beta workspace stays without markers.
  const alphaStandbyLog = targetBridge.sessions.get(alphaTargetSession).events
  alphaStandbyLog.push({ type: 'session/end-seed', seq: alphaStandbyLog.length, time: 2000, data: {} })

  // A target-side edit in one workspace must block the whole relationship's
  // takeover: no workspace may flip on its own.
  await put(betaTarget, 'nested/beta.txt', 'tampered on standby\n')
  await sender.requestCutover(syncId)
  await receiver.setCutoverDecision(syncId, true)
  await sender.sync.tick()
  stopAutoSync(sender)
  let cutSource = sender.getUiState().sync.outgoing
  assert.ok(cutSource, 'source keeps its role after refused multi-workspace takeover')
  assert.equal(cutSource.cutover.state, 'failed')
  assert.equal(cutSource.cutover.lastError.code, 'sync_cutover_verify_failed')
  assert.equal(cutSource.ownershipGeneration, 1)
  assert.equal(receiver.getUiState().sync.outgoing, null)
  assert.equal(receiver.getUiState().sync.incoming.ownershipGeneration, 1)
  assert.equal(senderQuiesce.getState().active, false, 'source fence is released after pre-commit failure')
  await put(betaTarget, 'nested/beta.txt', 'beta v1\n')
  await sender.cancelCutover(syncId)
  assert.equal(sender.getUiState().sync.outgoing.cutover, null)
  assert.equal(receiver.getUiState().sync.incoming.cutover, null)

  // Both workspaces flip together. The alpha standby marker is tolerated and
  // becomes a local marker of the new source, while beta has no local markers.
  await sender.requestCutover(syncId)
  await receiver.setCutoverDecision(syncId, true)
  await sender.sync.tick()
  stopAutoSync(receiver)
  stopAutoSync(sender)
  const oldSource = sender.getUiState().sync
  const newSource = receiver.getUiState().sync
  assert.equal(oldSource.outgoing, null, 'former source is no longer primary')
  assert.equal(newSource.incoming, null, 'former target is no longer a standby target')
  assert.equal(oldSource.incoming.ownershipGeneration, 2)
  assert.equal(newSource.outgoing.ownershipGeneration, 2)
  assert.equal(oldSource.incoming.keyDirection, 'reverse')
  assert.equal(newSource.outgoing.keyDirection, 'reverse')
  assert.equal(oldSource.incoming.fenced, true)
  assert.equal(senderQuiesce.getState().active, true, 'former source is held behind the DSH tool fence')
  assert.equal(newSource.outgoing.fenced, false)
  assert.equal(newSource.outgoing.flipPending, false)
  assert.equal(newSource.outgoing.paused, false)
  assert.equal(newSource.outgoing.workspaces.length, 2)
  assert.equal(oldSource.incoming.workspaces.length, 2)
  const newAlphaWorkspace = receiver.sync.outgoing.workspaces.find(item => item.sourceRoot === alphaTarget)
  const newBetaWorkspace = receiver.sync.outgoing.workspaces.find(item => item.sourceRoot === betaTarget)
  assert.ok(newAlphaWorkspace && newBetaWorkspace)
  const alphaMap = newAlphaWorkspace.sessions.find(item => item.sourceSessionId === alphaTargetSession)
  assert.equal(alphaMap.sourceEvents, 3)
  assert.equal(alphaMap.targetEvents, 2)
  assert.deepEqual(alphaMap.sourceMarkerPositions, [2])
  assert.deepEqual(alphaMap.markerPositions, [])
  const betaMap = newBetaWorkspace.sessions.find(item => item.sourceSessionId === betaTargetSession)
  assert.equal(betaMap.sourceEvents, 2)
  assert.equal(betaMap.targetEvents, 2)
  assert.deepEqual(betaMap.sourceMarkerPositions, [])
  assert.deepEqual(betaMap.markerPositions, [])
  const oldSourceAlphaWorkspace = sender.sync.incoming.workspaces.find(item => item.sourceRoot === alphaTarget)
  const alphaIncoming = oldSourceAlphaWorkspace.sessions.find(item => item.sourceSessionId === alphaTargetSession)
  assert.equal(alphaIncoming.targetSessionId, alphaSession)
  assert.equal(alphaIncoming.targetEvents, 2)
  assert.deepEqual(alphaIncoming.sourceMarkerPositions, [2])
  assert.deepEqual(alphaIncoming.markerPositions, [])

  // Continue only on the new source. Alpha has a source-local marker at seq 2,
  // so the reverse suffix and its messageSeqs reference must be shifted back
  // when appended to the old source's original session. Beta has no offset.
  sourceBridge.canAppendSession = async () => true
  const alphaLog = targetBridge.sessions.get(alphaTargetSession).events
  alphaLog.push({
    type: 'user/message', seq: alphaLog.length, time: 2001,
    data: { role: 'user', source: { kind: 'user' }, id: 'reverse-alpha-marker-offset', content: [{ type: 'text', text: 'after flip' }] },
  })
  alphaLog.push({
    type: 'session/title', seq: alphaLog.length, time: 2002,
    data: { title: 'Alpha after flip', messageSeqs: [3] },
  })
  const betaLog = targetBridge.sessions.get(betaTargetSession).events
  betaLog.push({
    type: 'user/message', seq: betaLog.length, time: 2003,
    data: { role: 'user', source: { kind: 'user' }, id: 'reverse-beta', content: [{ type: 'text', text: 'beta after flip' }] },
  })
  await put(alphaTarget, 'alpha.txt', 'alpha v2 reverse\n')
  await put(betaTarget, 'nested/beta.txt', 'beta v2 reverse\n')
  receiver.sync._markFileDirty()
  await receiver.sync.tick()
  stopAutoSync(receiver)
  const reverseOut = receiver.getUiState().sync.outgoing
  assert.equal(reverseOut.batchSeq, 2, JSON.stringify(reverseOut.lastError))
  assert.equal(sender.getUiState().sync.incoming.batchSeq, 2)
  const alphaAfter = sourceSessions.get(alphaSession).events
  assert.equal(alphaAfter.length, 4)
  assert.equal(alphaAfter[2].seq, 2)
  assert.equal(alphaAfter[2].data.id, 'reverse-alpha-marker-offset')
  assert.equal(alphaAfter[3].seq, 3)
  assert.deepEqual(alphaAfter[3].data.messageSeqs, [2], 'a source-local marker shifts internal references back to target coordinates')
  const betaAfter = sourceSessions.get(betaSession).events
  assert.equal(betaAfter.length, 3)
  assert.equal(betaAfter[2].data.id, 'reverse-beta')
  assert.equal(await readFile(join(alphaDir, 'alpha.txt'), 'utf8'), 'alpha v2 reverse\n')
  assert.equal(await readFile(join(betaDir, 'nested', 'beta.txt'), 'utf8'), 'beta v2 reverse\n')
  assert.equal(sender.getUiState().sync.incoming.fenced, true)
  assert.equal(senderQuiesce.getState().active, true, 'standby fence survives incoming reverse batches')

  // Rollback is another full-relationship cutover. The marker roles swap:
  // alpha becomes a target-local marker of the rolled-back target.
  await receiver.requestCutover(reverseOut.syncId)
  await sender.setCutoverDecision(syncId, true)
  await receiver.sync.tick()
  stopAutoSync(receiver)
  stopAutoSync(sender)
  const rolledSource = sender.getUiState().sync
  const rolledTarget = receiver.getUiState().sync
  assert.equal(rolledSource.outgoing.ownershipGeneration, 3)
  assert.equal(rolledSource.outgoing.keyDirection, 'forward')
  assert.equal(rolledSource.outgoing.flipPending, false)
  assert.equal(rolledSource.outgoing.paused, false)
  assert.equal(rolledSource.outgoing.workspaces.length, 2)
  assert.equal(rolledTarget.incoming.ownershipGeneration, 3)
  assert.equal(rolledTarget.incoming.keyDirection, 'forward')
  assert.equal(rolledTarget.incoming.fenced, true)
  assert.equal(rolledTarget.outgoing, null)
  assert.equal(rolledSource.incoming, null)
  assert.equal(receiverQuiesce.getState().active, true, 'rolled-back target is fenced')
  const rolledReceiverWorkspace = receiver.sync.incoming.workspaces.find(item => item.sourceRoot === alphaDir)
  const rolledReceiverAlpha = rolledReceiverWorkspace.sessions.find(item => item.targetSessionId === alphaTargetSession)
  assert.equal(rolledReceiverAlpha.sourceSessionId, alphaSession)
  assert.equal(rolledReceiverAlpha.sourceEvents, 4)
  assert.equal(rolledReceiverAlpha.targetEvents, 5)
  assert.deepEqual(rolledReceiverAlpha.markerPositions, [2])
  assert.deepEqual(rolledReceiverAlpha.sourceMarkerPositions, [])

  await put(alphaDir, 'alpha.txt', 'forward again after rollback\n')
  sender.sync._markFileDirty()
  await sender.sync.tick()
  stopAutoSync(sender)
  assert.equal(await readFile(join(alphaTarget, 'alpha.txt'), 'utf8'), 'forward again after rollback\n')
  assert.equal(receiver.getUiState().sync.incoming.batchSeq, 3)
})

test('M1 live target session append records the actual regenerated timestamps in its next baseline', async t => {
  const h = await createSyncHarness(t)
  h.targetBridge.rewriteAppendTime = true
  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  stopAutoSync(h.sender)
  assert.equal(h.sender.getUiState().sync.outgoing.batchSeq, 1)
  const targetRootId = [...h.targetBridge.sessions.keys()].find(id => h.targetBridge.sessions.get(id).header.cwd === h.targetRoot)
  assert.ok(targetRootId)
  const sourceEvents = h.sourceSessions.get(h.sourceRootId).events

  // The target session is "live" (loaded in DSH): appendSession returns the
  // actual regenerated events rather than the prepared source events.
  sourceEvents.push({
    type: 'user/message', seq: 2, time: 2001,
    data: { role: 'user', source: { kind: 'user' }, id: 'live-target-1', content: [{ type: 'text', text: 'first live append' }] },
  })
  await h.sender.sync.tick()
  let outgoing = h.sender.getUiState().sync.outgoing
  assert.equal(outgoing.batchSeq, 2, JSON.stringify({ error: outgoing.lastError, pending: outgoing.pendingBatch }))
  assert.equal(h.receiver.getUiState().sync.incoming.batchSeq, 2)
  const targetEvents = h.targetBridge.sessions.get(targetRootId).events
  assert.equal(targetEvents.length, 3)
  assert.equal(targetEvents[2].data.id, 'live-target-1')
  assert.notEqual(targetEvents[2].time, 2001, 'the fake live target rewrote the event timestamp')
  assert.ok(targetEvents[2].time > 1_000_000_000_000)

  // Before the fix the source kept the prepared hash (with time 2001) and the
  // following append failed with sync_target_session_diverged.
  sourceEvents.push({
    type: 'user/message', seq: 3, time: 2002,
    data: { role: 'user', source: { kind: 'user' }, id: 'live-target-2', content: [{ type: 'text', text: 'second live append' }] },
  })
  await h.sender.sync.tick()
  outgoing = h.sender.getUiState().sync.outgoing
  assert.equal(outgoing.batchSeq, 3, JSON.stringify({ error: outgoing.lastError, pending: outgoing.pendingBatch }))
  assert.equal(outgoing.lastError, null)
  assert.equal(h.receiver.getUiState().sync.incoming.batchSeq, 3)
  assert.equal(targetEvents.length, 4)
  assert.equal(targetEvents[3].data.id, 'live-target-2')
  const baseline = h.sender.sync.outgoing.workspaces[0].sessions.find(item => item.sourceSessionId === h.sourceRootId)
  assert.equal(baseline.targetEvents, 4)
  assert.equal(h.targetBridge.sessions.get(targetRootId).events.length, baseline.targetEvents)
})

test('a transiently stale target read does not strand an append whose baseline is on disk', async t => {
  const h = await createSyncHarness(t)
  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  stopAutoSync(h.sender)
  const targetRootId = [...h.targetBridge.sessions.keys()].find(id => h.targetBridge.sessions.get(id).header.cwd === h.targetRoot)
  assert.ok(targetRootId)
  const sourceEvents = h.sourceSessions.get(h.sourceRootId).events

  sourceEvents.push({
    type: 'user/message', seq: 2, time: 2001,
    data: { role: 'user', source: { kind: 'user' }, id: 'stale-read-1', content: [{ type: 'text', text: 'first' }] },
  })
  await h.sender.sync.tick()
  assert.equal(h.sender.getUiState().sync.outgoing.batchSeq, 2, JSON.stringify(h.sender.getUiState().sync.outgoing.lastError))
  assert.equal(h.targetBridge.sessions.get(targetRootId).events.length, 3)

  // Simulate a readSession() that briefly returns the target log as it looked
  // before the previous batch became visible (2 events instead of the recorded
  // baseline of 3). The baseline check must re-read briefly and then append.
  const stale = structuredClone(h.targetBridge.sessions.get(targetRootId))
  stale.events = stale.events.slice(0, 2)
  let staleReads = 2
  const realRead = h.targetBridge.readSession.bind(h.targetBridge)
  h.targetBridge.readSession = async (id) => {
    if (id === targetRootId && staleReads > 0) {
      staleReads -= 1
      return structuredClone(stale)
    }
    return realRead(id)
  }
  sourceEvents.push({
    type: 'user/message', seq: 3, time: 2002,
    data: { role: 'user', source: { kind: 'user' }, id: 'stale-read-2', content: [{ type: 'text', text: 'second' }] },
  })
  await h.sender.sync.tick()
  const outgoing = h.sender.sync.outgoing
  assert.equal(outgoing.batchSeq, 3, JSON.stringify({ error: outgoing.lastError, pending: outgoing.pendingBatch }))
  assert.equal(outgoing.lastError, null)
  assert.equal(staleReads, 0, 'the baseline check re-read until the persisted target prefix was visible')
  const targetEvents = h.targetBridge.sessions.get(targetRootId).events
  assert.equal(targetEvents.length, 4)
  assert.equal(targetEvents[3].data.id, 'stale-read-2')
})

test('a genuinely changed target log still stops safely and reports baseline diagnostics', async t => {
  const h = await createSyncHarness(t)
  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  stopAutoSync(h.sender)
  const targetRootId = [...h.targetBridge.sessions.keys()].find(id => h.targetBridge.sessions.get(id).header.cwd === h.targetRoot)
  assert.ok(targetRootId)
  const target = h.targetBridge.sessions.get(targetRootId)
  target.events[1].data.content[0].text = 'changed on the standby target'
  h.sourceSessions.get(h.sourceRootId).events.push({
    type: 'user/message', seq: 2, time: 2001,
    data: { role: 'user', source: { kind: 'user' }, id: 'after-real-divergence', content: [{ type: 'text', text: 'new source event' }] },
  })
  await h.sender.sync.tick()
  const outgoing = h.sender.getUiState().sync.outgoing
  assert.equal(outgoing.batchSeq, 1)
  assert.equal(outgoing.paused, true)
  assert.equal(outgoing.lastError?.code, 'sync_target_session_diverged')
  assert.match(outgoing.lastError.message, /预期前 2 条哈希 [0-9a-f]{12}…，实际读到 2 条、前 2 条哈希 [0-9a-f]{12}…/)
  assert.equal(h.receiver.getUiState().sync.incoming.lastError?.code, 'sync_target_session_diverged')
  assert.equal(target.events.length, 2, 'the diverged target log is not truncated or overwritten')
})

test('the real session bridge returns actual live append events so the sync baseline can hash them', async () => {
  const source = await readFile(new URL('../index.js', import.meta.url), 'utf8')
  assert.match(source, /appendEventsToLiveSession\(live, events, appendPluginRecord\)/)
  assert.match(source, /loadAppendPluginRecord\(\)/)
  assert.match(source, /if \(typeof module\.appendPluginRecord === 'function'\)/)
  assert.match(source, /const persisted = await readPersistedAppendedEvents\(ctx\.get\('sessionPersistence'\), id, appended\)/)
  assert.match(source, /return persisted \?\? appended/)
  assert.match(source, /return events/)
  assert.match(source, /async flushSession\(id\)/)
  assert.match(source, /await sessions\.flush\(live\)/)
  const restoreSource = await readFile(new URL('../lib/session-restore.js', import.meta.url), 'utf8')
  assert.match(restoreSource, /await target\.flushSession\(record\.targetSessionId\)/)
  assert.match(restoreSource, /实际读到 \$\{actualEvents\} 条/)
})

test('the session bridge and cutover verification refresh the live Agent turn counter', async () => {
  const bridgeSource = await readFile(new URL('../index.js', import.meta.url), 'utf8')
  const syncSource = await readFile(new URL('../lib/sync.js', import.meta.url), 'utf8')
  const appendAt = bridgeSource.indexOf('appendEventsToLiveSession(live, events, appendPluginRecord)')
  const refreshAt = bridgeSource.indexOf("refreshLiveAgentTurnCounter(ctx.get('agents'), id)")
  assert.ok(appendAt >= 0 && refreshAt > appendAt, 'live append is followed by the Agent turn-counter refresh')
  assert.match(bridgeSource, /async refreshAgentTurnCounter\(id\)/)
  assert.match(syncSource, /await bridge\?\.refreshAgentTurnCounter\?\.\(sessionId\)/)
})

test('M1 target-local DSH title and delivery metadata beyond the baseline is tolerated while conversation content is still rejected', async t => {
  const h = await createSyncHarness(t)
  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  stopAutoSync(h.sender)
  const targetRootId = [...h.targetBridge.sessions.keys()].find(id => h.targetBridge.sessions.get(id).header.cwd === h.targetRoot)
  assert.ok(targetRootId)
  const target = h.targetBridge.sessions.get(targetRootId)
  // Simulate DSH generating log-only metadata on the loaded target session
  // after the last successful baseline.
  target.events.push(
    { type: 'session/end-seed', seq: 2, time: 5000, data: {} },
    { type: 'session/title-llm-request', seq: 3, time: 5001, data: { titleProvider: 'test', messageSeqs: [1] } },
    { type: 'session-log-deepseek/delivery-accepted', seq: 4, time: 5002, data: { sessionId: targetRootId, throughSeq: 0 } },
    { type: 'session/title', seq: 5, time: 5003, data: { title: 'Local title', messageSeqs: [1], source: { kind: 'model' } } },
  )
  h.sourceSessions.get(h.sourceRootId).events.push({
    type: 'user/message', seq: 2, time: 2001,
    data: { role: 'user', source: { kind: 'user' }, id: 'after-local-metadata', content: [{ type: 'text', text: 'first' }] },
  })
  await h.sender.sync.tick()
  let outgoing = h.sender.getUiState().sync.outgoing
  assert.equal(outgoing.batchSeq, 2, JSON.stringify({ error: outgoing.lastError, pending: outgoing.pendingBatch }))
  assert.equal(h.receiver.getUiState().sync.incoming.batchSeq, 2)
  assert.equal(target.events.length, 7)
  assert.equal(target.events[6].seq, 6)
  assert.equal(target.events[6].data.id, 'after-local-metadata')
  let baseline = h.sender.sync.outgoing.workspaces[0].sessions.find(item => item.sourceSessionId === h.sourceRootId)
  assert.equal(baseline.targetEvents, 7)
  assert.deepEqual(baseline.markerPositions, [2, 2, 2, 2])
  assert.deepEqual(baseline.sourceMarkerPositions, [])

  h.sourceSessions.get(h.sourceRootId).events.push({
    type: 'user/message', seq: 3, time: 2002,
    data: { role: 'user', source: { kind: 'user' }, id: 'after-local-metadata-2', content: [{ type: 'text', text: 'second' }] },
  })
  await h.sender.sync.tick()
  outgoing = h.sender.getUiState().sync.outgoing
  assert.equal(outgoing.batchSeq, 3, JSON.stringify({ error: outgoing.lastError, pending: outgoing.pendingBatch }))
  assert.equal(target.events.length, 8)
  assert.equal(target.events[7].seq, 7)
  assert.equal(target.events[7].data.id, 'after-local-metadata-2')

  // Actual target conversation content after the baseline must still refuse
  // the append rather than silently merging divergent sessions.
  target.events.push({
    type: 'user/message', seq: 8, time: 6000,
    data: { role: 'user', source: { kind: 'user' }, id: 'target-used', content: [{ type: 'text', text: 'target used' }] },
  })
  h.sourceSessions.get(h.sourceRootId).events.push({
    type: 'user/message', seq: 4, time: 2003,
    data: { role: 'user', source: { kind: 'user' }, id: 'should-reject', content: [{ type: 'text', text: 'third' }] },
  })
  await h.sender.sync.tick()
  outgoing = h.sender.getUiState().sync.outgoing
  assert.equal(outgoing.batchSeq, 3)
  assert.equal(outgoing.lastError?.code, 'sync_target_session_diverged')
  assert.match(outgoing.lastError.message, /非本地元数据/)
})

test('M2/M3 cutover tolerates target-local title and delivery metadata extras and continues reverse sync', async t => {
  const h = await createSyncHarness(t)
  const sourceBridge = h.sender._session
  sourceBridge.workspaces.set('ws-sync', {
    id: 'ws-sync', title: 'Sync workspace', defaultEnvironmentId: 'env-sync',
    root: h.sourceRoot, sessionIds: [h.sourceRootId],
  })
  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  stopAutoSync(h.sender)
  const targetRootId = [...h.targetBridge.sessions.keys()].find(id => h.targetBridge.sessions.get(id).header.cwd === h.targetRoot)
  assert.ok(targetRootId)
  const target = h.targetBridge.sessions.get(targetRootId)
  target.events.push(
    { type: 'session/end-seed', seq: 2, time: 5000, data: {} },
    { type: 'session/title-llm-request', seq: 3, time: 5001, data: { titleProvider: 'test', messageSeqs: [1] } },
    { type: 'session-log-deepseek/delivery-accepted', seq: 4, time: 5002, data: { sessionId: targetRootId, throughSeq: 0 } },
    { type: 'session/title', seq: 5, time: 5003, data: { title: 'Local title', messageSeqs: [1], source: { kind: 'model' } } },
  )
  const syncId = h.sender.getUiState().sync.outgoing.syncId
  await h.sender.requestCutover(syncId)
  await h.receiver.setCutoverDecision(syncId, true)
  await h.sender.sync.tick()
  stopAutoSync(h.sender)
  stopAutoSync(h.receiver)
  const oldSource = h.sender.getUiState().sync
  const newSource = h.receiver.getUiState().sync
  assert.equal(oldSource.outgoing, null, 'former source is no longer primary')
  assert.equal(newSource.incoming, null, 'former target is no longer a standby target')
  assert.equal(oldSource.incoming.ownershipGeneration, 2)
  assert.equal(newSource.outgoing.ownershipGeneration, 2)
  assert.equal(oldSource.incoming.fenced, true)
  const newSourceSession = h.receiver.sync.outgoing.workspaces[0].sessions.find(item => item.sourceSessionId === targetRootId)
  assert.ok(newSourceSession)
  assert.equal(newSourceSession.sourceEvents, 6)
  assert.equal(newSourceSession.targetEvents, 2)
  assert.deepEqual(newSourceSession.sourceMarkerPositions, [2, 2, 2, 2])
  assert.deepEqual(newSourceSession.markerPositions, [])
  const oldSourceSession = h.sender.sync.incoming.workspaces[0].sessions.find(item => item.targetSessionId === h.sourceRootId)
  assert.ok(oldSourceSession)
  assert.equal(oldSourceSession.sourceEvents, 6)
  assert.equal(oldSourceSession.targetEvents, 2)
  assert.deepEqual(oldSourceSession.sourceMarkerPositions, [2, 2, 2, 2])

  // Continue on the new source; its inherited target-local metadata must be
  // skipped when computing the canonical suffix for the old source's session.
  sourceBridge.canAppendSession = async () => true
  target.events.push({
    type: 'user/message', seq: 6, time: 2001,
    data: { role: 'user', source: { kind: 'user' }, id: 'after-cutover-meta', content: [{ type: 'text', text: 'after flip' }] },
  })
  await h.receiver.sync.tick()
  stopAutoSync(h.receiver)
  const reverseOut = h.receiver.getUiState().sync.outgoing
  assert.equal(reverseOut.batchSeq, 2, JSON.stringify({ error: reverseOut.lastError, pending: reverseOut.pendingBatch }))
  assert.equal(h.sender.getUiState().sync.incoming.batchSeq, 2)
  const oldSourceEvents = h.sourceSessions.get(h.sourceRootId).events
  assert.equal(oldSourceEvents.length, 3)
  assert.equal(oldSourceEvents[2].seq, 2)
  assert.equal(oldSourceEvents[2].data.id, 'after-cutover-meta')
})

test('reverse rebuild reuses the old target session when the new source has extra local markers, then continues syncing', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-reverse-reuse-'))
  const sourceRoot = join(root, 'source')
  const targetRoot = join(root, 'target')
  const sourceHome = join(root, 'source-home')
  const targetHome = join(root, 'target-home')
  await mkdir(sourceRoot, { recursive: true })
  await mkdir(targetRoot, { recursive: true })
  await mkdir(sourceHome, { recursive: true })
  await mkdir(targetHome, { recursive: true })
  await put(sourceRoot, 'README.md', 'reverse reuse\n')
  const sourceRootId = 'session-55555555-5555-4555-8555-555555555555'
  const header = { version: 4, id: sourceRootId, createdAt: 1000, cwd: sourceRoot, isSeeded: false, delegationDepth: 0, agentPreset: 'minimal' }
  const message = (seq, id) => ({
    type: 'user/message', seq, time: 1000 + seq,
    data: { role: 'user', source: { kind: 'user' }, id, content: [{ type: 'text', text: id }] },
    surfaceOp: 'append',
  })
  const events = [
    message(0, 'reverse-0'),
    { type: 'session/end-seed', seq: 1, time: 1001, data: {} },
    message(2, 'reverse-1'),
    { type: 'session/end-seed', seq: 3, time: 1003, data: {} },
  ]
  const sourceSessions = new Map([[sourceRootId, { header, events }]])
  let sender
  let receiver
  t.after(async () => {
    if (sender) await sender.close().catch(() => {})
    if (receiver) await receiver.close().catch(() => {})
    await rm(root, { recursive: true, force: true })
  })
  const senderQuiesce = new QuiesceController({ agents: { list: () => [] }, sessions: { list: () => [], flush: async () => {} }, sessionPersistence: null })
  const receiverQuiesce = new QuiesceController({ agents: { list: () => [] }, sessions: { list: () => [], flush: async () => {} }, sessionPersistence: null })
  const sourceBridge = sessionBridge(sourceHome, sourceSessions)
  sourceBridge.getWorkspaceRoots = async () => [sourceRootId]
  const targetBridge = sessionBridge(targetHome, new Map(), { target: true })
  const senderData = join(sourceHome, 'lan-migration')
  const receiverData = join(targetHome, 'lan-migration')
  sender = new MigrationService({
    registry: fakeRegistry([{
      id: 'ws-reverse-reuse', title: 'Reverse reuse workspace', defaultEnvironmentId: 'env-reverse-reuse',
      path: sourceRoot, sessionIds: [sourceRootId], sessionCount: 1,
    }]),
    hostname: () => 'Reverse-Reuse-Source',
    platform: () => 'win32',
    discoveryPort: 0,
    dataDir: senderData,
    chunkBytes: 512,
    quiesce: senderQuiesce,
    sessionBridge: sourceBridge,
  })
  receiver = new MigrationService({
    registry: fakeRegistry([]),
    hostname: () => 'Reverse-Reuse-Target',
    platform: () => 'win32',
    discoveryPort: 0,
    dataDir: receiverData,
    chunkBytes: 512,
    quiesce: receiverQuiesce,
    sessionBridge: targetBridge,
  })
  const started = await receiver.startListening({ host: '127.0.0.1', port: 0, discoveryPort: 0 })
  const establish = async () => {
    const paired = await sender.pairWithTarget({ address: '127.0.0.1', port: started.listener.port, code: receiver.getUiState().listener.pairingCode })
    const pairing = paired.outgoingPairings.find(pair => pair.status === 'awaiting_target_approval')
      ?? paired.outgoingPairings[paired.outgoingPairings.length - 1]
    receiver.approvePairing(receiver.getUiState().incomingPairings.find(pair => pair.status === 'awaiting_target_approval').pairingId)
    await sender.refresh()
    const proposed = await sender.sendRequest(pairing.pairingId, { continuous: true })
    const incoming = receiver.getUiState().incomingRequests[0]
    const workspaceId = incoming.plan.workspaces[0].workspaceId
    receiver.approveIncoming(incoming.requestId, {
      [workspaceId]: { included: true, optional: [], sessions: true },
    }, { [workspaceId]: targetRoot })
    await sender.refresh()
    await sender.startContinuousSync(proposed.outgoingRequests[0].requestId)
    stopAutoSync(sender)
    await sender.sync.tick()
  }

  await establish()
  assert.equal(sender.getUiState().sync.outgoing.batchSeq, 1, JSON.stringify(sender.getUiState().sync.outgoing.lastError))
  assert.equal(receiver.getUiState().sync.incoming.batchSeq, 1)
  const targetIds = [...targetBridge.sessions.keys()]
  assert.equal(targetIds.length, 1)
  const targetId = targetIds[0]
  const targetBefore = targetBridge.sessions.get(targetId).events
  assert.deepEqual(targetBefore.map(event => event.type), [
    'user/message', 'session/end-seed', 'user/message', 'session/end-seed',
  ])

  // Remove the relationship on both sides; the old target session remains.
  await sender.removeSync(sender.getUiState().sync.outgoing.syncId)
  await receiver.removeSync(receiver.getUiState().sync.incoming.syncId)

  // The new source (formerly the target) now carries an extra local end-seed
  // from its old target role, title metadata, and new conversation content.
  const revised = [
    message(0, 'reverse-0'),
    { type: 'session/end-seed', seq: 1, time: 1001, data: {} },
    { type: 'session/end-seed', seq: 2, time: 1002, data: {} },
    message(3, 'reverse-1'),
    { type: 'session/end-seed', seq: 4, time: 1004, data: {} },
    { type: 'session/title-llm-request', seq: 5, time: 1005, data: { titleProvider: 'test', messageSeqs: [0] } },
    { type: 'session/title', seq: 6, time: 1006, data: { title: 'Reverse rebuild', messageSeqs: [0], source: { kind: 'model' } } },
    message(7, 'reverse-2'),
  ]
  events.splice(0, events.length, ...revised)
  await establish()
  let outgoing = sender.sync.outgoing
  assert.equal(outgoing.batchSeq, 1, JSON.stringify(outgoing.lastError))
  assert.equal(outgoing.lastError, null)
  assert.equal(receiver.getUiState().sync.incoming.batchSeq, 1)
  assert.deepEqual([...targetBridge.sessions.keys()], targetIds, 'the rebuilt relationship reuses the existing target session')
  const targetAfter = targetBridge.sessions.get(targetId).events
  assert.deepEqual(targetAfter.map(event => event.seq), [0, 1, 2, 3, 4, 5, 6])
  assert.deepEqual(targetAfter.map(event => event.type), [
    'user/message', 'session/end-seed', 'user/message', 'session/end-seed',
    'session/title-llm-request', 'session/title', 'user/message',
  ])
  assert.equal(targetAfter[6].data.id, 'reverse-2')
  const baseline = outgoing.workspaces[0].sessions[0]
  assert.equal(baseline.sourceEvents, 8)
  assert.equal(baseline.targetEvents, 7)
  assert.deepEqual(baseline.sourceMarkerPositions, [2], 'the extra source-local end-seed is recorded for future snapshots')
  assert.deepEqual(baseline.markerPositions, [])

  events.push(message(8, 'reverse-3'))
  await sender.sync.tick()
  outgoing = sender.sync.outgoing
  assert.equal(outgoing.batchSeq, 2, JSON.stringify({ error: outgoing.lastError, pending: outgoing.pendingBatch }))
  assert.equal(receiver.getUiState().sync.incoming.batchSeq, 2)
  const targetFinal = targetBridge.sessions.get(targetId).events
  assert.equal(targetFinal.length, 8)
  assert.equal(targetFinal[7].seq, 7)
  assert.equal(targetFinal[7].data.id, 'reverse-3')
  const nextBaseline = outgoing.workspaces[0].sessions[0]
  assert.equal(nextBaseline.sourceEvents, 9)
  assert.equal(nextBaseline.targetEvents, 8)
  assert.deepEqual(nextBaseline.sourceMarkerPositions, [2])
  assert.deepEqual(nextBaseline.markerPositions, [])
})

async function seedNestedGitRepo(h, relative = 'repo', tracked = 'README.md', content = 'git repo v1\n') {
  const sourceRepo = join(h.sourceRoot, ...relative.split('/'))
  await mkdir(sourceRepo, { recursive: true })
  await git(sourceRepo, 'init')
  await git(sourceRepo, 'config', 'user.name', 'Sync Git Test')
  await git(sourceRepo, 'config', 'user.email', 'sync-git@example.invalid')
  await git(sourceRepo, 'config', 'core.autocrlf', 'false')
  await put(sourceRepo, tracked, content)
  await git(sourceRepo, 'add', '.')
  await git(sourceRepo, '-c', 'commit.gpgsign=false', 'commit', '-m', 'initial')
  return sourceRepo
}

test('M2 cutover refuses a nested Git repository whose standby worktree changed after the baseline', async t => {
  const h = await createSyncHarness(t)
  await seedNestedGitRepo(h)
  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  assert.equal(h.sender.getUiState().sync.outgoing.batchSeq, 1)
  const targetRepo = join(h.targetRoot, 'repo')
  assert.equal(await readFile(join(targetRepo, 'README.md'), 'utf8'), 'git repo v1\n')
  const incomingFile = JSON.parse(await readFile(join(h.targetHome, 'lan-migration', 'sync', 'incoming.json'), 'utf8'))
  assert.equal(incomingFile.workspaces[0].gitRepositories?.length, 1, 'the target records one nested Git baseline')
  assert.equal(incomingFile.workspaces[0].gitRepositories[0].repoPath, 'repo')
  assert.match(incomingFile.workspaces[0].gitRepositories[0].digest, /^[a-f0-9]{64}$/)

  const syncId = h.sender.getUiState().sync.outgoing.syncId
  await h.sender.requestCutover(syncId)
  await h.receiver.setCutoverDecision(syncId, true)
  // Change a tracked file inside the standby repository right before commit
  // verification, after the final delta batch has already restored it. The
  // ordinary file baseline does not list repository contents, so only the Git
  // fingerprint can catch this divergence before ownership flips.
  const originalVerify = h.receiver.sync._verifyTargetBaseline.bind(h.receiver.sync)
  let tampered = false
  h.receiver.sync._verifyTargetBaseline = async record => {
    if (!tampered) {
      tampered = true
      await put(targetRepo, 'README.md', 'changed inside standby Git worktree\n')
    }
    return originalVerify(record)
  }
  await h.sender.sync.tick()
  stopAutoSync(h.sender)
  assert.equal(tampered, true)
  const source = h.sender.getUiState().sync.outgoing
  assert.equal(source.ownershipGeneration, 1, 'ownership never flipped')
  assert.equal(source.cutover.state, 'failed')
  assert.equal(source.cutover.lastError.code, 'sync_cutover_verify_failed')
  assert.match(source.cutover.lastError.message, /Git/)
  const target = h.receiver.getUiState().sync.incoming
  assert.ok(target, 'standby target keeps its incoming role')
  assert.equal(target.ownershipGeneration, 1)
  assert.equal(target.cutover, null)
  assert.equal(h.receiver.getUiState().sync.outgoing, null)
})

test('M3 flip captures the old source Git baseline and verifies it when ownership flips back', async t => {
  const h = await createSyncHarness(t)
  await seedNestedGitRepo(h)
  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  const syncId = h.sender.getUiState().sync.outgoing.syncId
  await h.sender.requestCutover(syncId)
  await h.receiver.setCutoverDecision(syncId, true)
  await h.sender.sync.tick()
  stopAutoSync(h.receiver)
  stopAutoSync(h.sender)
  assert.equal(h.sender.getUiState().sync.incoming.ownershipGeneration, 2)
  assert.equal(h.receiver.getUiState().sync.outgoing.ownershipGeneration, 2)
  const oldSourceIncoming = JSON.parse(await readFile(join(h.sourceHome, 'lan-migration', 'sync', 'incoming.json'), 'utf8'))
  assert.equal(oldSourceIncoming.workspaces[0].gitRepositories?.length, 1,
    'the old source, now a standby target, starts with a fresh Git baseline')
  assert.equal(oldSourceIncoming.workspaces[0].gitRepositories[0].repoPath, 'repo')
  assert.match(oldSourceIncoming.workspaces[0].gitRepositories[0].digest, /^[a-f0-9]{64}$/)

  // Push one reverse batch so the reversed relationship has settled, then
  // change the old source repository while it is the standby target, at the
  // moment of commit verification after any final delta has been applied.
  await h.receiver.sync.tick()
  stopAutoSync(h.receiver)
  const originalVerify = h.sender.sync._verifyTargetBaseline.bind(h.sender.sync)
  let tampered = false
  h.sender.sync._verifyTargetBaseline = async record => {
    if (!tampered) {
      tampered = true
      await put(join(h.sourceRoot, 'repo'), 'README.md', 'old source changed after flip\n')
    }
    return originalVerify(record)
  }
  const reverseOutgoing = h.receiver.getUiState().sync.outgoing
  await h.receiver.requestCutover(reverseOutgoing.syncId)
  await h.sender.setCutoverDecision(reverseOutgoing.syncId, true)
  await h.receiver.sync.tick()
  stopAutoSync(h.receiver)
  assert.equal(tampered, true)
  const failedSource = h.receiver.getUiState().sync.outgoing
  assert.ok(failedSource, 'new source keeps its role after refused rollback')
  assert.equal(failedSource.ownershipGeneration, 2)
  assert.equal(failedSource.cutover.state, 'failed')
  assert.equal(failedSource.cutover.lastError.code, 'sync_cutover_verify_failed')
  assert.match(failedSource.cutover.lastError.message, /Git/)
  const targetAfter = h.sender.getUiState().sync.incoming
  assert.ok(targetAfter, 'old source stays the standby target')
  assert.equal(targetAfter.ownershipGeneration, 2)
  assert.equal(targetAfter.cutover, null)
  assert.equal(h.sender.getUiState().sync.outgoing, null)
})

test('M1 continuous sync mirrors source session archive state without resending session events', async t => {
  const h = await createSyncHarness(t)
  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  const initial = h.sender.sync.outgoing.workspaces[0].sessions[0]
  const targetId = initial.targetSessionId
  assert.equal(initial.archived, false)
  assert.equal(h.receiver._session.archived.has(targetId), false)

  await h.sender._session.setSessionArchived(h.sourceRootId, true)
  await h.sender.sync.tick()
  stopAutoSync(h.sender)
  const archivedOut = h.sender.getUiState().sync.outgoing
  assert.equal(archivedOut.batchSeq, 2, JSON.stringify({ error: archivedOut.lastError, pending: archivedOut.pendingBatch }))
  const archivedBaseline = h.sender.sync.outgoing.workspaces[0].sessions[0]
  assert.equal(archivedBaseline.archived, true)
  assert.equal(archivedBaseline.sourceEvents, initial.sourceEvents, 'archiving sends no session content')
  assert.equal(h.receiver._session.archived.has(targetId), true, 'the target mirrors the archive')
  assert.equal(h.receiver.getUiState().sync.incoming.batchSeq, 2)
  assert.equal(h.receiver.sync.incoming.workspaces[0].sessions[0].archived, true)
  const archivedIncoming = JSON.parse(await readFile(join(h.targetHome, 'lan-migration', 'sync', 'incoming.json'), 'utf8'))
  assert.equal(archivedIncoming.workspaces[0].sessions[0].archived, true)

  await h.sender._session.setSessionArchived(h.sourceRootId, false)
  await h.sender.sync.tick()
  stopAutoSync(h.sender)
  const unarchivedOut = h.sender.getUiState().sync.outgoing
  assert.equal(unarchivedOut.batchSeq, 3, JSON.stringify({ error: unarchivedOut.lastError, pending: unarchivedOut.pendingBatch }))
  assert.equal(h.sender.sync.outgoing.workspaces[0].sessions[0].archived, false)
  assert.equal(h.sender.sync.outgoing.workspaces[0].sessions[0].sourceEvents, initial.sourceEvents)
  assert.equal(h.receiver._session.archived.has(targetId), false, 'the target mirrors the unarchive')
  assert.equal(h.receiver.getUiState().sync.incoming.batchSeq, 3)
  assert.equal(h.receiver.sync.incoming.workspaces[0].sessions[0].archived, false)
})

test('M1 a target archive failure does not acknowledge the batch and retries after recovery', async t => {
  const h = await createSyncHarness(t)
  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  const initial = h.sender.sync.outgoing.workspaces[0].sessions[0]
  const targetId = initial.targetSessionId
  const originalSetArchived = h.receiver._session.setSessionArchived.bind(h.receiver._session)
  let failArchive = true
  h.receiver._session.setSessionArchived = async (id, archived) => {
    if (failArchive) throw Object.assign(new Error('simulated archive write failure'), { code: 'session_archive_update_failed' })
    return originalSetArchived(id, archived)
  }
  await h.sender._session.setSessionArchived(h.sourceRootId, true)
  await h.sender.sync.tick()
  stopAutoSync(h.sender)
  const failedOut = h.sender.getUiState().sync.outgoing
  assert.equal(failedOut.batchSeq, 1, 'the failed batch was not committed on the source')
  assert.equal(failedOut.lastError?.code, 'session_archive_update_failed')
  assert.equal(h.receiver.getUiState().sync.incoming.batchSeq, 1, 'the failed archive did not advance the target cursor')
  assert.equal(h.receiver._session.sessions.get(targetId)?.header.id, targetId, 'the existing target session is still there')
  assert.equal(h.receiver._session.archived.has(targetId), false)

  failArchive = false
  h.sender.sync.outgoing.retryAt = 0
  await h.sender.sync.tick()
  stopAutoSync(h.sender)
  const recoveredOut = h.sender.getUiState().sync.outgoing
  assert.equal(recoveredOut.batchSeq, 2, JSON.stringify({ error: recoveredOut.lastError }))
  assert.equal(h.sender.sync.outgoing.workspaces[0].sessions[0].archived, true)
  assert.equal(h.receiver._session.archived.has(targetId), true)
  assert.equal(h.receiver.getUiState().sync.incoming.batchSeq, 2)
})

test('M2 cutover refuses a standby target whose session archive state diverged from the baseline', async t => {
  const h = await createSyncHarness(t)
  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  const syncId = h.sender.getUiState().sync.outgoing.syncId
  const initial = h.sender.sync.outgoing.workspaces[0].sessions[0]
  const targetId = initial.targetSessionId
  await h.sender._session.setSessionArchived(h.sourceRootId, true)
  await h.sender.sync.tick()
  assert.equal(h.receiver._session.archived.has(targetId), true)
  assert.equal(h.sender.sync.outgoing.workspaces[0].sessions[0].archived, true)

  // A local unarchive on the standby target is not part of the synced baseline.
  await h.receiver._session.setSessionArchived(targetId, false)
  await h.sender.requestCutover(syncId)
  await h.receiver.setCutoverDecision(syncId, true)
  await h.sender.sync.tick()
  stopAutoSync(h.sender)
  const source = h.sender.getUiState().sync.outgoing
  assert.equal(source.ownershipGeneration, 1, 'ownership never flipped')
  assert.equal(source.cutover.state, 'failed')
  assert.equal(source.cutover.lastError.code, 'sync_cutover_verify_failed')
  assert.match(source.cutover.lastError.message, /归档/)
  const target = h.receiver.getUiState().sync.incoming
  assert.ok(target, 'target keeps its standby role')
  assert.equal(target.ownershipGeneration, 1)
  assert.equal(target.cutover, null)
  assert.equal(h.receiver.getUiState().sync.outgoing, null)
})

test('M1 initial sync creates a source-archived session on the target in archived state', async t => {
  const h = await createSyncHarness(t)
  const childId = 'session-22222222-2222-4222-8222-222222222222'
  h.sourceSessions.set(childId, {
    header: {
      version: 4, id: childId, createdAt: 1001, cwd: h.sourceRoot, parentSession: h.sourceRootId,
      origin: 'subagent', isSeeded: false, delegationDepth: 1, agentPreset: 'minimal',
    },
    events: [{
      type: 'user/message', seq: 0, time: 1004,
      data: { role: 'user', source: { kind: 'user' }, id: 'archived-child', content: [{ type: 'text', text: 'child' }] },
    }],
  })
  h.sender._session.archived.add(childId)
  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  assert.equal(h.sender.getUiState().sync.outgoing.batchSeq, 1)
  const baseline = h.sender.sync.outgoing.workspaces[0].sessions.find(item => item.sourceSessionId === childId)
  assert.ok(baseline)
  assert.equal(baseline.archived, true)
  const targetId = baseline.targetSessionId
  assert.equal(h.receiver._session.sessions.has(targetId), true, 'the target session was created')
  assert.equal(h.receiver._session.archived.has(targetId), true, 'the new target session is created archived')
  assert.equal(h.receiver.sync.incoming.workspaces[0].sessions.find(item => item.sourceSessionId === childId).archived, true)
})

test('M2 cutover request waits for a short in-flight sync check instead of failing with sync_busy', async t => {
  const h = await createSyncHarness(t)
  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  const syncId = h.sender.getUiState().sync.outgoing.syncId
  h.sender.sync._busy = true
  h.sender.sync._cutoverIdleWaitMs = 2500
  const pending = h.sender.requestCutover(syncId)
  setTimeout(() => { h.sender.sync._busy = false }, 120)
  await pending
  assert.equal(h.sender.getUiState().sync.outgoing.cutover.state, 'pending')
  assert.equal(h.receiver.getUiState().sync.incoming.cutover.state, 'pending')
})

test('M2 cutover request reports sync_busy when the sync loop stays busy beyond the wait bound', async t => {
  const h = await createSyncHarness(t)
  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  const syncId = h.sender.getUiState().sync.outgoing.syncId
  h.sender.sync._busy = true
  h.sender.sync._cutoverIdleWaitMs = 150
  await assert.rejects(
    h.sender.requestCutover(syncId),
    error => error.code === 'sync_busy' && /当前检查/.test(error.message),
  )
  h.sender.sync._busy = false
  assert.equal(h.sender.getUiState().sync.outgoing.cutover, null)
  assert.equal(h.receiver.getUiState().sync.incoming.cutover, null)
})

test('M2 repeated cutover request clicks while the first is waiting send only one request', async t => {
  const h = await createSyncHarness(t)
  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  const syncId = h.sender.getUiState().sync.outgoing.syncId
  h.sender.sync._busy = true
  h.sender.sync._cutoverIdleWaitMs = 1500
  const first = h.sender.requestCutover(syncId)
  await assert.rejects(h.sender.requestCutover(syncId), error => error.code === 'sync_busy')
  h.sender.sync._busy = false
  await first
  assert.equal(h.sender.getUiState().sync.outgoing.cutover.state, 'pending')
  assert.equal(h.receiver.getUiState().sync.incoming.cutover.state, 'pending')
})

test('M1 target can pause while a batch is applying and blocks only later batches', async t => {
  const h = await createSyncHarness(t)
  const syncId = await enrollContinuousSync(h)
  // Simulate a batch mid-apply. Pausing must still be accepted and only stop
  // future batches; the in-flight apply is allowed to finish.
  h.receiver.sync._incomingBatch = { status: 'applying' }
  await h.receiver.setSyncPaused(syncId, true)
  assert.equal(h.receiver.getUiState().sync.incoming.status, 'paused')
  assert.equal(h.receiver.sync.incoming.enabled, false)
  h.receiver.sync._incomingBatch = null

  await h.sender.sync.tick()
  let source = h.sender.getUiState().sync.outgoing
  assert.equal(source.lastError?.code, 'sync_paused')
  assert.equal(source.batchSeq, 0)

  await h.receiver.setSyncPaused(syncId, false)
  h.sender.sync.outgoing.retryAt = 0
  await h.sender.sync.tick()
  source = h.sender.getUiState().sync.outgoing
  assert.equal(source.batchSeq, 1, JSON.stringify({ error: source.lastError }))
  assert.equal(source.lastError, null)
  assert.equal(h.receiver.getUiState().sync.incoming.batchSeq, 1)
})

test('M1 a transient chunk connection reset is retried in-place without surfacing an upload error', async t => {
  const h = await createSyncHarness(t)
  await enrollContinuousSync(h)
  const originalPost = h.sender._postTarget.bind(h.sender)
  let resetsLeft = 1
  let chunkAttempts = 0
  h.sender._postTarget = async (address, port, path, body, headers, timeoutMs) => {
    if (path === '/v1/sync/chunk') {
      chunkAttempts += 1
      if (resetsLeft > 0) {
        resetsLeft -= 1
        throw new Error('无法连接目标设备：ECONNRESET')
      }
    }
    return originalPost(address, port, path, body, headers, timeoutMs)
  }
  try {
    await h.sender.sync.tick()
  } finally {
    h.sender._postTarget = originalPost
  }
  stopAutoSync(h.sender)
  const outgoing = h.sender.getUiState().sync.outgoing
  assert.equal(outgoing.batchSeq, 1, JSON.stringify({ error: outgoing.lastError, pending: outgoing.pendingBatch }))
  assert.equal(outgoing.lastError, null)
  assert.ok(chunkAttempts >= 2, 'the interrupted chunk was sent again')
  assert.equal(resetsLeft, 0)
  assert.equal(h.receiver.getUiState().sync.incoming.batchSeq, 1)
})

test('continuous sync exposes freeze and snapshot progress before upload begins', async t => {
  const h = await createSyncHarness(t)
  await enrollContinuousSync(h)
  const originalAcquire = h.senderQuiesce.acquire.bind(h.senderQuiesce)
  let releaseFreeze
  const freezeGate = new Promise(resolve => { releaseFreeze = resolve })
  h.senderQuiesce.acquire = async options => {
    await freezeGate
    return originalAcquire(options)
  }
  const originalCreate = h.sender._createSnapshot.bind(h.sender)
  let releaseSnapshot
  const snapshotGate = new Promise(resolve => { releaseSnapshot = resolve })
  h.sender._createSnapshot = async spec => {
    if (typeof spec.onProgress === 'function') {
      spec.onProgress({ phase: 'snapshotting', filesDone: 2, bytesDone: 20, bytesTotal: null, current: 'README.md' })
    }
    await snapshotGate
    return originalCreate(spec)
  }

  const tickPromise = h.sender.sync.tick()
  const freezing = await waitUntil(
    () => h.sender.getUiState().sync.outgoing.progress,
    progress => progress?.phase === 'freezing',
    'freezing progress',
  )
  assert.equal(freezing.phase, 'freezing')
  assert.ok(freezing.startedAt, 'freezing progress carries a start time for the elapsed display')
  releaseFreeze()

  const snapshotting = await waitUntil(
    () => h.sender.getUiState().sync.outgoing.progress,
    progress => progress?.phase === 'snapshotting' && progress?.filesDone === 2,
    'snapshot progress',
  )
  assert.equal(snapshotting.filesDone, 2)
  assert.equal(snapshotting.current, 'README.md')
  releaseSnapshot()
  await tickPromise
  const outgoing = h.sender.getUiState().sync.outgoing
  assert.equal(outgoing.batchSeq, 1, JSON.stringify({ error: outgoing.lastError }))
  assert.equal(outgoing.progress, null)
})

test('pausing continuous sync cancels an in-flight source snapshot and releases quiesce', async t => {
  const h = await createSyncHarness(t)
  await enrollContinuousSync(h)
  const originalCreate = h.sender._createSnapshot.bind(h.sender)
  let started
  const startedPromise = new Promise(resolve => { started = resolve })
  let observedSignal
  let aborted = 0
  let partialSnapshotDir
  h.sender._createSnapshot = async spec => {
    observedSignal = spec.signal
    partialSnapshotDir = join(h.sender.snapshotsRoot, spec.sync.batchId)
    await mkdir(partialSnapshotDir, { recursive: true })
    await writeFile(join(partialSnapshotDir, 'partial.tmp'), 'partial')
    started()
    await new Promise((_resolve, reject) => {
      const cancel = () => {
        aborted += 1
        reject(Object.assign(new Error('快照已取消。'), { code: 'snapshot_cancelled' }))
      }
      if (spec.signal?.aborted) cancel()
      else spec.signal?.addEventListener('abort', cancel, { once: true })
    })
  }
  const syncId = h.sender.getUiState().sync.outgoing.syncId
  const tickPromise = h.sender.sync.tick()
  await startedPromise
  assert.equal(h.sender.quiesce.getState().active, true, 'the source tool guard is held while the snapshot is running')
  await h.sender.setSyncPaused(syncId, true)
  await tickPromise
  assert.equal(observedSignal?.aborted, true, 'pause aborts the snapshot signal')
  assert.equal(aborted, 1)
  assert.equal(h.sender.quiesce.getState().active, false, 'pause releases the source tool guard immediately')
  let outgoing = h.sender.getUiState().sync.outgoing
  assert.equal(outgoing.paused, true)
  assert.equal(outgoing.lastError, null, 'an intentional pause is not recorded as a snapshot error')
  assert.equal(outgoing.pendingBatch, null)
  assert.equal(outgoing.progress, null)
  assert.equal(h.sender.sync._activeBarrier, null)
  await assert.rejects(stat(partialSnapshotDir), 'the cancelled source snapshot directory is removed')

  h.sender._createSnapshot = originalCreate
  await h.sender.setSyncPaused(syncId, false)
  stopAutoSync(h.sender)
  await h.sender.sync.tick()
  outgoing = h.sender.getUiState().sync.outgoing
  assert.equal(outgoing.batchSeq, 1, JSON.stringify({ error: outgoing.lastError }))
  assert.equal(outgoing.lastError, null)
  assert.equal(h.sender.quiesce.getState().active, false)
})

test('pausing continuous sync cancels while waiting for the quiesce guard', async t => {
  const h = await createSyncHarness(t)
  await enrollContinuousSync(h)
  const acquire = h.senderQuiesce.acquire.bind(h.senderQuiesce)
  h.senderQuiesce.acquire = async options => {
    // The tick decides to take a barrier before calling acquire; inject a slow
    // active agent here so acquire itself is still waiting when pause arrives.
    h.activeAgents.push({
      id: 'slow-quiesce-agent',
      status: 'running',
      whenIdle: () => new Promise(() => {}),
    })
    return acquire(options)
  }
  const syncId = h.sender.getUiState().sync.outgoing.syncId
  const tickPromise = h.sender.sync.tick()
  await waitUntil(
    () => h.sender.quiesce.getState(),
    state => state.active === true && state.stage === 'freezing' && state.waitingAgentIds.includes('slow-quiesce-agent'),
    'quiesce waiting for an active agent',
  )
  await h.sender.setSyncPaused(syncId, true)
  await tickPromise
  assert.equal(h.sender.quiesce.getState().active, false, 'pause aborts the acquire wait and releases the guard')
  const outgoing = h.sender.getUiState().sync.outgoing
  assert.equal(outgoing.paused, true)
  assert.equal(outgoing.lastError, null)
  assert.equal(h.sender.sync._activeBarrier, null)
  h.activeAgents.length = 0
})

test('removing continuous sync cancels an in-flight source snapshot and releases quiesce', async t => {
  const h = await createSyncHarness(t)
  await enrollContinuousSync(h)
  let started
  const startedPromise = new Promise(resolve => { started = resolve })
  let observedSignal
  h.sender._createSnapshot = spec => {
    observedSignal = spec.signal
    started()
    return new Promise((_resolve, reject) => {
      const cancel = () => reject(Object.assign(new Error('快照已取消。'), { code: 'snapshot_cancelled' }))
      if (spec.signal?.aborted) cancel()
      else spec.signal?.addEventListener('abort', cancel, { once: true })
    })
  }
  const syncId = h.sender.getUiState().sync.outgoing.syncId
  const tickPromise = h.sender.sync.tick()
  await startedPromise
  assert.equal(h.sender.quiesce.getState().active, true)
  await h.sender.removeSync(syncId)
  await tickPromise
  assert.equal(observedSignal?.aborted, true)
  assert.equal(h.sender.quiesce.getState().active, false, 'removal releases the source tool guard immediately')
  assert.equal(h.sender.getUiState().sync.outgoing, null)
  assert.deepEqual([...h.sender.quiesce.getState().waitingAgentIds], [])
})

test('target apply stages and session counts are visible on both source and target during a batch', async t => {
  const h = await createSyncHarness(t)
  await enrollContinuousSync(h)
  const originalApply = h.receiver._applyToTargets.bind(h.receiver)
  h.receiver._applyToTargets = async options => {
    options.onProgress({
      phase: 'restoring', stage: 'files', filesDone: 1, filesTotal: 1,
      bytesDone: 512, bytesTotal: 512,
    })
    options.onProgress({
      phase: 'restoring', stage: 'sessions', filesDone: 1, filesTotal: 1,
      bytesDone: 512, bytesTotal: 512, sessionsDone: 1, sessionsTotal: 2,
    })
    await new Promise(resolve => setTimeout(resolve, 1400))
    return originalApply(options)
  }

  const tickPromise = h.sender.sync.tick()
  const target = await waitUntil(
    () => h.receiver.getUiState().sync.incoming.progress,
    progress => progress?.phase === 'applying' && progress?.stage === 'sessions' && progress?.sessionsDone === 1,
    'target session apply progress',
  )
  assert.equal(target.sessionsTotal, 2)
  assert.equal(target.filesDone, 1)

  const source = await waitUntil(
    () => h.sender.getUiState().sync.outgoing.progress,
    progress => progress?.phase === 'applying' && progress?.stage === 'sessions' && progress?.sessionsDone === 1,
    'source follows target apply progress',
  )
  assert.equal(source.sessionsTotal, 2)
  await tickPromise
  const incoming = h.receiver.getUiState().sync.incoming
  assert.equal(incoming.batchSeq, 1)
  assert.ok(incoming.workspaces[0].targetSessionIds.length >= 1, 'incoming state lists mapped target session ids for history completion')
})

test('M1 sync mirrors gitignored working-tree files and updates them while keeping protected ignored files out', async t => {
  const h = await createSyncHarness(t)
  const repo = join(h.sourceRoot, 'project')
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
  await put(repo, 'build/empty.lock', Buffer.alloc(0))
  await put(repo, 'node_modules/pkg/index.js', 'dependency v1\n')
  await put(repo, '.env.local', 'SECRET=do-not-copy\n')

  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  let outgoing = h.sender.getUiState().sync.outgoing
  assert.equal(outgoing.batchSeq, 1, JSON.stringify({ error: outgoing.lastError, status: outgoing.status }))
  assert.equal(await readFile(join(h.targetRoot, 'project', 'build', 'output.bin'), 'utf8'), 'generated v1\n')
  assert.equal((await stat(join(h.targetRoot, 'project', 'build', 'empty.lock'))).size, 0)
  assert.equal(await readFile(join(h.targetRoot, 'project', 'node_modules', 'pkg', 'index.js'), 'utf8'), 'dependency v1\n')
  await assert.rejects(stat(join(h.targetRoot, 'project', '.env.local')))

  await put(repo, 'build/output.bin', 'generated v2\n')
  h.sender.sync._markFileDirty()
  await h.sender.sync.tick()
  outgoing = h.sender.getUiState().sync.outgoing
  assert.equal(outgoing.batchSeq, 2, JSON.stringify({ error: outgoing.lastError, status: outgoing.status }))
  assert.equal(await readFile(join(h.targetRoot, 'project', 'build', 'output.bin'), 'utf8'), 'generated v2\n')
  await assert.rejects(stat(join(h.targetRoot, 'project', '.env.local')))
})

test('M1 repository-internal incremental sync updates only changed worktree files in place', async t => {
  const h = await createSyncHarness(t)
  const repo = join(h.sourceRoot, 'project')
  await mkdir(repo, { recursive: true })
  await git(repo, 'init')
  await git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/main')
  await git(repo, 'config', 'user.name', 'Sync Git Test')
  await git(repo, 'config', 'user.email', 'sync-git@example.invalid')
  await git(repo, 'config', 'core.autocrlf', 'false')
  await put(repo, '.gitignore', 'build/\n')
  await put(repo, 'tracked.txt', 'tracked v1\n')
  await git(repo, 'add', '.')
  await git(repo, '-c', 'commit.gpgsign=false', 'commit', '-m', 'initial')
  const head = await git(repo, 'rev-parse', 'HEAD')
  await put(repo, 'build/output.bin', 'generated v1\n')
  await put(repo, 'build/removed.bin', 'to be removed\n')
  await put(repo, 'build/unchanged.bin', 'constant large ignored payload\n')
  await put(repo, 'notes.txt', 'untracked v1\n')

  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  assert.equal(h.sender.getUiState().sync.outgoing.batchSeq, 1, JSON.stringify(h.sender.getUiState().sync.outgoing.lastError))
  stopAutoSync(h.sender)
  const backupRoot = join(h.targetHome, 'lan-migration', 'backups')
  const backupsBefore = new Set(await readdir(backupRoot))

  await put(repo, 'build/output.bin', 'generated v2\n')
  await rm(join(repo, 'build', 'removed.bin'))
  await put(repo, 'build/new.bin', 'new ignored payload\n')
  await put(repo, 'notes.txt', 'untracked v2\n')
  let pushed = null
  const originalPush = h.sender.sync._pushSnapshot.bind(h.sender.sync)
  h.sender.sync._pushSnapshot = async (record, batch) => {
    pushed = batch.manifest
    return await originalPush(record, batch)
  }
  h.sender.sync._markFileDirty()
  await h.sender.sync.tick()
  h.sender.sync._pushSnapshot = originalPush

  const outgoing = h.sender.getUiState().sync.outgoing
  assert.equal(outgoing.batchSeq, 2, JSON.stringify(outgoing.lastError))
  assert.ok(pushed)
  const repoEntry = pushed.workspaces[0].gitRepositories[0]
  assert.equal(repoEntry.incremental, true)
  assert.equal(repoEntry.bundleBlobId, undefined, 'no whole-repository bundle is uploaded for a worktree-only change')
  assert.equal(repoEntry.patchBlobId, undefined, 'no whole-repository patch is uploaded for a worktree-only change')
  assert.deepEqual(repoEntry.files.map(item => item.path).sort(), ['build/new.bin', 'build/output.bin', 'notes.txt'])
  assert.deepEqual(repoEntry.deletedFiles.map(item => item.path), ['build/removed.bin'])
  assert.equal(repoEntry.files.find(item => item.path === 'build/unchanged.bin'), undefined,
    'the unchanged large ignored file is not part of the batch')
  assert.equal(pushed.totals.gitIncrementalFiles, 3)
  assert.equal(pushed.totals.gitIncrementalDeletedFiles, 1)

  assert.equal(await readFile(join(h.targetRoot, 'project', 'build', 'output.bin'), 'utf8'), 'generated v2\n')
  assert.equal(await readFile(join(h.targetRoot, 'project', 'build', 'new.bin'), 'utf8'), 'new ignored payload\n')
  assert.equal(await readFile(join(h.targetRoot, 'project', 'build', 'unchanged.bin'), 'utf8'), 'constant large ignored payload\n')
  assert.equal(await readFile(join(h.targetRoot, 'project', 'notes.txt'), 'utf8'), 'untracked v2\n')
  await assert.rejects(stat(join(h.targetRoot, 'project', 'build', 'removed.bin')))
  assert.equal(await git(join(h.targetRoot, 'project'), 'rev-parse', 'HEAD'), head, 'Git state is untouched')

  const addedBackups = (await readdir(backupRoot)).filter(name => !backupsBefore.has(name))
  assert.equal(addedBackups.length, 1)
  const backup = JSON.parse(await readFile(join(backupRoot, addedBackups[0], 'backup-manifest.json'), 'utf8'))
  assert.deepEqual(backup.replacedRepositories, [])
  assert.deepEqual(backup.incrementalRepositories.map(record => record.relativePath), ['project'])
  assert.deepEqual(backup.overwrittenFiles.map(record => record.relativePath).sort(), [
    'project/build/output.bin',
    'project/build/removed.bin',
    'project/notes.txt',
  ])

  const sourceBaseline = h.sender.sync.outgoing.workspaces[0].gitRepositories[0]
  assert.equal(sourceBaseline.version, 2)
  assert.equal(sourceBaseline.files.find(item => item.path === 'build/output.bin')?.sha256?.length, 64)

  const incomingFile = JSON.parse(await readFile(join(h.targetHome, 'lan-migration', 'sync', 'incoming.json'), 'utf8'))
  const targetBaseline = incomingFile.workspaces[0].gitRepositories.find(item => item.repoPath === 'project')
  const actualFingerprint = await fingerprintGitRepository(join(h.targetRoot, 'project'))
  assert.equal(targetBaseline.version, 3)
  assert.equal(targetBaseline.digest, actualFingerprint.digest,
    'the incrementally updated target baseline digest matches a full repository fingerprint')
})

test('M1 repository-internal incremental sync tracks dirty edits, deletions and restores to HEAD', async t => {
  const h = await createSyncHarness(t)
  const repo = join(h.sourceRoot, 'project')
  await mkdir(repo, { recursive: true })
  await git(repo, 'init')
  await git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/main')
  await git(repo, 'config', 'user.name', 'Sync Git Test')
  await git(repo, 'config', 'user.email', 'sync-git@example.invalid')
  await git(repo, 'config', 'core.autocrlf', 'false')
  await put(repo, 'tracked.txt', 'base\n')
  await put(repo, 'other.txt', 'other base\n')
  await git(repo, 'add', '.')
  await git(repo, '-c', 'commit.gpgsign=false', 'commit', '-m', 'initial')

  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  assert.equal(h.sender.getUiState().sync.outgoing.batchSeq, 1, JSON.stringify(h.sender.getUiState().sync.outgoing.lastError))
  stopAutoSync(h.sender)
  const manifests = []
  const originalPush = h.sender.sync._pushSnapshot.bind(h.sender.sync)
  h.sender.sync._pushSnapshot = async (record, batch) => {
    manifests.push(batch.manifest)
    return await originalPush(record, batch)
  }
  const targetRepo = join(h.targetRoot, 'project')

  await put(repo, 'tracked.txt', 'dirty\n')
  h.sender.sync._markFileDirty()
  await h.sender.sync.tick()
  assert.equal(h.sender.getUiState().sync.outgoing.batchSeq, 2, JSON.stringify(h.sender.getUiState().sync.outgoing.lastError))
  assert.equal(manifests.at(-1).workspaces[0].gitRepositories[0].incremental, true)
  assert.deepEqual(manifests.at(-1).workspaces[0].gitRepositories[0].files.map(item => item.path), ['tracked.txt'])
  assert.equal(await readFile(join(targetRepo, 'tracked.txt'), 'utf8'), 'dirty\n')

  await rm(join(repo, 'other.txt'))
  h.sender.sync._markFileDirty()
  await h.sender.sync.tick()
  assert.equal(h.sender.getUiState().sync.outgoing.batchSeq, 3, JSON.stringify(h.sender.getUiState().sync.outgoing.lastError))
  assert.deepEqual(manifests.at(-1).workspaces[0].gitRepositories[0].deletedFiles.map(item => item.path), ['other.txt'])
  await assert.rejects(stat(join(targetRepo, 'other.txt')))

  await put(repo, 'tracked.txt', 'base\n')
  await put(repo, 'other.txt', 'other base\n')
  h.sender.sync._markFileDirty()
  await h.sender.sync.tick()
  assert.equal(h.sender.getUiState().sync.outgoing.batchSeq, 4, JSON.stringify(h.sender.getUiState().sync.outgoing.lastError))
  const restoredEntry = manifests.at(-1).workspaces[0].gitRepositories[0]
  assert.equal(restoredEntry.incremental, true)
  assert.deepEqual(restoredEntry.files.map(item => item.path).sort(), ['other.txt', 'tracked.txt'])
  assert.deepEqual(restoredEntry.deletedFiles, [])
  assert.equal(await readFile(join(targetRepo, 'tracked.txt'), 'utf8'), 'base\n')
  assert.equal(await readFile(join(targetRepo, 'other.txt'), 'utf8'), 'other base\n')
  assert.deepEqual(h.sender.sync.outgoing.workspaces[0].gitRepositories[0].files, [])

  const incomingFile = JSON.parse(await readFile(join(h.targetHome, 'lan-migration', 'sync', 'incoming.json'), 'utf8'))
  const targetBaseline = incomingFile.workspaces[0].gitRepositories.find(item => item.repoPath === 'project')
  const actualFingerprint = await fingerprintGitRepository(targetRepo)
  assert.equal(targetBaseline.digest, actualFingerprint.digest,
    'the target baseline follows a tracked deletion and restoration without a full re-read')
})

test('M1 repository-internal incremental sync refuses a target repository whose HEAD diverged', async t => {
  const h = await createSyncHarness(t)
  const repo = join(h.sourceRoot, 'project')
  await seedNestedGitRepo(h, 'project', 'README.md', 'base\n')
  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  assert.equal(h.sender.getUiState().sync.outgoing.batchSeq, 1, JSON.stringify(h.sender.getUiState().sync.outgoing.lastError))
  stopAutoSync(h.sender)
  const targetRepo = join(h.targetRoot, 'project')

  await put(repo, 'README.md', 'dirty v1\n')
  h.sender.sync._markFileDirty()
  await h.sender.sync.tick()
  assert.equal(h.sender.getUiState().sync.outgoing.batchSeq, 2, JSON.stringify(h.sender.getUiState().sync.outgoing.lastError))
  assert.equal(await readFile(join(targetRepo, 'README.md'), 'utf8'), 'dirty v1\n')

  await git(targetRepo, 'config', 'user.name', 'Local Target User')
  await git(targetRepo, 'config', 'user.email', 'local-target@example.invalid')
  await git(targetRepo, 'add', 'README.md')
  await git(targetRepo, '-c', 'commit.gpgsign=false', 'commit', '-m', 'target local commit')
  const targetHead = await git(targetRepo, 'rev-parse', 'HEAD')

  await put(repo, 'README.md', 'dirty v2\n')
  h.sender.sync._markFileDirty()
  await h.sender.sync.tick()
  const outgoing = h.sender.getUiState().sync.outgoing
  assert.equal(outgoing.batchSeq, 2, 'the failed incremental batch does not advance the source cursor')
  assert.equal(outgoing.lastError?.code, 'target_git_state_mismatch')
  assert.equal(await readFile(join(targetRepo, 'README.md'), 'utf8'), 'dirty v1\n',
    'the target worktree is unchanged after the rejected incremental apply')
  assert.equal(await git(targetRepo, 'rev-parse', 'HEAD'), targetHead)
})

test('M1 repository-internal incremental sync falls back to whole-repository replacement for staged changes', async t => {
  const h = await createSyncHarness(t)
  const repo = await seedNestedGitRepo(h, 'project', 'README.md', 'base\n')
  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  assert.equal(h.sender.getUiState().sync.outgoing.batchSeq, 1, JSON.stringify(h.sender.getUiState().sync.outgoing.lastError))
  stopAutoSync(h.sender)
  let pushed = null
  const originalPush = h.sender.sync._pushSnapshot.bind(h.sender.sync)
  h.sender.sync._pushSnapshot = async (record, batch) => {
    pushed = batch.manifest
    return await originalPush(record, batch)
  }
  await put(repo, 'README.md', 'staged change\n')
  await git(repo, 'add', 'README.md')
  h.sender.sync._markFileDirty()
  await h.sender.sync.tick()
  assert.equal(h.sender.getUiState().sync.outgoing.batchSeq, 2, JSON.stringify(h.sender.getUiState().sync.outgoing.lastError))
  const repoEntry = pushed.workspaces[0].gitRepositories[0]
  assert.notEqual(repoEntry.incremental, true, 'a staged index change uses the full clone and patch path')
  assert.equal(typeof repoEntry.bundleBlobId, 'string')
  assert.equal(await readFile(join(h.targetRoot, 'project', 'README.md'), 'utf8'), 'staged change\n')
  const backupRoot = join(h.targetHome, 'lan-migration', 'backups')
  const manifests = []
  for (const name of await readdir(backupRoot)) {
    try { manifests.push(JSON.parse(await readFile(join(backupRoot, name, 'backup-manifest.json'), 'utf8'))) } catch {}
  }
  assert.equal(manifests.some(manifest => (manifest.replacedRepositories ?? []).some(item => item.relativePath === 'project')), true)
})

test('M1 repository-internal incremental sync stays on the full path when the target lacks the capability', async t => {
  const h = await createSyncHarness(t)
  const repo = await seedNestedGitRepo(h, 'project', 'README.md', 'base\n')
  await enrollContinuousSync(h)
  await h.sender.sync.tick()
  assert.equal(h.sender.getUiState().sync.outgoing.batchSeq, 1, JSON.stringify(h.sender.getUiState().sync.outgoing.lastError))
  assert.equal(h.sender.sync._gitFileIncremental(h.sender.sync.outgoing), true)
  stopAutoSync(h.sender)
  // Simulate a target that does not advertise the optional capability.
  // The source revalidates capabilities on its pre-snapshot ping, so the
  // target must actually answer without the capability rather than only
  // clearing the locally cached value.
  const originalSealAck = h.receiver.sync._sealAck.bind(h.receiver.sync)
  h.receiver.sync._sealAck = (record, purpose, parts, payload) => {
    if (purpose === 'sync-ping' && payload?.capabilities !== undefined) {
      payload = { ...payload, capabilities: {} }
    }
    return originalSealAck(record, purpose, parts, payload)
  }
  h.sender.sync.outgoing.peerCapabilities = {}
  await h.sender.sync._saveOutgoing()
  let pushed = null
  const originalPush = h.sender.sync._pushSnapshot.bind(h.sender.sync)
  h.sender.sync._pushSnapshot = async (record, batch) => {
    pushed = batch.manifest
    return await originalPush(record, batch)
  }
  await put(repo, 'README.md', 'legacy path change\n')
  h.sender.sync._markFileDirty()
  await h.sender.sync.tick()
  assert.equal(h.sender.getUiState().sync.outgoing.batchSeq, 2, JSON.stringify(h.sender.getUiState().sync.outgoing.lastError))
  const repoEntry = pushed.workspaces[0].gitRepositories[0]
  assert.notEqual(repoEntry.incremental, true)
  assert.equal(typeof repoEntry.bundleBlobId, 'string')
  assert.equal(await readFile(join(h.targetRoot, 'project', 'README.md'), 'utf8'), 'legacy path change\n')
  assert.equal(h.sender.sync.outgoing.workspaces[0].gitRepositories[0].version, 1)
})
