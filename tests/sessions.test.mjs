import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MigrationService } from '../lib/service.js'
import { QuiesceController } from '../lib/quiesce.js'
import {
  MAX_SESSION_EXPORT_BYTES,
  attachmentRelativePaths,
  collectAttachmentRefs,
  describeWorkspaceHistory,
  parseSessionExport,
  parseSessionExportFile,
  resolveSessionClosure,
  serializeSessionExport,
  sessionExportChunks,
} from '../lib/sessions.js'
import {
  backfillSessionProjections,
  publishRestoredSession,
  publishSessionProjection,
  summarizeSessionEvents,
} from '../lib/session-publish.js'
import { appendEventsToLiveSession } from '../lib/session-append.js'
import { prepareSessionRestore, SessionRestoreTransaction } from '../lib/session-restore.js'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
async function waitFor(read, done, label, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    last = read()
    if (done(last)) return last
    await delay(30)
  }
  throw new Error(`timed out waiting for ${label}: ${JSON.stringify(last?.status ?? last)}`)
}
async function put(root, relative, content) {
  const full = join(root, ...relative.split('/'))
  await mkdir(join(full, '..'), { recursive: true })
  await writeFile(full, content)
}
function fakeRegistry(workspaces) {
  const envs = new Map(workspaces.map(workspace => [workspace.defaultEnvironmentId, {
    id: workspace.defaultEnvironmentId, resources: [{ kind: 'dir', path: workspace.path }],
  }]))
  return {
    list: () => workspaces.map(workspace => ({
      id: workspace.id,
      title: workspace.title,
      defaultEnvironmentId: workspace.defaultEnvironmentId,
      sessionIds: workspace.sessionIds ?? [],
      sessionCount: workspace.sessionCount ?? 0,
    })),
    environments: { get: id => envs.get(id) },
  }
}
const sha = buffer => createHash('sha256').update(buffer).digest('hex')

test('session closure includes descendants and remaps attachment identities', () => {
  const headers = [
    { type: 'session', version: 4, id: 'root-a', createdAt: 1, cwd: 'C:\\source', isSeeded: false },
    { type: 'session', version: 4, id: 'child-a', createdAt: 2, cwd: 'C:\\source', parentSession: 'root-a', origin: 'subagent', isSeeded: false },
    { type: 'session', version: 4, id: 'root-b', createdAt: 3, cwd: 'C:\\other', isSeeded: false },
  ]
  const snapshots = headers.map(header => ({ header, eventCount: 1, sizeBytes: 10 }))
  const closure = resolveSessionClosure(['root-a'], snapshots)
  assert.deepEqual(closure.rootSessionIds, ['root-a'])
  assert.deepEqual(closure.sessions.map(item => item.snapshot.header.id).sort(), ['child-a', 'root-a'])
  assert.deepEqual(describeWorkspaceHistory(['root-a'], snapshots).rootSessionIds, ['root-a'])
  const fileBytes = Buffer.from('verbatim')
  const fileDigest = sha(fileBytes)
  const fileRef = { attachmentId: `sha256:${fileDigest}`, name: 'report.txt', bytes: fileBytes.length }
  const refs = collectAttachmentRefs([{ type: 'user/message', data: { content: [{ type: 'file', attachment: fileRef }] } }])
  assert.equal(refs.length, 1)
  assert.equal(refs[0].key, `file|${fileDigest}|report.txt`)
  assert.equal(attachmentRelativePaths(refs[0]).alias, `attachments/v1/files/${fileDigest.slice(0, 2)}/${fileDigest}/report.txt`)
})

test('session export streams JSONL, allows large sessions under 256 MiB, and validates digests while parsing', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-session-stream-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  assert.equal(MAX_SESSION_EXPORT_BYTES, 256 * 1024 * 1024, 'single-session export limit is raised to 256 MiB')
  const header = { version: 4, id: 'source-stream', createdAt: 1, cwd: join(root, 'source'), isSeeded: false }
  const events = [
    { type: 'session/title', seq: 0, time: 2, data: { title: '流式导出' } },
    { type: 'user/message', seq: 1, time: 3, data: { content: '中文内容🙂'.repeat(200000) } },
    { type: 'session/title', seq: 2, time: 4, data: { title: '第二段中文😀' } },
  ]
  const chunks = [...sessionExportChunks(header, events)]
  assert.ok(chunks.length > 1, 'large export is yielded as multiple bounded chunks')
  assert.ok(chunks.every(chunk => Buffer.isBuffer(chunk) && chunk.length <= 4 * 1024 * 1024))
  const streamed = Buffer.concat(chunks)
  assert.deepEqual(streamed, serializeSessionExport(header, events), 'stream and buffer exporters produce identical bytes')
  assert.deepEqual(parseSessionExport(streamed), { header, events })
  const file = join(root, 'session-export.jsonl')
  await writeFile(file, streamed)
  const parsed = await parseSessionExportFile(file, { expectedBytes: streamed.length, expectedSha256: sha(streamed) })
  assert.deepEqual(parsed.header, header)
  assert.deepEqual(parsed.events, events)
  assert.equal(parsed.bytes, streamed.length)
  assert.equal(parsed.sha256, sha(streamed))
  await assert.rejects(
    () => parseSessionExportFile(file, { expectedBytes: streamed.length + 1, expectedSha256: sha(streamed) }),
    error => error.code === 'session_export_corrupt', 'size mismatch is still reported as corruption',
  )
  await assert.rejects(
    () => parseSessionExportFile(file, { expectedBytes: streamed.length, expectedSha256: '0'.repeat(64) }),
    error => error.code === 'session_export_corrupt', 'digest mismatch is still reported as corruption',
  )
  assert.throws(
    () => [...sessionExportChunks(header, events, 1024)],
    error => error.code === 'session_export_too_large', 'explicit smaller limit is still enforced line by line',
  )
  const invalid = Buffer.from('{"not":\n', 'utf8')
  const invalidFile = join(root, 'invalid.jsonl')
  await writeFile(invalidFile, invalid)
  await assert.rejects(
    () => parseSessionExportFile(invalidFile, { expectedBytes: invalid.length, expectedSha256: sha(invalid) }),
    error => error.code === 'invalid_session_export',
  )
  await assert.rejects(
    () => parseSessionExportFile(invalidFile, { expectedBytes: invalid.length, expectedSha256: '0'.repeat(64) }),
    error => error.code === 'session_export_corrupt', 'digest mismatch takes precedence over deferred parse errors',
  )
})

