/**
 * Host half of the DSH LAN migration bundle.
 *
 * The browser-callable Host service is registered with Cordis `ctx.provide` and
 * carries the versioned Typert source-mode Remote markers read by DSH 0.4 Gateway
 * (the same plain-JavaScript protocol used by third-party bundles that cannot
 * rely on generated descriptors). Keeping this metadata local means the linked
 * workspace bundle has no runtime package imports beyond Node built-ins.
 *
 * The model-facing tool is a distinct read-only projection; it has no
 * approve/reject/pair/listen actions.
 */
import { MigrationService } from './lib/service.js'
import { readHardwareSerial } from './lib/identity.js'
import { QuiesceController } from './lib/quiesce.js'
import {
  backfillSessionProjections,
  publishRestoredSession as publishRestoredSessionSummary,
} from './lib/session-publish.js'
import { refreshLiveAgentTurnCounter } from './lib/sessions.js'
import { appendEventsToLiveSession, isIgnorablePluginRecord } from './lib/session-append.js'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { cp, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const name = 'dsh-lan-migration'
// Wait for DSH's core services before capturing them in the quiesce
// controller or registering the agent tool. Cordis only returns a service
// from ctx.get()/ctx.tools after its provider fiber is ready; these
// dependencies also keep the registration alive across a service reload.
export const inject = ['tools', 'agents', 'sessions', 'sessionPersistence']

const SERVICE_KEY = 'lanMigration'
const REMOTE_METHOD_DESCRIPTOR = '@deepseek-ai/dsh-typert-protocol/remote-methods'
// DSH routes live Session.append() events through an asynchronous JSONL
// buffer (drained explicitly by session/flush and by a short timer). After a
// successful flush a following persistence read normally sees the events
// immediately; these bounded waits only cover a transient lag so the recorded
// baseline always matches what the next readSession() actually returns.
const PERSISTED_APPEND_READBACK_DELAYS_MS = [0, 40, 120, 300, 700]
const PROCESS_INSTANCE = `${process.pid}:${Math.round(performance.timeOrigin)}`
// Live sessions whose append may have partially committed before failing. A
// marker on disk keeps the guard across plugin reloads in the same DSH process;
// a real DSH restart gets a new PROCESS_INSTANCE and ignores the stale marker.
const unsafeLiveSessions = new Set()

function unsafeSessionMarker(home, id) {
  if (!home) return null
  const safeId = String(id).replace(/[^a-zA-Z0-9._-]/g, '_')
  return join(home, 'lan-migration', 'append-unsafe', `${safeId}.json`)
}

async function markUnsafeLiveSession(home, id) {
  unsafeLiveSessions.add(id)
  const marker = unsafeSessionMarker(home, id)
  if (!marker) return
  try {
    await mkdir(dirname(marker), { recursive: true })
    await writeFile(marker, JSON.stringify({ id, instance: PROCESS_INSTANCE, at: new Date().toISOString() }), 'utf8')
  } catch {}
}

async function isUnsafeLiveSession(home, id) {
  if (unsafeLiveSessions.has(id)) return true
  const marker = unsafeSessionMarker(home, id)
  if (!marker || !existsSync(marker)) return false
  try {
    const parsed = JSON.parse(readFileSync(marker, 'utf8'))
    if (parsed?.id === id && parsed?.instance === PROCESS_INSTANCE) {
      unsafeLiveSessions.add(id)
      return true
    }
    await rm(marker, { force: true })
  } catch {}
  return false
}

/**
 * Read the just-appended event envelopes back from the persistence backend.
 * @param persistence - DSH sessionPersistence service, if available.
 * @param id - the appended session id.
 * @param appended - actual events returned by the live Session.append().
 * @returns the persisted slice of those events, or null when unconfirmed.
 */
async function readPersistedAppendedEvents(persistence, id, appended) {
  if (!persistence || typeof persistence.open !== 'function' || !Array.isArray(appended) || appended.length === 0) return null
  const firstSeq = appended[0]?.seq
  const lastSeq = appended[appended.length - 1]?.seq
  if (!Number.isSafeInteger(firstSeq) || !Number.isSafeInteger(lastSeq) || lastSeq < firstSeq) return null
  for (const delay of PERSISTED_APPEND_READBACK_DELAYS_MS) {
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay))
    let handle
    try {
      handle = await persistence.open(id, 'read')
      const read = await handle.read()
      const events = read?.events
      if (Array.isArray(events) && events.length > lastSeq) {
        const slice = events.slice(firstSeq, lastSeq + 1)
        if (slice.length === appended.length && slice.every((event, index) =>
          event?.seq === appended[index]?.seq && event?.type === appended[index]?.type)) {
          return slice
        }
      }
    } catch {
      // Read-back is a durability confirmation, not a second write path. A
      // failed probe falls back to the actual live events after the last try.
    } finally {
      if (handle) { try { await handle.close() } catch {} }
    }
  }
  return null
}

