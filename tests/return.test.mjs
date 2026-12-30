import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MigrationService } from '../lib/service.js'
import { prepareSessionRestore } from '../lib/session-restore.js'
import { hashJson } from '../lib/protocol.js'
import { makePathMapper, remapSessionExport, serializeSessionExport } from '../lib/sessions.js'

const sha = value => createHash('sha256').update(value).digest('hex')
const lineageId = 'lineage-return-0001'
const replicaRootId = 'session-replica-root'
const replicaBranchId = 'session-replica-branch'
const targetRootId = 'session-00000000-0000-4000-8000-000000000001'
const targetBranchId = 'session-00000000-0000-4000-8000-000000000002'
const localRootId = 'session-original-root'
const localBranchId = 'session-original-branch'

test('deliverable path remaps to the returned workspace while prose stays historical', () => {
  const remoteRoot = 'D:\\Remote Work'
  const localRoot = 'F:\\Local Work'
  const header = { version: 4, id: 'session-remote', createdAt: 1, cwd: remoteRoot, isSeeded: false, delegationDepth: 0, agentPreset: 'minimal' }
  const events = [
    {
      type: 'deliverables/presented', seq: 0, time: 2,
      data: { turn: 2, callId: 'call-present', files: [{ path: join(remoteRoot, '报告.md'), description: '最终报告' }] },
    },
    {
      type: 'user/message', seq: 1, time: 3, surfaceOp: 'append',
      data: { role: 'user', source: { kind: 'user' }, id: 'm1', content: [{ type: 'text', text: `历史正文保留 ${remoteRoot}` }] },
    },
  ]
  const mapper = makePathMapper([{ source: remoteRoot, target: localRoot }])
  const mapped = remapSessionExport({
    header, events, targetId: targetRootId, idMap: new Map(), mapPath: mapper.strict, mapOptionalPath: mapper.optional,
  })
  assert.equal(mapped.events[0].data.files[0].path, join(localRoot, '报告.md'))
  assert.equal(mapped.events[1].data.content[0].text, `历史正文保留 ${remoteRoot}`)
  assert.equal(mapped.header.cwd, localRoot)
})