test('restored sessions warm title projections and publish live session summaries', async () => {
  const header = { version: 4, id: 'session-restored-1', createdAt: 1000, cwd: 'C:\\workspace', isSeeded: false }
  const events = [
    { type: 'turn/start', seq: 0, time: 1001, data: {} },
    { type: 'user/message', seq: 1, time: 1002, data: { source: { kind: 'user' }, content: [] } },
    { type: 'session/title', seq: 2, time: 1003, data: { title: '恢复的会话', messageSeqs: [], source: { kind: 'fallback' }, eventSeq: 2, updatedAt: 1003 } },
    { type: 'assistant/message', seq: 3, time: 1004, data: {} },
  ]
  const state = summarizeSessionEvents(events)
  assert.equal(state.title, '恢复的会话')
  assert.equal(state.blank, false)
  assert.equal(state.lastPromptAt, 1002)
  assert.equal(state.lastSeq, 3)
  let written = null
  const emitted = []
  const ctx = {
    get(name) {
      return name === 'sessionProjectionCache' ? { write: async session => { written = session } } : undefined
    },
    emit(name, payload) { emitted.push([name, payload]) },
  }
  const published = await publishRestoredSession(ctx, { header, events, inheritedEventCount: 0 })
  assert.equal(published.cached, true)
  assert.equal(published.emitted, true)
  assert.equal(emitted.length, 1)
  assert.equal(emitted[0][0], 'api-session/added')
  const summary = emitted[0][1]
  assert.equal(summary.sessionId, header.id)
  assert.equal(summary.agentAvailable, false)
  assert.equal(summary.blank, false)
  assert.equal(summary.updatedAt, 1002)
  assert.equal(summary.projections.kind, 'cached')
  assert.equal(summary.projections.values.title, '恢复的会话')
  assert.deepEqual(summary.projections.values.sessionListMetadata, { blank: false, lastPromptAt: 1002 })
  const view = written.readonlyView().getStates()
  assert.equal(written.header.id, header.id)
  assert.equal(view.meta.title.stateVersion, 1)
  assert.equal(view.meta.title.seq, 3)
  assert.equal(view.states.title, '恢复的会话')
  assert.deepEqual(view.states.sessionListMetadata, { blank: false, lastPromptAt: 1002 })

  // Backfill scans an uncached persisted session in slices and skips a session
  // whose projection cache already has rows.
  const uncached = { version: 4, id: 'session-uncached', createdAt: 2000, cwd: 'C:\\workspace', isSeeded: false }
  const cached = { version: 4, id: 'session-cached', createdAt: 3000, cwd: 'C:\\workspace', isSeeded: false }
  const uncachedEvents = [
    { type: 'turn/start', seq: 0, time: 2001, data: {} },
    { type: 'user/message', seq: 1, time: 2002, data: { source: { kind: 'user' }, content: [] } },
    { type: 'session/title', seq: 2, time: 2003, data: { title: '补录标题', messageSeqs: [], source: { kind: 'user' }, eventSeq: 2, updatedAt: 2003 } },
    { type: 'assistant/message', seq: 3, time: 2004, data: {} },
    { type: 'turn/end', seq: 4, time: 2005, data: {} },
  ]
  const writtenBackfill = []
  const emittedBackfill = []
  const persistence = {
    async list() { return [{ header: uncached }, { header: cached }] },
    async open(id) {
      const eventsFor = id === uncached.id ? uncachedEvents : []
      return {
        header: id === uncached.id ? uncached : cached,
        inheritedEventCount: 0,
        async read(offset, length) { return { events: eventsFor.slice(offset, offset + length) } },
        async close() {},
      }
    },
  }
  const backfillCtx = {
    get(name) {
      if (name === 'sessionPersistence') return persistence
      if (name === 'sessionData') {
        return { getStatesFromCache: value => value.id === cached.id ? { states: { title: '已有缓存' } } : undefined }
      }
      if (name === 'sessions') return { get: () => undefined }
      if (name === 'sessionProjectionCache') return { write: async session => { writtenBackfill.push(session.id) } }
      return undefined
    },
    emit(name, summary) { emittedBackfill.push([name, summary.sessionId]) },
  }
  const result = await backfillSessionProjections(backfillCtx, { batchSize: 2 })
  assert.deepEqual(result, { scanned: 1, published: 1 })
  assert.deepEqual(writtenBackfill, [uncached.id])
  assert.deepEqual(emittedBackfill, [['api-session/added', uncached.id]])

  // Missing or failing DSH projection services are non-fatal.
  const noCache = await publishSessionProjection({ get: () => undefined, emit: () => {} }, { header, inheritedEventCount: 0, state })
  assert.equal(noCache.cached, false)
  assert.equal(noCache.emitted, true)
})