// DSH's Session.append() cannot express the persisted `ignorable` marker of
// plugin records; appendPluginRecord (dsh-session-store) is the only public way
// to commit them. The bundle has no package dependencies, so resolve the
// already-installed DSH module from the running host's resources path. Node
// returns the host's cached module instance for the same file URL, keeping the
// Session class brand check valid.
let cachedAppendPluginRecord
async function loadAppendPluginRecord() {
  if (cachedAppendPluginRecord !== undefined) return cachedAppendPluginRecord
  cachedAppendPluginRecord = null
  const relative = join('app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-session-store', 'lib', 'index.js')
  const candidates = []
  if (typeof process.resourcesPath === 'string' && process.resourcesPath) {
    candidates.push(join(process.resourcesPath, relative))
  }
  candidates.push(join(dirname(process.execPath), 'resources', relative))
  for (const candidate of candidates) {
    try {
      if (!existsSync(candidate)) continue
      const module = await import(pathToFileURL(candidate).href)
      if (typeof module.appendPluginRecord === 'function') {
        cachedAppendPluginRecord = module.appendPluginRecord
        break
      }
    } catch {
      // Try the next known install layout.
    }
  }
  return cachedAppendPluginRecord
}

const REMOTE_METHODS = [
  'state',
  'scan',
  'startListening',
  'stopListening',
  'rotatePairingCode',
  'scanLan',
  'pairWithTarget',
  'approvePairing',
  'rejectPairing',
  'approveRequest',
  'rejectRequest',
  'stopPlan',
  'sendRequest',
  'startMigration',
  'retryMigration',
  'cancelMigration',
  'refresh',
  'setStorageRoots',
  'openDirectory',
  'startContinuousSync',
  'setSyncPaused',
  'removeSync',
  'syncTickNow',
  'requestCutover',
  'setCutoverDecision',
  'cancelCutover',
]

function errorCode(error) {
  if (error && typeof error.code === 'string') return error.code
  return 'operation_failed'
}

function sessionBridgeError(code, message) {
  const error = new Error(message)
  error.name = 'MigrationError'
  error.code = code
  return error
}

/**
 * Browser-callable surface. It is reachable only through DSH's authenticated
 * Client transport; no method here is exposed as an agent tool.
 */
export class LanMigrationRemote {
  constructor(service) {
    this.service = service
    this.typertRemote = Object.freeze({
      service: this,
      serviceKey: SERVICE_KEY,
      namespace: SERVICE_KEY,
    })
  }

  async _run(operation) {
    try {
      return { ok: true, value: await operation() }
    } catch (error) {
      const known = error?.name === 'MigrationError' || error?.name === 'HttpError'
      return {
        ok: false,
        error: {
          code: errorCode(error),
          message: known && typeof error?.message === 'string' && error.message
            ? error.message
            : '操作未完成，请查看 DSH 日志或重试。',
        },
      }
    }
  }

