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
import { QuiesceController } from './lib/quiesce.js'
import {
  backfillSessionProjections,
  publishRestoredSession as publishRestoredSessionSummary,
} from './lib/session-publish.js'
import { randomBytes } from 'node:crypto'
import { cp, mkdir, readdir, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export const name = 'dsh-lan-migration'
// Wait for DSH's core services before capturing them in the quiesce
// controller or registering the agent tool. Cordis only returns a service
// from ctx.get()/ctx.tools after its provider fiber is ready; these
// dependencies also keep the registration alive across a service reload.
export const inject = ['tools', 'agents', 'sessions', 'sessionPersistence']

const SERVICE_KEY = 'lanMigration'
const REMOTE_METHOD_DESCRIPTOR = '@deepseek-ai/dsh-typert-protocol/remote-methods'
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

  async state() { return this._run(() => this.service.getUiState()) }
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
  async sendRequest(pairingId) { return this._run(() => this.service.sendRequest(pairingId)) }
  async startMigration(requestId) { return this._run(() => this.service.startMigration(requestId)) }
  async retryMigration(migrationId) { return this._run(() => this.service.retryMigration(migrationId)) }
  async cancelMigration(migrationId) { return this._run(() => this.service.cancelMigration(migrationId)) }
  async refresh() { return this._run(async () => { await this.service.refresh(); return this.service.getUiState() }) }
  async setStorageRoots(input) { return this._run(() => this.service.setStorageRoots(input)) }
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
      if (!workspaces) throw sessionBridgeError('workspace_service_unavailable', 'DSH 工作区服务不可用。')
      const workspace = typeof workspaces.get === 'function'
        ? workspaces.get(workspaceId)
        : workspaces.list().find(item => String(item.id) === String(workspaceId))
      return Array.isArray(workspace?.sessionIds) ? workspace.sessionIds.map(String) : []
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
      const live = ctx.get('sessions')?.get?.(id)
      if (live && typeof live.append === 'function') {
        const inputs = events.map(event => {
          const { type, data, surfaceOp, sourceEventSeqs } = event
          if (surfaceOp !== undefined) {
            return sourceEventSeqs !== undefined
              ? [type, data, { surfaceOp, sourceEventSeqs }]
              : [type, data, { surfaceOp }]
          }
          return [type, data]
        })
        if (inputs.length > 0) live.append(inputs)
        try { await ctx.get('sessions')?.flush?.(live) } catch {}
        return
      }
      const persistence = ctx.get('sessionPersistence')
      if (!persistence) throw sessionBridgeError('session_service_unavailable', 'DSH 会话持久化服务不可用。')
      const handle = await persistence.open(id, 'write')
      try {
        if (events.length > 0) await handle.append(events)
        await handle.flush()
        await handle.close()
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
      if (!workspaces) throw sessionBridgeError('workspace_service_unavailable', 'DSH 工作区服务不可用。')
      const found = await workspaces.findByMainDirectory(root)
      return found.map(workspace => ({
        id: String(workspace.id),
        title: String(workspace.title),
        defaultEnvironmentId: String(workspace.defaultEnvironmentId),
      }))
    },
    async createWorkspace(root, title) {
      const workspaces = ctx.get('workspaceRegistry')
      if (!workspaces) throw sessionBridgeError('workspace_service_unavailable', 'DSH 工作区服务不可用。')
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
  const service = new MigrationService({ registry, quiesce, sessionBridge })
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