test('Phase 1 session migration: explicit approval, new IDs/paths, attachments, rollback and retry', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-sessions-'))
  const sourceRoot = join(root, 'source-workspace')
  const targetRoot = join(root, 'restored-workspace')
  const sourceHome = join(root, 'source-home')
  const targetHome = join(root, 'target-home')
  let sender
  let target
  let receiver
  t.after(async () => {
    if (sender) await sender.close()
    if (target) await target.close()
    if (receiver) await receiver.close()
    await rm(root, { recursive: true, force: true })
  })
  await put(sourceRoot, 'README.md', 'session migration workspace\n')
  await put(sourceRoot, 'keep.txt', 'unchanged on both machines\n')
  await put(sourceRoot, 'obsolete.txt', 'deleted remotely before return\n')
  const attachmentRoot = join(sourceHome, 'attachments', 'v1')
  const imageBytes = Buffer.from('image-object-bytes')
  const imageDigest = sha(imageBytes)
  const imageRef = {
    attachmentId: `sha256:${imageDigest}`, mediaType: 'image/png', bytes: imageBytes.length,
    width: 1, height: 1, name: 'sample.png',
  }
  const imagePath = join(attachmentRoot, 'objects', imageDigest.slice(0, 2), imageDigest)
  await mkdir(join(imagePath, '..'), { recursive: true })
  await writeFile(imagePath, imageBytes)
  const fileBytes = Buffer.from('verbatim-file-object')
  const fileDigest = sha(fileBytes)
  const fileRef = { attachmentId: `sha256:${fileDigest}`, name: 'report.txt', bytes: fileBytes.length }
  const fileRelative = attachmentRelativePaths({ kind: 'file', ...fileRef })
  const fileAliasPath = join(sourceHome, ...fileRelative.alias.split('/'))
  const fileObjectPath = join(sourceHome, ...fileRelative.canonical.split('/'))
  await mkdir(join(fileAliasPath, '..'), { recursive: true })
  await mkdir(join(fileObjectPath, '..'), { recursive: true })
  await writeFile(fileAliasPath, fileBytes)
  await writeFile(fileObjectPath, fileBytes)

  const sourceRootId = 'session-source-root'
  const sourceChildId = 'session-source-child'
  const rootHeader = { version: 4, id: sourceRootId, createdAt: 1000, cwd: sourceRoot, isSeeded: false, delegationDepth: 0, agentPreset: 'minimal' }
  const childHeader = {
    version: 4, id: sourceChildId, createdAt: 1001, cwd: sourceRoot,
    parentSession: sourceRootId, origin: 'subagent', isSeeded: false, delegationDepth: 1, agentPreset: 'minimal',
  }
  const rootEvents = [
    { type: 'session/title', seq: 0, time: 1002, data: { title: 'Migrated history' } },
    {
      type: 'user/message', seq: 1, time: 1003, surfaceOp: 'append',
      data: {
        role: 'user', source: { kind: 'user' }, id: 'message-root',
        content: [
          { type: 'text', text: `Historical text keeps ${sourceRoot} and ${sourceChildId}` },
          { type: 'image', attachment: imageRef },
          { type: 'file', attachment: fileRef },
        ],
      },
    },
    {
      type: 'tool/result', seq: 2, time: 1004, surfaceOp: 'append',
      data: {
        turn: 1, step: 1,
        message: { id: 'tool-result', role: 'tool', source: { kind: 'tool', callId: 'call-1' }, content: [{ type: 'text', text: 'done' }] },
        meta: { cwd: sourceRoot, path: join(sourceRoot, 'README.md') },
      },
    },
    { type: 'job/registered', seq: 3, time: 1005, data: { jobId: 'job-1', owner: sourceRootId } },
    { type: 'session-log-deepseek/delivery-accepted', seq: 4, time: 1006, data: { sessionId: sourceRootId } },
  ]
  const childEvents = [
    { type: 'job/settled', seq: 0, time: 1007, data: { jobId: 'job-1', owner: sourceRootId } },
  ]
  const originalRootEventCount = rootEvents.length
  const sourceSessions = new Map([
    [sourceRootId, { header: rootHeader, events: rootEvents }],
    [sourceChildId, { header: childHeader, events: childEvents }],
  ])
  const sourceBridge = {
    home: sourceHome,
    async listSnapshots() {
      return [...sourceSessions.values()].map(item => ({ header: item.header, eventCount: item.events.length, sizeBytes: 1000 }))
    },
    async getWorkspaceRoots(workspaceId) {
      assert.equal(workspaceId, 'ws-session-test')
      return [sourceRootId]
    },
    async readSession(id) {
      const found = sourceSessions.get(id)
      if (!found) throw Object.assign(new Error('missing'), { code: 'not_found' })
      return structuredClone(found)
    },
    async resolveAttachment(kind, ref) {
      return kind === 'image' ? imagePath : fileAliasPath
    },
  }

  const targetBridge = {
    home: targetHome,
    sessions: new Map(),
    workspaces: new Map(),
    published: [],
    failAttach: true,
    sequence: 0,
    async listSnapshots() {
      return [...this.sessions.values()].map(item => ({ header: item.header, eventCount: item.events.length, sizeBytes: 1000 }))
    },
    async getWorkspaceRoots(workspaceId) {
      return [...(this.workspaces.get(workspaceId)?.sessionIds ?? [])]
    },
    async readSession(id) {
      const found = this.sessions.get(id)
      if (!found) throw Object.assign(new Error('missing'), { code: 'not_found' })
      return structuredClone(found)
    },
    async resolveAttachment(kind, ref) {
      const relative = attachmentRelativePaths({ kind, ...ref })
      return join(targetHome, ...relative.alias.split('/'))
    },
    async sessionExists(id) { return this.sessions.has(id) },
    async createSession(header, events) {
      assert.equal(this.sessions.has(header.id), false)
      this.sessions.set(header.id, { header: structuredClone(header), events: structuredClone(events) })
      return { inheritedEventCount: 0 }
    },
    async publishRestoredSession({ header, events, inheritedEventCount }) {
      this.published.push({ id: header.id, eventCount: events.length, inheritedEventCount })
    },
    async deleteSession(id) { this.sessions.delete(id) },
    async findWorkspacesByRoot(path) {
      return [...this.workspaces.values()].filter(item => item.root === path)
        .map(item => ({ id: item.id, title: item.title, defaultEnvironmentId: item.defaultEnvironmentId }))
    },
    async createWorkspace(path, title) {
      const id = `workspace-target-${++this.sequence}`
      const workspace = { id, title, defaultEnvironmentId: `env-target-${this.sequence}`, root: path, sessionIds: [] }
      this.workspaces.set(id, workspace)
      return { id, title, defaultEnvironmentId: workspace.defaultEnvironmentId }
    },
    async attachSession(workspaceId, sessionId) {
      if (this.failAttach) {
        this.failAttach = false
        throw Object.assign(new Error('injected attach failure'), { name: 'MigrationError', code: 'injected_attach_failure' })
      }
      this.workspaces.get(workspaceId).sessionIds.unshift(sessionId)
    },
    async detachSession(workspaceId, sessionId) {
      const workspace = this.workspaces.get(workspaceId)
      if (workspace) workspace.sessionIds = workspace.sessionIds.filter(id => id !== sessionId)
    },
    async deleteWorkspace(id) { this.workspaces.delete(id) },
  }

  target = new MigrationService({
    registry: fakeRegistry([]),
    hostname: () => 'Session-Target',
    platform: () => 'win32',
    discoveryPort: 0,
    dataDir: join(targetHome, 'lan-migration'),
    chunkBytes: 512,
    quiesce: new QuiesceController({
      agents: { list: () => [] }, sessions: { list: () => [], flush: async () => {} }, sessionPersistence: null,
    }),
    sessionBridge: targetBridge,
  })
  sender = new MigrationService({
    registry: fakeRegistry([{
      id: 'ws-session-test', title: 'Session workspace', defaultEnvironmentId: 'env-session-test',
      path: sourceRoot, sessionIds: [sourceRootId], sessionCount: 1,
    }]),
    hostname: () => 'Session-Source',
    platform: () => 'win32',
    discoveryPort: 0,
    dataDir: join(sourceHome, 'lan-migration'),
    chunkBytes: 512,
    quiesce: new QuiesceController({
      agents: { list: () => [] }, sessions: { list: () => [], flush: async () => {} }, sessionPersistence: null,
    }),
    sessionBridge: sourceBridge,
  })

  const startedTarget = await target.startListening({ host: '127.0.0.1', port: 0, discoveryPort: 0 })
  const paired = await sender.pairWithTarget({
    address: '127.0.0.1', port: startedTarget.listener.port, code: startedTarget.listener.pairingCode,
  })
  const pairingId = paired.outgoingPairings[0].pairingId
  target.approvePairing(target.getUiState().incomingPairings[0].pairingId)
  await sender.refresh()

  const planState = await sender.sendRequest(pairingId)
  const planRequest = planState.outgoingRequests[0]
  assert.equal(planRequest.plan.features.sessions, true)
  assert.equal(planRequest.plan.workspaces[0].history.sessions.length, 2)
  assert.equal(planRequest.plan.workspaces[0].history.rootSessionIds.length, 1)
  const incomingPlan = target.getUiState().incomingRequests.find(item => item.status === 'awaiting_user')
  const selection = { 'ws-session-test': { included: true, optional: [], sessions: true } }
  const decision = target.approveIncoming(incomingPlan.requestId, selection, { 'ws-session-test': targetRoot })
  assert.equal(decision.incomingRequests.find(item => item.requestId === incomingPlan.requestId).decision.selected.sessions, 1)
  assert.equal(decision.incomingRequests.find(item => item.requestId === incomingPlan.requestId).decision.selected.sessionRecords, 2)
  await sender.refresh()
  const approved = sender.getUiState().outgoingRequests.find(item => item.requestId === incomingPlan.requestId)
  assert.equal(approved.status, 'approved')
  const firstJobId = approved.plan.migrationId
  sender.startMigration(incomingPlan.requestId)
  const failed = await waitFor(
    () => sender.getUiState().transfers.find(job => job.jobId === firstJobId),
    job => job && (job.status === 'failed' || job.status === 'done'),
    'session attach rollback',
  )
  assert.equal(failed.status, 'failed')
  assert.equal(failed.error.code, 'injected_attach_failure')
  assert.equal(failed.result.rollback, 'succeeded')
  assert.equal(failed.result.appliedBeforeFailure.sessions, 2)
  assert.equal(failed.result.appliedBeforeFailure.sessionAttachments, 2)
  assert.equal(targetBridge.sessions.size, 0)
  assert.equal(targetBridge.workspaces.size, 0)
  await assert.rejects(stat(targetRoot))
  await assert.rejects(stat(imagePath.replace(sourceHome, targetHome)))

  const retryPlanState = await sender.sendRequest(pairingId)
  const secondRequest = retryPlanState.outgoingRequests.find(item => item.status === 'pending_target')
  const retryIncoming = target.getUiState().incomingRequests.find(item => item.status === 'awaiting_user')
  target.approveIncoming(retryIncoming.requestId, selection, { 'ws-session-test': targetRoot })
  await sender.refresh()
  const secondJobId = secondRequest.plan.migrationId
  sender.startMigration(secondRequest.requestId)
  const done = await waitFor(
    () => sender.getUiState().transfers.find(job => job.jobId === secondJobId),
    job => job.status === 'failed' || job.status === 'done',
    'session migration completion',
  )
  assert.equal(done.status, 'done')
  assert.equal(done.result.status, 'done')
  assert.equal(done.result.applied.sessions, 2)
  assert.equal(done.result.applied.sessionAttachments, 2)
  const mapping = done.result.sessionMigration
  const sourceIds = new Set([sourceRootId, sourceChildId])
  assert.equal(mapping.sessions.length, 2)
  assert.deepEqual(new Set(mapping.sessions.map(item => item.sourceSessionId)), sourceIds)
  assert.ok(mapping.sessions.every(item => !sourceIds.has(item.targetSessionId) && item.targetSessionId.startsWith('session-')))
  const mapBySource = new Map(mapping.sessions.map(item => [item.sourceSessionId, item.targetSessionId]))
  const targetRootId = mapBySource.get(sourceRootId)
  const targetChildId = mapBySource.get(sourceChildId)
  assert.notEqual(targetRootId, sourceRootId)
  assert.equal(targetBridge.sessions.size, 2)
  assert.deepEqual(targetBridge.published.map(item => item.id).sort(), [targetRootId, targetChildId].sort())
  assert.ok(targetBridge.published.every(item => item.eventCount > 0 && item.inheritedEventCount === 0))
  const importedRoot = targetBridge.sessions.get(targetRootId)
  const importedChild = targetBridge.sessions.get(targetChildId)
  assert.equal(importedRoot.header.cwd, targetRoot)
  assert.equal(importedChild.header.cwd, targetRoot)
  assert.equal(importedChild.header.parentSession, targetRootId)
  assert.equal(importedRoot.events[1].data.content[0].text, `Historical text keeps ${sourceRoot} and ${sourceChildId}`)
  assert.deepEqual(importedRoot.events[1].data.content.slice(1).map(block => block.attachment.attachmentId), [
    imageRef.attachmentId, fileRef.attachmentId,
  ])
  assert.deepEqual(importedRoot.events[2].data.meta, {
    cwd: targetRoot, path: join(targetRoot, 'README.md'),
  })
  assert.equal(importedRoot.events[3].data.owner, targetRootId)
  assert.equal(importedRoot.events[4].data.sessionId, targetRootId)
  assert.equal(importedChild.events[0].data.owner, targetRootId)
  const targetWorkspace = [...targetBridge.workspaces.values()][0]
  assert.equal(mapping.workspaces[0].workspaceCreated, true)
  assert.equal(targetWorkspace.id, mapping.workspaces[0].targetWorkspaceId)
  assert.equal(targetWorkspace.defaultEnvironmentId, mapping.workspaces[0].targetEnvironmentId)
  assert.deepEqual(targetWorkspace.sessionIds, [targetRootId])
  assert.equal(await readFile(join(targetRoot, 'README.md'), 'utf8'), 'session migration workspace\n')
  assert.deepEqual(await readFile(join(targetHome, ...attachmentRelativePaths({ kind: 'image', ...imageRef }).alias.split('/'))), imageBytes)
  assert.deepEqual(await readFile(join(targetHome, ...fileRelative.alias.split('/'))), fileBytes)
  assert.deepEqual(await readFile(join(targetHome, ...fileRelative.canonical.split('/'))), fileBytes)
  const mappingFile = JSON.parse(await readFile(join(targetHome, 'lan-migration', 'transfers', secondJobId, 'session-mapping.json'), 'utf8'))
  assert.equal(mappingFile.sessions.length, 2)

  // Return sync: the former target has now continued the migrated session and
  // produced a new deliverable in its own workspace. It pairs back to the
  // original machine, where the original session is still at its baseline.
  await delay(100)
  await put(targetRoot, 'returned-report.md', 'remote deliverable after migration\n')
  await writeFile(join(targetRoot, 'README.md'), 'updated remotely after migration\n')
  await rm(join(targetRoot, 'obsolete.txt'), { force: true })
  targetBridge.sessions.get(targetRootId).events.push({
    type: 'deliverables/presented', seq: 5, time: 2000,
    data: { turn: 2, callId: 'call-remote-present', files: [{ path: join(targetRoot, 'returned-report.md'), description: '远端生成的交付产物' }] },
  })
  target.registry = fakeRegistry([{
    id: targetWorkspace.id, title: '示例工作区A', defaultEnvironmentId: targetWorkspace.defaultEnvironmentId,
    path: targetRoot, sessionIds: [targetRootId], sessionCount: 1,
  }])
  const persistedReceipt = JSON.parse(await readFile(join(targetHome, 'lan-migration', 'receipts', `${secondJobId}.json`), 'utf8'))
  assert.equal(persistedReceipt.sessions.length, 2)
  assert.equal((await target.getWorkspaceDescriptors())[0].returnSync.lineageId, secondJobId)

  const receiverWorkspace = {
    id: 'ws-session-test', title: 'Session workspace', defaultEnvironmentId: 'env-original', root: sourceRoot,
    sessionIds: [sourceRootId],
  }
  const receiverBridge = {
    home: sourceHome,
    async sessionExists(id) { return sourceSessions.has(id) },
    async readSession(id) {
      const found = sourceSessions.get(id)
      if (!found) throw Object.assign(new Error('missing'), { code: 'not_found' })
      return structuredClone(found)
    },
    async createSession(header, events) { sourceSessions.set(header.id, { header: structuredClone(header), events: structuredClone(events) }) },
    async appendSession(id, events) { sourceSessions.get(id).events.push(...structuredClone(events)) },
    async checkpointSession(id) { return { id, events: structuredClone(sourceSessions.get(id).events), directory: `virtual:${id}` } },
    async restoreSessionCheckpoint(checkpoint) { sourceSessions.get(checkpoint.id).events = structuredClone(checkpoint.events) },
    async discardSessionCheckpoint() {},
    async deleteSession(id) { sourceSessions.delete(id) },
    async findWorkspacesByRoot(path) {
      return path === sourceRoot ? [{ id: receiverWorkspace.id, title: receiverWorkspace.title, defaultEnvironmentId: receiverWorkspace.defaultEnvironmentId }] : []
    },
    async createWorkspace() { throw new Error('return sync must reuse the original workspace') },
    async deleteWorkspace() {},
    async getWorkspaceRoots(id) { return id === receiverWorkspace.id ? [...receiverWorkspace.sessionIds] : [] },
    async attachSession(workspaceId, sessionId) { if (workspaceId === receiverWorkspace.id) receiverWorkspace.sessionIds.unshift(sessionId) },
    async detachSession(workspaceId, sessionId) {
      if (workspaceId === receiverWorkspace.id) receiverWorkspace.sessionIds = receiverWorkspace.sessionIds.filter(id => id !== sessionId)
    },
  }
  receiver = new MigrationService({
    registry: fakeRegistry([{
      id: receiverWorkspace.id, title: receiverWorkspace.title, defaultEnvironmentId: receiverWorkspace.defaultEnvironmentId,
      path: sourceRoot, sessionIds: [sourceRootId], sessionCount: 1,
    }]),
    hostname: () => 'Session-Original',
    platform: () => 'win32',
    discoveryPort: 0,
    dataDir: join(sourceHome, 'lan-migration'),
    chunkBytes: 512,
    sessionBridge: receiverBridge,
  })

  const receiving = await receiver.startListening({ host: '127.0.0.1', port: 0, discoveryPort: 0 })
  const returnPairing = await target.pairWithTarget({
    address: '127.0.0.1', port: receiving.listener.port, code: receiving.listener.pairingCode,
  })
  const returnPairingId = returnPairing.outgoingPairings[0].pairingId
  receiver.approvePairing(receiver.getUiState().incomingPairings[0].pairingId)
  await target.refresh()
  const returnPlanState = await target.sendRequest(returnPairingId)
  const returnPlan = returnPlanState.outgoingRequests[0].plan
  assert.equal(returnPlan.workspaces.length, 1)
  assert.equal(returnPlan.workspaces[0].workspaceId, targetWorkspace.id)
  assert.equal(returnPlan.workspaces[0].returnSync.lineageId, secondJobId)
  assert.equal(returnPlan.workspaces[0].returnSync.originalRootPath, sourceRoot)
  assert.equal(returnPlan.workspaces[0].returnSync.incremental, true)
  assert.equal(returnPlan.workspaces[0].returnSync.baselineFiles.length, 3)
  const returnIncoming = receiver.getUiState().incomingRequests.find(item => item.status === 'awaiting_user')
  const returnWorkspaceId = returnPlan.workspaces[0].workspaceId
  receiver.approveIncoming(returnIncoming.requestId, { [returnWorkspaceId]: { included: true, optional: [], sessions: true } }, { [returnWorkspaceId]: sourceRoot })
  await target.refresh()
  target.startMigration(returnIncoming.requestId)
  const returned = await waitFor(
    () => receiver.getUiState().transfers.find(job => job.jobId === returnPlan.migrationId),
    job => job && (job.status === 'failed' || job.status === 'done'),
    'return sync completion', 5000,
  )
  assert.equal(returned.status, 'done')
  // The receiver marks its in-memory job done before persisting the receipt
  // and transfer-result.json. Wait for the sender to receive the completion
  // acknowledgement so test cleanup cannot race those final writes.
  const returnSenderDone = await waitFor(
    () => target.getUiState().transfers.find(job => job.jobId === returnPlan.migrationId),
    job => job && (job.status === 'done' || job.status === 'failed'),
    'return sender completion', 5000,
  )
  assert.equal(returnSenderDone.status, 'done')
  assert.equal(returned.result.applied.sessions, 2)
  assert.equal(returned.result.applied.files, 2)
  assert.equal(returned.result.applied.deletedFiles, 1)
  assert.equal(returned.result.overwrittenFiles, 2)
  assert.equal(sourceSessions.get(sourceRootId).events.length, originalRootEventCount + 1)
  assert.equal(sourceSessions.get(sourceRootId).events.at(-1).type, 'deliverables/presented')
  assert.equal(sourceSessions.get(sourceRootId).events.at(-1).data.files[0].path, join(sourceRoot, 'returned-report.md'))
  assert.equal(sourceSessions.get(sourceChildId).events.length, childEvents.length)
  assert.deepEqual(receiverWorkspace.sessionIds, [sourceRootId])
  assert.equal(await readFile(join(sourceRoot, 'returned-report.md'), 'utf8'), 'remote deliverable after migration\n')
  assert.equal(await readFile(join(sourceRoot, 'README.md'), 'utf8'), 'updated remotely after migration\n')
  assert.equal(await readFile(join(sourceRoot, 'keep.txt'), 'utf8'), 'unchanged on both machines\n')
  await assert.rejects(stat(join(sourceRoot, 'obsolete.txt')))
  assert.equal(await readFile(join(returned.result.backupDir, 'files', 'ws-000', 'obsolete.txt'), 'utf8'), 'deleted remotely before return\n')
  const mappingAfterReturn = returned.result.sessionMigration.sessions.find(item => item.sourceSessionId === targetRootId)
  assert.equal(mappingAfterReturn.targetSessionId, sourceRootId)
  assert.equal(mappingAfterReturn.action, 'append')
  await delay(100)
  const updatedLedger = JSON.parse(await readFile(join(sourceHome, 'lan-migration', 'lineages', `${secondJobId}.json`), 'utf8'))
  const rootLedger = updatedLedger.sessions.find(item => item.replicaSessionId === targetRootId)
  assert.equal(rootLedger.localSessionId, sourceRootId)
  assert.equal(rootLedger.localBaselineEvents, originalRootEventCount + 1)
  assert.deepEqual(updatedLedger.workspaces[0].files.map(item => item.path).sort(), ['README.md', 'keep.txt', 'returned-report.md'])
  const receiptAfterReturn = JSON.parse(await readFile(join(targetHome, 'lan-migration', 'receipts', `${secondJobId}.json`), 'utf8'))
  assert.deepEqual(receiptAfterReturn.workspaces[0].files.map(item => item.path).sort(), ['README.md', 'keep.txt', 'returned-report.md'])

  // A second incremental return with no new session events omits the whole
  // unchanged conversation family and sends only the newly created file.
  await put(targetRoot, 'second-report.md', 'only this file changed\n')
  await target.scanInventory()
  const thirdPlanState = await target.sendRequest(returnPairingId)
  const thirdRequest = thirdPlanState.outgoingRequests.find(item => item.status === 'pending_target')
  const thirdPlan = thirdRequest.plan
  assert.equal(thirdPlan.workspaces[0].returnSync.incremental, true)
  assert.deepEqual(thirdPlan.workspaces[0].returnSync.baselineFiles.map(item => item.path).sort(), ['README.md', 'keep.txt', 'returned-report.md'])
  const thirdIncoming = receiver.getUiState().incomingRequests.find(item => item.status === 'awaiting_user')
  receiver.approveIncoming(thirdIncoming.requestId, { [returnWorkspaceId]: { included: true, optional: [], sessions: true } }, { [returnWorkspaceId]: sourceRoot })
  await target.refresh()
  target.startMigration(thirdRequest.requestId)
  const secondReturned = await waitFor(
    () => receiver.getUiState().transfers.find(job => job.jobId === thirdPlan.migrationId),
    job => job && (job.status === 'failed' || job.status === 'done'),
    'second incremental return', 5000,
  )
  assert.equal(secondReturned.status, 'done')
  const secondReturnSenderDone = await waitFor(
    () => target.getUiState().transfers.find(job => job.jobId === thirdPlan.migrationId),
    job => job && (job.status === 'done' || job.status === 'failed'),
    'second return sender completion', 5000,
  )
  assert.equal(secondReturnSenderDone.status, 'done')
  assert.equal(secondReturned.result.applied.sessions, 0)
  assert.equal(secondReturned.result.applied.files, 1)
  assert.equal(secondReturned.result.applied.deletedFiles, 0)
  assert.equal(secondReturned.result.overwrittenFiles, 0)
  assert.equal(sourceSessions.get(sourceRootId).events.length, originalRootEventCount + 1)
  assert.equal(await readFile(join(sourceRoot, 'second-report.md'), 'utf8'), 'only this file changed\n')
})