async function fixture(root, ledger, { active = false } = {}) {
  const localRoot = join(root, 'local-workspace')
  const targetHome = join(root, 'target-home')
  const blobsDir = join(root, 'blobs')
  await mkdir(localRoot, { recursive: true })
  await mkdir(targetHome, { recursive: true })
  await mkdir(blobsDir, { recursive: true })
  const originalRootEvents = [{ type: 'session/title', seq: 0, time: 1, data: { title: '本机原会话' } }]
  const originalBranchEvents = [{ type: 'session/title', seq: 0, time: 1, data: { title: '本机已经继续过的分支' } }]
  const target = {
    home: targetHome,
    failAppend: false,
    sessions: new Map([
      [localRootId, { header: { version: 4, id: localRootId, createdAt: 1, cwd: localRoot, isSeeded: false }, events: structuredClone(originalRootEvents) }],
      [localBranchId, { header: { version: 4, id: localBranchId, createdAt: 2, cwd: localRoot, isSeeded: false }, events: structuredClone(originalBranchEvents) }],
    ]),
    workspaces: new Map([['ws-local', { id: 'ws-local', title: '示例工作区A', defaultEnvironmentId: 'env-local', root: localRoot, sessionIds: [localRootId, localBranchId] }]]),
    async sessionExists(id) { return this.sessions.has(id) },
    async readSession(id) {
      const value = this.sessions.get(id)
      if (!value) throw Object.assign(new Error('missing'), { code: 'not_found' })
      return structuredClone(value)
    },
    async createSession(header, events) { this.sessions.set(header.id, { header: structuredClone(header), events: structuredClone(events) }) },
    async appendSession(id, events) {
      if (this.failAppend) throw Object.assign(new Error('injected append failure'), { name: 'MigrationError', code: 'injected_append_failure' })
      this.sessions.get(id).events.push(...structuredClone(events))
    },
    async checkpointSession(id) { return { id, events: structuredClone(this.sessions.get(id).events), directory: `virtual:${id}` } },
    async canAppendSession() { return !active },
    async restoreSessionCheckpoint(checkpoint) { this.sessions.get(checkpoint.id).events = structuredClone(checkpoint.events) },
    async discardSessionCheckpoint() {},
    async deleteSession(id) { this.sessions.delete(id) },
    async findWorkspacesByRoot(path) { return [...this.workspaces.values()].filter(item => item.root === path).map(item => ({ id: item.id, title: item.title, defaultEnvironmentId: item.defaultEnvironmentId })) },
    async createWorkspace() { throw new Error('return must reuse the original workspace') },
    async deleteWorkspace(id) { this.workspaces.delete(id) },
    async getWorkspaceRoots(id) { return [...(this.workspaces.get(id)?.sessionIds ?? [])] },
    async attachSession(workspaceId, sessionId) { this.workspaces.get(workspaceId).sessionIds.unshift(sessionId) },
    async detachSession(workspaceId, sessionId) {
      const workspace = this.workspaces.get(workspaceId)
      if (workspace) workspace.sessionIds = workspace.sessionIds.filter(id => id !== sessionId)
    },
  }
  const packages = []
  const records = []
  async function addSession(sourceId, targetId, originalId, title, newFile, rootFlag) {
    const header = { version: 4, id: targetId, createdAt: 10, cwd: localRoot, isSeeded: false, delegationDepth: 0, agentPreset: 'minimal' }
    const events = [
      { type: 'session/title', seq: 0, time: 11, data: { title } },
      {
        type: 'deliverables/presented', seq: 1, time: 12,
        data: { turn: 3, callId: `present-${targetId}`, files: [{ path: join(localRoot, newFile), description: '远端交付产物' }] },
      },
    ]
    const buffer = serializeSessionExport(header, events)
    const blobId = sha(buffer)
    await writeFile(join(blobsDir, blobId), buffer)
    records.push({
      sourceSessionId: sourceId, targetSessionId: targetId, root: rootFlag, events: events.length, size: buffer.length, blobId,
      sourceEventsHash: sha('remote-current-events'), returnLineageId: lineageId, returnOriginalSessionId: originalId, returnBaselineEvents: 1,
    })
  }
  await addSession(replicaRootId, targetRootId, localRootId, '远端继续后的原会话', 'returned-report.md', true)
  await addSession(replicaBranchId, targetBranchId, localBranchId, '远端继续后的分叉', 'branch-report.md', true)
  packages.push({ root: true })
  ledger.sessions = [
    { replicaSessionId: replicaRootId, originalSessionId: localRootId, localSessionId: localRootId, localBaselineEvents: 1, localEventsHash: hashJson(originalRootEvents) },
    { replicaSessionId: replicaBranchId, originalSessionId: localBranchId, localSessionId: localBranchId, localBaselineEvents: 1, localEventsHash: hashJson([{ type: 'session/title', seq: 0, time: 1, data: { title: '旧基线' } }]) },
  ]
  const manifest = {
    schemaVersion: 1,
    workspaces: [{
      workspaceId: 'ws-remote', title: '示例工作区A', sourcePrimaryPath: 'D:\\远端示例工作区A', targetRootPath: localRoot,
      returnSync: {
        version: 1, lineageId, originalWorkspaceId: 'ws-local', originalRootPath: localRoot,
        sessions: [
          { sourceSessionId: replicaRootId, originalSessionId: localRootId, baselineEvents: 1, baselineHash: sha('old') },
          { sourceSessionId: replicaBranchId, originalSessionId: localBranchId, baselineEvents: 1, baselineHash: sha('old') },
        ],
      },
      regularFiles: [], directories: [], gitRepositories: [], sessions: records,
    }],
    sessionAttachments: [],
  }
  const tx = await prepareSessionRestore({ manifest, blobsDir, target, returnLedgerLookup: () => ledger })
  return { target, tx, localRoot, originalRootEvents, originalBranchEvents, localRootId, localBranchId }
}

test('return sync appends only when the original is unchanged and creates a branch when it diverged', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-return-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const ledger = { version: 1, lineageId, sessions: [] }
  const f = await fixture(root, ledger)
  const result = await f.tx.apply()
  assert.equal(result.createdSessions, 1)
  assert.equal(result.updatedSessions, 1)
  assert.equal(result.appliedSessions, 2)
  assert.equal(result.sessionMigration.sessions.find(item => item.sourceSessionId === replicaRootId).action, 'append')
  assert.equal(result.sessionMigration.sessions.find(item => item.sourceSessionId === replicaRootId).targetSessionId, localRootId)
  const original = f.target.sessions.get(localRootId)
  assert.equal(original.events.length, 2)
  assert.equal(original.events[0].data.title, '本机原会话')
  assert.equal(original.events[1].data.files[0].path, join(f.localRoot, 'returned-report.md'))
  const branch = f.target.sessions.get(targetBranchId)
  assert.equal(branch.events.length, 2)
  assert.equal(branch.events[1].data.files[0].path, join(f.localRoot, 'branch-report.md'))
  const originalBranch = f.target.sessions.get(localBranchId)
  assert.equal(originalBranch.events[0].data.title, '本机已经继续过的分支')
  assert.deepEqual(f.target.workspaces.get('ws-local').sessionIds, [targetBranchId, localRootId, localBranchId])
})