  async state(options) { return this._run(() => this.service.getUiState(options || {})) }
  async scan() { return this._run(async () => { await this.service.scanInventory(); return this.service.getUiState() }) }
  async startListening(input) { return this._run(() => this.service.startListening(input)) }
  async stopListening() { return this._run(() => this.service.stopListening()) }
  async rotatePairingCode() { return this._run(() => this.service.rotatePairingCode()) }
  async scanLan() { return this._run(() => this.service.scanLan()) }
  async pairWithTarget(input) { return this._run(() => this.service.pairWithTarget(input)) }
  async approvePairing(pairingId) { return this._run(() => this.service.approvePairing(pairingId)) }
  async rejectPairing(pairingId) { return this._run(() => this.service.rejectPairing(pairingId)) }
  async approveRequest(requestId, selection, pathMappings) { return this._run(() => this.service.approveIncoming(requestId, selection, pathMappings)) }
  async rejectRequest(requestId) { return this._run(() => this.service.rejectIncoming(requestId)) }
  async stopPlan() { return this._run(() => this.service.stopPlan()) }
  async sendRequest(pairingId, options) { return this._run(() => this.service.sendRequest(pairingId, options || {})) }
  async startMigration(requestId) { return this._run(() => this.service.startMigration(requestId)) }
  async retryMigration(migrationId) { return this._run(() => this.service.retryMigration(migrationId)) }
  async cancelMigration(migrationId) { return this._run(() => this.service.cancelMigration(migrationId)) }
  async refresh() { return this._run(async () => { await this.service.refresh(); return this.service.getUiState() }) }
  async setStorageRoots(input) { return this._run(() => this.service.setStorageRoots(input)) }
  async openDirectory(kind) { return this._run(() => this.service.openDirectory(kind)) }
  async startContinuousSync(requestId) { return this._run(() => this.service.startContinuousSync(requestId)) }
  async setSyncPaused(syncId, paused) { return this._run(() => this.service.setSyncPaused(syncId, paused)) }
  async removeSync(syncId) { return this._run(() => this.service.removeSync(syncId)) }
  async syncTickNow() { return this._run(() => this.service.syncTickNow()) }
  async requestCutover(syncId) { return this._run(() => this.service.requestCutover(syncId)) }
  async setCutoverDecision(syncId, approve) { return this._run(() => this.service.setCutoverDecision(syncId, approve)) }
  async cancelCutover(syncId) { return this._run(() => this.service.cancelCutover(syncId)) }
}

// Typert source-mode descriptor v1. Direct invocation carries no lookup/resource
// readers, so each marker is just { method, invocation: { kind: 'direct' } }.
Object.defineProperty(LanMigrationRemote.prototype, REMOTE_METHOD_DESCRIPTOR, {
  configurable: true,
  value: Object.freeze({
    version: 1,
    methods: Object.freeze(REMOTE_METHODS.map(method => Object.freeze({
      method,
      invocation: Object.freeze({ kind: 'direct' }),
    }))),
  }),
})