test('live append preserves ignorable plugin records between ordinary batches', () => {
  const live = {
    log: [],
    append(inputs) {
      return inputs.map(([type, data, surface]) => {
        const event = { type, seq: this.log.length, time: 1000 + this.log.length, data, ...(surface ?? {}) }
        this.log.push(event)
        return event
      })
    },
    eventAt(seq) { return this.log[seq] },
  }
  const appendPluginRecord = (session, type, data) => {
    const event = {
      type, seq: session.log.length, time: 2000 + session.log.length,
      data: structuredClone(data), ignorable: true,
    }
    session.log.push(event)
    return event.seq
  }
  const events = [
    { type: 'user/message', seq: 0, time: 1, data: { role: 'user', id: 'before' } },
    { type: 'plugin:timeline/request', seq: 1, time: 2, data: { id: 'r1' }, ignorable: true },
    { type: 'plugin:timeline/report', seq: 2, time: 3, data: { id: 'r2' }, ignorable: true },
    {
      type: 'assistant/message', seq: 3, time: 4, data: { role: 'assistant', id: 'after' },
      surfaceOp: 'append', sourceEventSeqs: [0],
    },
  ]
  const actual = appendEventsToLiveSession(live, events, appendPluginRecord)
  assert.equal(live.log.length, 4)
  assert.deepEqual(live.log.map(event => event.seq), [0, 1, 2, 3])
  assert.equal(live.log[1].type, 'plugin:timeline/request')
  assert.equal(live.log[1].ignorable, true)
  assert.equal(live.log[2].ignorable, true)
  assert.equal(live.log[3].surfaceOp, 'append')
  assert.deepEqual(live.log[3].sourceEventSeqs, [0])
  assert.equal(actual.length, 4)
  assert.equal(actual[1], live.log[1], 'the returned baseline events are the committed plugin record')
  assert.equal(actual[1].ignorable, true)
  assert.equal(actual[3], live.log[3])
  assert.equal('ignorable' in actual[3], false)
  assert.throws(
    () => appendEventsToLiveSession({
      log: [],
      append() { return [] },
      eventAt() { return undefined },
    }, [events[1]], null),
    error => error.code === 'session_plugin_record_unavailable',
  )

  // Capability must be checked before any ordinary batch is committed.
  const preflightLive = {
    log: [],
    append(inputs) {
      return inputs.map(([type, data]) => {
        const event = { type, seq: this.log.length, time: 1000, data }
        this.log.push(event)
        return event
      })
    },
    eventAt(seq) { return this.log[seq] },
  }
  assert.throws(
    () => appendEventsToLiveSession(preflightLive, [events[0], events[1]], null),
    error => error.code === 'session_plugin_record_unavailable' && error.livePartialCommit !== true,
  )
  assert.equal(preflightLive.log.length, 0, 'no ordinary event was committed before the plugin-record capability check')

  const partialLive = {
    log: [],
    append(inputs) {
      return inputs.map(([type, data]) => {
        const event = { type, seq: this.log.length, time: 1000, data }
        this.log.push(event)
        return event
      })
    },
    eventAt(seq) { return this.log[seq] },
  }
  assert.throws(
    () => appendEventsToLiveSession(partialLive, events, () => { throw new Error('plugin record rejected') }),
    error => error.livePartialCommit === true,
  )
  assert.equal(partialLive.log.length, 1, 'the ordinary batch was committed before the plugin record failure')
})