test('return sync restores an appended original and removes new branches on failure', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-return-rollback-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const ledger = { version: 1, lineageId, sessions: [] }
  const f = await fixture(root, ledger)
  f.target.failAppend = true
  await assert.rejects(() => f.tx.apply(), error => error.code === 'injected_append_failure')
  const errors = await f.tx.rollback()
  assert.deepEqual(errors, [])
  assert.equal(f.target.sessions.has(targetBranchId), false)
  assert.deepEqual(f.target.sessions.get(localRootId).events, f.originalRootEvents)
  assert.deepEqual(f.target.workspaces.get('ws-local').sessionIds, [localRootId, localBranchId])
})

test('return sync creates a local branch instead of appending while the original session is actively owned', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-return-active-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const ledger = { version: 1, lineageId, sessions: [] }
  const f = await fixture(root, ledger, { active: true })
  const result = await f.tx.apply()
  assert.equal(result.updatedSessions, 0)
  assert.equal(result.createdSessions, 2)
  assert.equal(result.sessionMigration.sessions.find(item => item.sourceSessionId === replicaRootId).action, 'create')
  assert.equal(result.sessionMigration.sessions.find(item => item.sourceSessionId === replicaRootId).targetSessionId, targetRootId)
  assert.equal(f.target.sessions.get(targetRootId).events.at(-1).data.files[0].path, join(f.localRoot, 'returned-report.md'))
  assert.equal(f.target.sessions.get(localRootId).events.length, 1)
})

test('forward restore persists lineage on source and a return receipt on target', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-lineage-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const sourceDir = join(root, 'source', 'lan-migration')
  const targetDir = join(root, 'target', 'lan-migration')
  const source = new MigrationService({ registry: { list: () => [] }, discoveryPort: 0, dataDir: sourceDir })
  const target = new MigrationService({ registry: { list: () => [] }, discoveryPort: 0, dataDir: targetDir })
  t.after(async () => { await source.close(); await target.close() })
  const targetRoot = join(root, 'target-workspace')
  const manifest = {
    sourceDevice: { instanceId: 'source-device', name: 'Source', platform: 'win32', fingerprint: 'source-fp' },
    workspaces: [{
      workspaceId: 'ws-original', title: '示例工作区A', sourcePrimaryPath: 'F:\\示例工作区A', targetRootPath: targetRoot,
      regularFiles: [{ path: 'report.md', size: 3, sha256: sha('abc') }],
      sessions: [{ sourceSessionId: 'session-original-a', targetSessionId: targetRootId, root: true, events: 7, sourceEventsHash: sha('events-original') }],
    }],
  }
  const result = {
    status: 'done',
    sessionMigration: {
      sessions: [{ sourceSessionId: 'session-original-a', targetSessionId: 'session-00000000-0000-4000-8000-000000000099' }],
      workspaces: [{ sourceWorkspaceId: 'ws-original', targetWorkspaceId: 'ws-replica', targetEnvironmentId: 'env-replica', targetRootPath: targetRoot, targetTitle: '示例工作区A' }],
    },
  }
  const job = { jobId: lineageId, manifestHash: sha('manifest'), manifest, target: { device: { instanceId: 'target-device' } } }
  await source._persistOutgoingLedger({ ...job, result })
  const ledger = JSON.parse(await readFile(join(sourceDir, 'lineages', `${lineageId}.json`), 'utf8'))
  assert.equal(ledger.sessions[0].localSessionId, 'session-original-a')
  assert.equal(ledger.sessions[0].replicaSessionId, 'session-00000000-0000-4000-8000-000000000099')
  assert.equal(ledger.workspaces[0].originalRootPath, 'F:\\示例工作区A')
  await target._persistIncomingReceipt(job, result)
  const receipt = JSON.parse(await readFile(join(targetDir, 'receipts', `${lineageId}.json`), 'utf8'))
  assert.equal(receipt.sessions[0].remoteBaselineEvents, 7)
  target.registry = {
    list: () => [{ id: 'ws-replica', title: '示例工作区A', defaultEnvironmentId: 'env-replica', sessionIds: [] }],
    environments: { get: () => ({ resources: [{ kind: 'dir', path: targetRoot }] }) },
  }
  const bound = (await target.getWorkspaceDescriptors())[0]
  assert.equal(bound.returnSync.lineageId, lineageId)
  assert.equal(bound.returnSync.originalRootPath, 'F:\\示例工作区A')
  assert.equal(bound.returnSync.sessions[0].baselineEvents, 7)
})