export function apply(ctx) {
  // Resolve the registry lazily so a reload/composition can replace the service.
  const registry = {
    list() { return ctx.get('workspaceRegistry')?.list() ?? [] },
    get environments() { return ctx.get('workspaceRegistry')?.environments },
  }
  const quiesce = new QuiesceController({
    tools: ctx.tools,
    agents: ctx.agents,
    sessions: ctx.sessions,
    sessionPersistence: ctx.sessionPersistence,
  })
  const sessionBridge = {
    get home() {
      const root = ctx.get('attachments')?.root
      return typeof root === 'string' && root ? dirname(dirname(root)) : null
    },
    async listSnapshots() {
      const persistence = ctx.get('sessionPersistence')
      if (!persistence) throw sessionBridgeError('session_service_unavailable', 'DSH 会话持久化服务不可用。')
      return persistence.list()
    },
    async getWorkspaceRoots(workspaceId) {
      const workspaces = ctx.get('workspaceRegistry')
      if (!workspaces) throw sessionBridgeError('workspace_service_unavailable', 'DSH 工作区服务不可用；请重启 DSH 或检查工作区注册表状态。')
      const workspace = typeof workspaces.get === 'function'
        ? workspaces.get(workspaceId)
        : workspaces.list().find(item => String(item.id) === String(workspaceId))
      return Array.isArray(workspace?.sessionIds) ? workspace.sessionIds.map(String) : []
    },
    async getArchivedSessionIds() {
      const workspaces = ctx.get('workspaceRegistry')
      if (!workspaces) throw sessionBridgeError('workspace_service_unavailable', 'DSH 工作区服务不可用；请重启 DSH 或检查工作区注册表状态。')
      return Array.isArray(workspaces.archivedSessionIds) ? workspaces.archivedSessionIds.map(String) : []
    },
    async setSessionArchived(id, archived) {
      const workspaces = ctx.get('workspaceRegistry')
      if (!workspaces) throw sessionBridgeError('workspace_service_unavailable', 'DSH 工作区服务不可用；请重启 DSH 或检查工作区注册表状态。')
      try {
        if (archived) await workspaces.archiveSession(id, { stopActivity: true })
        else await workspaces.unarchiveSession(id)
      } catch (error) {
        throw sessionBridgeError('session_archive_update_failed',
          `目标端无法${archived ? '归档' : '取消归档'}会话 ${id}：${error?.message ?? String(error)}`)
      }
    },
    async readSession(id) {
      const persistence = ctx.get('sessionPersistence')
      if (!persistence) throw sessionBridgeError('session_service_unavailable', 'DSH 会话持久化服务不可用。')
      const handle = await persistence.open(id, 'read')
      try {
        const read = await handle.read()
        return { header: handle.header, events: read.events }
      } finally {
        await handle.close()
      }
    },
    async resolveAttachment(kind, ref) {
      const attachments = ctx.get('attachments')
      if (!attachments) throw sessionBridgeError('session_attachment_store_unavailable', 'DSH 附件存储服务不可用。')
      const path = kind === 'image' ? attachments.imageHostPath(ref) : attachments.fileHostPath(ref)
      return typeof path === 'string' && path ? path : null
    },
    async sessionExists(id) {
      const persistence = ctx.get('sessionPersistence')
      if (!persistence) throw sessionBridgeError('session_service_unavailable', 'DSH 会话持久化服务不可用。')
      return Boolean(await persistence.stat(id))
    },
    async createSession(header, events) {
      const persistence = ctx.get('sessionPersistence')
      if (!persistence) throw sessionBridgeError('session_service_unavailable', 'DSH 会话持久化服务不可用。')
      const handle = await persistence.create(header)
      const inheritedEventCount = Number.isInteger(handle.inheritedEventCount) ? handle.inheritedEventCount : 0
      try {
        if (events.length > 0) await handle.append(events)
        await handle.flush()
        await handle.close()
        return { inheritedEventCount }
      } catch (error) {
        try { await handle.close() } catch {}
        try {
          const reservation = await persistence.reserveDeletion(header.id)
          try { await reservation.delete() } finally { try { await reservation.release() } catch {} }
        } catch {}
        throw error
      }
    },
    async publishRestoredSession({ header, events, inheritedEventCount = 0 }) {
      return publishRestoredSessionSummary(ctx, { header, events, inheritedEventCount, logger: ctx.logger })
    },
    async deleteSession(id) {
      const persistence = ctx.get('sessionPersistence')
      if (!persistence) throw sessionBridgeError('session_service_unavailable', 'DSH 会话持久化服务不可用。')
      const reservation = await persistence.reserveDeletion(id)
      try { await reservation.delete() } finally { try { await reservation.release() } catch {} }
    },
    async appendSession(id, events) {
      if (await isUnsafeLiveSession(this.home, id)) {
        throw sessionBridgeError('sync_target_live_rollback_requires_restart',
          `目标端会话 ${id} 上次直播追加失败后，内存状态与磁盘可能不一致；请重启目标端 DSH 后再继续同步。`)
      }
      const live = ctx.get('sessions')?.get?.(id)
      if (live && typeof live.append === 'function') {
        // A live Session.append() creates its own events (and assigns fresh
        // `time` values); return those actual events so the sync baseline
        // records hashes of what was really persisted instead of the prepared
        // source suffix.
        // Ignorable plugin records are routed through appendPluginRecord so
        // the persisted event keeps `ignorable: true`; live.append alone drops
        // that marker and a target DSH without the source's plugin would then
        // refuse the whole session on its next cold read.
        const appendPluginRecord = events.some(isIgnorablePluginRecord)
          ? await loadAppendPluginRecord()
          : null
        let appended = []
        try {
          appended = events.length > 0
            ? appendEventsToLiveSession(live, events, appendPluginRecord)
            : []
          // The live Session's turn-boundary projection advances, but an
          // already-created Agent keeps its captured lastTurn. Without this the
          // next locally started turn reuses a completed turn number and the
          // stored log becomes unreadable to DSH.
          refreshLiveAgentTurnCounter(ctx.get('agents'), id)
          try { await ctx.get('sessions')?.flush?.(live) } catch {}
        } catch (error) {
          if (appended.length > 0 || error?.livePartialCommit === true) {
            await markUnsafeLiveSession(this.home, id)
          }
          throw error
        }
        // DSH's live Session.append() regenerates event envelopes and routes
        // them through its persistence writer. Prefer the persisted envelopes
        // for the sync baseline so the next target readSession() hashes the
        // exact same events; fall back to the live events if read-back cannot
        // confirm them within the bounded wait.
        const persisted = await readPersistedAppendedEvents(ctx.get('sessionPersistence'), id, appended)
        return persisted ?? appended
      }
      const persistence = ctx.get('sessionPersistence')
      if (!persistence) throw sessionBridgeError('session_service_unavailable', 'DSH 会话持久化服务不可用。')
      const handle = await persistence.open(id, 'write')
      try {
        if (events.length > 0) await handle.append(events)
        await handle.flush()
        refreshLiveAgentTurnCounter(ctx.get('agents'), id)
        await handle.close()
        return events
      } catch (error) {
        try { await handle.close() } catch {}
        throw error
      }
    },
    async canAppendSession(id) {
      const live = ctx.get('sessions')?.get?.(id)
      if (live && typeof live.append === 'function') return true
      const persistence = ctx.get('sessionPersistence')
      if (!persistence) return false
      let handle
      try {
        handle = await persistence.open(id, 'write')
        return true
      } catch {
        return false
      } finally {
        if (handle) { try { await handle.close() } catch {} }
      }
    },
    async isSessionLive(id) {
      return Boolean(ctx.get('sessions')?.get?.(id))
    },
    async markSessionAppendUnsafe(id) {
      await markUnsafeLiveSession(this.home, id)
      return true
    },
    // Drain a live session's routed persistence buffer before another reader
    // (for example the sync baseline check) reads the stored artifact.
    async flushSession(id) {
      const sessions = ctx.get('sessions')
      const live = sessions?.get?.(id)
      if (!live || typeof sessions?.flush !== 'function') return false
      try {
        await sessions.flush(live)
        return true
      } catch {
        return false
      }
    },
    async refreshAgentTurnCounter(id) {
      return refreshLiveAgentTurnCounter(ctx.get('agents'), id)
    },
    async checkpointSession(id) {
      const home = this.home
      if (!home) throw sessionBridgeError('session_checkpoint_unavailable', 'DSH 宿主目录不可用，无法为会话追加创建回滚检查点。')
      const sessionsRoot = join(home, 'sessions')
      let directory = null
      for (const entry of await readdir(sessionsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const candidate = join(sessionsRoot, entry.name, id)
        try {
          const info = await stat(candidate)
          if (info.isDirectory()) { directory = candidate; break }
        } catch {}
      }
      if (!directory) throw sessionBridgeError('session_checkpoint_unavailable', `找不到原始会话目录，无法安全追加 ${id}。`)
      const backup = join(home, 'lan-migration', 'session-checkpoints', `${id}-${randomBytes(6).toString('hex')}`)
      await mkdir(dirname(backup), { recursive: true })
      await cp(directory, backup, { recursive: true, preserveTimestamps: true })
      return { id, directory, backup }
    },
    async restoreSessionCheckpoint(checkpoint) {
      await rm(checkpoint.directory, { recursive: true, force: true })
      await cp(checkpoint.backup, checkpoint.directory, { recursive: true, preserveTimestamps: true })
    },
    async discardSessionCheckpoint(checkpoint) {
      await rm(checkpoint.backup, { recursive: true, force: true })
    },
    async findWorkspacesByRoot(root) {
      const workspaces = ctx.get('workspaceRegistry')
      if (!workspaces) throw sessionBridgeError('workspace_service_unavailable', 'DSH 工作区服务不可用；请重启 DSH 或检查工作区注册表状态。')
      const found = await workspaces.findByMainDirectory(root)
      return found.map(workspace => ({
        id: String(workspace.id),
        title: String(workspace.title),
        defaultEnvironmentId: String(workspace.defaultEnvironmentId),
      }))
    },
    async createWorkspace(root, title) {
      const workspaces = ctx.get('workspaceRegistry')
      if (!workspaces) throw sessionBridgeError('workspace_service_unavailable', 'DSH 工作区服务不可用；请重启 DSH 或检查工作区注册表状态。')
      const workspace = await workspaces.create(root, title)
      return {
        id: String(workspace.id),
        title: String(workspace.title),
        defaultEnvironmentId: String(workspace.defaultEnvironmentId),
      }
    },
    async attachSession(workspaceId, sessionId) {
      const workspace = ctx.get('workspaceRegistry')?.get(workspaceId)
      if (!workspace) throw sessionBridgeError('workspace_service_unavailable', '目标工作区不存在，无法挂入导入会话。')
      await workspace.attachSession(sessionId)
    },
    async detachSession(workspaceId, sessionId) {
      const workspace = ctx.get('workspaceRegistry')?.get(workspaceId)
      if (!workspace) return
      await workspace.detachSession(sessionId)
    },
    async deleteWorkspace(id) {
      const workspaces = ctx.get('workspaceRegistry')
      if (workspaces) await workspaces.delete(id)
    },
  }
  let pluginVersion = ''
  try {
    pluginVersion = String(JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version ?? '')
  } catch {}
  const service = new MigrationService({
    registry,
    quiesce,
    sessionBridge,
    pluginVersion,
    hardwareSerial: () => readHardwareSerial(),
  })
  service.startBackground()
  // Sessions written directly through sessionPersistence never pass through the
  // live Session Store, so DSH's cold list has no projection rows for them and
  // connected clients receive no session-added event. Warm them in the
  // background (existing cache rows are left untouched).
  // Projection-cache providers may become ready after the core services
  // above. Run the bounded backfill only once its optional dependencies exist.
  ctx.inject(['sessionData', 'sessionProjectionCache', 'sessionPersistence', 'sessions'], scope => {
    void backfillSessionProjections(scope, { logger: ctx.logger }).catch(error => {
      ctx.logger?.warn?.('[dsh-lan-migration] session projection backfill failed:', error?.message ?? String(error))
    })
  })
  ctx.effect(() => () => {
    service.close().catch(() => {})
  }, 'dsh-lan-migration: LAN lifecycle')

  // ctx.provide is owned by this plugin's fiber and is removed on unload. The
  // instance carries both the visible Cordis service and its Typert binding.
  ctx.provide(SERVICE_KEY, new LanMigrationRemote(service))

  // Read-only model tool. Approval, rejection, pairing and listening are NOT
  // callable here or from any other agent-facing entry point.
  ctx.effect(() => ctx.tools.register({
    name: 'lan_migration',
    description: [
      '只读查看 DSH 局域网迁移插件的状态，不能批准、启动、取消或操作任何迁移权限。',
      'action=status 返回设备、监听、待处理请求计数；dry_run 只读盘点已注册工作区与历史会话元数据（不读取或输出会话正文）；',
      'requests 返回待确认/已确认的迁移计划、用户决策与传输状态；pairings 返回设备配对状态。',
      '批准/拒绝配对或计划、开始监听、开始/重试/取消迁移只能由用户在 Plugins → 局域网迁移 面板完成；不要尝试代为批准或启动 Phase 1 正向迁移。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'dry_run', 'requests', 'pairings'],
          description: '只读查询类型；省略时按 status 处理。',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    timeoutMs: 300000,
    // Reads this Host's own migration state, independent of any execution
    // host selected by the Session.
    host: 'independent',
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const action = args && typeof args.action === 'string' ? args.action : 'status'
      if (exec?.signal?.aborted) throw new Error('aborted')
      const result = await service.readOnlyForAgent(action)
      return JSON.stringify(result, null, 2)
    },
  }), 'dsh-lan-migration: read-only agent tool')
}