test('session restore appends cold target sessions before live sessions', async () => {
  const calls = []
  const packageFor = (id, seq) => ({
    action: 'append',
    header: { id, version: 4 },
    record: { sourceSessionId: `source-${id}`, workspaceId: 'ws-test', root: true },
    root: true,
    originalEvents: [],
    appendSuffix: [{ type: 'user/message', seq, time: 1, data: { role: 'user' } }],
    localBaselineEvents: 1,
    markerPositions: [],
  })
  const target = {
    home: 'C:\\virtual-home',
    async isSessionLive(id) { return id === 'session-live-target' },
    async checkpointSession(id) { return { id } },
    async appendSession(id, events) { calls.push(id); return structuredClone(events) },
    async discardSessionCheckpoint() {},
  }
  const transaction = new SessionRestoreTransaction({
    target,
    packages: [
      packageFor('session-live-target', 0),
      packageFor('session-cold-target', 0),
    ],
    idMap: new Map(),
    workspaceGroups: [],
    attachments: [],
  })
  const result = await transaction.apply()
  assert.deepEqual(calls, ['session-cold-target', 'session-live-target'])
  assert.equal(result.updatedSessions, 2)
})

test('session restore allows multiple live target append sessions in package order', async () => {
  const calls = []
  const target = {
    home: 'C:\\virtual-home',
    async isSessionLive() { return true },
    async checkpointSession(id) { return { id } },
    async appendSession(id, events) { calls.push(id); return structuredClone(events) },
    async discardSessionCheckpoint() {},
  }
  const packageFor = id => ({
    action: 'append',
    header: { id, version: 4 },
    record: { sourceSessionId: `source-${id}`, workspaceId: 'ws-test', root: true },
    root: true,
    originalEvents: [],
    appendSuffix: [{ type: 'user/message', seq: 0, time: 1, data: { role: 'user' } }],
    localBaselineEvents: 1,
    markerPositions: [],
  })
  const transaction = new SessionRestoreTransaction({
    target,
    packages: [packageFor('session-live-a'), packageFor('session-live-b')],
    idMap: new Map(),
    workspaceGroups: [],
    attachments: [],
  })
  const result = await transaction.apply()
  assert.deepEqual(calls, ['session-live-a', 'session-live-b'])
  assert.equal(result.updatedSessions, 2)
})