test('return binding drops receipt session mappings whose replica session left the workspace history', () => {
  const replicaRoot = 'F:\\Replica Workspace'
  const receipt = {
    version: 1,
    lineageId,
    workspaces: [{
      targetWorkspaceId: 'ws-replica',
      targetRootPath: replicaRoot,
      originalWorkspaceId: 'ws-original',
      originalRootPath: 'F:\\Original Workspace',
      files: [],
    }],
    sessions: [
      { replicaSessionId: 'session-alive', originalSessionId: 'session-original-a', remoteBaselineEvents: 2, remoteEventsHash: sha('alive') },
      { replicaSessionId: 'session-gone', originalSessionId: 'session-original-b', remoteBaselineEvents: 4, remoteEventsHash: sha('gone') },
    ],
  }
  const bindingFor = descriptor => MigrationService.prototype._returnBindingFor.call({}, descriptor, [receipt])
  const withHistory = bindingFor({
    id: 'ws-replica',
    directories: [{ path: replicaRoot }],
    history: { sessions: [{ id: 'session-alive' }] },
  })
  assert.deepEqual(withHistory.sessions.map(item => item.sourceSessionId), ['session-alive'])
  assert.equal(withHistory.sessions[0].baselineEvents, 2)
  assert.equal(withHistory.sessions[0].originalSessionId, 'session-original-a')
  // Without history metadata the old mapping set is preserved.
  const withoutHistory = bindingFor({ id: 'ws-replica', directories: [{ path: replicaRoot }] })
  assert.deepEqual(withoutHistory.sessions.map(item => item.sourceSessionId), ['session-alive', 'session-gone'])
})

test('file-only and partial return batches keep receipt session mappings that this batch did not carry', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-receipt-merge-'))
  const dataDir = join(root, 'lan-migration')
  const service = new MigrationService({ registry: { list: () => [] }, discoveryPort: 0, dataDir })
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }) })
  await mkdir(join(dataDir, 'receipts'), { recursive: true })
  const receiptPath = join(dataDir, 'receipts', `${lineageId}.json`)
  await writeFile(receiptPath, JSON.stringify({
    version: 1,
    lineageId,
    workspaces: [{
      targetWorkspaceId: 'ws-replica', targetRootPath: join(root, 'replica'),
      originalWorkspaceId: 'ws-original', originalRootPath: join(root, 'original'), files: [],
    }],
    sessions: [
      { replicaSessionId: 'session-remote-a', originalSessionId: 'session-original-a', remoteBaselineEvents: 5, remoteEventsHash: sha('a'), root: true },
      { replicaSessionId: 'session-remote-b', originalSessionId: 'session-original-b', remoteBaselineEvents: 9, remoteEventsHash: sha('b'), root: true },
    ],
  }, null, 2))
  const manifestFor = sessions => ({
    workspaces: [{
      workspaceId: 'ws-replica',
      returnSync: { version: 1, lineageId, originalWorkspaceId: 'ws-original' },
      returnBaselineFiles: [{ path: 'report.md', size: 1, sha256: sha('report') }],
      sessions,
    }],
  })
  const readReceipt = async () => JSON.parse(await readFile(receiptPath, 'utf8'))

  await service._updateReceiptAfterReturn(
    { manifest: manifestFor([]) },
    { status: 'done', sessionMigration: { sessions: [], workspaces: [] } },
  )
  let receipt = await readReceipt()
  assert.deepEqual(receipt.sessions.map(item => item.replicaSessionId), ['session-remote-a', 'session-remote-b'])
  assert.equal(receipt.sessions[0].remoteBaselineEvents, 5)
  assert.equal(receipt.sessions[1].remoteBaselineEvents, 9)
  assert.equal(receipt.workspaces[0].files[0].path, 'report.md')

  await service._updateReceiptAfterReturn(
    { manifest: manifestFor([{
      sourceSessionId: 'session-remote-a', events: 8, sourceEventsHash: sha('a2'), root: true,
    }]) },
    {
      status: 'done',
      sessionMigration: {
        sessions: [{ sourceSessionId: 'session-remote-a', targetSessionId: 'session-local-copy-a' }],
        workspaces: [],
      },
    },
  )
  receipt = await readReceipt()
  assert.deepEqual(receipt.sessions.map(item => item.replicaSessionId), ['session-remote-a', 'session-remote-b'])
  assert.equal(receipt.sessions[0].remoteBaselineEvents, 8)
  assert.equal(receipt.sessions[0].remoteEventsHash, sha('a2'))
  assert.equal(receipt.sessions[0].localMirrorSessionId, 'session-local-copy-a')
  assert.equal(receipt.sessions[1].remoteBaselineEvents, 9)
  assert.equal(receipt.sessions[1].remoteEventsHash, sha('b'))
})
