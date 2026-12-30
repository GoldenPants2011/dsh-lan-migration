/**
 * Plugin-level quiesce for Phase 1 snapshots.
 *
 * This is deliberately not a system-wide freeze. It installs a monotonic tool
 * guard, waits for live DSH agents to become idle (without cancelling them),
 * and flushes session durability. External programs can still mutate files;
 * the snapshot builder detects concurrent file changes and aborts on mismatch.
 */
export const QUIESCE_ALLOWED_TOOLS = Object.freeze(['lan_migration'])

function quiesceError(code, message) {
  const error = new Error(message)
  error.name = 'MigrationError'
  error.code = code
  return error
}

export class QuiesceController {
  constructor({
    tools = null,
    agents = null,
    sessions = null,
    sessionPersistence = null,
    allowedTools = QUIESCE_ALLOWED_TOOLS,
    now = () => Date.now(),
    logger = console,
  } = {}) {
    this.tools = tools
    this.agents = agents
    this.sessions = sessions
    this.sessionPersistence = sessionPersistence
    this.allowed = new Set(allowedTools)
    this.now = now
    this.logger = logger
    this._active = false
    this._stage = 'idle'
    this._since = null
    this._reason = null
    this._waitingAgentIds = []
    this._releaseGuard = null
    this._lastError = null
  }

  getState() {
    return {
      active: this._active,
      stage: this._stage,
      since: this._since === null ? null : new Date(this._since).toISOString(),
      reason: this._reason,
      waitingAgentIds: [...this._waitingAgentIds],
      allowedTools: [...this.allowed],
      lastError: this._lastError,
      scope: 'plugin-level-quiesce',
      note: '仅拦截经 DSH 执行的工具调用；外部程序仍可写文件，快照会检测并拒绝并发变化的文件。',
    }
  }

  /** Agent IDs with work in progress; idle loaded sessions are safe to read. */
  getRunningAgentIds() {
    const liveAgents = this.agents && typeof this.agents.list === 'function' ? this.agents.list() : []
    const ids = []
    for (const agent of liveAgents ?? []) {
      if (!agent || agent.status === 'idle') continue
      const id = agent.id ?? agent.session?.id
      if (id !== undefined && id !== null) ids.push(String(id))
    }
    return ids
  }

  _guard(exec) {
    if (exec && typeof exec.name === 'string' && this.allowed.has(exec.name)) return undefined
    return {
      reason: `局域网迁移正在准备一致快照，临时拦截工具「${exec?.name ?? 'unknown'}」。迁移工具 lan_migration 仍可只读查看状态。`,
      info: { name: 'LanMigrationQuiesce', code: 'QUIESCE_ACTIVE' },
    }
  }

  async acquire({ reason = 'snapshot', timeoutMs = 15_000, signal } = {}) {
    if (this._active) throw quiesceError('quiesce_busy', '已有迁移冻结正在进行。')
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw quiesceError('invalid_timeout', '冻结等待超时必须大于 0。')
    this._active = true
    this._stage = 'freezing'
    this._since = this.now()
    this._reason = reason
    this._lastError = null
    this._waitingAgentIds = []
    try {
      if (this.tools && typeof this.tools.guard === 'function') {
        this._releaseGuard = this.tools.guard(exec => this._guard(exec))
      }
      const liveAgents = this.agents && typeof this.agents.list === 'function' ? this.agents.list() : []
      const waits = []
      for (const agent of liveAgents ?? []) {
        if (!agent) continue
        const id = String(agent.id ?? 'unknown')
        if (agent.status === 'idle') continue
        if (typeof agent.whenIdle !== 'function') {
          if (agent.status === 'running') throw quiesceError('quiesce_unsupported', `活动会话 ${id} 无 whenIdle()，无法安全等待空闲。`)
          continue
        }
        this._waitingAgentIds.push(id)
        const wait = Promise.resolve().then(() => agent.whenIdle())
        // A timed-out wait may settle later; observe it so it cannot become an unhandled rejection.
        wait.catch(() => {})
        waits.push(wait)
      }
      await this._withTimeout(Promise.all(waits), timeoutMs, signal, '等待活动会话空闲超时；未强制取消任何会话。')
      this._waitingAgentIds = []
      this._stage = 'flushing'

      const liveSessions = this.sessions && typeof this.sessions.list === 'function' ? this.sessions.list() : []
      for (const session of liveSessions ?? []) {
        if (signal?.aborted) throw quiesceError('quiesce_cancelled', '冻结已取消。')
        if (this.sessions && typeof this.sessions.flush === 'function' && session) {
          await this._withTimeout(Promise.resolve().then(() => this.sessions.flush(session)), timeoutMs, signal, '会话 flush 超时。')
        }
      }
      if (this.sessionPersistence && typeof this.sessionPersistence.flush === 'function') {
        await this._withTimeout(Promise.resolve().then(() => this.sessionPersistence.flush()), timeoutMs, signal, '会话持久化 flush 超时。')
      }
      if (this.sessionPersistence && typeof this.sessionPersistence.drainFlushed === 'function') {
        await this._withTimeout(Promise.resolve().then(() => this.sessionPersistence.drainFlushed()), timeoutMs, signal, '等待已 flush 会话落盘超时。')
      }
      this._stage = 'frozen'
      const self = this
      let released = false
      return {
        reason,
        getState: () => self.getState(),
        async release() {
          if (released) return
          released = true
          await self.release()
        },
      }
    } catch (error) {
      this._lastError = error?.code ?? error?.message ?? 'quiesce_failed'
      await this.release()
      if (error && typeof error === 'object') {
        error.quiesce = this.getState()
      }
      throw error
    }
  }

  _withTimeout(promise, timeoutMs, signal, timeoutMessage) {
    return new Promise((resolve, reject) => {
      let settled = false
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (signal) signal.removeEventListener('abort', onAbort)
        fn(value)
      }
      const timer = setTimeout(() => finish(reject, quiesceError('quiesce_timeout', timeoutMessage)), timeoutMs)
      const onAbort = () => finish(reject, quiesceError('quiesce_cancelled', '冻结已取消。'))
      if (signal) {
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      }
      Promise.resolve(promise).then(value => finish(resolve, value), error => finish(reject, error))
    })
  }

  async release() {
    const dispose = this._releaseGuard
    this._releaseGuard = null
    if (typeof dispose === 'function') {
      try { await dispose() } catch (error) { this.logger?.warn?.('[dsh-lan-migration] quiesce guard release failed:', error?.code ?? error?.message ?? 'unknown') }
    }
    this._active = false
    this._stage = 'idle'
    this._since = null
    this._reason = null
    this._waitingAgentIds = []
  }
}