test('session restore marks earlier live appends unsafe when a later live append fails', async () => {
  const calls = []
  const marked = []
  const restored = []
  const packageFor = id => ({
    action: 'append',
    header: { id, version: 4 },
    record: { sourceSessionId: `source-${id}`, workspaceId: 'ws-test', root: true },
    root: true,
    originalEvents: [],
    appendSuffix: [{ type: 'user/message', seq: 0, time: 1, data: { role: 'user' } }],
    localBaselineEvents: 1,
    markerPositions: [],
  })
  const target = {
    home: 'C:\\virtual-home',
    async isSessionLive() { return true },
    async checkpointSession(id) { return { id } },
    async appendSession(id, events) {
      calls.push(id)
      if (id === 'session-live-b') {
        throw Object.assign(new Error('live append failed'), { livePartialCommit: true })
      }
      return structuredClone(events)
    },
    async discardSessionCheckpoint() {},
    async restoreSessionCheckpoint(checkpoint) { restored.push(checkpoint.id) },
    async markSessionAppendUnsafe(id) { marked.push(id) },
  }
  const transaction = new SessionRestoreTransaction({
    target,
    packages: [packageFor('session-live-a'), packageFor('session-live-b')],
    idMap: new Map(),
    workspaceGroups: [],
    attachments: [],
  })
  await assert.rejects(transaction.apply(), error => /live append failed/.test(error.message))
  const errors = await transaction.rollback()
  assert.deepEqual(errors, [])
  assert.deepEqual(calls, ['session-live-a', 'session-live-b'])
  assert.deepEqual(marked, ['session-live-a'], 'a live session already appended in this batch must be disabled until restart')
  assert.deepEqual(restored, ['session-live-b', 'session-live-a'])
})

test('session restore marks live appends unsafe when a later archive step fails', async () => {
  const marked = []
  const restored = []
  const target = {
    home: 'C:\\virtual-home',
    async isSessionLive() { return true },
    async checkpointSession(id) { return { id } },
    async appendSession(id, events) { return structuredClone(events) },
    async discardSessionCheckpoint() {},
    async restoreSessionCheckpoint(checkpoint) { restored.push(checkpoint.id) },
    async markSessionAppendUnsafe(id) { marked.push(id) },
    async getArchivedSessionIds() { return [] },
    async setSessionArchived() {
      throw Object.assign(new Error('archive failed'), { code: 'session_archive_update_failed' })
    },
  }
  const transaction = new SessionRestoreTransaction({
    target,
    packages: [{
      action: 'append',
      header: { id: 'session-live-a', version: 4 },
      record: { sourceSessionId: 'source-session-live-a', workspaceId: 'ws-test', root: true },
      root: true,
      originalEvents: [],
      appendSuffix: [{ type: 'user/message', seq: 0, time: 1, data: { role: 'user' } }],
      localBaselineEvents: 1,
      markerPositions: [],
    }],
    idMap: new Map(),
    workspaceGroups: [],
    attachments: [],
    archiveEntries: [{ targetSessionId: 'session-live-a', sourceSessionId: 'source-session-live-a', archived: true }],
  })
  await assert.rejects(transaction.apply(), error => error.code === 'session_archive_update_failed')
  const errors = await transaction.rollback()
  assert.deepEqual(errors, [])
  assert.deepEqual(marked, ['session-live-a'])
  assert.deepEqual(restored, ['session-live-a'])
})

test('session restore reports per-session apply progress', async () => {
  const progress = []
  const target = {
    async createSession() { return { inheritedEventCount: 0 } },
  }
  const packageFor = id => ({
    action: 'create',
    header: { id, version: 4 },
    record: { sourceSessionId: `source-${id}`, workspaceId: 'ws-progress', root: true },
    root: true,
    events: [],
  })
  const transaction = new SessionRestoreTransaction({
    target,
    packages: [packageFor('session-progress-a'), packageFor('session-progress-b')],
    idMap: new Map(),
    workspaceGroups: [],
    attachments: [],
  })
  const result = await transaction.apply({ onProgress: value => progress.push({ ...value }) })
  assert.equal(result.createdSessions, 2)
  assert.ok(progress.length >= 3)
  assert.ok(progress.every(value => value.stage === 'sessions'))
  assert.equal(progress[0].sessionsDone, 0)
  assert.equal(progress[0].sessionsTotal, 2)
  assert.equal(progress.at(-1).sessionsDone, 2)
  assert.equal(progress.at(-1).sessionsTotal, 2)
})

test('session restore rolls back an earlier archive change when a later archive fails', async () => {
  const archived = new Set()
  const calls = []
  const target = {
    home: 'C:\\virtual-home',
    async getArchivedSessionIds() { return [...archived] },
    async setSessionArchived(id, value) {
      calls.push([id, value])
      if (id === 'session-archive-b' && value === true) {
        throw Object.assign(new Error('archive failed'), { code: 'session_archive_update_failed' })
      }
      if (value) archived.add(id)
      else archived.delete(id)
    },
  }
  const transaction = new SessionRestoreTransaction({
    target,
    packages: [],
    idMap: new Map(),
    workspaceGroups: [],
    attachments: [],
    archiveEntries: [
      { targetSessionId: 'session-archive-a', sourceSessionId: 'source-a', archived: true },
      { targetSessionId: 'session-archive-b', sourceSessionId: 'source-b', archived: true },
    ],
  })
  await assert.rejects(transaction.apply(), error => error.code === 'session_archive_update_failed')
  assert.equal(archived.has('session-archive-a'), true)
  const errors = await transaction.rollback()
  assert.deepEqual(errors, [])
  assert.equal(archived.has('session-archive-a'), false, 'the earlier archive is undone by rollback')
  assert.deepEqual(calls, [['session-archive-a', true], ['session-archive-b', true], ['session-archive-a', false]])
})

test('reused target session aligns path-case-only tool result replacements before append', { skip: process.platform !== 'win32' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-surface-reuse-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const blobsDir = join(root, 'blobs')
  await mkdir(blobsDir, { recursive: true })
  const sourceSessionId = 'session-44444444-4444-4444-8444-444444444444'
  const targetSessionId = 'session-55555555-5555-4555-8555-555555555555'
  const targetRoot = 'D:\\default-workspace'
  const targetHeader = {
    version: 4, id: targetSessionId, createdAt: 1000, cwd: targetRoot,
    isSeeded: false, delegationDepth: 0, agentPreset: 'minimal',
  }
  const toolResultData = {
    turn: 2,
    step: 3,
    message: {
      role: 'tool',
      source: { kind: 'tool', callId: 'call-1' },
      toolCallId: 'call-1',
      content: [{ type: 'text', text: 'old tool output' }],
      isError: false,
      id: 'tool-result-1',
    },
    meta: { path: 'D:\\default-workspace\\src\\a.js', offset: 3, lines: [{ number: 3, text: 'const a = 1' }] },
  }
  const targetStoredData = structuredClone(toolResultData)
  targetStoredData.meta.path = 'd:\\default-workspace\\src\\a.js'
  const replacementData = structuredClone(toolResultData)
  replacementData.message.content = [{ type: 'text', text: 'new tool output' }]
  const incomingEvents = [
    {
      type: 'user/message', seq: 0, time: 1001, surfaceOp: 'append',
      data: { role: 'user', source: { kind: 'user' }, id: 'user-message-1', content: [{ type: 'text', text: 'hello' }] },
    },
    { type: 'tool/result', seq: 1, time: 1002, surfaceOp: 'append', data: structuredClone(toolResultData) },
    {
      type: 'tool/result', seq: 2, time: 1003,
      surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 }, sourceEventSeqs: [1],
      data: replacementData,
    },
  ]
  const targetSession = {
    header: structuredClone(targetHeader),
    events: [
      structuredClone(incomingEvents[0]),
      { type: 'tool/result', seq: 1, time: 1002, surfaceOp: 'append', data: targetStoredData },
      { type: 'session/end-seed', seq: 2, time: 1004, data: {} },
    ],
  }
  const target = {
    home: join(root, 'target-home'),
    async readSession(id) {
      if (id !== targetSessionId) throw new Error('missing')
      return structuredClone(targetSession)
    },
    async sessionExists(id) { return id === targetSessionId },
    async canAppendSession() { return true },
    async checkpointSession() { return structuredClone(targetSession) },
    async restoreSessionCheckpoint(checkpoint) {
      targetSession.header = checkpoint.header
      targetSession.events = checkpoint.events
    },
    async discardSessionCheckpoint() {},
    async appendSession(id, events) {
      assert.equal(id, targetSessionId)
      const combined = [...targetSession.events]
      for (const event of events) {
        const op = event?.surfaceOp
        if (event?.type === 'tool/result' && op && typeof op === 'object' && op.op === 'replace') {
          assert.equal(op.startSeq, op.endSeq, 'tool/result surface replacement must rewrite exactly one current node')
          const original = combined.find(item => item.seq === op.startSeq)
          assert.equal(original?.type, 'tool/result', 'tool/result surface replacement must target a current tool/result')
          const withoutContent = data => ({ ...data, message: { ...data.message, content: null } })
          assert.deepEqual(
            withoutContent(original.data),
            withoutContent(event.data),
            'tool/result surface replacement may change only content',
          )
        }
        combined.push(event)
      }
      targetSession.events.push(...structuredClone(events))
    },
    async findWorkspacesByRoot(path) {
      return path === targetRoot ? [{
        id: 'workspace-target', title: 'Reuse workspace', defaultEnvironmentId: 'env-target', root: targetRoot,
        sessionIds: [targetSessionId],
      }] : []
    },
    async getWorkspaceRoots() { return [targetSessionId] },
    async attachSession() {},
  }
  const blob = serializeSessionExport(targetHeader, incomingEvents)
  const blobId = sha(blob)
  await writeFile(join(blobsDir, blobId), blob)
  const prepared = await prepareSessionRestore({
    manifest: {
      schemaVersion: 2,
      workspaces: [{
        workspaceId: 'workspace-source',
        title: 'Reuse workspace',
        targetRootPath: targetRoot,
        sessions: [{
          sourceSessionId,
          targetSessionId,
          blobId,
          size: blob.length,
          events: incomingEvents.length,
          root: true,
          sync: {
            version: 1,
            mode: 'create',
            sequenceStart: 0,
            sourceEvents: incomingEvents.length,
            markerPositions: [],
            sourceMarkerPositions: [],
          },
        }],
      }],
      sessionAttachments: [],
    },
    blobsDir,
    target,
  })
  assert.ok(prepared, 'a session transaction was prepared')
  const preparedReplacement = prepared.packages[0].appendSuffix[0]
  assert.equal(preparedReplacement.seq, 3)
  assert.equal(preparedReplacement.surfaceOp.startSeq, 1)
  assert.equal(preparedReplacement.data.meta.path, 'd:\\default-workspace\\src\\a.js')
  assert.deepEqual(preparedReplacement.data.message.content, [{ type: 'text', text: 'new tool output' }])

  const result = await prepared.apply()
  assert.equal(result.updatedSessions, 1)
  assert.equal(targetSession.events.length, 4)
  assert.equal(targetSession.events[3].data.meta.path, 'd:\\default-workspace\\src\\a.js')
  assert.deepEqual(targetSession.events[3].data.message.content, [{ type: 'text', text: 'new tool output' }])
  assert.deepEqual(targetSession.events[1].data.message.content, [{ type: 'text', text: 'old tool output' }])
})
