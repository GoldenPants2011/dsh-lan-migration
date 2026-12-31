/**
 * M1 one-way continuous warm standby.
 *
 * A single source workspace is mirrored into an approved target workspace.
 * Files are only captured under a normal quiesce barrier; changed inactive
 * sessions may be appended in a session-only hot batch while other agents run.
 * The target never becomes an owner automatically and never runs the source
 * loop. Persistent cursors live under <dataDir>/sync.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, watch as watchFs, writeFileSync } from 'node:fs'
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import {
  BINARY_SEAL_OVERHEAD,
  PROTOCOL_VERSION,
  deriveDirectionKeys,
  hashJson,
  isHexDigest,
  openBytes,
  openJson,
  sanitizeDevice,
  sealBytes,
  sealJson,
  sha256Hex,
} from './protocol.js'
import { readJsonBody, readRawBody, writeJson } from './transport.js'
import { isTargetLocalSessionEvent, resolveSessionClosure } from './sessions.js'
import { discoverGitRepositories, fingerprintGitRepository, probeGitRepository, probeSyncSourceChanges } from './snapshot.js'

const SYNC_VERSION = 1
const SYNC_POLL_MS = 1200
const SYNC_HEARTBEAT_MS = 5_000
// A panel click can land while the background loop is in the middle of its
// regular (sub-second) tick. Wait briefly for that tick to finish instead of
// making the user click again; a genuinely long batch still fails with
// sync_busy after this bound.
const SYNC_CUTOVER_IDLE_WAIT_MS = 6_000
const SYNC_HEARTBEAT_TIMEOUT_MS = 4_000
// Require several missed heartbeats before declaring the peer offline. One
// slow/timeout reply, a GIL pause or a short network blip must not flap the UI.
const SYNC_PEER_STALE_MS = 30_000
// A barrier snapshot re-reads every allowed file and re-bundles every Git
// repository. Keep this as a slow safety net for missed watcher events; a
// 30-second cadence made an idle standby perform a full scan continuously.
const SYNC_RECONCILE_MS = 5 * 60_000
const SYNC_WATCH_FALLBACK_MS = 30_000
const SYNC_RETRY_MAX_MS = 30_000
const SYNC_CHUNK_RATE_RETRIES = 6
const SYNC_CHUNK_RATE_FALLBACK_MS = 60_000
// A chunk connection reset is common when the target DSH is restarting or the
// LAN link blips briefly. Retry the same chunk in-place with backoff instead
// of surfacing an upload error while the batch is still resumable.
const SYNC_CHUNK_NETWORK_RETRIES = 5
const SYNC_CHUNK_NETWORK_BASE_MS = 1_000
const SYNC_CHUNK_NETWORK_MAX_MS = 8_000
// While the target applies a batch, follow its status so the source panel can
// show the same session/file progress instead of a silent "applying" phase.
const SYNC_APPLY_PROGRESS_FIRST_MS = 150
const SYNC_APPLY_PROGRESS_POLL_MS = 700
const MAX_SYNC_CHUNK_BYTES = 1024 * 1024
const MAX_SYNC_MANIFEST_SEALED_BYTES = 96 * 1024 * 1024
const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{8,80}$/
const CHANNEL_PATTERN = /^[a-f0-9]{32}$/
const BATCH_PATTERN = /^[A-Za-z0-9_-]{8,80}$/
const BLOB_PATTERN = /^[a-f0-9]{64}$/
const iso = ms => new Date(ms).toISOString()

// Windows target roots are case-insensitive and users may re-enter the same
// directory with a different drive-letter case or slash direction. Normalize
// only for lineage matching; the original targetRoot stays in the record and
// in the approval plan.
function lineageRootKey(value) {
  return String(value ?? '').trim().replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
}

const CUTOVER_ACTIVE_STATES = new Set(['pending', 'approved', 'draining', 'finalizing', 'committing'])
const CUTOVER_FAILURE_STATES = new Set(['rejected', 'failed'])

function fail(code, message, status = 400) {
  const error = new Error(message)
  error.name = 'MigrationError'
  error.code = code
  error.status = status
  return error
}

/**
 * Validate the workspaces selected for a continuous-sync proposal.
 * Several differently titled workspaces may be approved together. Workspaces
 * sharing a title are distinct roots but only one may be selected, because the
 * target UI and state need an unambiguous answer for each titled entry.
 */
export function syncSelectedWorkspaces(plan, selection) {
  const chosen = []
  const titles = new Map()
  for (const [workspaceId, choice] of Object.entries(selection ?? {})) {
    if (choice?.included !== true) continue
    const workspace = (plan.workspaces ?? []).find(item => item.workspaceId === workspaceId)
    if (!workspace) throw fail('invalid_selection', '持续同步选择包含未知工作区。', 400)
    if (choice.sessions !== true || !(Array.isArray(workspace.history?.rootSessionIds) && workspace.history.rootSessionIds.length > 0)) {
      throw fail('sync_sessions_required', `持续同步需要工作区「${workspace.title}」包含至少一个历史会话并勾选“同时迁移历史会话”。`, 400)
    }
    const title = String(workspace.title ?? '')
    if (titles.has(title)) {
      throw fail('sync_duplicate_workspace_title', `持续同步中同名工作区「${title}」只能选择一个；请按源目录区分。`, 400)
    }
    titles.set(title, workspaceId)
    chosen.push({ workspaceId, workspace, selection: choice })
  }
  if (chosen.length === 0) throw fail('sync_workspace_required', '持续同步至少需要选择一个工作区。', 400)
  return chosen
}

function aadFor(purpose, syncId, channelId, ...parts) {
  const tail = parts.length ? `|${parts.join('|')}` : ''
  return `dsh-lan-migration/v1/${purpose}|${syncId}|${channelId}${tail}`
}

function enrollAad(purpose, pairingId, requestId, syncId, channelId) {
  return `dsh-lan-migration/v1/${purpose}|${pairingId}|${requestId}|${syncId}|${channelId}`
}

export class ContinuousSyncManager {
  constructor(service) {
    this.service = service
    this.dir = join(service.dataDir, 'sync')
    this.outgoingFile = join(this.dir, 'outgoing.json')
    this.incomingFile = join(this.dir, 'incoming.json')
    this.keysFile = join(this.dir, 'keys.json')
    this.enrollmentFile = join(this.dir, 'enrollment.json')
    // Persistent per-source session lineage; intentionally NOT removed when a
    // relationship is removed, so rebuilding the same pair/target root can
    // reuse the previously mapped target sessions instead of duplicating them.
    this.lineageFile = join(this.dir, 'session-lineage.json')
    this.outgoing = null
    this.incoming = null
    this.pendingEnrollment = null
    this._lineage = { version: 1, sessions: [] }
    this._keys = null
    this._closed = false
    this._started = false
    this._busy = false
    this._cutoverRequestInFlight = false
    this._heartbeatInFlight = false
    this._timer = null
    this._watcher = null
    this._watchers = []
    this._trigger = null
    this._pruning = null
    this._pruningSnapshots = null
    this._gitBootstrapPromise = null
    this._lastGitBootstrapAttemptAt = 0
    this._gitFileBootstrapPromise = null
    this._lastGitFileBootstrapAttemptAt = 0
    this._lastCapabilityAttemptAt = 0
    this._fileDirty = true
    // Unique per process so a pending barrier batch from a previous run never
    // matches this run's generation and always triggers a fresh reconcile.
    this._dirtyGeneration = Date.now()
    this._lastReconcileAt = 0
    this._progress = null
    this._incomingBatch = null
    // A quiesce guard held across the final barrier and after a successful
    // flip. While it is held DSH tools cannot start on the former source.
    this._fenceHandle = null
    this._fencePending = null
    this._fenceError = null
    this._load()
  }

  _log(level, message, error) {
    const fn = this.service._logger?.[level]
    if (typeof fn === 'function') fn.call(this.service._logger, message, error?.code ?? error?.message ?? '')
  }

  _readJson(file) {
    if (!existsSync(file)) return null
    try {
      return JSON.parse(readFileSync(file, 'utf8'))
    } catch (error) {
      this._log('warn', `[dsh-lan-migration] could not read sync state ${file}:`, error)
      return null
    }
  }

  _load() {
    const outgoing = this._readJson(this.outgoingFile)
    const incoming = this._readJson(this.incomingFile)
    const keys = this._readJson(this.keysFile)
    const pending = this._readJson(this.enrollmentFile)
    const lineage = this._readJson(this.lineageFile)
    if (lineage && Array.isArray(lineage.sessions)) {
      this._lineage = {
        version: 1,
        sessions: lineage.sessions.filter(item => item && typeof item.sourceSessionId === 'string'
          && typeof item.targetSessionId === 'string' && typeof item.targetRoot === 'string'
          && typeof item.targetFingerprint === 'string').map(item => ({
          sourceSessionId: item.sourceSessionId,
          targetSessionId: item.targetSessionId,
          targetRoot: item.targetRoot,
          targetFingerprint: item.targetFingerprint,
          targetWorkspaceId: typeof item.targetWorkspaceId === 'string' ? item.targetWorkspaceId : null,
          updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : null,
        })),
        updatedAt: typeof lineage.updatedAt === 'string' ? lineage.updatedAt : null,
      }
    }
    if (keys && typeof keys.channelId === 'string' && CHANNEL_PATTERN.test(keys.channelId)) {
      try {
        const c2s = Buffer.from(String(keys.c2s ?? ''), 'base64')
        const s2c = Buffer.from(String(keys.s2c ?? ''), 'base64')
        if (c2s.length === 32 && s2c.length === 32) this._keys = { channelId: keys.channelId, c2s, s2c }
      } catch {}
    }
    const validOutgoing = outgoing && outgoing.version === SYNC_VERSION && outgoing.role === 'outgoing' && typeof outgoing.syncId === 'string'
      ? outgoing : null
    const validIncoming = incoming && incoming.version === SYNC_VERSION && incoming.role === 'incoming' && typeof incoming.syncId === 'string'
      ? incoming : null
    // The only time both files can exist is a crash in the middle of a
    // direction flip: the new role record has a strictly higher ownership
    // generation. Prefer it and let the next save remove the stale file.
    if (validOutgoing && validIncoming) {
      const outGen = Number(validOutgoing.ownershipGeneration) || 1
      const inGen = Number(validIncoming.ownershipGeneration) || 1
      this.outgoing = inGen > outGen ? null : validOutgoing
      this.incoming = inGen > outGen ? validIncoming : null
    } else {
      this.outgoing = validOutgoing
      this.incoming = validIncoming
    }
    if (pending && pending.version === SYNC_VERSION && typeof pending.requestId === 'string'
      && typeof pending.pairingId === 'string' && typeof pending.planHash === 'string'
      && typeof pending.syncId === 'string' && CHANNEL_PATTERN.test(pending.channelId ?? '')
      && typeof pending.pairKey === 'string' && pending.target && typeof pending.target === 'object') {
      try {
        if (Buffer.from(pending.pairKey, 'base64').length === 32) this.pendingEnrollment = pending
      } catch {}
    }
    const active = this.outgoing ?? this.incoming
    if (active && (!this._keys || this._keys.channelId !== active.channelId)) {
      this._log('warn', '[dsh-lan-migration] continuous sync keys are missing or mismatched; batches need a fresh enrollment.')
    }
    // 0.10.x records predate liveness fields. Seed the last known contact from
    // the last committed batch so an idle/offline peer can still age out until
    // the first 0.11 heartbeat arrives.
    if (this.outgoing && !this.outgoing.lastPeerContactAt && this.outgoing.lastSuccessAt) {
      this.outgoing.lastPeerContactAt = this.outgoing.lastSuccessAt
    }
    if (this.incoming && !this.incoming.lastSourceContactAt && this.incoming.lastSuccessAt) {
      this.incoming.lastSourceContactAt = this.incoming.lastSuccessAt
    }
    this._normalizeRecord(this.outgoing)
    this._normalizeRecord(this.incoming)
    // Relationships created before 0.14.0 have no persistent peer fingerprint
    // and no lineage file yet. Seed the lineage from their current mappings so
    // their target sessions can still be reused after the relationship is
    // removed and rebuilt post-upgrade.
    this._ingestLegacyLineage(this.outgoing)
  }

  _ingestLegacyLineage(record) {
    if (!record) return
    const targetFingerprint = typeof record.target?.fingerprint === 'string' ? record.target.fingerprint : ''
    const now = iso(this.service.now())
    let changed = false
    for (const workspace of record.workspaces ?? []) {
      const targetRoot = String(workspace.targetRoot ?? '')
      if (!targetRoot) continue
      for (const item of workspace.sessions ?? []) {
        if (typeof item.sourceSessionId !== 'string' || typeof item.targetSessionId !== 'string') continue
        let entry = this._lineage.sessions.find(candidate => candidate.sourceSessionId === item.sourceSessionId
          && lineageRootKey(candidate.targetRoot) === lineageRootKey(targetRoot)
          && (candidate.targetFingerprint === targetFingerprint || candidate.targetFingerprint === ''))
        if (!entry) {
          entry = {
            sourceSessionId: item.sourceSessionId,
            targetSessionId: item.targetSessionId,
            targetRoot,
            targetFingerprint,
            targetWorkspaceId: workspace.targetWorkspaceId ?? null,
            updatedAt: now,
          }
          this._lineage.sessions.push(entry)
          changed = true
        } else if ((entry.targetFingerprint === '' && targetFingerprint) || entry.targetSessionId !== item.targetSessionId) {
          entry.targetFingerprint = targetFingerprint || entry.targetFingerprint
          entry.targetSessionId = item.targetSessionId
          entry.targetWorkspaceId = workspace.targetWorkspaceId ?? entry.targetWorkspaceId ?? null
          entry.updatedAt = now
          changed = true
        }
      }
    }
    if (changed) {
      this._lineage.version = 1
      this._lineage.updatedAt = now
      try {
        mkdirSync(this.dir, { recursive: true })
        const temp = `${this.lineageFile}.${process.pid}.${Date.now()}.tmp`
        writeFileSync(temp, JSON.stringify(this._lineage, null, 2), { encoding: 'utf8', mode: 0o600 })
        renameSync(temp, this.lineageFile)
      } catch (error) {
        this._log('warn', '[dsh-lan-migration] could not persist legacy session lineage:', error)
      }
    }
  }

  _syncLegacyWorkspace(record) {
    const first = Array.isArray(record?.workspaces) ? record.workspaces[0] : null
    if (!first) return
    record.sourceWorkspaceId = first.workspaceId
    record.sourceTitle = first.sourceTitle
    record.sourceRoot = first.sourceRoot
    record.targetTitle = first.targetTitle
    record.targetRoot = first.targetRoot
    record.targetWorkspaceId = first.targetWorkspaceId ?? null
    record.files = first.files ?? []
    record.directories = first.directories ?? []
    record.sessions = first.sessions ?? []
  }

  _normalizeRecord(record) {
    if (!record) return
    if (!Array.isArray(record.workspaces) || record.workspaces.length === 0) {
      record.workspaces = [{
        workspaceId: record.sourceWorkspaceId,
        sourceTitle: record.sourceTitle ?? '',
        sourceRoot: record.sourceRoot ?? '',
        targetTitle: record.targetTitle ?? record.sourceTitle ?? '',
        targetRoot: record.targetRoot ?? '',
        targetWorkspaceId: record.targetWorkspaceId ?? null,
        files: Array.isArray(record.files) ? record.files : [],
        directories: Array.isArray(record.directories) ? record.directories : [],
        sessions: Array.isArray(record.sessions) ? record.sessions : [],
      }]
    }
    for (const workspace of record.workspaces) {
      if (!Array.isArray(workspace.files)) workspace.files = []
      if (!Array.isArray(workspace.directories)) workspace.directories = []
      if (!Array.isArray(workspace.sessions)) workspace.sessions = []
      if (workspace.targetWorkspaceId === undefined) workspace.targetWorkspaceId = null
      for (const session of workspace.sessions) {
        if (!Array.isArray(session.markerPositions)) session.markerPositions = []
        if (!Array.isArray(session.sourceMarkerPositions)) session.sourceMarkerPositions = []
      }
    }
    this._syncLegacyWorkspace(record)
  }

  _workspaceState(record, workspaceId) {
    return (record?.workspaces ?? []).find(item => item.workspaceId === workspaceId) ?? null
  }

  async _writeJson(file, value) {
    await mkdir(this.dir, { recursive: true })
    const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`
    await writeFile(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 })
    await rename(tmp, file)
  }

  async _saveOutgoing() {
    if (!this.outgoing) return
    await this._writeJson(this.outgoingFile, this.outgoing)
    if (!this.incoming) await rm(this.incomingFile, { force: true }).catch(() => {})
  }

  async _saveIncoming() {
    if (!this.incoming) return
    await this._writeJson(this.incomingFile, this.incoming)
    if (!this.outgoing) await rm(this.outgoingFile, { force: true }).catch(() => {})
  }

  _retryIncomingPersistence(attempt = 0) {
    const timer = setTimeout(() => {
      void (async () => {
        if (!this.incoming) return
        try {
          await this._saveIncoming()
        } catch (error) {
          if (attempt < 5) this._retryIncomingPersistence(attempt + 1)
          else this._log('warn', '[dsh-lan-migration] could not persist sync target state after retries:', error)
        }
      })()
    }, 1000 * 2 ** attempt)
    timer.unref?.()
  }

  async _saveKeys(keys, channelId) {
    const record = {
      version: SYNC_VERSION,
      channelId,
      c2s: keys.c2s.toString('base64'),
      s2c: keys.s2c.toString('base64'),
    }
    await this._writeJson(this.keysFile, record)
    this._keys = { channelId, c2s: Buffer.from(keys.c2s), s2c: Buffer.from(keys.s2c) }
  }

  hasAny() {
    return Boolean(this.outgoing || this.incoming)
  }

  _batchId() {
    return `sync-${randomBytes(12).toString('hex')}`
  }

  start() {
    if (this._started || this._closed) return
    this._started = true
    if (this.outgoing) {
      this._markFileDirty()
      this._ensureTimer()
      if (!this.outgoing.paused) this._ensureWatcher()
      if (!this.outgoing.pendingBatch) void this._ensureGitProbeBaselines(this.outgoing)
    }
    if (this.incoming) {
      this._ensureIncomingListener().catch(error => this._log('warn', '[dsh-lan-migration] could not auto-resume sync listener:', error))
      if (this.incoming.fenced === true) {
        this._ensureTimer()
        void this._ensureStandbyFence()
      }
    }
    void this.pruneBackups().catch(error => this._log('warn', '[dsh-lan-migration] could not prune sync backups:', error))
    this._pruningSnapshots = this.pruneOrphanSnapshots()
      .catch(error => this._log('warn', '[dsh-lan-migration] could not prune orphan sync snapshots:', error))
      .finally(() => { this._pruningSnapshots = null })
  }

  /**
   * Keep only the newest N direct backups created by continuous sync batches.
   * One-shot migration and return backups use job UUIDs and are never touched.
   * Skip an in-flight apply so its newly written backup cannot race cleanup.
   */
  async pruneBackups() {
    if (this._incomingBatch?.status === 'applying') {
      return { skipped: true, reason: 'sync_apply_in_progress', removed: [], kept: [], failed: [] }
    }
    if (this._pruning) return this._pruning
    const retention = Number.isInteger(this.service.syncBackupRetention) && this.service.syncBackupRetention >= 1
      ? this.service.syncBackupRetention
      : 10
    this._pruning = this._pruneBackupsNow(retention).finally(() => { this._pruning = null })
    return this._pruning
  }

  async _pruneBackupsNow(retention) {
    const backupsDir = join(this.service.dataDir, 'backups')
    let entries
    try {
      entries = await readdir(backupsDir, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return { retention, removed: [], kept: [], failed: [] }
      }
      this._log('warn', '[dsh-lan-migration] could not list sync backups:', error)
      return { retention, removed: [], kept: [], failed: [{ name: null, error: error?.code ?? 'read_failed' }] }
    }
    const candidates = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const match = /^sync-[A-Za-z0-9]+-(\d+)$/.exec(entry.name)
      if (!match) continue
      const stamp = Number(match[1])
      candidates.push({ name: entry.name, stamp: Number.isSafeInteger(stamp) ? stamp : 0 })
    }
    candidates.sort((a, b) => b.stamp - a.stamp || b.name.localeCompare(a.name))
    const kept = candidates.slice(0, retention).map(entry => entry.name)
    const removed = []
    const failed = []
    for (const entry of candidates.slice(retention)) {
      try {
        await rm(join(backupsDir, entry.name), { recursive: true, force: true })
        removed.push(entry.name)
      } catch (error) {
        failed.push({ name: entry.name, error: error?.code ?? 'remove_failed' })
        this._log('warn', `[dsh-lan-migration] could not prune sync backup ${entry.name}:`, error)
      }
    }
    return { retention, removed, kept, failed }
  }

  /**
   * Remove unreferenced sync snapshot directories. Session-only no-op snapshots
   * used to be left behind on every idle tick; keep a pending batch's
   * immutable directory, and never touch snapshots outside the sync-* namespace.
   */
  async pruneOrphanSnapshots() {
    const root = this.service.snapshotsRoot
    if (typeof root !== 'string' || !root) return { removed: 0, failed: [] }
    let entries
    try {
      entries = await readdir(root, { withFileTypes: true })
    } catch {
      return { removed: 0, failed: [] }
    }
    let keep = null
    const pendingDir = this.outgoing?.pendingBatch?.snapshotDir
    if (typeof pendingDir === 'string' && pendingDir) {
      const resolved = resolve(pendingDir)
      if (this._pathInside(root, resolved)) keep = resolved.toLowerCase()
    }
    let removed = 0
    const failed = []
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^sync-[A-Za-z0-9]+$/.test(entry.name)) continue
      const full = resolve(join(root, entry.name))
      if (keep && full.toLowerCase() === keep) continue
      try {
        await rm(full, { recursive: true, force: true })
        removed++
      } catch (error) {
        failed.push({ name: entry.name, code: error?.code ?? 'remove_failed' })
      }
    }
    if (failed.length > 0) this._log('warn', '[dsh-lan-migration] could not remove some orphan sync snapshots:', failed[0].code)
    return { removed, failed }
  }

  async close() {
    this._closed = true
    if (this._timer) { clearInterval(this._timer); this._timer = null }
    if (this._trigger) { clearTimeout(this._trigger); this._trigger = null }
    this._stopWatcher()
    await this._releaseFence()
  }

  _ensureTimer() {
    if (this._timer || this._closed) return
    this._timer = setInterval(() => {
      void this._heartbeat()
      void this.tick()
    }, SYNC_POLL_MS)
    this._timer.unref?.()
  }

  _markPeerReachable(record) {
    if (!record) return
    record.lastPeerContactAt = iso(this.service.now())
    record.peerReachable = true
    record.peerFailureStreak = 0
    record.peerError = null
  }

  _notePeerFailure(record, error) {
    if (!record) return
    const wasReachable = record.peerReachable
    record.peerFailureStreak = (record.peerFailureStreak ?? 0) + 1
    record.peerError = {
      code: error?.code ?? 'peer_unreachable',
      message: error?.message ?? String(error),
      at: iso(this.service.now()),
    }
    record.lastPeerFailureAt = record.peerError.at
    if (wasReachable !== false && record.peerFailureStreak === 1) {
      this._log('warn', '[dsh-lan-migration] continuous sync peer is unreachable:', error)
    }
  }

  _isPeerFailure(error) {
    // A lost complete/commit response is ambiguous: the target may have
    // applied the batch and only the reply was lost. Heartbeats, not those
    // ambiguous errors, decide peer reachability.
    return error?.code === 'target_unreachable'
  }

  _peerView(record, lastField) {
    const raw = record?.[lastField]
    const stamp = Date.parse(raw || '')
    let online = null
    if (Number.isFinite(stamp)) online = (this.service.now() - stamp) <= SYNC_PEER_STALE_MS
    return {
      online,
      status: online === true ? 'online' : online === false ? 'offline' : 'unknown',
      lastContactAt: Number.isFinite(stamp) ? iso(stamp) : null,
    }
  }

  async _pingTarget(record) {
    const keys = this._outKeys(record)
    const aad = aadFor('sync-ping', record.syncId, record.channelId)
    const sealed = sealJson(keys.seal, {
      protocol: PROTOCOL_VERSION,
      paused: record.paused === true,
      generation: this._ownership(record),
    }, aad)
    const response = await this.service._postTarget(record.target.address, record.target.port, '/v1/sync/ping', {
      protocol: PROTOCOL_VERSION,
      sealed,
    }, { 'x-dsh-sync-channel': record.channelId }, SYNC_HEARTBEAT_TIMEOUT_MS)
    if (response.status !== 200) throw this.service._targetError(response, '目标端未回答持续同步心跳。')
    let ack
    try {
      ack = openJson(keys.open, response.body?.sealed, aadFor('sync-ping-ack', record.syncId, record.channelId))
    } catch {
      throw fail('invalid_sync_ack', '目标端持续同步心跳响应未通过认证。', 502)
    }
    if (ack.protocol !== PROTOCOL_VERSION || ack.accepted !== true || ack.syncId !== record.syncId
      || ack.ownershipGeneration !== this._ownership(record)) {
      throw fail('invalid_sync_ack', '目标端持续同步心跳响应无效。', 502)
    }
    return ack
  }

  async _heartbeat() {
    const record = this.outgoing
    if (!record || this._closed || record.flipPending === true || this._heartbeatInFlight) return
    const now = this.service.now()
    const attempted = Date.parse(record.lastPeerAttemptAt || '')
    if (Number.isFinite(attempted) && now - attempted < SYNC_HEARTBEAT_MS) return
    this._heartbeatInFlight = true
    try {
      await this._probePeer(record)
    } finally {
      this._heartbeatInFlight = false
    }
  }

  /**
   * Authenticate the target and publish its current capabilities. Unlike the
   * background heartbeat, the caller decides when a fresh contact is required.
   * @param record - outgoing continuous-sync relationship.
   * @returns whether the target answered an authenticated ping.
   */
  async _probePeer(record) {
    if (!record || this._closed || this.outgoing !== record) return false
    record.lastPeerAttemptAt = iso(this.service.now())
    try {
      const ack = await this._pingTarget(record)
      if (this._closed || this.outgoing !== record) return false
      this._markPeerReachable(record)
      record.peerPaused = ack.paused === true
      record.peerEnabled = ack.enabled !== false
      record.peerCapabilities = ack.capabilities && typeof ack.capabilities === 'object'
        ? { ...ack.capabilities }
        : {}
      return true
    } catch (error) {
      if (this._closed || this.outgoing !== record) return false
      this._notePeerFailure(record, error)
      return false
    }
  }

  /** Whether the last authenticated target contact failed inside the heartbeat retry window. */
  _peerFailureIsFresh(record) {
    const at = Date.parse(record?.peerError?.at || '')
    return Number.isFinite(at) && this.service.now() - at < SYNC_HEARTBEAT_MS
  }

  /**
   * Require a detected target immediately before a new snapshot or source
   * freeze. A contact established during this tick by the capability check
   * counts; after a failed probe, the next heartbeat owns the retry so an
   * offline target does not cause a ping on every source tick.
   * @param record - outgoing continuous-sync relationship.
   * @param tickStartedAt - start timestamp of the current tick.
   * @returns whether the target is reachable right now.
   */
  async _ensurePeerDetected(record, tickStartedAt) {
    if (!record || this._closed) return false
    const lastContact = Date.parse(record.lastPeerContactAt || '')
    if (Number.isFinite(lastContact) && Number.isFinite(tickStartedAt) && lastContact >= tickStartedAt) return true
    if (this._peerFailureIsFresh(record)) return false
    return this._probePeer(record)
  }

  _gitFileIncremental(record) {
    return record?.peerCapabilities?.gitFileIncremental === true
  }

  /**
   * Learn the target's optional capabilities once before the first snapshot.
   * The heartbeat keeps refreshing them, so a target downgrade turns the
   * optional incremental paths off again; an old target simply lacks the flag.
   */
  async _ensurePeerCapabilities(record) {
    if (!record || this._closed || record.peerCapabilities !== undefined) return
    const now = this.service.now()
    if (this._lastCapabilityAttemptAt > 0 && now - this._lastCapabilityAttemptAt < 30_000) return
    this._lastCapabilityAttemptAt = now
    try {
      const ack = await this._pingTarget(record)
      if (this._closed || this.outgoing !== record) return
      this._markPeerReachable(record)
      record.peerPaused = ack.paused === true
      record.peerEnabled = ack.enabled !== false
      record.peerCapabilities = ack.capabilities && typeof ack.capabilities === 'object'
        ? { ...ack.capabilities }
        : {}
      record.updatedAt = iso(this.service.now())
      await this._saveOutgoing()
    } catch (error) {
      if (this._closed || this.outgoing !== record) return
      record.peerCapabilities = {}
      this._log('warn', '[dsh-lan-migration] could not read the target sync capabilities:', error)
    }
  }

  _ownership(record) {
    return Number.isInteger(record?.ownershipGeneration) && record.ownershipGeneration > 0
      ? record.ownershipGeneration : 1
  }

  _direction(record) {
    return record?.keyDirection === 'reverse' ? 'reverse' : 'forward'
  }

  // A reverse relationship swaps who is client and who is server while the
  // two derived keys stay bound to the original devices.
  _outKeys(record) {
    const keys = this._keysFor(record)
    return this._direction(record) === 'reverse'
      ? { seal: keys.s2c, open: keys.c2s }
      : { seal: keys.c2s, open: keys.s2c }
  }

  _inKeys(record) {
    const keys = this._keysFor(record)
    return this._direction(record) === 'reverse'
      ? { open: keys.s2c, seal: keys.c2s }
      : { open: keys.c2s, seal: keys.s2c }
  }

  async _releaseFence() {
    const handle = this._fenceHandle
    this._fenceHandle = null
    this._fenceError = null
    if (!handle) return
    try { await handle.release() } catch {}
  }

  async _ensureStandbyFence() {
    if (this._fenceHandle || this._fencePending || !this.incoming?.fenced) return
    if (!this.service.quiesce || typeof this.service.quiesce.acquire !== 'function') {
      this._fenceError = 'quiesce_unavailable'
      return
    }
    this._fencePending = (async () => {
      try {
        const handle = await this.service.quiesce.acquire({
          reason: `standby fence ${this.incoming?.syncId ?? ''}`,
          timeoutMs: this.service._quiesceTimeoutMs,
        })
        if (!this.incoming?.fenced) {
          try { await handle.release() } catch {}
          return
        }
        this._fenceHandle = handle
        this._fenceError = null
      } catch (error) {
        this._fenceError = error?.code ?? error?.message ?? 'fence_failed'
        this._log('warn', '[dsh-lan-migration] could not fence standby:', error)
      } finally {
        this._fencePending = null
      }
    })()
    await this._fencePending
  }

  _ensureIncomingListener() {
    if (this.service.listener?.active || !this.incoming) return Promise.resolve()
    const listener = this.incoming.listener ?? {}
    if (typeof listener.host !== 'string' || !Number.isInteger(listener.port) || listener.port <= 0) return Promise.resolve()
    return this.service.startListening({
      host: listener.host,
      port: listener.port,
      discoveryPort: Number.isInteger(listener.discoveryPort) ? listener.discoveryPort : 0,
    })
  }

  _markFileDirty() {
    this._fileDirty = true
    this._dirtyGeneration += 1
  }

  _allowedTop(record, workspaceId = record?.workspaces?.[0]?.workspaceId) {
    try {
      const workspace = record.plan.workspaces.find(item => item.workspaceId === workspaceId)
      const directory = workspace?.directories?.[0]
      const selection = record.decision.selection[workspaceId]
      if (!directory || !selection) return new Set()
      const optionals = new Set(selection.optional ?? [])
      const allowed = new Set()
      for (const entry of directory.topLevel ?? []) {
        if (entry.optional === true) {
          if (!optionals.has(`0:${entry.relativePath}`)) continue
        } else if (entry.defaultSelected === false) continue
        allowed.add(String(entry.relativePath).split('/')[0])
      }
      return allowed
    } catch {
      return new Set()
    }
  }

  _ensureWatcher() {
    if (this._closed || !this.outgoing || this.outgoing.paused) return
    const states = this.outgoing.workspaces ?? []
    if (states.length === 0 || (this._watchers.length > 0 && this._watchers.length >= states.length)) return
    this._stopWatcher()
    for (const state of states) {
      const allowed = this._allowedTop(this.outgoing, state.workspaceId)
      try {
        const watcher = watchFs(state.sourceRoot, { recursive: true, persistent: false }, (_event, filename) => {
          if (!this.outgoing) return
          if (filename) {
            const normalized = String(filename).replaceAll('\\', '/').replace(/^\/+/, '')
            const top = normalized.split('/')[0]
            if (allowed.size > 0 && top && !allowed.has(top)) return
          }
          this._markFileDirty()
          if (!this._trigger && !this._closed) {
            this._trigger = setTimeout(() => {
              this._trigger = null
              void this.tick()
            }, 120)
            this._trigger.unref?.()
          }
        })
        watcher.on('error', () => {
          this._stopWatcher()
        })
        watcher.unref?.()
        this._watchers.push(watcher)
      } catch {
        // Keep watching the remaining roots; the periodic reconcile still
        // covers a root whose recursive watcher is unavailable.
      }
    }
    this._watcher = this._watchers[0] ?? null
  }

  _stopWatcher() {
    for (const watcher of this._watchers) {
      try { watcher.close() } catch {}
    }
    this._watchers = []
    this._watcher = null
  }

  _runningAgentIds() {
    const fn = this.service.quiesce?.getRunningAgentIds
    if (typeof fn !== 'function') return new Set()
    try {
      return new Set((fn.call(this.service.quiesce) ?? []).map(String))
    } catch {
      return new Set()
    }
  }

  _targetState(record = this.incoming) {
    const first = record.workspaces?.[0] ?? {}
    // The target keeps per-file fingerprint records locally to update a
    // repository baseline after an in-place incremental batch. They are not
    // part of the peer-facing status, which only needs the verified digest.
    const publicRepos = repos => (repos ?? []).map(repo => ({
      repoPath: repo.repoPath,
      digest: repo.digest,
      version: Number.isInteger(repo.version) ? repo.version : 2,
    }))
    return {
      version: SYNC_VERSION,
      syncId: record.syncId,
      enabled: record.enabled !== false,
      batchSeq: record.batchSeq,
      files: first.files ?? [],
      directories: first.directories ?? [],
      sessions: first.sessions ?? [],
      gitRepositories: publicRepos(first.gitRepositories),
      targetWorkspaceId: first.targetWorkspaceId ?? null,
      workspaces: (record.workspaces ?? []).map(workspace => ({
        workspaceId: workspace.workspaceId,
        files: workspace.files ?? [],
        directories: workspace.directories ?? [],
        sessions: workspace.sessions ?? [],
        gitRepositories: publicRepos(workspace.gitRepositories),
        targetWorkspaceId: workspace.targetWorkspaceId ?? null,
      })),
      ownershipGeneration: this._ownership(record),
      keyDirection: this._direction(record),
      cutover: record.cutover ?? null,
      lastSuccessAt: record.lastSuccessAt ?? null,
      lastError: record.lastError ?? null,
      updatedAt: record.updatedAt ?? null,
      progress: this._incomingProgress(),
      capabilities: { gitFileIncremental: true },
    }
  }

  /** The active target-side batch progress, including its apply sub-stage. */
  _incomingProgress(active = this._incomingBatch) {
    if (!active) return null
    const applying = active.status === 'applying'
    return {
      phase: active.status,
      stage: applying ? (active.applyStage ?? 'verifying') : 'receiving',
      batchId: active.batchId,
      bytesDone: active.bytesDone ?? 0,
      bytesTotal: active.bytesTotal ?? 0,
      filesDone: active.filesDone ?? 0,
      filesTotal: active.filesTotal ?? 0,
      sessionsDone: active.sessionsDone ?? 0,
      sessionsTotal: active.sessionsTotal ?? 0,
      attachmentsDone: active.attachmentsDone ?? 0,
      attachmentsTotal: active.attachmentsTotal ?? 0,
      current: typeof active.current === 'string' ? active.current : null,
      startedAt: active.phaseStartedAt ?? active.startedAt ?? null,
    }
  }

  getUiState() {
    return {
      version: SYNC_VERSION,
      outgoing: this._publicOutgoing(),
      incoming: this._publicIncoming(),
    }
  }

  _publicOutgoing() {
    const record = this.outgoing
    if (!record) return null
    const peer = this._peerView(record, 'lastPeerContactAt')
    const workspaces = (record.workspaces ?? []).map(workspace => ({
      workspaceId: workspace.workspaceId,
      sourceTitle: workspace.sourceTitle,
      sourceRoot: workspace.sourceRoot,
      targetTitle: workspace.targetTitle,
      targetRoot: workspace.targetRoot,
      targetWorkspaceId: workspace.targetWorkspaceId ?? null,
      fileCount: workspace.files?.length ?? 0,
      directoryCount: workspace.directories?.length ?? 0,
      sessionCount: workspace.sessions?.length ?? 0,
    }))
    const first = workspaces[0] ?? {}
    let status = 'waiting'
    if (record.paused) status = record.lastError ? 'blocked' : 'paused'
    else if (peer.online === false) status = 'offline'
    else if (this._busy) status = 'syncing'
    else if (record.lastError) status = 'retrying'
    else if (record.lastSuccessAt) status = this._fileDirty ? 'dirty' : 'synced'
    return {
      role: 'source',
      syncId: record.syncId,
      status,
      paused: record.paused === true,
      pauseReason: record.pauseReason ?? null,
      flipPending: record.flipPending === true,
      sourceWorkspaceId: record.sourceWorkspaceId,
      sourceTitle: record.sourceTitle,
      sourceRoot: record.sourceRoot,
      targetTitle: record.targetTitle,
      targetRoot: record.targetRoot,
      target: record.target,
      targetWorkspaceId: record.targetWorkspaceId ?? null,
      batchSeq: record.batchSeq,
      workspaces,
      workspaceCount: workspaces.length,
      cutoverSupported: true,
      fileCount: workspaces.reduce((sum, workspace) => sum + workspace.fileCount, 0),
      directoryCount: workspaces.reduce((sum, workspace) => sum + workspace.directoryCount, 0),
      sessionCount: workspaces.reduce((sum, workspace) => sum + workspace.sessionCount, 0),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      lastCheckAt: record.lastCheckAt ?? null,
      lastSuccessAt: record.lastSuccessAt ?? null,
      lagMs: record.lastSuccessAt ? Math.max(0, this.service.now() - Date.parse(record.lastSuccessAt)) : null,
      lastLatencyMs: record.lastLatencyMs ?? null,
      lastBatchDurationMs: record.lastBatchDurationMs ?? null,
      lastError: record.lastError ?? null,
      pendingBatch: record.pendingBatch ? { batchId: record.pendingBatch.batchId, batchSeq: record.pendingBatch.batchSeq } : null,
      progress: this._progress,
      targetDevice: record.target?.name ?? '',
      standby: true,
      peerOnline: peer.online,
      peerStatus: peer.status,
      peerLastContactAt: peer.lastContactAt,
      peerError: record.peerError ?? null,
      peerPaused: record.peerPaused === true,
      ownershipGeneration: this._ownership(record),
      keyDirection: this._direction(record),
      fenced: false,
      fenceActive: false,
      cutover: record.cutover ?? null,
      cutoverReceipt: record.cutoverReceipt ?? null,
      listener: record.listener ?? null,
    }
  }

  _publicIncoming() {
    const record = this.incoming
    if (!record) return null
    const active = this._incomingBatch
    const peer = this._peerView(record, 'lastSourceContactAt')
    const workspaces = (record.workspaces ?? []).map(workspace => ({
      workspaceId: workspace.workspaceId,
      sourceTitle: workspace.sourceTitle,
      sourceRoot: workspace.sourceRoot,
      targetTitle: workspace.targetTitle,
      targetRoot: workspace.targetRoot,
      targetWorkspaceId: workspace.targetWorkspaceId ?? null,
      fileCount: workspace.files?.length ?? 0,
      directoryCount: workspace.directories?.length ?? 0,
      sessionCount: workspace.sessions?.length ?? 0,
      // Target-side session ids let the browser client finish loading a
      // historical turn that DSH's page window started in the middle of.
      targetSessionIds: (workspace.sessions ?? []).map(item => item.targetSessionId).filter(id => typeof id === 'string' && id),
    }))
    let status = 'ready'
    if (record.enabled === false) status = 'paused'
    else if (active) status = 'receiving'
    else if (peer.online === false) status = 'offline'
    return {
      role: 'target',
      syncId: record.syncId,
      status,
      paused: record.enabled === false,
      sourceTitle: record.sourceTitle,
      sourceRoot: record.sourceRoot,
      sourceDevice: typeof record.sourceDevice === 'string'
        ? record.sourceDevice
        : (record.sourceDevice?.name ?? ''),
      targetRoot: record.targetRoot,
      targetTitle: record.targetTitle,
      targetWorkspaceId: record.targetWorkspaceId ?? null,
      batchSeq: record.batchSeq,
      workspaces,
      workspaceCount: workspaces.length,
      cutoverSupported: true,
      fileCount: workspaces.reduce((sum, workspace) => sum + workspace.fileCount, 0),
      directoryCount: workspaces.reduce((sum, workspace) => sum + workspace.directoryCount, 0),
      sessionCount: workspaces.reduce((sum, workspace) => sum + workspace.sessionCount, 0),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      lastSuccessAt: record.lastSuccessAt ?? null,
      lagMs: record.lastSuccessAt ? Math.max(0, this.service.now() - Date.parse(record.lastSuccessAt)) : null,
      lastError: record.lastError ?? null,
      progress: this._incomingProgress(active),
      standby: true,
      peerOnline: peer.online,
      peerStatus: peer.status,
      peerLastContactAt: peer.lastContactAt,
      sourcePaused: record.sourcePaused === true,
      sourceGeneration: record.sourceGeneration ?? null,
      ownershipGeneration: this._ownership(record),
      keyDirection: this._direction(record),
      fenced: record.fenced === true,
      fenceActive: Boolean(this._fenceHandle),
      flipFinalizePending: record.flipFinalizePending === true,
      fenceError: this._fenceError ?? null,
      cutover: record.cutover ?? null,
      cutoverReceipt: record.cutoverReceipt ?? null,
      listener: record.listener ?? null,
    }
  }

  async startContinuousSync(requestId) {
    const svc = this.service
    svc._prune()
    if (this.hasAny()) throw fail('sync_exists', '本机已有一条持续同步关系；请先暂停或移除后再建立新的关系。', 409)
    const request = svc.outgoingRequests.get(requestId)
    if (!request) throw fail('request_not_found', '找不到该迁移请求。', 404)
    const requestPattern = /^[A-Za-z0-9_-]{8,80}$/
    if (typeof requestId !== 'string' || !requestPattern.test(requestId)) throw fail('invalid_request_id', '迁移请求标识无效。', 400)
    if (!request.plan?.syncProposal) throw fail('not_sync_proposal', '该计划不是持续同步提议；请发送“持续同步计划”。', 409)
    if (request.status !== 'approved' || request.transferId) throw fail('request_not_approved', '目标端尚未批准该持续同步提议，或已经启动过迁移。', 409)
    const pair = svc.pairings.get(request.pairingId)
    if (!pair || pair.direction !== 'outgoing' || pair.status !== 'approved' || !pair.endpoint) {
      throw fail('pairing_not_approved', '与目标端的配对已失效，请重新配对。', 409)
    }
    const selectedSync = syncSelectedWorkspaces(request.plan, request.decision?.selection)
    const approvedWorkspaces = selectedSync.map(({ workspaceId, workspace }) => {
      const sourceRoot = workspace?.directories?.[0]?.path
      const targetRoot = request.decision.pathMappings?.[workspaceId]
      if (!workspace || typeof sourceRoot !== 'string' || !sourceRoot || typeof targetRoot !== 'string' || !targetRoot) {
        throw fail('invalid_plan', '持续同步计划缺少源工作区或目标路径。', 400)
      }
      return { workspaceId, workspace, sourceRoot, targetRoot }
    })
    const firstWorkspace = approvedWorkspaces[0]
    const workspaceId = firstWorkspace.workspaceId
    if (request.decision.originalPlanHash !== request.planHash) throw fail('approval_invalid', '批准记录与计划哈希不一致。', 409)
    if (svc._hasActiveTransferJob()) throw fail('migration_busy', '本机有迁移任务正在运行，暂不能建立持续同步。', 409)
    if (svc._hasActiveIncomingFlow()) throw fail('role_locked_receiver', '本机正在参与接收流程，暂不能建立持续同步。', 409)
    const otherOutgoing = [...svc.outgoingRequests.values()].filter(item => item.pairingId === pair.pairingId && item.requestId !== requestId)
    if (otherOutgoing.length > 0) throw fail('sync_other_requests', '该配对下还有其它待处理的迁移请求；请先处理或停止计划。', 409)
    const sourceRoot = firstWorkspace.sourceRoot
    const targetRoot = firstWorkspace.targetRoot
    const now = svc.now()
    const peerDevice = pair.peer?.device ?? {}
    const target = {
      address: pair.endpoint.address,
      port: pair.endpoint.port,
      name: peerDevice.name ?? '',
      platform: peerDevice.platform ?? '',
      ...(peerDevice.fingerprint ? { fingerprint: peerDevice.fingerprint } : {}),
      ...(peerDevice.signPublicKey ? { signPublicKey: peerDevice.signPublicKey } : {}),
      ...(peerDevice.hardwareId ? { hardwareId: peerDevice.hardwareId } : {}),
    }
    // Persist the enrollment intent first. If the reply is lost after the
    // target committed, retrying the same approved request reuses these exact
    // IDs and keys, which the target accepts idempotently.
    const reusable = this.pendingEnrollment
      && this.pendingEnrollment.requestId === requestId
      && this.pendingEnrollment.pairingId === pair.pairingId
      && this.pendingEnrollment.planHash === request.planHash
      && this.pendingEnrollment.target?.address === target.address
      && this.pendingEnrollment.target?.port === target.port
    let pending = this.pendingEnrollment
    if (!reusable) {
      pending = {
        version: SYNC_VERSION,
        requestId,
        pairingId: pair.pairingId,
        planHash: request.planHash,
        syncId: randomUUID(),
        channelId: randomBytes(16).toString('hex'),
        pairKey: randomBytes(32).toString('base64'),
        target,
        createdAt: iso(now),
      }
      this.pendingEnrollment = pending
      await this._writeJson(this.enrollmentFile, pending)
    }
    const syncId = pending.syncId
    const channelId = pending.channelId
    const pairKey = Buffer.from(pending.pairKey, 'base64')
    const keys = deriveDirectionKeys(pairKey)
    const outgoing = {
      version: SYNC_VERSION,
      role: 'outgoing',
      syncId,
      channelId,
      createdAt: iso(now),
      updatedAt: iso(now),
      sourceWorkspaceId: workspaceId,
      sourceTitle: firstWorkspace.workspace.title,
      sourceRoot,
      target,
      targetTitle: firstWorkspace.workspace.title,
      targetRoot,
      targetWorkspaceId: null,
      workspaces: approvedWorkspaces.map(({ workspaceId: id, workspace, sourceRoot: source, targetRoot: targetPath }) => ({
        workspaceId: id,
        sourceTitle: workspace.title,
        sourceRoot: source,
        targetTitle: workspace.title,
        targetRoot: targetPath,
        targetWorkspaceId: null,
        files: [],
        directories: [],
        sessions: [],
      })),
      plan: request.plan,
      planHash: request.planHash,
      decision: request.decision,
      batchSeq: 0,
      files: [],
      directories: [],
      sessions: [],
      paused: false,
      lastError: null,
      lastSuccessAt: null,
      lastCheckAt: null,
      pendingBatch: null,
      retryAt: 0,
      retryCount: 0,
      ownershipGeneration: 1,
      keyDirection: 'forward',
      cutover: null,
      cutoverReceipt: null,
      listener: null,
      lastPeerContactAt: iso(now),
      lastPeerAttemptAt: null,
      peerReachable: true,
      peerPaused: false,
      peerError: null,
    }
    const aad = enrollAad('sync-enroll', pair.pairingId, requestId, syncId, channelId)
    const sealed = sealJson(pair.keys.c2s, {
      protocol: PROTOCOL_VERSION,
      requestId,
      syncId,
      channelId,
      pairKey: pairKey.toString('base64'),
    }, aad)
    let response
    try {
      response = await svc._postTarget(pair.endpoint.address, pair.endpoint.port, '/v1/sync/enroll', {
        protocol: PROTOCOL_VERSION,
        syncId,
        channelId,
        sealed,
      }, {
        'x-dsh-pairing-id': pair.pairingId,
        'x-dsh-request-id': requestId,
      }, 30_000)
    } catch (error) {
      throw fail('sync_enroll_failed', `无法建立持续同步：${error?.message ?? '目标端不可达'}`, error?.status ?? 502)
    }
    if (response.status !== 200) throw svc._targetError(response, '目标端未接受持续同步授权。')
    let ack
    try {
      ack = openJson(pair.keys.s2c, response.body?.sealed, enrollAad('sync-enroll-ack', pair.pairingId, requestId, syncId, channelId))
    } catch {
      throw fail('invalid_sync_ack', '目标端持续同步授权响应未通过认证。', 502)
    }
    if (ack.protocol !== PROTOCOL_VERSION || ack.accepted !== true || ack.syncId !== syncId || ack.channelId !== channelId) {
      throw fail('invalid_sync_ack', '目标端持续同步授权响应无效。', 502)
    }
    await this._saveKeys(keys, channelId)
    this.outgoing = outgoing
    await this._saveOutgoing()
    this.pendingEnrollment = null
    await rm(this.enrollmentFile, { force: true }).catch(() => {})
    svc.outgoingRequests.delete(requestId)
    if (![...svc.outgoingRequests.values()].some(item => item.pairingId === pair.pairingId)) svc.pairings.delete(pair.pairingId)
    this._markFileDirty()
    this._ensureTimer()
    this._ensureWatcher()
    this._lastReconcileAt = 0
    return this.getUiState()
  }

  /**
   * Cancel only the quiesced source snapshot of one outgoing relationship.
   * Pausing or removing a relationship must release the tool guard promptly
   * instead of waiting for a potentially multi-gigabyte capture to finish.
   */
  _abortActiveBarrier(syncId) {
    const active = this._activeBarrier
    if (!active || active.syncId !== syncId || active.controller.signal.aborted) return
    active.controller.abort()
  }

  async setSyncPaused(syncId, paused) {
    const value = paused === true
    if (this.outgoing && this.outgoing.syncId === syncId) {
      if (this.outgoing.flipPending === true) {
        throw fail('sync_flip_pending', '方向翻转正在等待旧源确认，暂不能继续或暂停同步。', 409)
      }
      if (this.outgoing.cutover && CUTOVER_ACTIVE_STATES.has(this.outgoing.cutover.state)) {
        throw fail('sync_cutover_active', '切换正在进行中，暂不能暂停或继续持续同步。', 409)
      }
      this.outgoing.paused = value
      if (value) {
        this.outgoing.pauseReason = 'user'
        this._abortActiveBarrier(syncId)
        this._stopWatcher()
      } else {
        this.outgoing.lastError = null
        this.outgoing.pauseReason = null
        this.outgoing.retryAt = 0
        this.outgoing.retryCount = 0
        this._markFileDirty()
        this._ensureWatcher()
        this._ensureTimer()
      }
      this.outgoing.updatedAt = iso(this.service.now())
      await this._saveOutgoing()
    } else if (this.incoming && this.incoming.syncId === syncId) {
      if (this.incoming.cutover && CUTOVER_ACTIVE_STATES.has(this.incoming.cutover.state)) {
        throw fail('sync_cutover_active', '切换请求正在处理中，暂不能暂停目标端。', 409)
      }
      // Pausing only prevents future batches; an in-flight batch is allowed to
      // finish. Refusing while applying made it impossible to stop a source
      // that keeps retrying a failing batch immediately.
      this.incoming.enabled = !value
      this.incoming.updatedAt = iso(this.service.now())
      await this._saveIncoming()
    } else {
      throw fail('sync_not_found', '找不到该持续同步关系。', 404)
    }
    return this.getUiState()
  }

  async removeSync(syncId) {
    if (this.outgoing && this.outgoing.syncId === syncId) {
      if (this.outgoing.cutover && CUTOVER_ACTIVE_STATES.has(this.outgoing.cutover.state)) {
        throw fail('sync_cutover_active', '切换正在进行中，请先取消切换或等待完成。', 409)
      }
      this._abortActiveBarrier(syncId)
      this._stopWatcher()
      if (this._trigger) { clearTimeout(this._trigger); this._trigger = null }
      if (this.outgoing.pendingBatch?.snapshotDir) {
        const dir = resolve(this.outgoing.pendingBatch.snapshotDir)
        if (this._pathInside(this.service.snapshotsRoot, dir)) await rm(dir, { recursive: true, force: true }).catch(() => {})
      }
      this.outgoing = null
      this._progress = null
      this._fileDirty = false
      await this._removeStateFiles()
    } else if (this.incoming && this.incoming.syncId === syncId) {
      if (this.incoming.cutover && CUTOVER_ACTIVE_STATES.has(this.incoming.cutover.state)) {
        throw fail('sync_cutover_active', '切换请求尚未完成，不能移除目标端关系。', 409)
      }
      if (this._incomingBatch && this._incomingBatch.status === 'applying') {
        throw fail('sync_batch_busy', '目标端仍在应用当前批次，请稍后再移除。', 409)
      }
      const active = this._incomingBatch
      this._incomingBatch = null
      if (active) await rm(active.jobDir, { recursive: true, force: true }).catch(() => {})
      for (const pair of this.service.pairings.values()) {
        if (pair.syncEnrolled === syncId) this.service.pairings.delete(pair.pairingId)
      }
      this.incoming = null
      await this._releaseFence()
      await this._removeStateFiles()
    } else {
      throw fail('sync_not_found', '找不到该持续同步关系。', 404)
    }
    return this.getUiState()
  }

  async _removeStateFiles() {
    for (const file of [this.outgoingFile, this.incomingFile, this.keysFile, this.enrollmentFile]) {
      await rm(file, { force: true }).catch(() => {})
    }
    this._keys = null
    this.pendingEnrollment = null
  }

  _pathInside(parent, child) {
    if (typeof parent !== 'string' || typeof child !== 'string') return false
    const p = resolve(parent)
    const c = resolve(child)
    return c === p || c.startsWith(p.endsWith(sep) ? p : `${p}${sep}`)
  }

  async _postStatus(record) {
    const keys = this._outKeys(record)
    const aad = aadFor('sync-status', record.syncId, record.channelId)
    const sealed = sealJson(keys.seal, { protocol: PROTOCOL_VERSION }, aad)
    const response = await this.service._postTarget(record.target.address, record.target.port, '/v1/sync/status', {
      protocol: PROTOCOL_VERSION,
      sealed,
    }, { 'x-dsh-sync-channel': record.channelId }, 10_000)
    if (response.status !== 200) throw this.service._targetError(response, '目标端未返回持续同步状态。')
    let ack
    try {
      ack = openJson(keys.open, response.body?.sealed, aadFor('sync-status-ack', record.syncId, record.channelId))
    } catch {
      throw fail('invalid_sync_ack', '目标端持续同步状态响应未通过认证。', 502)
    }
    if (ack.protocol !== PROTOCOL_VERSION || !ack.state || ack.state.syncId !== record.syncId) {
      throw fail('invalid_sync_ack', '目标端持续同步状态响应无效。', 502)
    }
    this._markPeerReachable(record)
    if (ack.state.capabilities && typeof ack.state.capabilities === 'object') {
      record.peerCapabilities = { ...ack.state.capabilities }
    }
    return ack.state
  }

  _keysFor(record) {
    if (!this._keys || this._keys.channelId !== record.channelId) throw fail('sync_keys_missing', '本机缺少持续同步密钥，请重新建立同步。', 500)
    return this._keys
  }

  async _adoptTargetState(record, state) {
    const targetStates = Array.isArray(state.workspaces) ? state.workspaces : [{
      workspaceId: record.workspaces?.[0]?.workspaceId,
      files: state.files,
      directories: state.directories,
      sessions: state.sessions,
      targetWorkspaceId: state.targetWorkspaceId,
    }]
    if (record.workspaces?.length > 1 && !Array.isArray(state.workspaces)) {
      throw fail('invalid_sync_state', '目标端版本较旧，不能确认多工作区持续同步状态。', 502)
    }
    for (const local of record.workspaces ?? []) {
      const remote = targetStates.find(item => item.workspaceId === local.workspaceId)
      if (!remote || !Array.isArray(remote.files) || !Array.isArray(remote.directories) || !Array.isArray(remote.sessions)) {
        throw fail('invalid_sync_state', '目标端持续同步状态无效或缺少工作区基线。', 502)
      }
      local.files = remote.files
      local.directories = remote.directories
      local.sessions = remote.sessions
      local.targetWorkspaceId = remote.targetWorkspaceId ?? local.targetWorkspaceId ?? null
    }
    record.batchSeq = state.batchSeq
    if (state.lastSuccessAt) record.lastSuccessAt = state.lastSuccessAt
    record.updatedAt = iso(this.service.now())
    this._syncLegacyWorkspace(record)
  }

  async _captureGitBaselineForRoot(root) {
    const repos = await discoverGitRepositories(root)
    const baseline = []
    for (const repoPath of repos) {
      const fingerprint = await fingerprintGitRepository(join(root, ...repoPath.split('/')), {
        gitExecutable: this.service._gitExecutable,
        gitLongPathExecutable: this.service._gitLongPathExecutable,
      })
      baseline.push({
        repoPath,
        digest: fingerprint.digest,
        version: 3,
        headCommit: fingerprint.headCommit,
        files: fingerprint.fileRecords,
      })
    }
    return baseline
  }

  async _captureGitBaselines(manifest, record = this.incoming) {
    const baselines = new Map()
    for (const workspace of manifest.workspaces ?? []) {
      if (workspace.sync?.includeFiles !== true) continue
      if (typeof workspace.targetRootPath !== 'string' || !workspace.targetRootPath) continue
      const existing = this._workspaceState(record, workspace.workspaceId)?.gitRepositories ?? []
      const repos = new Map(existing.map(item => [item.repoPath, item]))
      for (const repo of workspace.gitRepositories ?? []) {
        // Repository-internal incremental entries can update the stored
        // per-file fingerprint records directly, avoiding a full re-read of
        // potentially multi-gigabyte ignored files on the target.
        const updated = this._updateIncrementalGitBaseline(repo, repos.get(String(repo.repoPath)))
        if (updated) {
          repos.set(String(repo.repoPath), updated)
          continue
        }
        // Only repositories included in this batch were applied/replaced.
        // Unchanged repositories keep their previous verified target baseline,
        // so an unrelated file change does not re-read every repository.
        const repository = join(workspace.targetRootPath, ...String(repo.repoPath).split('/'))
        const fingerprint = await fingerprintGitRepository(repository, {
          gitExecutable: this.service._gitExecutable,
          gitLongPathExecutable: this.service._gitLongPathExecutable,
        })
        repos.set(String(repo.repoPath), {
          repoPath: String(repo.repoPath),
          digest: fingerprint.digest,
          version: 3,
          headCommit: fingerprint.headCommit,
          files: fingerprint.fileRecords,
        })
      }
      baselines.set(workspace.workspaceId, [...repos.values()].sort((a, b) => a.repoPath < b.repoPath ? -1 : a.repoPath > b.repoPath ? 1 : 0))
    }
    return baselines
  }

  /**
   * Derive the new target-side Git fingerprint digest from the previous
   * verified per-file records plus the in-place file updates in this batch.
   * Returns null when the previous baseline has no file records (old state or
   * first incremental batch after an upgrade), in which case the caller
   * recomputes the full fingerprint once.
   */
  _updateIncrementalGitBaseline(repo, previous) {
    if (repo.incremental !== true || !previous || !Array.isArray(previous.files)) return null
    if (typeof previous.headCommit !== 'string' || previous.headCommit !== repo.headCommit) return null
    const files = new Map(previous.files.map(item => [String(item.path), item]))
    for (const file of repo.files ?? []) {
      files.set(String(file.path), {
        path: file.path,
        sha256: file.sha256,
        size: file.size,
        mode: file.mode,
      })
    }
    for (const deleted of repo.deletedFiles ?? []) {
      if (deleted.kind === 'tracked') files.set(String(deleted.path), { path: deleted.path, state: 'missing' })
      else files.delete(String(deleted.path))
    }
    const records = [...files.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
    const refs = (repo.refs ?? []).map(ref => `${ref.name}\0${ref.commit}`).sort()
    return {
      repoPath: String(repo.repoPath),
      digest: hashJson({ headCommit: repo.headCommit, refs, files: records }),
      version: 3,
      headCommit: repo.headCommit,
      files: records,
    }
  }

  async _clearPendingSnapshot(record) {
    if (!record?.pendingBatch) return
    const dir = record.pendingBatch.snapshotDir
    if (dir) {
      const resolved = resolve(dir)
      if (this._pathInside(this.service.snapshotsRoot, resolved)) await rm(resolved, { recursive: true, force: true }).catch(() => {})
    }
    record.pendingBatch = null
  }

  _backoff(record, error) {
    record.lastError = {
      code: error?.code ?? 'sync_failed',
      message: error?.message ?? String(error),
      at: iso(this.service.now()),
    }
    record.retryCount = (record.retryCount ?? 0) + 1
    const delay = Math.min(SYNC_RETRY_MAX_MS, 1000 * 2 ** Math.min(record.retryCount - 1, 5))
    record.retryAt = this.service.now() + delay
    record.updatedAt = iso(this.service.now())
  }

  _recordError(error) {
    const record = this.outgoing
    if (!record) return
    record.lastError = {
      code: error?.code ?? 'sync_failed',
      message: error?.message ?? String(error),
      at: iso(this.service.now()),
    }
  }

  _permanentError(error) {
    const code = error?.code
    // Conflicts that resending the same pending snapshot can never resolve.
    // Transient conditions (paused target, busy target, unavailable session
    // that may become appendable again) stay retryable with backoff.
    return code === 'sync_not_found' || code === 'sync_disabled' || code === 'sync_git_unsupported'
      || code === 'sync_session_history_diverged' || code === 'sync_target_state_behind' || code === 'sync_keys_missing'
      || code === 'sync_target_session_diverged' || code === 'sync_session_baseline_mismatch'
      || code === 'sync_target_live_rollback_requires_restart'
      || code === 'sync_session_mapping_conflict' || code === 'sync_delete_not_in_baseline'
      || code === 'sync_batch_stale' || code === 'sync_workspace_mismatch'
      || code === 'sync_target_root_mismatch' || code === 'sync_batch_mismatch'
  }

  _hasChanges(manifest) {
    for (const workspace of manifest.workspaces ?? []) {
      if ((workspace.regularFiles?.length ?? 0) > 0) return true
      if ((workspace.gitRepositories?.length ?? 0) > 0) return true
      if ((workspace.sessions?.length ?? 0) > 0) return true
      if ((workspace.sync?.deletedFiles?.length ?? 0) > 0) return true
      if ((workspace.sync?.archiveChanges?.length ?? 0) > 0) return true
      if (workspace.sync?.includeFiles === true) {
        const before = this._workspaceState(this.outgoing, workspace.workspaceId)?.directories ?? []
        const after = workspace.directories ?? []
        if (before.length !== after.length || before.some((value, index) => value !== after[index])) return true
      }
    }
    return false
  }

  _ensureGitProbeBaselines(record) {
    if (!record || record.gitBaselineVersion === 1 || record.pendingBatch) return Promise.resolve(false)
    if (this._gitBootstrapPromise) return this._gitBootstrapPromise
    const now = this.service.now()
    if (this._lastGitBootstrapAttemptAt > 0 && now - this._lastGitBootstrapAttemptAt < 30_000) {
      return Promise.resolve(false)
    }
    this._lastGitBootstrapAttemptAt = now
    const promise = this._bootstrapGitProbeBaselines(record)
      .catch(error => {
        this._log('warn', '[dsh-lan-migration] could not bootstrap Git probe baselines:', error)
        return false
      })
      .finally(() => { if (this._gitBootstrapPromise === promise) this._gitBootstrapPromise = null })
    this._gitBootstrapPromise = promise
    return promise
  }

  /**
   * Upgrade the source-side Git baseline from probe-only (version 1) to the
   * per-file worktree baseline used by repository-internal incremental sync.
   * Repositories that still match their last successfully synced probe are
   * adopted without reading file contents; changed repositories keep their
   * old baseline and are handled by the normal capture (one full replacement).
   */
  _ensureGitFileBaselines(record) {
    if (!record || record.pendingBatch) return Promise.resolve(false)
    if (!this._gitFileIncremental(record)) return Promise.resolve(false)
    const pending = (record.workspaces ?? []).some(workspace =>
      (workspace.gitRepositories ?? []).some(repo => typeof repo.probeDigest === 'string'
        && !(repo.version === 2 && Array.isArray(repo.files))))
    if (!pending) return Promise.resolve(false)
    if (this._gitFileBootstrapPromise) return this._gitFileBootstrapPromise
    const now = this.service.now()
    if (this._lastGitFileBootstrapAttemptAt > 0 && now - this._lastGitFileBootstrapAttemptAt < 30_000) {
      return Promise.resolve(false)
    }
    this._lastGitFileBootstrapAttemptAt = now
    const promise = this._bootstrapGitFileBaselines(record)
      .catch(error => {
        this._log('warn', '[dsh-lan-migration] could not bootstrap Git file baselines:', error)
        return false
      })
      .finally(() => { if (this._gitFileBootstrapPromise === promise) this._gitFileBootstrapPromise = null })
    this._gitFileBootstrapPromise = promise
    return promise
  }

  async _bootstrapGitFileBaselines(record) {
    if (this.outgoing !== record || this._closed || !record || record.pendingBatch) return false
    let changed = false
    for (const workspace of record.workspaces ?? []) {
      const existing = new Map((workspace.gitRepositories ?? []).map(item => [item.repoPath, item]))
      let workspaceChanged = false
      for (const [repoPath, baseline] of existing) {
        if (baseline.version === 2 && Array.isArray(baseline.files)) continue
        if (typeof baseline.probeDigest !== 'string' || typeof repoPath !== 'string') continue
        const absolute = join(workspace.sourceRoot, ...repoPath.split('/'))
        let probe
        try {
          probe = await probeGitRepository(absolute, {
            gitExecutable: this.service._gitExecutable,
            gitLongPathExecutable: this.service._gitLongPathExecutable,
          })
        } catch (error) {
          this._log('warn', '[dsh-lan-migration] could not probe a Git repository for its incremental baseline:', error)
          continue
        }
        if (this.outgoing !== record || record.pendingBatch) return false
        if (probe.digest !== baseline.probeDigest || probe.overlayUnsupported || probe.indexDirty === true) continue
        existing.set(repoPath, {
          ...baseline,
          version: 2,
          gitStateDigest: probe.gitStateDigest,
          files: probe.overlay.map(entry => entry.state === 'missing'
            ? { path: entry.path, kind: entry.kind, state: 'missing' }
            : {
              path: entry.path, kind: entry.kind, size: entry.size,
              mtimeMs: entry.mtimeMs, ctimeMs: entry.ctimeMs, mode: entry.mode,
            }),
        })
        workspaceChanged = true
      }
      if (workspaceChanged) {
        workspace.gitRepositories = [...existing.values()].sort((a, b) => a.repoPath < b.repoPath ? -1 : a.repoPath > b.repoPath ? 1 : 0)
        changed = true
      }
    }
    if (changed) {
      record.updatedAt = iso(this.service.now())
      await this._saveOutgoing()
    }
    return changed
  }

  /**
   * Upgrade path for relationships created before 0.16.17 stored source-side
   * Git probe baselines. The old code captured every repository in every
   * barrier, so a new deployment would otherwise repeat that huge upload once
   * more. Compare each repository with the target's already verified content
   * fingerprint; only repositories whose source currently matches that
   * baseline are adopted. Changed or target-unknown repositories keep no probe
   * baseline and are therefore captured by the normal incremental snapshot.
   */
  async _bootstrapGitProbeBaselines(record) {
    if (this.outgoing !== record || !record || record.pendingBatch) return false
    let discovered
    try {
      discovered = await Promise.all((record.workspaces ?? []).map(async workspace => ({
        workspace,
        repos: await discoverGitRepositories(workspace.sourceRoot),
      })))
    } catch (error) {
      this._log('warn', '[dsh-lan-migration] could not discover Git repositories while bootstrapping baselines:', error)
      return false
    }
    if (this.outgoing !== record) return false
    const hasAnyRepo = discovered.some(item => item.repos.length > 0)
    const everyRepoHasProbe = discovered.every(item => item.repos.every(repoPath =>
      (item.workspace.gitRepositories ?? []).some(repo => repo.repoPath === repoPath && typeof repo.probeDigest === 'string')))
    // Normal steady state after the first 0.16.17+ batch (or any already
    // bootstrapped relationship): no target round-trip or fingerprinting is
    // needed just to mark the baseline format as initialized.
    if (!hasAnyRepo || everyRepoHasProbe) {
      record.gitBaselineVersion = 1
      record.updatedAt = iso(this.service.now())
      await this._saveOutgoing()
      return false
    }
    const state = await this._postStatus(record)
    if (this.outgoing !== record) return false
    if (state.batchSeq !== record.batchSeq) return false
    const targetWorkspaces = new Map((state.workspaces ?? []).map(workspace => [workspace.workspaceId, workspace]))
    let targetInfoMissing = false
    let adopted = 0
    for (const { workspace, repos } of discovered) {
      if (repos.length === 0) continue
      const target = targetWorkspaces.get(workspace.workspaceId)
      if (!target || !Array.isArray(target.gitRepositories)) {
        targetInfoMissing = true
        continue
      }
      const targetDigests = new Map(target.gitRepositories.map(repo => [String(repo.repoPath), typeof repo.digest === 'string' ? repo.digest : '']))
      const existing = new Map((workspace.gitRepositories ?? []).map(repo => [repo.repoPath, repo]))
      let workspaceChanged = false
      for (const repoPath of repos) {
        const current = existing.get(repoPath)
        if (current && typeof current.probeDigest === 'string') continue
        const targetDigest = targetDigests.get(repoPath)
        if (!targetDigest) continue
        const absolute = join(workspace.sourceRoot, ...repoPath.split('/'))
        try {
          const probe = await probeGitRepository(absolute, {
            gitExecutable: this.service._gitExecutable,
            gitLongPathExecutable: this.service._gitLongPathExecutable,
          })
          const fingerprint = await fingerprintGitRepository(absolute, {
            gitExecutable: this.service._gitExecutable,
            gitLongPathExecutable: this.service._gitLongPathExecutable,
          })
          if (fingerprint.digest !== targetDigest) continue
          existing.set(repoPath, { repoPath, probeDigest: probe.digest, version: 1 })
          workspaceChanged = true
          adopted++
        } catch (error) {
          targetInfoMissing = true
          this._log('warn', '[dsh-lan-migration] could not compare a Git repository with the target baseline:', error)
        }
        if (this.outgoing !== record) return false
      }
      if (workspaceChanged) {
        workspace.gitRepositories = [...existing.values()].sort((a, b) => a.repoPath < b.repoPath ? -1 : a.repoPath > b.repoPath ? 1 : 0)
      }
    }
    if (this.outgoing !== record) return false
    if (!targetInfoMissing) record.gitBaselineVersion = 1
    if (adopted > 0 || record.gitBaselineVersion === 1) {
      record.updatedAt = iso(this.service.now())
      await this._saveOutgoing()
    }
    return adopted > 0
  }

  async _probeSourceChanges(record) {
    try {
      return await probeSyncSourceChanges({
        plan: record.plan,
        decision: record.decision,
        record,
        gitExecutable: this.service._gitExecutable,
        gitLongPathExecutable: this.service._gitLongPathExecutable,
      })
    } catch (error) {
      this._log('warn', '[dsh-lan-migration] could not probe source changes; forcing a reconcile:', error)
      return { changed: true, reason: 'probe_failed' }
    }
  }

  /**
   * True when a session in the selected closure or its archive flag differs
   * from the source baseline. Checking event counts and archive state avoids
   * creating an empty session-only snapshot on every idle sync tick.
   */
  async _probeSessionChanges(record, activeIds) {
    const source = this.service._session
    if (!source || typeof source.listSnapshots !== 'function' || typeof source.getWorkspaceRoots !== 'function') return true
    try {
      const snapshots = await source.listSnapshots()
      const archiveSupported = typeof source.getArchivedSessionIds === 'function'
      const archivedIds = new Set(archiveSupported ? (await source.getArchivedSessionIds()).map(String) : [])
      for (const workspace of record.workspaces ?? []) {
        const baseline = new Map((workspace.sessions ?? []).map(item => [item.sourceSessionId, item]))
        const rootIds = await source.getWorkspaceRoots(workspace.workspaceId)
        const closure = resolveSessionClosure(rootIds, snapshots, { strict: true })
        for (const item of closure.sessions) {
          const id = item.snapshot.header.id
          if (activeIds.has(id)) continue
          const base = baseline.get(id)
          if (!base) return true
          if (Number.isSafeInteger(item.snapshot.eventCount) && item.snapshot.eventCount !== base.sourceEvents) return true
          if (archiveSupported && archivedIds.has(id) !== (base.archived === true)) return true
        }
      }
      return false
    } catch (error) {
      this._log('warn', '[dsh-lan-migration] could not probe session changes; falling back to a snapshot:', error)
      return true
    }
  }

  _snapshotSyncSpec(record, batchId, includeFiles, activeSessionIds) {
    const first = record.workspaces?.[0] ?? {}
    const workspaceBaselines = new Map((record.workspaces ?? []).map(workspace => [workspace.workspaceId, {
      baselineFiles: workspace.files ?? [],
      sessionBaseline: new Map((workspace.sessions ?? []).map(item => [item.sourceSessionId, item])),
      gitBaseline: new Map((workspace.gitRepositories ?? []).map(item => [item.repoPath, item])),
    }]))
    // Reuse previously mapped target sessions after a relationship is removed
    // and rebuilt for the same peer device + target root. The relationship
    // baseline is empty in that case, so lineage supplies the old target IDs.
    const targetFingerprint = typeof record.target?.fingerprint === 'string' ? record.target.fingerprint : ''
    const reuseTargetIds = new Map()
    if (targetFingerprint) {
      for (const workspace of record.workspaces ?? []) {
        const targetRoot = String(workspace.targetRoot ?? '')
        for (const entry of this._lineage?.sessions ?? []) {
          if (entry.targetFingerprint !== targetFingerprint && entry.targetFingerprint !== '') continue
          if (lineageRootKey(entry.targetRoot) !== lineageRootKey(targetRoot)) continue
          reuseTargetIds.set(`${workspace.workspaceId}\0${entry.sourceSessionId}`, entry.targetSessionId)
        }
      }
    }
    return {
      syncId: record.syncId,
      batchSeq: record.batchSeq + 1,
      batchId,
      requestId: batchId,
      includeFiles,
      baselineFiles: first.files ?? [],
      sessionBaseline: workspaceBaselines.get(first.workspaceId)?.sessionBaseline ?? new Map(),
      workspaceBaselines,
      activeSessionIds,
      reuseTargetIds,
      gitFileIncremental: this._gitFileIncremental(record),
    }
  }

  async _createSyncSnapshot(record, batchId, includeFiles, activeSessionIds, signal = null) {
    const svc = this.service
    if (signal?.aborted) throw fail('snapshot_cancelled', '快照已取消。')
    // A startup cleanup must never race a newly created snapshot.
    if (this._pruningSnapshots) await this._pruningSnapshots.catch(() => {})
    const sync = this._snapshotSyncSpec(record, batchId, includeFiles, activeSessionIds)
    this._progress = {
      phase: 'snapshotting',
      batchId,
      mode: includeFiles ? 'barrier' : 'hot-sessions',
      filesDone: 0,
      bytesDone: 0,
      bytesTotal: null,
      current: null,
      startedAt: iso(svc.now()),
    }
    const spec = {
      plan: record.plan,
      decision: record.decision,
      dataDir: svc.dataDir,
      snapshotsRoot: svc.snapshotsRoot,
      gitExecutable: svc._gitExecutable,
      gitLongPathExecutable: svc._gitLongPathExecutable,
      now: svc._now,
      sessionSource: svc._session,
      sync,
      onProgress: progress => {
        if (progress.phase === 'snapshotting' || progress.phase === 'snapshot_ready') {
          this._progress = {
            ...this._progress,
            phase: 'snapshotting',
            batchId,
            mode: includeFiles ? 'barrier' : 'hot-sessions',
            filesDone: progress.filesDone ?? 0,
            bytesDone: progress.bytesDone ?? 0,
            bytesTotal: progress.bytesTotal ?? null,
            current: progress.current ?? null,
          }
        }
      },
    }
    if (signal) spec.signal = signal
    try {
      return await svc._createSnapshot(spec)
    } catch (error) {
      // The directory is not referenced by a pending batch yet. Remove both
      // cancelled captures and failed partial captures instead of leaving
      // unreferenced sync snapshots behind.
      if (typeof svc.snapshotsRoot === 'string' && svc.snapshotsRoot) {
        await rm(join(svc.snapshotsRoot, batchId), { recursive: true, force: true }).catch(() => {})
      }
      if (signal?.aborted) throw fail('snapshot_cancelled', '快照已取消。')
      throw error
    }
  }

  async _loadPendingSnapshot(record) {
    const pending = record.pendingBatch
    if (!pending?.snapshotDir) return null
    const dir = resolve(pending.snapshotDir)
    if (!this._pathInside(this.service.snapshotsRoot, dir)) throw fail('sync_pending_invalid', '待重试快照路径不在快照根目录内。', 500)
    let manifest
    try {
      manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'))
    } catch {
      return null
    }
    const manifestHash = hashJson(manifest)
    if (manifestHash !== pending.manifestHash || manifest.migrationId !== pending.batchId || manifest.sync?.batchSeq !== pending.batchSeq) {
      throw fail('sync_pending_invalid', '待重试快照与同步游标不一致。', 500)
    }
    return { manifest, manifestHash, snapshotDir: dir, blobsDir: join(dir, 'blobs') }
  }

  async _waitForRateLimit(record, retryAfterMs) {
    const delay = Math.min(
      Number.isFinite(retryAfterMs) ? Math.max(0, retryAfterMs) : SYNC_CHUNK_RATE_FALLBACK_MS,
      5 * 60_000,
    )
    const until = Date.now() + delay
    for (;;) {
      if (this._closed || this.outgoing !== record) {
        throw fail('sync_upload_cancelled', '持续同步已停止，分块等待重试被中止。', 409)
      }
      const remaining = until - Date.now()
      if (remaining <= 0) return
      await new Promise(resolve => setTimeout(resolve, Math.min(remaining, 250)))
    }
  }

  async _pushSnapshot(record, batch) {
    const svc = this.service
    const keys = this._outKeys(record)
    const { manifest, manifestHash, blobsDir } = batch
    const batchId = manifest.migrationId
    const syncId = record.syncId
    const channelId = record.channelId
    const headers = {
      'x-dsh-sync-channel': channelId,
      'x-dsh-sync-batch': batchId,
      'x-dsh-manifest-hash': manifestHash,
    }
    const beginAad = aadFor('sync-begin', syncId, channelId, batchId, manifestHash)
    const beginSeal = sealJson(keys.seal, { protocol: PROTOCOL_VERSION, manifest }, beginAad)
    let response
    try {
      response = await svc._postTarget(record.target.address, record.target.port, '/v1/sync/begin', {
        protocol: PROTOCOL_VERSION,
        sealed: beginSeal,
      }, headers, 30_000)
    } catch (error) {
      throw fail('sync_begin_failed', `持续同步连接失败：${error?.message ?? '目标端不可达'}`, error?.status ?? 502)
    }
    if (response.status !== 200) throw svc._targetError(response, '目标端未接受持续同步批次。')
    let ack
    try {
      ack = openJson(keys.open, response.body?.sealed, aadFor('sync-begin-ack', syncId, channelId, batchId, manifestHash))
    } catch {
      throw fail('invalid_sync_ack', '目标端同步批次响应未通过认证。', 502)
    }
    if (ack.protocol !== PROTOCOL_VERSION || ack.accepted !== true || ack.batchId !== batchId) {
      throw fail('invalid_sync_ack', '目标端同步批次响应无效。', 502)
    }
    if (ack.status === 'done' && ack.result) return ack.result
    if (ack.status !== 'receiving') throw fail('sync_batch_busy', `目标端批次状态为 ${ack.status}。`, 409)
    const progressMap = ack.progress && typeof ack.progress === 'object' ? ack.progress : {}
    let bytesDone = 0
    let blobsDone = 0
    for (const blob of manifest.blobs) {
      const received = Number.isInteger(progressMap[blob.id]) && progressMap[blob.id] >= 0 && progressMap[blob.id] <= blob.size
        ? progressMap[blob.id] : 0
      bytesDone += received
      if (received === blob.size) blobsDone += 1
    }
    this._progress = {
      phase: 'uploading',
      batchId,
      mode: batch.snapshotDir ? undefined : undefined,
      bytesDone,
      bytesTotal: manifest.totals.bytes,
      blobsDone,
      blobsTotal: manifest.blobs.length,
      startedAt: iso(this.service.now()),
    }
    for (const blob of manifest.blobs) {
      let offset = Number.isInteger(progressMap[blob.id]) && progressMap[blob.id] >= 0 && progressMap[blob.id] <= blob.size
        ? progressMap[blob.id] : 0
      if (offset === blob.size) continue
      const handle = await open(join(blobsDir, blob.id), 'r')
      try {
        while (offset < blob.size) {
          const length = Math.min(svc._chunkBytes, blob.size - offset)
          const buffer = Buffer.allocUnsafe(length)
          let readTotal = 0
          while (readTotal < length) {
            const result = await handle.read(buffer, readTotal, length - readTotal, offset + readTotal)
            if (result.bytesRead <= 0) throw fail('snapshot_corrupt', '同步快照 blob 长度小于清单记录。', 500)
            readTotal += result.bytesRead
          }
          const chunkSha = sha256Hex(buffer)
          const chunkAad = aadFor('sync-chunk', syncId, channelId, batchId, blob.id, String(offset), chunkSha)
          const sealedChunk = sealBytes(keys.seal, buffer, chunkAad)
          let chunkResponse
          let rateWaits = 0
          let networkRetries = 0
          for (;;) {
            try {
              chunkResponse = await svc._postTarget(record.target.address, record.target.port, '/v1/sync/chunk', sealedChunk, {
                ...headers,
                'x-dsh-blob-id': blob.id,
                'x-dsh-offset': String(offset),
                'x-dsh-protocol': String(PROTOCOL_VERSION),
                'x-dsh-chunk-sha256': chunkSha,
              }, 30_000)
            } catch (error) {
              if (networkRetries >= SYNC_CHUNK_NETWORK_RETRIES) {
                throw fail('sync_upload_failed',
                  `持续同步分块上传失败（已重试 ${networkRetries} 次）：${error?.message ?? '网络错误'}`,
                  error?.status ?? 502)
              }
              const delay = Math.min(SYNC_CHUNK_NETWORK_MAX_MS,
                SYNC_CHUNK_NETWORK_BASE_MS * 2 ** networkRetries)
              networkRetries += 1
              this._log('warn',
                `[dsh-lan-migration] sync chunk upload interrupted; retrying ${networkRetries}/${SYNC_CHUNK_NETWORK_RETRIES} after ${delay}ms:`,
                error)
              await this._waitForRateLimit(record, delay)
              continue
            }
            if (chunkResponse.status === 200) break
            const rejected = svc._targetError(chunkResponse, '目标端拒绝了同步分块。')
            if (rejected.code === 'rate_limited' && chunkResponse.status === 429 && rateWaits < SYNC_CHUNK_RATE_RETRIES) {
              rateWaits += 1
              // The target rejected this chunk before writing it. Wait for the
              // rate window, then resend exactly this client's same offset.
              await this._waitForRateLimit(record, rejected.retryAfterMs)
              continue
            }
            throw rejected
          }
          let chunkAck
          try {
            chunkAck = openJson(keys.open, chunkResponse.body?.sealed, aadFor('sync-chunk-ack', syncId, channelId, batchId, blob.id, String(offset)))
          } catch {
            throw fail('invalid_sync_ack', '目标端同步分块确认未通过认证。', 502)
          }
          if (chunkAck.protocol !== PROTOCOL_VERSION || chunkAck.batchId !== batchId || chunkAck.blobId !== blob.id
            || !Number.isInteger(chunkAck.blobReceived) || chunkAck.blobReceived !== offset + length) {
            throw fail('invalid_sync_ack', '目标端同步分块确认无效。', 502)
          }
          offset = chunkAck.blobReceived
          bytesDone += length
          if (offset === blob.size) blobsDone += 1
          if (this._progress) {
            this._progress.bytesDone = bytesDone
            this._progress.blobsDone = blobsDone
          }
        }
      } finally {
        await handle.close().catch(() => {})
      }
    }
    if (this._progress) {
      this._progress.phase = 'applying'
      this._progress.stage = 'waiting'
      this._progress.bytesDone = manifest.totals.bytes
      this._progress.blobsDone = manifest.blobs.length
      this._progress.startedAt = iso(this.service.now())
    }
    const completeAad = aadFor('sync-complete', syncId, channelId, batchId, manifestHash)
    const completeSeal = sealJson(keys.seal, { protocol: PROTOCOL_VERSION }, completeAad)
    let completeResponse
    let followApply = true
    let progressTimer = null
    const followTargetApply = async () => {
      if (!followApply || this.outgoing !== record) return
      try {
        const targetState = await this._postStatus(record)
        if (!followApply || this.outgoing !== record || this._progress?.batchId !== batchId) return
        const targetProgress = targetState?.progress
        if (targetProgress && targetProgress.batchId === batchId && targetProgress.phase === 'applying') {
          this._progress.stage = targetProgress.stage ?? 'verifying'
          for (const key of [
            'bytesDone', 'bytesTotal', 'filesDone', 'filesTotal',
            'sessionsDone', 'sessionsTotal', 'attachmentsDone', 'attachmentsTotal', 'current',
          ]) {
            if (targetProgress[key] !== undefined && targetProgress[key] !== null) this._progress[key] = targetProgress[key]
          }
        }
      } catch {
        // Apply progress is advisory; the actual completion response remains authoritative.
      }
      if (followApply && this.outgoing === record) {
        progressTimer = setTimeout(followTargetApply, SYNC_APPLY_PROGRESS_POLL_MS)
      }
    }
    progressTimer = setTimeout(followTargetApply, SYNC_APPLY_PROGRESS_FIRST_MS)
    try {
      completeResponse = await svc._postTarget(record.target.address, record.target.port, '/v1/sync/complete', {
        protocol: PROTOCOL_VERSION,
        sealed: completeSeal,
      }, headers, svc._restoreTimeoutMs)
    } catch (error) {
      throw fail('sync_complete_failed', `目标端同步应用未返回结果：${error?.message ?? '网络错误'}`, error?.status ?? 502)
    } finally {
      followApply = false
      if (progressTimer) clearTimeout(progressTimer)
    }
    if (completeResponse.status !== 200) throw svc._targetError(completeResponse, '目标端未返回同步应用结果。')
    let completeAck
    try {
      completeAck = openJson(keys.open, completeResponse.body?.sealed, aadFor('sync-complete-ack', syncId, channelId, batchId, manifestHash))
    } catch {
      throw fail('invalid_sync_ack', '目标端同步应用结果未通过认证。', 502)
    }
    if (completeAck.protocol !== PROTOCOL_VERSION || !completeAck.result || !['done', 'failed'].includes(completeAck.result.status)) {
      throw fail('invalid_sync_ack', '目标端同步应用结果无效。', 502)
    }
    this._markPeerReachable(record)
    return completeAck.result
  }

  _sessionResultMap(result) {
    return new Map((result?.sessionMigration?.sessions ?? []).map(item => [item.sourceSessionId, item]))
  }

  _workspaceResult(result, workspaceId) {
    return (result?.sessionMigration?.workspaces ?? []).find(item => item.sourceWorkspaceId === workspaceId)
  }

  _rememberCommittedGitBaselines(record, manifest) {
    for (const workspace of manifest.workspaces ?? []) {
      if (workspace.sync?.includeFiles !== true) continue
      const state = this._workspaceState(record, workspace.workspaceId)
      if (!state) continue
      const repos = new Map((state.gitRepositories ?? []).map(item => [item.repoPath, item]))
      for (const repo of workspace.gitRepositories ?? []) {
        if (typeof repo.repoPath !== 'string' || typeof repo.probeDigest !== 'string') continue
        if (repo.baseline && Array.isArray(repo.baseline.files) && typeof repo.baseline.gitStateDigest === 'string') {
          repos.set(repo.repoPath, {
            repoPath: repo.repoPath,
            probeDigest: repo.probeDigest,
            version: 2,
            gitStateDigest: repo.baseline.gitStateDigest,
            files: repo.baseline.files,
          })
        } else {
          repos.set(repo.repoPath, { repoPath: repo.repoPath, probeDigest: repo.probeDigest, version: 1 })
        }
      }
      state.gitRepositories = [...repos.values()].sort((a, b) => a.repoPath < b.repoPath ? -1 : a.repoPath > b.repoPath ? 1 : 0)
    }
  }

  _commitOutgoing(record, manifest, result) {
    const sessionResults = this._sessionResultMap(result)
    for (const workspace of manifest.workspaces ?? []) {
      const state = this._workspaceState(record, workspace.workspaceId)
      if (!state) throw fail('sync_workspace_mismatch', '同步批次工作区与授权关系不一致。', 502)
      const wsResult = this._workspaceResult(result, workspace.workspaceId)
      if (wsResult?.targetWorkspaceId) state.targetWorkspaceId = wsResult.targetWorkspaceId
      if (workspace.sync?.includeFiles === true) {
        state.files = workspace.sync.baselineFiles ?? []
        state.directories = workspace.directories ?? []
      }
      const sessions = new Map((state.sessions ?? []).map(item => [item.sourceSessionId, item]))
      for (const item of workspace.sessions ?? []) {
        const mapped = sessionResults.get(item.sourceSessionId)
        if (!mapped) throw fail('sync_session_result_missing', `目标端未返回会话 ${item.sourceSessionId} 的同步结果。`, 502)
        const previous = sessions.get(item.sourceSessionId)
        const markerPositions = Array.isArray(mapped.markerPositions)
          ? mapped.markerPositions.filter(Number.isSafeInteger)
          : (Array.isArray(previous?.markerPositions) ? previous.markerPositions : [])
        const sourceMarkerPositions = Array.isArray(mapped.sourceMarkerPositions)
          ? mapped.sourceMarkerPositions.filter(Number.isSafeInteger)
          : (Array.isArray(previous?.sourceMarkerPositions) ? previous.sourceMarkerPositions : [])
        sessions.set(item.sourceSessionId, {
          sourceSessionId: item.sourceSessionId,
          targetSessionId: mapped.targetSessionId ?? item.targetSessionId,
          sourceEvents: item.sync.sourceEvents,
          sourceHash: item.sync.sourceHash,
          targetEvents: mapped.localBaselineEvents,
          targetHash: mapped.localEventsHash,
          root: item.root === true,
          archived: typeof item.archived === 'boolean' ? item.archived : previous?.archived === true,
          markerPositions,
          sourceMarkerPositions,
        })
      }
      for (const change of workspace.sync?.archiveChanges ?? []) {
        const previous = sessions.get(change.sourceSessionId)
        if (!previous || previous.targetSessionId !== change.targetSessionId) continue
        sessions.set(change.sourceSessionId, { ...previous, archived: change.archived === true })
      }
      state.sessions = [...sessions.values()]
    }
    this._rememberCommittedGitBaselines(record, manifest)
    record.batchSeq = manifest.sync.batchSeq
    record.lastSuccessAt = iso(this.service.now())
    record.lastBatchDurationMs = record.pendingBatch?.startedAt
      ? Math.max(0, this.service.now() - Date.parse(record.pendingBatch.startedAt))
      : null
    record.lastLatencyMs = record.lastBatchDurationMs
    record.lastError = null
    record.retryAt = 0
    record.retryCount = 0
    record.updatedAt = iso(this.service.now())
    this._syncLegacyWorkspace(record)
  }

  /**
   * Remember source→target session IDs per peer device and target root.
   * This file survives removeSync, so a rebuilt relationship for the same pair
   * and target root can reuse its old target sessions instead of creating
   * same-titled duplicates in the target workspace.
   */
  async _rememberLineage(record) {
    const targetFingerprint = typeof record.target?.fingerprint === 'string' ? record.target.fingerprint : ''
    if (!targetFingerprint) return
    let changed = false
    const now = iso(this.service.now())
    for (const workspace of record.workspaces ?? []) {
      const targetRoot = String(workspace.targetRoot ?? '')
      for (const item of workspace.sessions ?? []) {
        if (typeof item.sourceSessionId !== 'string' || typeof item.targetSessionId !== 'string') continue
        if (!targetRoot) continue
        let entry = this._lineage.sessions.find(candidate => candidate.sourceSessionId === item.sourceSessionId
          && (candidate.targetFingerprint === targetFingerprint || candidate.targetFingerprint === '')
          && lineageRootKey(candidate.targetRoot) === lineageRootKey(targetRoot))
        if (!entry) {
          entry = {
            sourceSessionId: item.sourceSessionId,
            targetSessionId: item.targetSessionId,
            targetRoot,
            targetFingerprint,
            targetWorkspaceId: workspace.targetWorkspaceId ?? null,
            updatedAt: now,
          }
          this._lineage.sessions.push(entry)
          changed = true
        } else if (entry.targetFingerprint !== targetFingerprint
          || entry.targetSessionId !== item.targetSessionId
          || entry.targetWorkspaceId !== (workspace.targetWorkspaceId ?? null)) {
          entry.targetFingerprint = targetFingerprint
          entry.targetSessionId = item.targetSessionId
          entry.targetWorkspaceId = workspace.targetWorkspaceId ?? null
          entry.updatedAt = now
          changed = true
        }
      }
    }
    if (changed) {
      this._lineage.version = 1
      this._lineage.updatedAt = now
      await this._writeJson(this.lineageFile, this._lineage)
    }
  }

  // ------------------------------------------------------------------------
  // M2 short-downtime cutover + M3 direction flip
  // ------------------------------------------------------------------------

  _cutoverActive(record) {
    return Boolean(record?.cutover && CUTOVER_ACTIVE_STATES.has(record.cutover.state))
  }

  _markerList(value) {
    return (Array.isArray(value) ? value : [])
      .filter(item => Number.isSafeInteger(item) && item >= 0)
      .sort((a, b) => a - b)
  }

  _swapSession(item, extra = null) {
    const oldTargetMarkers = this._markerList(item.markerPositions)
    const oldSourceMarkers = this._markerList(item.sourceMarkerPositions)
    const canonical = item.targetEvents - oldTargetMarkers.length
    const extraCount = Number.isSafeInteger(extra?.extraCount) ? extra.extraCount : 0
    const extraPosition = Number.isSafeInteger(extra?.canonicalPosition) ? extra.canonicalPosition : canonical
    return {
      sourceSessionId: item.targetSessionId,
      targetSessionId: item.sourceSessionId,
      sourceEvents: item.targetEvents + extraCount,
      sourceHash: extraCount > 0 ? extra.hash : item.targetHash,
      targetEvents: item.sourceEvents,
      targetHash: item.sourceHash,
      root: item.root === true,
      ...(item.archived === undefined ? {} : { archived: item.archived === true }),
      markerPositions: oldSourceMarkers,
      sourceMarkerPositions: [...oldTargetMarkers, ...Array(extraCount).fill(extraPosition)].sort((a, b) => a - b),
    }
  }

  _swapSessions(sessions, extras = null) {
    return (sessions ?? []).map(item => this._swapSession(item, extras?.get?.(item.targetSessionId) ?? null))
  }

  _sessionsDigest(sessions) {
    return hashJson([...(sessions ?? [])]
      .slice()
      .sort((a, b) => String(a.sourceSessionId).localeCompare(String(b.sourceSessionId)))
      .map(item => ({
        sourceSessionId: item.sourceSessionId,
        targetSessionId: item.targetSessionId,
        sourceEvents: item.sourceEvents,
        sourceHash: item.sourceHash,
        targetEvents: item.targetEvents,
        targetHash: item.targetHash,
        root: item.root === true,
        archived: item.archived === true,
        markerPositions: this._markerList(item.markerPositions),
        sourceMarkerPositions: this._markerList(item.sourceMarkerPositions),
      })))
  }

  _remoteBaselineMatches(record, state) {
    if (state.batchSeq !== record.batchSeq) return false
    const localWorkspaces = record.workspaces ?? []
    if (Array.isArray(state.workspaces)) {
      if (state.workspaces.length !== localWorkspaces.length) return false
      const remoteById = new Map(state.workspaces.map(item => [item.workspaceId, item]))
      return localWorkspaces.every(local => {
        const remote = remoteById.get(local.workspaceId)
        return Boolean(remote)
          && hashJson(remote.files ?? []) === hashJson(local.files ?? [])
          && hashJson(remote.directories ?? []) === hashJson(local.directories ?? [])
          && this._sessionsDigest(remote.sessions) === this._sessionsDigest(local.sessions)
      })
    }
    return hashJson(state.files ?? []) === hashJson(record.files ?? [])
      && hashJson(state.directories ?? []) === hashJson(record.directories ?? [])
      && this._sessionsDigest(state.sessions) === this._sessionsDigest(record.sessions)
  }

  async _abortRemoteCutover(record, requestId) {
    const keys = this._outKeys(record)
    const aad = aadFor('sync-cutover-abort', record.syncId, record.channelId, requestId)
    const sealed = sealJson(keys.seal, { protocol: PROTOCOL_VERSION, requestId }, aad)
    const response = await this.service._postTarget(record.target.address, record.target.port, '/v1/sync/cutover/abort', {
      protocol: PROTOCOL_VERSION,
      sealed,
    }, {
      'x-dsh-sync-channel': record.channelId,
      'x-dsh-cutover-request': requestId,
    }, 10_000)
    if (response.status !== 200) {
      // A missing relation means there is nothing left to cancel. A committed
      // flip is never cancelable and is reported as an error to the caller.
      const error = this.service._targetError(response, '目标端未确认取消切换。')
      if (error.code === 'sync_not_found') return
      throw error
    }
    let ack
    try {
      ack = openJson(keys.open, response.body?.sealed, aadFor('sync-cutover-abort-ack', record.syncId, record.channelId, requestId))
    } catch {
      throw fail('invalid_sync_ack', '目标端取消切换响应未通过认证。', 502)
    }
    if (ack.protocol !== PROTOCOL_VERSION || ack.accepted !== true || ack.requestId !== requestId) {
      throw fail('invalid_sync_ack', '目标端取消切换响应无效。', 502)
    }
  }

  _cutoverRequestReady(record, syncId) {
    if (!record || record.syncId !== syncId) throw fail('sync_not_found', '找不到本机作为源端的持续同步关系。', 404)
    if (record.fenced === true) throw fail('sync_fenced', '本机是待命备机，不能发起切换。', 409)
    if (record.paused) throw fail('sync_paused', '请先继续持续同步，再请求切换。', 409)
    if (record.lastError) throw fail('sync_cutover_not_ready', '持续同步最近一次检查有错误；请先排除错误再切换。', 409)
    if (record.pendingBatch) throw fail('sync_pending_batch', '持续同步还有待确认批次，请稍后再请求切换。', 409)
    if (record.cutover) {
      if (CUTOVER_ACTIVE_STATES.has(record.cutover.state)) throw fail('sync_cutover_pending', '已有一个切换请求正在处理中。', 409)
      throw fail('sync_cutover_clear_required', '请先清除上一次失败的切换请求。', 409)
    }
    if (!record.lastSuccessAt || (record.workspaces ?? []).length === 0
      || (record.workspaces ?? []).some(item => !item.targetWorkspaceId) || (record.batchSeq ?? 0) < 1) {
      throw fail('sync_cutover_not_ready', '热备尚未完成首批同步，暂不能切换。', 409)
    }
  }

  async requestCutover(syncId) {
    if (this._cutoverRequestInFlight) throw fail('sync_busy', '切换请求正在发送，请稍候再试。', 409)
    this._cutoverRequestInFlight = true
    try {
      const record = this.outgoing
      this._cutoverRequestReady(record, syncId)
      if (this._busy) {
        const waitMs = Number.isFinite(this._cutoverIdleWaitMs)
          ? Math.max(0, this._cutoverIdleWaitMs)
          : SYNC_CUTOVER_IDLE_WAIT_MS
        const deadline = Date.now() + waitMs
        while (this._busy) {
          if (this.outgoing !== record) throw fail('sync_cutover_cancelled', '持续同步关系已停止，无法请求切换。', 409)
          if (Date.now() >= deadline) throw fail('sync_busy', '持续同步正在完成当前检查，请稍候再请求切换。', 409)
          await new Promise(resolve => setTimeout(resolve, 50))
        }
        if (this.outgoing !== record) throw fail('sync_cutover_cancelled', '持续同步关系已停止，无法请求切换。', 409)
        // A tick finishing after the first check may have produced a pending
        // batch or recorded an error; revalidate everything before sending.
        this._cutoverRequestReady(record, syncId)
      }
      const requestId = `cut-${randomBytes(12).toString('hex')}`
      const generation = this._ownership(record) + 1
      const keys = this._outKeys(record)
      const aad = aadFor('sync-cutover-request', record.syncId, record.channelId, requestId)
      const sealed = sealJson(keys.seal, { protocol: PROTOCOL_VERSION, requestId, generation }, aad)
      let response
      try {
        response = await this.service._postTarget(record.target.address, record.target.port, '/v1/sync/cutover/request', {
          protocol: PROTOCOL_VERSION,
          sealed,
        }, {
          'x-dsh-sync-channel': record.channelId,
          'x-dsh-cutover-request': requestId,
        }, 12_000)
      } catch (error) {
        throw fail('sync_cutover_request_failed', `切换请求未送达：${error?.message ?? '目标端不可达'}`, error?.status ?? 502)
      }
      if (response.status !== 200) throw this.service._targetError(response, '目标端未接受切换请求。')
      let ack
      try {
        ack = openJson(keys.open, response.body?.sealed, aadFor('sync-cutover-request-ack', record.syncId, record.channelId, requestId))
      } catch {
        throw fail('invalid_sync_ack', '目标端切换请求响应未通过认证。', 502)
      }
      if (ack.protocol !== PROTOCOL_VERSION || ack.accepted !== true || ack.requestId !== requestId
        || ack.generation !== generation || !CUTOVER_ACTIVE_STATES.has(ack.state)) {
        throw fail('invalid_sync_ack', '目标端切换请求响应无效。', 502)
      }
      record.cutover = {
        requestId,
        state: ack.state,
        generation,
        requestedAt: iso(this.service.now()),
        decidedAt: ack.state === 'approved' ? iso(this.service.now()) : null,
        lastError: null,
      }
      record.updatedAt = iso(this.service.now())
      this._stopWatcher()
      await this._saveOutgoing()
      return this.getUiState()
    } finally {
      this._cutoverRequestInFlight = false
    }
  }

  async setCutoverDecision(syncId, approve) {
    const record = this.incoming
    if (!record || record.syncId !== syncId) throw fail('sync_not_found', '找不到本机作为待命目标的持续同步关系。', 404)
    if (this._incomingBatch) throw fail('sync_batch_busy', '目标端仍在应用同步批次，请稍后再决定。', 409)
    const cut = record.cutover
    if (!cut || (cut.state !== 'pending' && cut.state !== 'approved')) {
      const desired = approve === true ? 'approved' : 'rejected'
      if (cut && cut.state === desired) return this.getUiState()
      throw fail('sync_cutover_state', '没有等待本机用户决定的切换请求。', 409)
    }
    if (cut.state === 'approved' && approve === true) return this.getUiState()
    // Use the same lock as the commit flip so a target-side withdrawal cannot
    // race the ownership change. A withdrawal after the source already began
    // draining is still safe: the source rechecks approved state before it
    // commits, and the commit handler rechecks it under this lock.
    return await this.service._transferLock(`cutover:${record.syncId}:${cut.requestId}`, async () => {
      if (this.incoming !== record) throw fail('sync_cutover_state_changed', '目标端同步关系状态已变化，不能再修改本次切换决定。', 409)
      const current = record.cutover
      if (!current || current.requestId !== cut.requestId) {
        throw fail('sync_cutover_state_changed', '目标端切换请求状态已变化，不能再修改本次决定。', 409)
      }
      if (approve === true) {
        if (current.state === 'approved') return this.getUiState()
        if (current.state !== 'pending') throw fail('sync_cutover_state', '没有等待本机用户决定的切换请求。', 409)
      } else if (current.state !== 'pending' && current.state !== 'approved') {
        if (current.state === 'rejected') return this.getUiState()
        throw fail('sync_cutover_state', '当前切换请求已无法撤回。', 409)
      }
      if (approve === false && current.state === 'approved') current.withdrawnAt = iso(this.service.now())
      current.state = approve === true ? 'approved' : 'rejected'
      current.decidedAt = iso(this.service.now())
      current.decision = approve === true ? 'approved' : 'rejected'
      record.updatedAt = iso(this.service.now())
      await this._saveIncoming()
      return this.getUiState()
    })
  }

  async cancelCutover(syncId) {
    const record = this.outgoing
    if (!record || record.syncId !== syncId) throw fail('sync_not_found', '找不到本机发起的切换请求。', 404)
    const cut = record.cutover
    if (!cut) return this.getUiState()
    if (cut.state === 'committing' || cut.state === 'draining' || cut.state === 'finalizing' || this._fenceHandle) {
      throw fail('sync_cutover_in_progress', '最终补差或所有权翻转已经开始，不能再取消；请等待完成。', 409)
    }
    if (this._busy) throw fail('sync_busy', '持续同步正在处理，请稍后再取消切换。', 409)
    if (CUTOVER_ACTIVE_STATES.has(cut.state)) {
      await this._abortRemoteCutover(record, cut.requestId)
    } else {
      // A failed/rejected request is best-effort cleanup: the local request
      // must be clearable even if the peer is currently offline.
      try { await this._abortRemoteCutover(record, cut.requestId) } catch (error) {
        this._log('warn', '[dsh-lan-migration] could not clear remote cutover request:', error)
      }
    }
    record.cutover = null
    record.updatedAt = iso(this.service.now())
    await this._releaseFence()
    this._markFileDirty()
    this._ensureWatcher()
    await this._saveOutgoing()
    return this.getUiState()
  }

  async _acquireCutoverFence(record, cut) {
    if (this._fenceHandle) return
    if (!this.service.quiesce || typeof this.service.quiesce.acquire !== 'function') {
      throw fail('quiesce_unavailable', '切换需要可用的会话冻结控制器。', 503)
    }
    const handle = await this.service.quiesce.acquire({
      reason: `cutover ${cut.requestId}`,
      timeoutMs: this.service._quiesceTimeoutMs,
    })
    if (!this.outgoing || this.outgoing.cutover?.requestId !== cut.requestId) {
      try { await handle.release() } catch {}
      throw fail('sync_cutover_cancelled', '切换请求已取消。', 409)
    }
    this._fenceHandle = handle
    this._fenceError = null
  }

  async _failCutover(record, cut, error) {
    cut.state = 'failed'
    cut.lastError = {
      code: error?.code ?? 'sync_cutover_failed',
      message: error?.message ?? String(error),
      at: iso(this.service.now()),
    }
    cut.failedAt = iso(this.service.now())
    await this._releaseFence()
    try { await this._abortRemoteCutover(record, cut.requestId) } catch (abortError) {
      this._log('warn', '[dsh-lan-migration] could not abort remote cutover after failure:', abortError)
    }
    record.lastError = null
    record.retryAt = 0
    record.retryCount = 0
    record.updatedAt = iso(this.service.now())
    await this._saveOutgoing().catch(saveError => this._log('warn', '[dsh-lan-migration] could not persist cutover failure:', saveError))
  }

  async _ensureCutoverListener(record, cut) {
    const current = this._currentListener(record)
    if (current) return current
    const svc = this.service
    let listener = cut?.listener && typeof cut.listener.host === 'string' && Number.isInteger(cut.listener.port)
      ? { host: cut.listener.host, port: cut.listener.port, discoveryPort: Number.isInteger(cut.listener.discoveryPort) ? cut.listener.discoveryPort : 0 }
      : null
    if (!listener) {
      const iface = (svc.listInterfaces?.() ?? []).find(item => typeof item.address === 'string')
      const host = iface?.address ?? '127.0.0.1'
      listener = { host, port: 0, discoveryPort: 0 }
    }
    try {
      await svc.startListening({ host: listener.host, port: listener.port, discoveryPort: listener.discoveryPort ?? 0 })
    } catch (error) {
      throw fail('sync_cutover_listener_failed', `切换前无法恢复旧源的待命监听地址 ${listener.host}:${listener.port}：${error?.message ?? error}`, 409)
    }
    const own = this._currentListener(record)
    if (!own) throw fail('sync_cutover_listener_failed', '切换前无法确定旧源的待命监听地址。', 409)
    record.listener = own
    return own
  }

  _currentListener(record) {
    const listener = this.service.listener
    if (listener?.active && typeof listener.host === 'string' && Number.isInteger(listener.port)) {
      return { host: listener.host, port: listener.port, discoveryPort: Number.isInteger(listener.discoveryPort) ? listener.discoveryPort : 0 }
    }
    const saved = record?.listener
    if (saved && typeof saved.host === 'string' && Number.isInteger(saved.port) && saved.port > 0) {
      return { host: saved.host, port: saved.port, discoveryPort: Number.isInteger(saved.discoveryPort) ? saved.discoveryPort : 0 }
    }
    return null
  }

  async _recoverFinalPending(record) {
    const pendingMode = record.pendingBatch?.mode
    const state = await this._postStatus(record)
    if (state.batchSeq >= record.pendingBatch.batchSeq) {
      await this._adoptTargetState(record, state)
      await this._clearPendingSnapshot(record)
      record.lastError = null
      record.retryAt = 0
      record.retryCount = 0
      record.updatedAt = iso(this.service.now())
      await this._saveOutgoing()
      return
    }
    if (state.batchSeq < record.batchSeq) throw fail('sync_target_state_behind', '目标端同步游标落后于本机；请重新建立同步。', 409)
    const pending = await this._loadPendingSnapshot(record)
    if (!pending) {
      await this._clearPendingSnapshot(record)
      record.updatedAt = iso(this.service.now())
      await this._saveOutgoing()
      return
    }
    const result = await this._pushSnapshot(record, pending)
    if (result.status !== 'done') {
      await this._clearPendingSnapshot(record)
      await this._saveOutgoing()
      throw fail(result.code ?? 'sync_apply_failed', result.message ?? '目标端应用最终同步批次失败。', 502)
    }
    this._commitOutgoing(record, pending.manifest, result)
    await this._saveOutgoing()
    await this._rememberLineage(record)
    await this._clearPendingSnapshot(record)
    await this._saveOutgoing()
  }

  async _finalizeAndCommit(record, cut) {
    const now = this.service.now()
    if (!this.outgoing || this.outgoing.cutover !== cut) throw fail('sync_cutover_cancelled', '切换请求已取消。', 409)
    if (cut.state !== 'draining') {
      cut.state = 'draining'
      cut.drainStartedAt = cut.drainStartedAt ?? iso(now)
      record.updatedAt = iso(now)
      await this._saveOutgoing()
    }
    if (!this._fenceHandle) await this._acquireCutoverFence(record, cut)
    if (record.pendingBatch) {
      await this._recoverFinalPending(record)
    } else {
      cut.state = 'finalizing'
      record.updatedAt = iso(this.service.now())
      await this._saveOutgoing()
      const batchId = this._batchId()
      const batch = await this._createSyncSnapshot(record, batchId, true, new Set())
      if (this._hasChanges(batch.manifest)) {
        record.pendingBatch = {
          batchId,
          batchSeq: batch.manifest.sync.batchSeq,
          snapshotDir: batch.snapshotDir,
          manifestHash: batch.manifestHash,
          mode: 'cutover',
          dirtyGeneration: null,
          startedAt: iso(this.service.now()),
        }
        record.updatedAt = iso(this.service.now())
        await this._saveOutgoing()
        const result = await this._pushSnapshot(record, batch)
        if (result.status !== 'done') {
          await this._clearPendingSnapshot(record)
          await this._saveOutgoing()
          throw fail(result.code ?? 'sync_apply_failed', result.message ?? '目标端应用最终同步批次失败。', 502)
        }
        this._commitOutgoing(record, batch.manifest, result)
        await this._saveOutgoing()
        await this._rememberLineage(record)
        await this._clearPendingSnapshot(record)
        await this._saveOutgoing()
      } else {
        record.lastCheckAt = iso(this.service.now())
        record.updatedAt = iso(this.service.now())
        await this._saveOutgoing()
      }
    }
    const state = await this._postStatus(record)
    await this._adoptTargetState(record, state)
    if (!this._remoteBaselineMatches(record, state)) {
      throw fail('sync_cutover_verify_failed', '最终补差后目标端文件/会话基线与源端仍不一致，已拒绝切换。', 409)
    }
    if (state.cutover?.requestId !== cut.requestId || state.cutover.state !== 'approved') {
      throw fail('sync_cutover_state_changed', '目标端已撤销或拒绝该切换请求。', 409)
    }
    const listener = await this._ensureCutoverListener(record, cut)
    cut.listener = listener
    cut.state = 'committing'
    cut.commitStartedAt = iso(this.service.now())
    record.updatedAt = iso(this.service.now())
    await this._saveOutgoing()
    let ack
    try {
      ack = await this._sendCutoverCommit(record, cut)
    } catch (error) {
      if (!error?.cutoverTerminal) throw error
      await this._failCutover(record, cut, error)
      return
    }
    await this._applySourceFlip(record, cut, ack)
  }

  async _sendCutoverCommit(record, cut) {
    const svc = this.service
    const keys = this._outKeys(record)
    const payload = {
      protocol: PROTOCOL_VERSION,
      requestId: cut.requestId,
      generation: cut.generation,
      batchSeq: record.batchSeq,
      filesDigest: hashJson(record.files ?? []),
      directoriesDigest: hashJson(record.directories ?? []),
      sessionsDigest: this._sessionsDigest(record.sessions),
      workspaces: (record.workspaces ?? []).map(workspace => ({
        workspaceId: workspace.workspaceId,
        filesDigest: hashJson(workspace.files ?? []),
        directoriesDigest: hashJson(workspace.directories ?? []),
        sessionsDigest: this._sessionsDigest(workspace.sessions),
      })),
      sourceDevice: {
        instanceId: svc.device?.instanceId ?? '',
        name: svc.device?.name ?? '',
        platform: svc.device?.platform ?? '',
        ...(svc.device?.fingerprint ? { fingerprint: svc.device.fingerprint } : {}),
        ...(svc.device?.signPublicKey ? { signPublicKey: svc.device.signPublicKey } : {}),
        ...(svc.device?.hardwareId ? { hardwareId: svc.device.hardwareId } : {}),
      },
      listener: cut.listener,
    }
    const aad = aadFor('sync-cutover-commit', record.syncId, record.channelId, cut.requestId)
    const sealed = sealJson(keys.seal, payload, aad)
    let response
    try {
      response = await svc._postTarget(record.target.address, record.target.port, '/v1/sync/cutover/commit', {
        protocol: PROTOCOL_VERSION,
        sealed,
      }, {
        'x-dsh-sync-channel': record.channelId,
        'x-dsh-cutover-request': cut.requestId,
      }, 60_000)
    } catch (error) {
      throw fail('sync_cutover_commit_failed', `无法连接到目标端完成切换：${error?.message ?? '网络错误'}`, error?.status ?? 502)
    }
    if (response.status !== 200) {
      const error = svc._targetError(response, '目标端拒绝接管。')
      if (response.status >= 400 && response.status < 500) error.cutoverTerminal = true
      throw error
    }
    let ack
    try {
      ack = openJson(keys.open, response.body?.sealed, aadFor('sync-cutover-commit-ack', record.syncId, record.channelId, cut.requestId), 16 * 1024 * 1024)
    } catch {
      throw fail('invalid_sync_ack', '目标端接管响应未通过认证。', 502)
    }
    if (ack.protocol !== PROTOCOL_VERSION || ack.accepted !== true || ack.requestId !== cut.requestId
      || ack.generation !== cut.generation || ack.ownershipGeneration !== cut.generation
      || !isHexDigest(ack.nextPlanHash ?? '') || hashJson(ack.nextPlan) !== ack.nextPlanHash
      || !ack.nextDecision || ack.nextDecision.originalPlanHash !== ack.nextPlanHash) {
      throw fail('invalid_sync_ack', '目标端接管响应无效。', 502)
    }
    const localWorkspaces = record.workspaces ?? []
    const nextWorkspaces = Array.isArray(ack.nextPlan.workspaces) ? ack.nextPlan.workspaces : []
    const baselines = Array.isArray(ack.sessionBaselines) ? ack.sessionBaselines : []
    if (nextWorkspaces.length !== localWorkspaces.length || baselines.length !== localWorkspaces.length) {
      throw fail('invalid_sync_ack', '目标端返回的反向计划工作区数量无效。', 502)
    }
    for (const workspace of localWorkspaces) {
      const newSourceWorkspaceId = workspace.targetWorkspaceId
      const selected = ack.nextDecision.selection?.[newSourceWorkspaceId]
      if (!selected?.included || selected.sessions !== true
        || ack.nextDecision.pathMappings?.[newSourceWorkspaceId] !== workspace.sourceRoot
        || !nextWorkspaces.some(item => item.workspaceId === newSourceWorkspaceId)) {
        throw fail('invalid_sync_ack', '目标端返回的反向计划映射无效。', 502)
      }
      const baseline = baselines.find(item => item.workspaceId === newSourceWorkspaceId)
      if (!baseline || !Array.isArray(baseline.sessions)) {
        throw fail('invalid_sync_ack', '目标端返回的反向会话基线无效。', 502)
      }
      const byNewSourceSession = new Map(baseline.sessions.map(item => [item.sourceSessionId, item]))
      for (const item of workspace.sessions ?? []) {
        const oldSourceMarkers = this._markerList(item.sourceMarkerPositions)
        const oldTargetMarkers = this._markerList(item.markerPositions)
        const canonical = item.sourceEvents - oldSourceMarkers.length
        if (canonical !== item.targetEvents - oldTargetMarkers.length) {
          throw fail('invalid_sync_ack', '本机会话基线的标记偏移无效。', 502)
        }
        const flipped = byNewSourceSession.get(item.targetSessionId)
        if (!flipped || flipped.targetSessionId !== item.sourceSessionId
          || (flipped.root === true) !== (item.root === true)
          || (flipped.archived === true) !== (item.archived === true)
          || !Number.isSafeInteger(flipped.sourceEvents) || !Number.isSafeInteger(flipped.targetEvents)
          || !isHexDigest(flipped.sourceHash ?? '') || !isHexDigest(flipped.targetHash ?? '')
          || flipped.targetEvents !== item.sourceEvents || flipped.targetHash !== item.sourceHash) {
          throw fail('invalid_sync_ack', '目标端返回的反向会话基线映射无效。', 502)
        }
        const sourceMarkers = this._markerList(flipped.sourceMarkerPositions)
        const targetMarkers = this._markerList(flipped.markerPositions)
        if (sourceMarkers.length < oldTargetMarkers.length
          || oldTargetMarkers.some((value, index) => sourceMarkers[index] !== value)
          || sourceMarkers.slice(oldTargetMarkers.length).some(value => value !== canonical)
          || targetMarkers.length !== oldSourceMarkers.length
          || targetMarkers.some((value, index) => value !== oldSourceMarkers[index])
          || flipped.sourceEvents - sourceMarkers.length !== canonical
          || flipped.targetEvents - targetMarkers.length !== canonical
          || flipped.sourceEvents < item.targetEvents) {
          throw fail('invalid_sync_ack', '目标端返回的反向会话标记基线无效。', 502)
        }
      }
    }
    return ack
  }

  async _applySourceFlip(record, cut, ack) {
    const svc = this.service
    const syncId = record.syncId
    const channelId = record.channelId
    const nextDirection = this._direction(record) === 'reverse' ? 'forward' : 'reverse'
    const now = iso(svc.now())
    const baselineByWorkspace = new Map((ack.sessionBaselines ?? []).map(item => [item.workspaceId, item.sessions]))
    const workspaces = []
    for (const workspace of record.workspaces ?? []) {
      let gitRepositories
      try {
        gitRepositories = await this._captureGitBaselineForRoot(workspace.sourceRoot)
      } catch (error) {
        throw fail('sync_cutover_verify_failed',
          `无法为旧源工作区「${workspace.sourceTitle ?? workspace.sourceRoot}」建立 Git 仓库切换基线：${error?.message ?? error}`, 409)
      }
      workspaces.push({
        workspaceId: workspace.targetWorkspaceId,
        sourceTitle: workspace.targetTitle,
        sourceRoot: workspace.targetRoot,
        targetTitle: workspace.sourceTitle,
        targetRoot: workspace.sourceRoot,
        targetWorkspaceId: workspace.workspaceId,
        files: workspace.files ?? [],
        directories: workspace.directories ?? [],
        sessions: baselineByWorkspace.get(workspace.targetWorkspaceId) ?? this._swapSessions(workspace.sessions),
        gitRepositories,
      })
    }
    const first = workspaces[0] ?? {}
    const incoming = {
      version: SYNC_VERSION,
      role: 'incoming',
      syncId,
      channelId,
      createdAt: record.createdAt,
      updatedAt: now,
      sourceDevice: record.target && typeof record.target === 'object'
        ? record.target
        : (record.target?.name ?? ''),
      sourceWorkspaceId: first.workspaceId ?? null,
      sourceTitle: first.sourceTitle ?? '',
      sourceRoot: first.sourceRoot ?? '',
      targetRoot: first.targetRoot ?? '',
      targetTitle: first.targetTitle ?? '',
      targetWorkspaceId: first.targetWorkspaceId ?? null,
      workspaces,
      sourceEndpoint: {
        address: record.target?.address,
        port: record.target?.port,
        name: record.target?.name ?? '',
      },
      plan: ack.nextPlan,
      planHash: ack.nextPlanHash,
      decision: ack.nextDecision,
      batchSeq: record.batchSeq,
      files: first.files ?? [],
      directories: first.directories ?? [],
      sessions: first.sessions ?? [],
      enabled: true,
      fenced: true,
      ownershipGeneration: cut.generation,
      keyDirection: nextDirection,
      cutover: null,
      cutoverReceipt: { requestId: cut.requestId, generation: cut.generation, completedAt: now, role: 'target' },
      lastSuccessAt: now,
      lastError: null,
      listener: cut.listener,
      flipFinalizePending: true,
      lastSourceContactAt: now,
      sourcePaused: false,
    }
    this._stopWatcher()
    if (this._trigger) { clearTimeout(this._trigger); this._trigger = null }
    this.outgoing = null
    this.incoming = incoming
    this._fileDirty = false
    this._progress = null
    this._lastReconcileAt = 0
    // Keep _fenceHandle: the former source is now a passive standby and its
    // DSH tools must remain fenced until a later ownership flip or removal.
    await this._saveIncoming()
    this._ensureTimer()
    this._ensureIncomingListener().catch(error => this._log('warn', '[dsh-lan-migration] could not ensure standby listener after flip:', error))
    try {
      await this._sendFlipFinalize(incoming)
    } catch (error) {
      this._log('warn', '[dsh-lan-migration] could not confirm flip to new source yet:', error)
    }
  }

  async _sendFlipFinalize(incoming) {
    if (!incoming?.flipFinalizePending) return
    const endpoint = incoming.sourceEndpoint
    const receipt = incoming.cutoverReceipt
    if (!endpoint || !receipt || !Number.isInteger(endpoint.port)) {
      throw fail('sync_flip_endpoint_missing', '缺少新源端的地址，无法确认方向翻转。', 500)
    }
    const keys = this._inKeys(incoming)
    const aad = aadFor('sync-cutover-finalize', incoming.syncId, incoming.channelId, receipt.requestId)
    const sealed = sealJson(keys.seal, {
      protocol: PROTOCOL_VERSION,
      requestId: receipt.requestId,
      generation: receipt.generation,
    }, aad)
    const response = await this.service._postTarget(endpoint.address, endpoint.port, '/v1/sync/cutover/finalize', {
      protocol: PROTOCOL_VERSION,
      sealed,
    }, {
      'x-dsh-sync-channel': incoming.channelId,
      'x-dsh-cutover-request': receipt.requestId,
    }, 12_000)
    if (response.status !== 200) throw this.service._targetError(response, '新源端未确认方向翻转。')
    let ack
    try {
      ack = openJson(keys.open, response.body?.sealed, aadFor('sync-cutover-finalize-ack', incoming.syncId, incoming.channelId, receipt.requestId))
    } catch {
      throw fail('invalid_sync_ack', '新源端翻转确认响应未通过认证。', 502)
    }
    if (ack.protocol !== PROTOCOL_VERSION || ack.accepted !== true || ack.requestId !== receipt.requestId
      || ack.generation !== receipt.generation) {
      throw fail('invalid_sync_ack', '新源端翻转确认响应无效。', 502)
    }
    incoming.flipFinalizePending = false
    incoming.updatedAt = iso(this.service.now())
    await this._saveIncoming()
  }

  async _cutoverStep(record) {
    const cut = record.cutover
    if (!cut || CUTOVER_FAILURE_STATES.has(cut.state)) return
    const now = this.service.now()
    if (cut.state === 'committing') {
      // The target may already have committed while the ack was lost. Never
      // resume ordinary source batches or drop the fence before learning the
      // committed outcome through an idempotent commit retry.
      if (!this._fenceHandle) await this._acquireCutoverFence(record, cut)
      if (!cut.listener) cut.listener = await this._ensureCutoverListener(record, cut)
      await this._saveOutgoing()
      let ack
      try {
        ack = await this._sendCutoverCommit(record, cut)
      } catch (error) {
        if (!error?.cutoverTerminal) throw error
        await this._failCutover(record, cut, error)
        return
      }
      await this._applySourceFlip(record, cut, ack)
      return
    }
    const state = await this._postStatus(record)
    await this._adoptTargetState(record, state)
    const remote = state.cutover
    if (!remote || remote.requestId !== cut.requestId) {
      await this._failCutover(record, cut, fail('sync_cutover_lost', '目标端已不再保留该切换请求。', 409))
      return
    }
    if (remote.state === 'rejected') {
      cut.state = 'rejected'
      cut.decidedAt = remote.decidedAt ?? iso(now)
      cut.lastError = { code: 'sync_cutover_rejected', message: '目标端用户拒绝接管。', at: iso(now) }
      record.updatedAt = iso(now)
      await this._releaseFence()
      await this._saveOutgoing()
      return
    }
    if (remote.state !== 'pending' && remote.state !== 'approved') {
      await this._failCutover(record, cut, fail('sync_cutover_state_changed', '目标端切换请求状态已变化。', 409))
      return
    }
    if (remote.state === 'pending') {
      if (cut.state !== 'pending') {
        cut.state = 'pending'
        cut.decidedAt = null
        record.updatedAt = iso(now)
        await this._saveOutgoing()
      }
      return
    }
    if (cut.state === 'pending' || cut.state === 'approved') {
      cut.state = 'approved'
      cut.decidedAt = remote.decidedAt ?? cut.decidedAt ?? iso(now)
      record.updatedAt = iso(now)
      await this._saveOutgoing()
    }
    try {
      await this._finalizeAndCommit(record, cut)
    } catch (error) {
      if (cut.state === 'committing' && !error?.cutoverTerminal) throw error
      await this._failCutover(record, cut, error)
    }
  }

  async tick() {
    if (this._closed || this._busy) return
    if (!this.outgoing && this.incoming) {
      if (this.incoming.flipFinalizePending) {
        await this._sendFlipFinalize(this.incoming).catch(error => {
          this._log('warn', '[dsh-lan-migration] could not confirm flip to new source yet:', error)
        })
      }
      if (this.incoming?.fenced) await this._ensureStandbyFence()
      return
    }
    const record = this.outgoing
    if (!record || record.paused === true) return
    const now = this.service.now()
    if (record.retryAt && record.retryAt > now) return
    // A failed target contact suppresses the whole source tick until the next
    // heartbeat can retry. This keeps an undetected peer from causing local
    // change probes, a tool freeze, or a snapshot while it is unreachable.
    if (this._peerFailureIsFresh(record)) return
    this._busy = true
    let barrierHandle = null
    let barrierController = null
    let barrierGeneration = this._dirtyGeneration
    try {
      if (this._cutoverActive(record)) {
        await this._cutoverStep(record)
        return
      }
      this._ensureWatcher()
      if (record.pendingBatch) {
        const pendingMode = record.pendingBatch.mode
        const pendingGeneration = record.pendingBatch.dirtyGeneration
        const state = await this._postStatus(record)
        if (state.batchSeq >= record.pendingBatch.batchSeq) {
          let pendingManifest = null
          try { pendingManifest = (await this._loadPendingSnapshot(record))?.manifest ?? null } catch {}
          await this._adoptTargetState(record, state)
          if (pendingManifest) this._rememberCommittedGitBaselines(record, pendingManifest)
          await this._clearPendingSnapshot(record)
          record.lastError = null
          record.retryAt = 0
          record.retryCount = 0
          record.updatedAt = iso(this.service.now())
          await this._saveOutgoing()
          if (pendingMode === 'barrier' && pendingGeneration === this._dirtyGeneration) this._fileDirty = false
          return
        }
        if (state.batchSeq < record.batchSeq) throw fail('sync_target_state_behind', '目标端同步游标落后于本机；请重新建立同步。', 409)
        const pending = await this._loadPendingSnapshot(record)
        if (!pending) {
          await this._clearPendingSnapshot(record)
          record.updatedAt = iso(this.service.now())
          await this._saveOutgoing()
          return
        }
        const result = await this._pushSnapshot(record, pending)
        if (result.status === 'done') {
          this._commitOutgoing(record, pending.manifest, result)
          await this._saveOutgoing()
          await this._rememberLineage(record)
          await this._clearPendingSnapshot(record)
          if (record.pendingBatch === null) await this._saveOutgoing()
          if (pendingMode === 'barrier' && pendingGeneration === this._dirtyGeneration) this._fileDirty = false
        } else {
          await this._clearPendingSnapshot(record)
          record.updatedAt = iso(this.service.now())
          await this._saveOutgoing()
          throw fail(result.code ?? 'sync_apply_failed', result.message ?? '目标端应用同步批次失败。', 502)
        }
        return
      }
      await this._ensureGitProbeBaselines(record)
      await this._ensurePeerCapabilities(record)
      await this._ensureGitFileBaselines(record)
      let reconcileChanged = false
      const reconcileEvery = this._watcher ? SYNC_RECONCILE_MS : SYNC_WATCH_FALLBACK_MS
      if (now - this._lastReconcileAt >= reconcileEvery) {
        this._lastReconcileAt = now
        const probe = await this._probeSourceChanges(record)
        if (probe.changed) {
          this._markFileDirty()
          reconcileChanged = true
        }
      }
      const activeAgents = this._runningAgentIds()
      const wantBarrier = this._fileDirty
      let batchId = this._batchId()
      let batch
      let mode
      if (wantBarrier && activeAgents.size === 0) {
        if (!reconcileChanged) {
          const probe = await this._probeSourceChanges(record)
          if (!probe.changed && this._dirtyGeneration === barrierGeneration) {
            record.lastCheckAt = iso(this.service.now())
            record.updatedAt = iso(this.service.now())
            this._fileDirty = false
            this._progress = null
            await this._saveOutgoing()
            return
          }
        }
        if (!(await this._ensurePeerDetected(record, now))) {
          record.lastCheckAt = iso(this.service.now())
          record.updatedAt = iso(this.service.now())
          this._progress = null
          await this._saveOutgoing()
          return
        }
        mode = 'barrier'
        if (!this.service.quiesce || typeof this.service.quiesce.acquire !== 'function') {
          throw fail('quiesce_unavailable', '持续同步需要可用的会话冻结控制器。', 503)
        }
        barrierGeneration = this._dirtyGeneration
        this._progress = {
          phase: 'freezing',
          batchId,
          mode: 'barrier',
          filesDone: 0,
          bytesDone: 0,
          bytesTotal: null,
          current: null,
          startedAt: iso(this.service.now()),
        }
        barrierController = new AbortController()
        this._activeBarrier = {
          syncId: record.syncId,
          batchId,
          controller: barrierController,
        }
        try {
          barrierHandle = await this.service.quiesce.acquire({
            reason: `continuous sync ${record.syncId}`,
            timeoutMs: this.service._quiesceTimeoutMs,
            signal: barrierController.signal,
          })
          batch = await this._createSyncSnapshot(record, batchId, true, new Set(), barrierController.signal)
          await barrierHandle.release()
          barrierHandle = null
        } finally {
          if (this._activeBarrier?.controller === barrierController) this._activeBarrier = null
        }
      } else {
        if (!(await this._probeSessionChanges(record, activeAgents))) return
        if (!(await this._ensurePeerDetected(record, now))) {
          record.lastCheckAt = iso(this.service.now())
          record.updatedAt = iso(this.service.now())
          this._progress = null
          await this._saveOutgoing()
          return
        }
        mode = 'hot-sessions'
        batch = await this._createSyncSnapshot(record, batchId, false, activeAgents)
      }
      if (!this._hasChanges(batch.manifest)) {
        if (typeof batch.snapshotDir === 'string' && batch.snapshotDir) {
          const snapshotDir = resolve(batch.snapshotDir)
          if (this._pathInside(this.service.snapshotsRoot, snapshotDir)) {
            await rm(snapshotDir, { recursive: true, force: true }).catch(() => {})
          }
        }
        record.lastCheckAt = iso(this.service.now())
        record.updatedAt = iso(this.service.now())
        if (mode === 'barrier' && this._dirtyGeneration === barrierGeneration) this._fileDirty = false
        this._progress = null
        await this._saveOutgoing()
        return
      }
      record.pendingBatch = {
        batchId,
        batchSeq: batch.manifest.sync.batchSeq,
        snapshotDir: batch.snapshotDir,
        manifestHash: batch.manifestHash,
        mode,
        dirtyGeneration: mode === 'barrier' ? barrierGeneration : null,
        startedAt: iso(this.service.now()),
      }
      record.updatedAt = iso(this.service.now())
      await this._saveOutgoing()
      const result = await this._pushSnapshot(record, batch)
      if (result.status !== 'done') {
        await this._clearPendingSnapshot(record)
        record.lastCheckAt = iso(this.service.now())
        record.updatedAt = iso(this.service.now())
        await this._saveOutgoing()
        throw fail(result.code ?? 'sync_apply_failed', result.message ?? '目标端应用同步批次失败。', 502)
      }
      this._commitOutgoing(record, batch.manifest, result)
      await this._saveOutgoing()
      await this._rememberLineage(record)
      await this._clearPendingSnapshot(record)
      await this._saveOutgoing()
      if (mode === 'barrier' && this._dirtyGeneration === barrierGeneration) this._fileDirty = false
    } catch (error) {
      const recordForError = this.outgoing
      const barrierAborted = barrierController?.signal.aborted === true
      if (recordForError && !barrierAborted) {
        if (this._isPeerFailure(error)) this._notePeerFailure(recordForError, error)
        this._backoff(recordForError, error)
        if (recordForError.cutover && CUTOVER_ACTIVE_STATES.has(recordForError.cutover.state)) {
          recordForError.cutover.lastError = {
            code: error?.code ?? 'sync_cutover_failed',
            message: error?.message ?? String(error),
            at: iso(this.service.now()),
          }
        }
        if (this._permanentError(error)) {
          recordForError.paused = true
          recordForError.pauseReason = error.code
        }
        if (error?.code === 'sync_session_history_diverged' || error?.code === 'sync_git_unsupported') {
          await this._clearPendingSnapshot(recordForError).catch(() => {})
        }
        await this._saveOutgoing().catch(saveError => this._log('warn', '[dsh-lan-migration] could not persist sync error:', saveError))
      }
    } finally {
      if (barrierHandle) { try { await barrierHandle.release() } catch {} }
      this._busy = false
      this._progress = null
    }
  }

  async _revokeTargetActive() {
    const batch = this._incomingBatch
    if (!batch) return
    this._incomingBatch = null
    await rm(batch.jobDir, { recursive: true, force: true }).catch(() => {})
  }

  // ------------------------------------------------------------------------
  // Target-side HTTP endpoints
  // ------------------------------------------------------------------------

  async handleHttp(req, res, remote, pathname) {
    this.service._prune()
    switch (pathname) {
      case '/v1/sync/enroll': return this._httpEnroll(req, res, remote)
      case '/v1/sync/status': return this._httpStatus(req, res, remote)
      case '/v1/sync/ping': return this._httpPing(req, res, remote)
      case '/v1/sync/begin': return this._httpBegin(req, res, remote)
      case '/v1/sync/chunk': return this._httpChunk(req, res, remote)
      case '/v1/sync/complete': return this._httpComplete(req, res, remote)
      case '/v1/sync/cutover/request': return this._httpCutoverRequest(req, res, remote)
      case '/v1/sync/cutover/abort': return this._httpCutoverAbort(req, res, remote)
      case '/v1/sync/cutover/commit': return this._httpCutoverCommit(req, res, remote)
      case '/v1/sync/cutover/finalize': return this._httpCutoverFinalize(req, res, remote)
      default: throw fail('not_found', '未知的局域网同步接口。', 404)
    }
  }

  _requireIncoming(req, { allowPaused = false } = {}) {
    const channelId = String(req.headers['x-dsh-sync-channel'] ?? '')
    if (!CHANNEL_PATTERN.test(channelId)) throw fail('invalid_sync_channel', '同步通道标识无效。', 400)
    const record = this.incoming
    if (!record || record.channelId !== channelId) throw fail('sync_not_found', '找不到对应的持续同步关系。', 404)
    if (!allowPaused && record.enabled === false) throw fail('sync_paused', '目标端已暂停接收持续同步。', 409)
    this.service._verifyDeviceRequest(req, record.sourceDevice, { context: channelId })
    return record
  }

  _sealAck(record, purpose, parts, payload) {
    const keys = this._inKeys(record)
    return sealJson(keys.seal, payload, aadFor(`${purpose}-ack`, record.syncId, record.channelId, ...parts))
  }

  _openRequest(record, purpose, parts, sealed, maxChars) {
    const keys = this._inKeys(record)
    return openJson(keys.open, sealed, aadFor(purpose, record.syncId, record.channelId, ...parts), maxChars)
  }

  async _httpEnroll(req, res, remote) {
    const svc = this.service
    svc._checkRate(remote, 'sync-enroll', 20)
    const pairingId = String(req.headers['x-dsh-pairing-id'] ?? '')
    const requestId = String(req.headers['x-dsh-request-id'] ?? '')
    const pair = svc.pairings.get(pairingId)
    if (!pair || pair.direction !== 'incoming') throw fail('pairing_not_found', '找不到该配对。', 404)
    if (pair.status !== 'approved') throw fail('pairing_not_approved', '目标端尚未批准配对。', 403)
    if (pair.peer.address !== remote) throw fail('forbidden_source', '来源地址与已配对设备不一致。', 403)
    if (!REQUEST_ID_PATTERN.test(requestId)) throw fail('invalid_request_id', '迁移请求标识无效。', 400)
    svc._verifyDeviceRequest(req, pair.peer?.device, { context: pairingId })
    const body = await readJsonBody(req, 16 * 1024)
    if (body.protocol !== PROTOCOL_VERSION) throw fail('unsupported_protocol', '协议版本不匹配。', 400)
    const syncId = String(body.syncId ?? '')
    const channelId = String(body.channelId ?? '')
    if (!syncId || syncId.length > 80 || !CHANNEL_PATTERN.test(channelId)) throw fail('invalid_sync_enroll', '持续同步授权请求标识无效。', 400)
    const enrollAuth = enrollAad('sync-enroll', pairingId, requestId, syncId, channelId)
    let opened
    try {
      opened = openJson(pair.keys.c2s, body.sealed, enrollAuth)
    } catch {
      throw fail('invalid_sync_enroll', '持续同步授权请求密文校验失败。', 400)
    }
    if (!opened || opened.protocol !== PROTOCOL_VERSION || opened.requestId !== requestId
      || opened.syncId !== syncId || opened.channelId !== channelId
      || typeof opened.pairKey !== 'string') throw fail('invalid_sync_enroll', '持续同步授权请求内容无效。', 400)
    let pairKey
    try { pairKey = Buffer.from(opened.pairKey, 'base64') } catch { pairKey = null }
    if (!pairKey || pairKey.length !== 32) throw fail('invalid_sync_enroll', '持续同步密钥无效。', 400)
    const enrollmentKeyHash = sha256Hex(pairKey)
    const makeAck = () => sealJson(pair.keys.s2c, {
      protocol: PROTOCOL_VERSION,
      accepted: true,
      syncId,
      channelId,
      targetRoot: this.incoming.targetRoot,
    }, enrollAad('sync-enroll-ack', pairingId, requestId, syncId, channelId))
    if (this.incoming) {
      if (this.incoming.syncId === syncId && this.incoming.channelId === channelId
        && this.incoming.enrollmentRequestId === requestId && this.incoming.enrollmentKeyHash === enrollmentKeyHash) {
        writeJson(res, 200, { protocol: PROTOCOL_VERSION, sealed: makeAck() })
        return
      }
      throw fail('sync_exists', '本机已有一条持续同步关系。', 409)
    }
    if (this.outgoing) throw fail('sync_exists', '本机已有一条持续同步关系。', 409)
    const request = svc.incomingRequests.get(requestId)
    if (!request || request.status !== 'approved' || request.pairingId !== pairingId) {
      throw fail('request_not_approved', '该持续同步提议尚未由本机用户批准。', 403)
    }
    if (!request.plan?.syncProposal || request.planHash !== hashJson(request.plan)) throw fail('invalid_plan', '持续同步提议计划无效。', 400)
    if (request.decision?.originalPlanHash !== request.planHash) throw fail('approval_invalid', '持续同步批准记录无效。', 409)
    const selectedSync = syncSelectedWorkspaces(request.plan, request.decision.selection)
    const approvedWorkspaces = selectedSync.map(({ workspaceId, workspace }) => {
      const targetRoot = request.decision.pathMappings?.[workspaceId]
      if (!workspace || typeof targetRoot !== 'string' || !targetRoot) throw fail('invalid_plan', '持续同步提议缺少目标路径。', 400)
      return { workspaceId, workspace, targetRoot }
    })
    const firstWorkspace = approvedWorkspaces[0]
    const workspaceId = firstWorkspace.workspaceId
    const workspace = firstWorkspace.workspace
    const targetRoot = firstWorkspace.targetRoot
    if (svc._hasActiveTransferJob()) throw fail('migration_busy', '本机有迁移任务正在运行，暂不能建立持续同步。', 409)
    if (svc._hasActiveOutgoingFlow()) throw fail('role_locked_sender', '本机正在参与发送流程，暂不能建立持续同步。', 409)
    const otherIncoming = [...svc.incomingRequests.values()].filter(item => item.requestId !== requestId
      && (item.status === 'awaiting_user' || (item.status === 'approved' && !item.transferId)))
    if (otherIncoming.length > 0) throw fail('sync_other_requests', '本机还有其它待处理的迁移请求；请先处理或停止计划。', 409)
    const syncKeys = deriveDirectionKeys(pairKey)
    const now = svc.now()
    const incoming = {
      version: SYNC_VERSION,
      role: 'incoming',
      syncId,
      channelId,
      createdAt: iso(now),
      updatedAt: iso(now),
      enrollmentRequestId: requestId,
      enrollmentKeyHash,
      sourceDevice: pair.peer?.device ?? null,
      sourceWorkspaceId: workspaceId,
      sourceTitle: workspace.title,
      sourceRoot: workspace.directories?.[0]?.path ?? '',
      targetRoot,
      targetTitle: workspace.title,
      targetWorkspaceId: null,
      workspaces: approvedWorkspaces.map(({ workspaceId: id, workspace: selected, targetRoot: targetPath }) => ({
        workspaceId: id,
        sourceTitle: selected.title,
        sourceRoot: selected.directories?.[0]?.path ?? '',
        targetTitle: selected.title,
        targetRoot: targetPath,
        targetWorkspaceId: null,
        files: [],
        directories: [],
        sessions: [],
      })),
      plan: request.plan,
      planHash: request.planHash,
      decision: request.decision,
      batchSeq: 0,
      files: [],
      directories: [],
      sessions: [],
      enabled: true,
      ownershipGeneration: 1,
      keyDirection: 'forward',
      fenced: false,
      cutover: null,
      cutoverReceipt: null,
      lastSourceContactAt: iso(now),
      sourcePaused: false,
      lastSuccessAt: null,
      lastError: null,
      listener: {
        host: svc.listener.host,
        port: svc.listener.port,
        discoveryPort: svc.listener.discoveryPort ?? 0,
      },
    }
    await this._saveKeys(syncKeys, channelId)
    this.incoming = incoming
    await this._saveIncoming()
    pair.syncEnrolled = syncId
    pair.heartbeat = false
    svc.incomingRequests.delete(requestId)
    writeJson(res, 200, { protocol: PROTOCOL_VERSION, sealed: makeAck() })
  }

  async _httpStatus(req, res, remote) {
    const record = this._requireIncoming(req, { allowPaused: true })
    const body = await readJsonBody(req, 16 * 1024)
    if (body.protocol !== PROTOCOL_VERSION) throw fail('unsupported_protocol', '协议版本不匹配。', 400)
    const opened = this._openRequest(record, 'sync-status', [], body.sealed)
    if (!opened || opened.protocol !== PROTOCOL_VERSION) throw fail('invalid_sync_status', '同步状态请求无效。', 400)
    record.lastSourceContactAt = iso(this.service.now())
    const sealed = this._sealAck(record, 'sync-status', [], { protocol: PROTOCOL_VERSION, state: this._targetState(record) })
    writeJson(res, 200, { protocol: PROTOCOL_VERSION, sealed })
  }

  async _httpPing(req, res, remote) {
    const record = this._requireIncoming(req, { allowPaused: true })
    const body = await readJsonBody(req, 16 * 1024)
    if (body.protocol !== PROTOCOL_VERSION) throw fail('unsupported_protocol', '协议版本不匹配。', 400)
    let opened
    try {
      opened = this._openRequest(record, 'sync-ping', [], body.sealed, 16 * 1024)
    } catch {
      throw fail('invalid_sync_ping', '持续同步心跳密文校验失败。', 400)
    }
    if (!opened || opened.protocol !== PROTOCOL_VERSION) throw fail('invalid_sync_ping', '持续同步心跳无效。', 400)
    record.lastSourceContactAt = iso(this.service.now())
    record.sourcePaused = opened.paused === true
    if (Number.isInteger(opened.generation)) record.sourceGeneration = opened.generation
    const sealed = this._sealAck(record, 'sync-ping', [], {
      protocol: PROTOCOL_VERSION,
      accepted: true,
      syncId: record.syncId,
      enabled: record.enabled !== false,
      paused: record.enabled === false,
      ownershipGeneration: this._ownership(record),
      capabilities: { gitFileIncremental: true },
    })
    writeJson(res, 200, { protocol: PROTOCOL_VERSION, sealed })
  }

  _validateIncomingBatch(record, manifest) {
    if (manifest.sync.syncId !== record.syncId || manifest.sync.batchSeq !== record.batchSeq + 1) {
      throw fail('sync_batch_stale', '同步批次序号与目标端游标不一致。', 409)
    }
    if (!manifest.workspaces?.length) throw fail('invalid_transfer_manifest', '持续同步批次缺少工作区。', 400)
    const seenWorkspaces = new Set()
    for (const workspace of manifest.workspaces) {
      if (seenWorkspaces.has(workspace.workspaceId)) throw fail('invalid_transfer_manifest', '持续同步批次包含重复工作区。', 400)
      seenWorkspaces.add(workspace.workspaceId)
      const state = this._workspaceState(record, workspace.workspaceId)
      if (!state) throw fail('sync_workspace_mismatch', '同步批次工作区与授权关系不一致。', 409)
      const previousFiles = new Map((state.files ?? []).map(file => [file.path, file]))
      const workspaceSync = workspace.sync
      const targetRepos = new Set((state.gitRepositories ?? []).map(item => String(item.repoPath)))
      for (const repo of workspace.gitRepositories ?? []) {
        if (repo.incremental === true && !targetRepos.has(String(repo.repoPath))) {
          throw fail('sync_git_baseline_mismatch', `目标端没有仓库 ${repo.repoPath} 的同步基线，不能按仓库内增量更新。`, 409)
        }
      }
      if (workspaceSync.includeFiles === true) {
        for (const deleted of workspaceSync.deletedFiles ?? []) {
          if (!previousFiles.has(deleted)) throw fail('sync_delete_not_in_baseline', `目标端拒绝删除不在上次同步基线中的文件：${deleted}`, 409)
        }
      }
      const stateSessions = new Map((state.sessions ?? []).map(item => [item.sourceSessionId, item]))
      const usedTargets = new Set((state.sessions ?? []).map(item => item.targetSessionId))
      const manifestSessionSources = new Set((workspace.sessions ?? []).map(item => item.sourceSessionId))
      const archiveSeen = new Set()
      for (const change of workspace.sync?.archiveChanges ?? []) {
        if (manifestSessionSources.has(change.sourceSessionId)) {
          throw fail('invalid_transfer_manifest', `同步批次重复声明会话归档状态：${change.sourceSessionId}`, 400)
        }
        if (archiveSeen.has(change.sourceSessionId)) {
          throw fail('invalid_transfer_manifest', `同步批次重复的归档变更：${change.sourceSessionId}`, 400)
        }
        archiveSeen.add(change.sourceSessionId)
        const base = stateSessions.get(change.sourceSessionId)
        if (!base || base.targetSessionId !== change.targetSessionId) {
          throw fail('sync_session_baseline_mismatch', `目标端会话归档变更不在同步基线中：${change.sourceSessionId}`, 409)
        }
      }
      for (const item of workspace.sessions ?? []) {
        const info = item.sync
        if (info.mode === 'append') {
          const base = stateSessions.get(item.sourceSessionId)
          const baseMarkers = this._markerList(base?.markerPositions)
          const infoMarkers = this._markerList(info.markerPositions)
          const baseSourceMarkers = this._markerList(base?.sourceMarkerPositions)
          const infoSourceMarkers = this._markerList(info.sourceMarkerPositions)
          const canonical = (base?.sourceEvents ?? NaN) - baseSourceMarkers.length
          if (!base || base.targetSessionId !== item.targetSessionId
            || base.targetEvents !== info.targetBaselineEvents || base.targetHash !== info.targetBaselineHash
            || info.sequenceStart !== canonical
            || canonical !== base.targetEvents - baseMarkers.length
            || infoMarkers.length !== baseMarkers.length
            || infoMarkers.some((value, index) => value !== baseMarkers[index])
            || infoSourceMarkers.length !== baseSourceMarkers.length
            || infoSourceMarkers.some((value, index) => value !== baseSourceMarkers[index])) {
            throw fail('sync_session_baseline_mismatch', `目标端会话 ${item.targetSessionId} 的同步基线与批次不一致。`, 409)
          }
        } else if (info.mode === 'create') {
          if (stateSessions.has(item.sourceSessionId) || usedTargets.has(item.targetSessionId)) {
            throw fail('sync_session_mapping_conflict', `目标端已存在会话映射：${item.sourceSessionId}`, 409)
          }
        }
      }
    }
  }

  async _httpBegin(req, res, remote) {
    const svc = this.service
    const record = this._requireIncoming(req)
    svc._checkRate(remote, 'sync-begin', 120)
    if (record.enabled === false) throw fail('sync_paused', '目标端已暂停接收持续同步。', 409)
    if (svc._hasActiveOutgoingFlow()) throw fail('role_locked_sender', '目标端正在发送一次性迁移，不能同时应用持续同步。', 409)
    const channelId = String(req.headers['x-dsh-sync-channel'] ?? '')
    const batchId = String(req.headers['x-dsh-sync-batch'] ?? '')
    const manifestHash = String(req.headers['x-dsh-manifest-hash'] ?? '')
    if (!CHANNEL_PATTERN.test(channelId) || !BATCH_PATTERN.test(batchId) || !isHexDigest(manifestHash)) {
      throw fail('invalid_sync_batch', '持续同步批次标识无效。', 400)
    }
    const body = await readJsonBody(req, MAX_SYNC_MANIFEST_SEALED_BYTES)
    if (body.protocol !== PROTOCOL_VERSION) throw fail('unsupported_protocol', '协议版本不匹配。', 400)
    let opened
    try {
      opened = this._openRequest(record, 'sync-begin', [batchId, manifestHash], body.sealed, MAX_SYNC_MANIFEST_SEALED_BYTES)
    } catch {
      throw fail('invalid_transfer_manifest', '同步批次密文校验失败。', 400)
    }
    if (!opened || opened.protocol !== PROTOCOL_VERSION || !opened.manifest || typeof opened.manifest !== 'object') {
      throw fail('invalid_transfer_manifest', '同步批次结构无效。', 400)
    }
    const manifest = opened.manifest
    if (hashJson(manifest) !== manifestHash) throw fail('manifest_hash_mismatch', '同步批次清单哈希不一致。', 400)
    if (manifest.migrationId !== batchId || manifest.requestId !== batchId) throw fail('sync_batch_mismatch', '同步批次标识不一致。', 409)
    svc._validateTransferManifest(manifest, {
      request: { status: 'approved', planHash: record.planHash, plan: record.plan, decision: record.decision },
      pairingId: channelId,
      requestId: batchId,
      jobId: batchId,
      manifestHash,
      sync: record,
    })
    this._validateIncomingBatch(record, manifest)
    const active = this._incomingBatch
    if (active && active.status === 'applying') throw fail('sync_batch_busy', '目标端正在应用上一批次。', 409)
    if (active && active.batchId === batchId && active.manifestHash === manifestHash) {
      const sealed = this._sealAck(record, 'sync-begin', [batchId, manifestHash], {
        protocol: PROTOCOL_VERSION,
        accepted: true,
        batchId,
        status: 'receiving',
        progress: active.progressMap,
      })
      writeJson(res, 200, { protocol: PROTOCOL_VERSION, sealed })
      return
    }
    for (const workspace of manifest.workspaces) {
      const state = this._workspaceState(record, workspace.workspaceId)
      if (!state || typeof workspace.targetRootPath !== 'string'
        || resolve(workspace.targetRootPath) !== resolve(state.targetRoot)) {
        throw fail('sync_target_root_mismatch', '同步批次目标路径与授权关系不一致。', 409)
      }
    }
    svc._assertTransferRootSafeForDecision(record.decision)
    if (active) await rm(active.jobDir, { recursive: true, force: true }).catch(() => {})
    const jobDir = join(svc.transfersRoot, 'sync', record.channelId, batchId)
    const blobsDir = join(jobDir, 'blobs')
    await rm(jobDir, { recursive: true, force: true }).catch(() => {})
    await mkdir(blobsDir, { recursive: true })
    this._incomingBatch = {
      batchId,
      manifest,
      manifestHash,
      jobDir,
      blobsDir,
      progressMap: {},
      bytesDone: 0,
      bytesTotal: manifest.totals.bytes,
      status: 'receiving',
      startedAt: iso(svc.now()),
    }
    const sealed = this._sealAck(record, 'sync-begin', [batchId, manifestHash], {
      protocol: PROTOCOL_VERSION,
      accepted: true,
      batchId,
      status: 'receiving',
      progress: {},
    })
    writeJson(res, 200, { protocol: PROTOCOL_VERSION, sealed })
  }

  async _httpChunk(req, res, remote) {
    const svc = this.service
    const record = this._requireIncoming(req)
    svc._checkRate(remote, 'sync-chunk', svc._syncChunkRateLimit)
    const batchId = String(req.headers['x-dsh-sync-batch'] ?? '')
    const blobId = String(req.headers['x-dsh-blob-id'] ?? '')
    const offsetText = String(req.headers['x-dsh-offset'] ?? '')
    const contentType = String(req.headers['content-type'] ?? '').toLowerCase()
    if (!BATCH_PATTERN.test(batchId) || !BLOB_PATTERN.test(blobId) || !/^\d{1,16}$/.test(offsetText)) {
      throw fail('invalid_sync_chunk', '同步分块参数无效。', 400)
    }
    if (!contentType.startsWith('application/octet-stream')) throw fail('invalid_sync_chunk', '同步分块必须使用二进制密文。', 415)
    if (String(req.headers['x-dsh-protocol'] ?? '') !== String(PROTOCOL_VERSION)) throw fail('unsupported_protocol', '协议版本不匹配。', 400)
    const offset = Number(offsetText)
    if (!Number.isSafeInteger(offset) || offset < 0) throw fail('invalid_sync_chunk', '同步分块偏移无效。', 400)
    const chunkSha = String(req.headers['x-dsh-chunk-sha256'] ?? '')
    if (!isHexDigest(chunkSha)) throw fail('invalid_sync_chunk', '同步分块校验值无效。', 400)
    const sealed = await readRawBody(req, MAX_SYNC_CHUNK_BYTES + BINARY_SEAL_OVERHEAD)
    if (sealed.length <= BINARY_SEAL_OVERHEAD || sealed.length > MAX_SYNC_CHUNK_BYTES + BINARY_SEAL_OVERHEAD) {
      throw fail('invalid_sync_chunk', '同步分块长度无效。', 400)
    }
    let raw
    try {
      raw = openBytes(this._inKeys(record).open, sealed, aadFor('sync-chunk', record.syncId, record.channelId, batchId, blobId, String(offset), chunkSha))
    } catch {
      throw fail('invalid_sync_chunk', '同步分块密文校验失败。', 400)
    }
    if (raw.length === 0 || raw.length > MAX_SYNC_CHUNK_BYTES || sha256Hex(raw) !== chunkSha) {
      throw fail('invalid_sync_chunk', '同步分块长度或哈希无效。', 400)
    }
    const sealedAck = await svc._transferLock(batchId, async () => {
      const active = this._incomingBatch
      if (!active || active.batchId !== batchId || active.status !== 'receiving') {
        throw fail('transfer_not_found', '找不到正在接收的同步批次。', 404)
      }
      const blob = active.manifest.blobs.find(item => item.id === blobId)
      if (!blob) throw fail('unknown_blob', '同步分块不属于当前批次。', 400)
      if (offset + raw.length > blob.size) throw fail('offset_out_of_range', '同步分块超出 blob 范围。', 400)
      const path = join(active.blobsDir, blobId)
      let currentSize = 0
      try {
        const info = await stat(path)
        if (!info.isFile()) throw fail('staging_conflict', '目标同步暂存 blob 不是普通文件。', 409)
        currentSize = info.size
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
      if (currentSize === offset) {
        await svc._appendChunkAt(path, offset, raw)
      } else if (currentSize === offset + raw.length && offset > 0) {
        const existing = Buffer.alloc(raw.length)
        const handle = await open(path, 'r')
        try {
          let readTotal = 0
          while (readTotal < raw.length) {
            const { bytesRead } = await handle.read(existing, readTotal, raw.length - readTotal, offset + readTotal)
            if (bytesRead <= 0) break
            readTotal += bytesRead
          }
          if (readTotal !== raw.length || sha256Hex(existing) !== chunkSha) throw fail('offset_mismatch', '同步分块偏移与目标端进度不一致。', 409)
        } finally {
          await handle.close().catch(() => {})
        }
      } else {
        throw fail('offset_mismatch', '同步分块偏移与目标端进度不一致。', 409)
      }
      const newSize = offset + raw.length
      active.progressMap[blobId] = newSize
      active.bytesDone = Object.values(active.progressMap).reduce((sum, value) => sum + value, 0)
      return this._sealAck(record, 'sync-chunk', [batchId, blobId, String(offset)], {
        protocol: PROTOCOL_VERSION,
        accepted: true,
        batchId,
        blobId,
        blobReceived: newSize,
      })
    })
    writeJson(res, 200, { protocol: PROTOCOL_VERSION, sealed: sealedAck })
  }

  async _httpComplete(req, res, remote) {
    const svc = this.service
    const record = this._requireIncoming(req)
    const batchId = String(req.headers['x-dsh-sync-batch'] ?? '')
    const manifestHash = String(req.headers['x-dsh-manifest-hash'] ?? '')
    if (!BATCH_PATTERN.test(batchId) || !isHexDigest(manifestHash)) throw fail('invalid_sync_batch', '同步批次标识无效。', 400)
    const body = await readJsonBody(req, 16 * 1024)
    if (body.protocol !== PROTOCOL_VERSION) throw fail('unsupported_protocol', '协议版本不匹配。', 400)
    let opened
    try {
      opened = openJson(this._inKeys(record).open, body.sealed, aadFor('sync-complete', record.syncId, record.channelId, batchId, manifestHash))
    } catch {
      throw fail('invalid_sync_complete', '同步完成请求密文校验失败。', 400)
    }
    if (!opened || opened.protocol !== PROTOCOL_VERSION) throw fail('invalid_sync_complete', '同步完成请求无效。', 400)
    const sealedAck = await svc._transferLock(batchId, async () => {
      const active = this._incomingBatch
      if (!active || active.batchId !== batchId) throw fail('transfer_not_found', '找不到该同步批次。', 404)
      if (active.manifestHash !== manifestHash) throw fail('sync_batch_mismatch', '同步批次清单哈希不一致。', 409)
      if (active.status === 'applying') throw fail('sync_batch_busy', '目标端正在应用该同步批次。', 409)
      if (active.status !== 'receiving') throw fail('sync_batch_busy', '目标端同步批次状态异常。', 409)
      active.status = 'applying'
      active.applyStage = 'verifying'
      active.phaseStartedAt = iso(svc.now())
      active.filesDone = 0
      active.filesTotal = 0
      active.sessionsDone = 0
      active.sessionsTotal = 0
      active.attachmentsDone = 0
      active.attachmentsTotal = 0
      active.current = null
      const manifest = active.manifest
      const treeDir = join(active.jobDir, 'tree')
      let result
      try {
        await svc._verifyStagingBlobs(manifest, active.blobsDir)
        active.applyStage = 'materializing'
        await svc._materializeTree({
          manifest,
          blobsDir: active.blobsDir,
          treeDir,
          gitExecutable: svc._gitExecutable,
          gitLongPathExecutable: svc._gitLongPathExecutable,
        })
        result = await svc._applyToTargets({
          manifest,
          treeDir,
          dataDir: svc.dataDir,
          jobId: batchId,
          blobsDir: active.blobsDir,
          gitExecutable: svc._gitExecutable,
          gitLongPathExecutable: svc._gitLongPathExecutable,
          sessionTarget: svc._session,
          returnLedgerLookup: lineageId => svc._readLineageJson('lineages', lineageId),
          now: svc._now,
          onProgress: progress => {
            if (progress?.stage) active.applyStage = progress.stage
            for (const key of [
              'bytesDone', 'bytesTotal', 'filesDone', 'filesTotal',
              'sessionsDone', 'sessionsTotal', 'attachmentsDone', 'attachmentsTotal', 'current',
            ]) {
              if (progress?.[key] !== undefined && progress[key] !== null) active[key] = progress[key]
            }
          },
        })
      } catch (error) {
        result = {
          status: 'failed',
          jobId: batchId,
          code: error?.code ?? 'restore_failed',
          message: error?.message ?? '目标端应用同步批次失败。',
          rollback: 'not_started',
        }
      }
      if (result?.status === 'done') {
        let committed = false
        let saved = false
        let persistError = null
        active.applyStage = 'commit'
        try {
          const gitBaselines = await this._captureGitBaselines(manifest, record)
          this._commitIncoming(record, manifest, result, gitBaselines)
          committed = true
          for (const delay of [0, 100, 250, 500, 1000]) {
            if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay))
            try {
              await this._saveIncoming()
              saved = true
              break
            } catch (error) {
              persistError = error
            }
          }
        } catch (error) {
          persistError = error
        }
        if (!saved) {
          const code = committed ? 'sync_target_state_persist_failed' : 'sync_target_state_commit_failed'
          record.lastError = {
            code,
            message: committed
              ? '目标端已应用批次，但无法持久化同步状态，尚未向源端确认完成；请保持目标端运行并重试，或重新建立同步。'
              : '目标端已应用批次，但更新同步基线失败，尚未向源端确认完成；请保持目标端运行并重试，或重新建立同步。',
            at: iso(svc.now()),
          }
          record.updatedAt = iso(svc.now())
          this._incomingBatch = null
          await rm(active.jobDir, { recursive: true, force: true }).catch(() => {})
          this._log('warn', '[dsh-lan-migration] sync target state persistence failed:', persistError)
          if (committed) this._retryIncomingPersistence()
          throw fail(code, record.lastError.message, 503)
        }
        record.lastSuccessAt = iso(svc.now())
        record.updatedAt = iso(svc.now())
        record.lastError = result?.error ?? null
        this._incomingBatch = null
        await rm(active.jobDir, { recursive: true, force: true }).catch(() => {})
      } else {
        record.lastError = { code: result?.code ?? 'sync_apply_failed', message: result?.message ?? '目标端应用同步批次失败。', at: iso(svc.now()) }
        record.updatedAt = iso(svc.now())
        this._incomingBatch = null
        await rm(active.jobDir, { recursive: true, force: true }).catch(() => {})
        await this._saveIncoming().catch(() => {})
      }
      // Cleanup is maintenance, not part of the batch result. Do not delay the
      // completion acknowledgement while a large old backup is being removed.
      void this.pruneBackups().catch(error => this._log('warn', '[dsh-lan-migration] could not prune sync backups after batch:', error))
      return this._sealAck(record, 'sync-complete', [batchId, manifestHash], { protocol: PROTOCOL_VERSION, result })
    })
    writeJson(res, 200, { protocol: PROTOCOL_VERSION, sealed: sealedAck })
  }

  _validateCutoverListener(value) {
    if (!value || typeof value !== 'object' || typeof value.host !== 'string' || !value.host.trim()
      || value.host.length > 255 || !Number.isInteger(value.port) || value.port <= 0 || value.port > 65535) {
      throw fail('invalid_sync_cutover', '切换请求缺少旧源的有效监听地址。', 400)
    }
    const discoveryPort = value.discoveryPort ?? 0
    if (!Number.isInteger(discoveryPort) || discoveryPort < 0 || discoveryPort > 65535) {
      throw fail('invalid_sync_cutover', '切换请求的发现端口无效。', 400)
    }
    return { host: value.host.trim(), port: value.port, discoveryPort }
  }

  async _httpCutoverRequest(req, res, remote) {
    const svc = this.service
    const record = this._requireIncoming(req)
    if (this._incomingBatch) throw fail('sync_batch_busy', '目标端仍在应用同步批次，请稍后再请求切换。', 409)
    if (record.lastError) throw fail('sync_cutover_not_ready', '目标端持续同步最近有错误，暂不能接管。', 409)
    const requestId = String(req.headers['x-dsh-cutover-request'] ?? '')
    if (!REQUEST_ID_PATTERN.test(requestId)) throw fail('invalid_sync_cutover', '切换请求标识无效。', 400)
    const body = await readJsonBody(req, 16 * 1024)
    if (body.protocol !== PROTOCOL_VERSION) throw fail('unsupported_protocol', '协议版本不匹配。', 400)
    let opened
    try {
      opened = this._openRequest(record, 'sync-cutover-request', [requestId], body.sealed, 16 * 1024)
    } catch {
      throw fail('invalid_sync_cutover', '切换请求密文校验失败。', 400)
    }
    if (!opened || opened.protocol !== PROTOCOL_VERSION || opened.requestId !== requestId) {
      throw fail('invalid_sync_cutover', '切换请求内容无效。', 400)
    }
    const expectedGeneration = this._ownership(record) + 1
    if (opened.generation !== expectedGeneration) throw fail('sync_cutover_stale', '切换请求的所有权代次无效。', 409)
    let cut = record.cutover
    if (cut && cut.requestId !== requestId && CUTOVER_ACTIVE_STATES.has(cut.state)) {
      throw fail('sync_cutover_pending', '目标端已有另一个待处理的切换请求。', 409)
    }
    if (!cut || cut.requestId !== requestId) {
      cut = {
        requestId,
        state: 'pending',
        generation: expectedGeneration,
        requestedAt: iso(svc.now()),
        decidedAt: null,
      }
      record.cutover = cut
      record.updatedAt = iso(svc.now())
      await this._saveIncoming()
    }
    const ack = this._sealAck(record, 'sync-cutover-request', [requestId], {
      protocol: PROTOCOL_VERSION,
      accepted: true,
      requestId,
      state: cut.state,
      generation: cut.generation,
      decidedAt: cut.decidedAt ?? null,
    })
    writeJson(res, 200, { protocol: PROTOCOL_VERSION, sealed: ack })
  }

  async _httpCutoverAbort(req, res, remote) {
    const svc = this.service
    const record = this._requireIncoming(req, { allowPaused: true })
    const requestId = String(req.headers['x-dsh-cutover-request'] ?? '')
    if (!REQUEST_ID_PATTERN.test(requestId)) throw fail('invalid_sync_cutover', '切换请求标识无效。', 400)
    const body = await readJsonBody(req, 16 * 1024)
    if (body.protocol !== PROTOCOL_VERSION) throw fail('unsupported_protocol', '协议版本不匹配。', 400)
    let opened
    try {
      opened = this._openRequest(record, 'sync-cutover-abort', [requestId], body.sealed, 16 * 1024)
    } catch {
      throw fail('invalid_sync_cutover', '取消切换请求密文校验失败。', 400)
    }
    if (!opened || opened.protocol !== PROTOCOL_VERSION || opened.requestId !== requestId) {
      throw fail('invalid_sync_cutover', '取消切换请求内容无效。', 400)
    }
    if (record.cutover) {
      if (record.cutover.requestId !== requestId) throw fail('sync_cutover_mismatch', '切换请求标识与当前请求不一致。', 409)
      record.cutover = null
      record.updatedAt = iso(svc.now())
      await this._saveIncoming()
    }
    const ack = this._sealAck(record, 'sync-cutover-abort', [requestId], {
      protocol: PROTOCOL_VERSION,
      accepted: true,
      requestId,
      state: 'aborted',
    })
    writeJson(res, 200, { protocol: PROTOCOL_VERSION, sealed: ack })
  }

  _cutoverAckPayload(outgoing, receipt) {
    return {
      protocol: PROTOCOL_VERSION,
      accepted: true,
      requestId: receipt.requestId,
      generation: receipt.generation,
      ownershipGeneration: this._ownership(outgoing),
      targetWorkspaceId: outgoing.sourceWorkspaceId,
      nextPlan: outgoing.plan,
      nextPlanHash: outgoing.planHash,
      nextDecision: outgoing.decision,
      sessionBaselines: (outgoing.workspaces ?? []).map(workspace => ({
        workspaceId: workspace.workspaceId,
        sessions: workspace.sessions ?? [],
      })),
      listener: outgoing.listener ?? null,
    }
  }

  async _httpCutoverFinalize(req, res, remote) {
    const svc = this.service
    const outgoing = this.outgoing
    const channelId = String(req.headers['x-dsh-sync-channel'] ?? '')
    if (!outgoing || outgoing.channelId !== channelId) throw fail('sync_not_found', '找不到对应的持续同步关系。', 404)
    svc._verifyDeviceRequest(req, outgoing.target, { context: channelId })
    const requestId = String(req.headers['x-dsh-cutover-request'] ?? '')
    if (!REQUEST_ID_PATTERN.test(requestId)) throw fail('invalid_sync_cutover', '切换请求标识无效。', 400)
    const body = await readJsonBody(req, 16 * 1024)
    if (body.protocol !== PROTOCOL_VERSION) throw fail('unsupported_protocol', '协议版本不匹配。', 400)
    const keys = this._outKeys(outgoing)
    let opened
    try {
      opened = openJson(keys.open, body.sealed, aadFor('sync-cutover-finalize', outgoing.syncId, outgoing.channelId, requestId), 16 * 1024)
    } catch {
      throw fail('invalid_sync_cutover', '方向翻转确认密文校验失败。', 400)
    }
    const receipt = outgoing.cutoverReceipt
    if (!receipt || receipt.requestId !== requestId) throw fail('sync_cutover_not_found', '找不到该翻转记录。', 404)
    if (!opened || opened.protocol !== PROTOCOL_VERSION || opened.requestId !== requestId
      || opened.generation !== receipt.generation || this._ownership(outgoing) !== receipt.generation) {
      throw fail('sync_cutover_stale', '方向翻转确认与当前所有权代次不一致。', 409)
    }
    if (outgoing.flipPending === true) {
      outgoing.flipPending = false
      outgoing.paused = false
      outgoing.pauseReason = null
      outgoing.retryAt = 0
      outgoing.retryCount = 0
      outgoing.lastError = null
      outgoing.updatedAt = iso(svc.now())
      await this._saveOutgoing()
      this._markFileDirty()
      this._lastReconcileAt = 0
      this._ensureWatcher()
      this._ensureTimer()
    }
    const ack = sealJson(keys.seal, {
      protocol: PROTOCOL_VERSION,
      accepted: true,
      requestId,
      generation: receipt.generation,
    }, aadFor('sync-cutover-finalize-ack', outgoing.syncId, outgoing.channelId, requestId))
    writeJson(res, 200, { protocol: PROTOCOL_VERSION, sealed: ack })
  }

  async _hashStableFile(path) {
    return await new Promise((resolve, reject) => {
      const hash = createHash('sha256')
      const stream = createReadStream(path)
      stream.on('error', reject)
      stream.on('data', chunk => hash.update(chunk))
      stream.on('end', () => resolve(hash.digest('hex')))
    })
  }

  async _verifyTargetBaseline(record) {
    const svc = this.service
    const bridge = svc._session
    const extras = new Map()
    let archivedSessionIds = null
    if (typeof bridge?.getArchivedSessionIds === 'function') {
      try {
        archivedSessionIds = new Set((await bridge.getArchivedSessionIds()).map(String))
      } catch {
        archivedSessionIds = null
      }
    }
    for (const workspace of record.workspaces ?? []) {
      const root = workspace.targetRoot
      const label = workspace.targetTitle || workspace.targetWorkspaceId || workspace.workspaceId || '工作区'
      for (const file of workspace.files ?? []) {
        const path = join(root, ...String(file.path).split('/'))
        let info
        try { info = await stat(path) } catch {
          throw fail('sync_cutover_verify_failed', `目标端缺少待接管文件（${label}）：${file.path}`, 409)
        }
        if (!info.isFile() || info.size !== file.size) {
          throw fail('sync_cutover_verify_failed', `目标端文件大小或类型与基线不一致（${label}）：${file.path}`, 409)
        }
        const digest = await this._hashStableFile(path).catch(() => null)
        if (digest !== file.sha256) {
          throw fail('sync_cutover_verify_failed', `目标端文件内容与基线不一致（${label}）：${file.path}`, 409)
        }
      }
      for (const relative of workspace.directories ?? []) {
        let info
        try { info = await stat(join(root, ...String(relative).split('/'))) } catch {
          throw fail('sync_cutover_verify_failed', `目标端缺少待接管目录（${label}）：${relative}`, 409)
        }
        if (!info.isDirectory()) throw fail('sync_cutover_verify_failed', `目标端目录类型与基线不一致（${label}）：${relative}`, 409)
      }
      if (Array.isArray(workspace.gitRepositories)) {
        const expectedPaths = workspace.gitRepositories.map(item => String(item.repoPath ?? '')).sort()
        let actualPaths
        try { actualPaths = await discoverGitRepositories(root) } catch (error) {
          throw fail('sync_cutover_verify_failed', `无法检查目标端 Git 仓库（${label}）：${error?.message ?? error}`, 409)
        }
        if (actualPaths.length !== expectedPaths.length || actualPaths.some((value, index) => value !== expectedPaths[index])) {
          throw fail('sync_cutover_verify_failed', `目标端 Git 仓库集合与基线不一致（${label}）。`, 409)
        }
        for (const item of workspace.gitRepositories) {
          let current
          try {
            current = await fingerprintGitRepository(join(root, ...String(item.repoPath).split('/')), {
              gitExecutable: svc._gitExecutable,
              gitLongPathExecutable: svc._gitLongPathExecutable,
              // Baselines written before 0.16.13 used the old fingerprint
              // (no Git-ignored files). Version 3 keeps the same algorithm as
              // version 2 and only stores per-file records for incremental
              // updates. Honour the old algorithm once so an upgrade alone
              // does not make cutover verification fail.
              legacy: item.version !== 2 && item.version !== 3,
            })
          } catch (error) {
            throw fail('sync_cutover_verify_failed', `无法读取目标端 Git 仓库（${label}）：${item.repoPath}`, 409)
          }
          if (current.digest !== item.digest) {
            throw fail('sync_cutover_verify_failed', `目标端 Git 仓库内容与基线不一致（${label}）：${item.repoPath}`, 409)
          }
        }
      }
      for (const item of workspace.sessions ?? []) {
        const oldTargetMarkers = this._markerList(item.markerPositions)
        const oldSourceMarkers = this._markerList(item.sourceMarkerPositions)
        const canonical = item.targetEvents - oldTargetMarkers.length
        if (!Number.isSafeInteger(item.sourceEvents) || !Number.isSafeInteger(item.targetEvents)
          || canonical < 0 || canonical !== item.sourceEvents - oldSourceMarkers.length) {
          throw fail('sync_cutover_verify_failed', `目标端会话基线标记偏移无效：${item.targetSessionId}`, 409)
        }
        let read
        try { read = await bridge.readSession(item.targetSessionId) } catch {
          throw fail('sync_cutover_verify_failed', `目标端缺少待接管会话：${item.targetSessionId}`, 409)
        }
        if (!Array.isArray(read?.events) || read.events.length < item.targetEvents
          || hashJson(read.events.slice(0, item.targetEvents)) !== item.targetHash) {
          throw fail('sync_cutover_verify_failed', `目标端会话事件与基线不一致：${item.targetSessionId}`, 409)
        }
        const extra = read.events.slice(item.targetEvents)
        if (extra.some(event => !isTargetLocalSessionEvent(event))) {
          throw fail('sync_cutover_verify_failed', `目标端会话在基线之外出现了非本地元数据事件（例如被继续写入）：${item.targetSessionId}`, 409)
        }
        if (archivedSessionIds && typeof item.archived === 'boolean'
          && archivedSessionIds.has(item.targetSessionId) !== item.archived) {
          throw fail('sync_cutover_verify_failed',
            `目标端会话归档状态与同步基线不一致：${item.targetSessionId}`, 409)
        }
        extras.set(item.targetSessionId, {
          extraCount: extra.length,
          canonicalPosition: canonical,
          hash: extra.length > 0 ? hashJson(read.events) : item.targetHash,
        })
      }
      if ((workspace.sessions ?? []).length > 0 && workspace.targetWorkspaceId && typeof bridge?.getWorkspaceRoots === 'function') {
        const roots = await bridge.getWorkspaceRoots(workspace.targetWorkspaceId).catch(() => null)
        if (!Array.isArray(roots) || roots.length === 0) {
          throw fail('sync_cutover_verify_failed', `目标端工作区 ${workspace.targetWorkspaceId} 没有可挂接的根会话。`, 409)
        }
        // The reverse plan adopts every recorded session baseline. If the
        // standby detached an original root session (or attached a different
        // root), the post-flip snapshot would silently drop the old root from
        // the closure or upload the replacement as if it belonged to the
        // relationship. Require the actual root attachments to match exactly.
        const expectedRoots = [...new Set((workspace.sessions ?? [])
          .filter(item => item.root === true)
          .map(item => String(item.targetSessionId)))]
        const actualRoots = new Set(roots.map(String))
        if (actualRoots.size !== expectedRoots.length || expectedRoots.some(id => !actualRoots.has(id))) {
          throw fail('sync_cutover_verify_failed',
            `目标端工作区 ${workspace.targetWorkspaceId} 的根会话挂接与同步基线不一致（预期 ${expectedRoots.join(', ')}，实际 ${[...actualRoots].join(', ') || '无'}）。`, 409)
        }
      }
    }
    // The verdict just read may have advanced these sessions through synced
    // turns (or an older plugin version may have done so). Before ownership
    // flips, make every live Agent see the Session's completed turn boundary;
    // otherwise its next locally started turn reuses a closed turn number.
    for (const sessionId of extras.keys()) {
      try { await bridge?.refreshAgentTurnCounter?.(sessionId) } catch {}
    }
    return extras
  }

  _buildReverseOutgoing(record, opened, listener, newGeneration, nextDirection, now, extras = new Map()) {
    const svc = this.service
    const workspaces = []
    const planWorkspaces = []
    const selection = {}
    const pathMappings = {}
    let totalBytesAll = 0
    let totalFilesAll = 0
    let totalSessionsAll = 0
    for (const workspace of record.workspaces ?? []) {
      const newSourceWorkspaceId = workspace.targetWorkspaceId
      if (!newSourceWorkspaceId) throw fail('sync_cutover_verify_failed', '目标端工作区尚未建立，不能接管。', 409)
      const files = workspace.files ?? []
      const directories = workspace.directories ?? []
      const sessions = this._swapSessions(workspace.sessions, extras)
      const topMap = new Map()
      for (const relative of directories) {
        const top = String(relative).replaceAll('\\', '/').split('/')[0]
        if (top) topMap.set(top, { relativePath: top, kind: 'directory', optional: false, defaultSelected: true })
      }
      for (const file of files) {
        const top = String(file.path).replaceAll('\\', '/').split('/')[0]
        if (top && !topMap.has(top)) topMap.set(top, { relativePath: top, kind: 'file', optional: false, defaultSelected: true })
      }
      const topLevel = [...topMap.values()].sort((a, b) => a.relativePath < b.relativePath ? -1 : 1)
      const totalBytes = files.reduce((sum, file) => sum + (Number(file.size) || 0), 0)
      const fileCount = files.length
      const oldWorkspace = (record.plan?.workspaces ?? []).find(item => item.workspaceId === workspace.workspaceId) ?? {}
      workspaces.push({
        workspaceId: newSourceWorkspaceId,
        sourceTitle: workspace.targetTitle,
        sourceRoot: workspace.targetRoot,
        targetTitle: workspace.sourceTitle,
        targetRoot: workspace.sourceRoot,
        targetWorkspaceId: workspace.workspaceId,
        files,
        directories,
        sessions,
      })
      planWorkspaces.push({
        workspaceId: newSourceWorkspaceId,
        title: workspace.targetTitle,
        environmentId: oldWorkspace.environmentId ?? null,
        sessionCount: sessions.length,
        included: true,
        gitRepository: false,
        directories: [{
          path: workspace.targetRoot,
          role: 'primary',
          exists: true,
          gitRepository: false,
          totalBytes,
          fileCount,
          directoryCount: directories.length,
          topLevel,
          excludedTopLevel: [],
          excludedCounts: {},
          errors: [],
          truncated: false,
        }],
        totalBytes,
        totalFiles: fileCount,
        includedBytes: totalBytes,
        includedFiles: fileCount,
        optionalEntries: [],
        excludedCounts: {},
        warnings: [],
      })
      selection[newSourceWorkspaceId] = { included: true, optional: [], sessions: true }
      pathMappings[newSourceWorkspaceId] = workspace.sourceRoot
      totalBytesAll += totalBytes
      totalFilesAll += fileCount
      totalSessionsAll += sessions.length
    }
    if (workspaces.length === 0) throw fail('sync_cutover_verify_failed', '持续同步关系没有可接管的工作区。', 409)
    const plan = {
      protocol: 1,
      schemaVersion: 1,
      requestId: randomUUID(),
      migrationId: randomUUID(),
      createdAt: now,
      mode: 'forward',
      readOnly: true,
      baseSnapshotId: null,
      senderDevice: svc.device,
      workspaces: planWorkspaces,
      totals: {
        workspaces: planWorkspaces.length,
        scannedBytes: totalBytesAll,
        scannedFiles: totalFilesAll,
        proposedBytes: totalBytesAll,
        proposedFiles: totalFilesAll,
      },
      exclusions: {
        policy: 'default-safe-v1',
        categories: [],
      },
      features: {
        transfer: false,
        profile: false,
        sessions: true,
        attachments: true,
        toolchainInstall: false,
      },
    }
    const planHash = hashJson(plan)
    const decision = {
      approvedAt: now,
      approvedBy: 'ownership-cutover',
      originalPlanHash: planHash,
      originalRequestId: plan.requestId,
      selection,
      pathMappings,
      selected: {
        workspaces: planWorkspaces.length,
        bytes: totalBytesAll,
        files: totalFilesAll,
        sessions: totalSessionsAll,
        sessionRecords: totalSessionsAll,
      },
      approvedPlanHash: hashJson({ originalPlanHash: planHash, selection, pathMappings }),
      note: '方向翻转后生成的反向热备计划；旧源只作为只读待命目标。',
    }
    const ownListener = this._currentListener(record)
    if (!ownListener) throw fail('sync_cutover_listener_missing', '目标端缺少监听地址，无法成为新的源端。', 409)
    const outgoing = {
      version: SYNC_VERSION,
      role: 'outgoing',
      syncId: record.syncId,
      channelId: record.channelId,
      createdAt: record.createdAt,
      updatedAt: now,
      workspaces,
      target: {
        address: listener.host,
        port: listener.port,
        name: opened.sourceDevice?.name || record.sourceTitle,
        platform: opened.sourceDevice?.platform || '',
        ...(opened.sourceDevice?.fingerprint ? { fingerprint: opened.sourceDevice.fingerprint } : {}),
        ...(opened.sourceDevice?.signPublicKey ? { signPublicKey: opened.sourceDevice.signPublicKey } : {}),
        ...(opened.sourceDevice?.hardwareId ? { hardwareId: opened.sourceDevice.hardwareId } : {}),
      },
      plan,
      planHash,
      decision,
      batchSeq: record.batchSeq,
      paused: true,
      pauseReason: 'cutover-flip',
      flipPending: true,
      lastError: null,
      lastSuccessAt: now,
      lastCheckAt: null,
      lastPeerContactAt: now,
      lastPeerAttemptAt: null,
      peerReachable: true,
      peerPaused: false,
      peerError: null,
      pendingBatch: null,
      retryAt: 0,
      retryCount: 0,
      ownershipGeneration: newGeneration,
      keyDirection: nextDirection,
      cutover: null,
      cutoverReceipt: {
        requestId: record.cutover.requestId,
        generation: newGeneration,
        completedAt: now,
        role: 'source',
      },
      listener: ownListener,
    }
    this._syncLegacyWorkspace(outgoing)
    return { outgoing, plan, planHash, decision }
  }
  async _httpCutoverCommitRetry(req, res, body, requestId, channelId) {
    const outgoing = this.outgoing
    if (!outgoing || outgoing.channelId !== channelId || outgoing.cutoverReceipt?.requestId !== requestId) {
      throw fail('sync_cutover_not_found', '目标端没有对应的已提交接管记录。', 404)
    }
    this.service._verifyDeviceRequest(req, outgoing.target, { context: channelId })
    const keys = this._outKeys(outgoing)
    let opened
    try {
      opened = openJson(keys.open, body.sealed, aadFor('sync-cutover-commit', outgoing.syncId, channelId, requestId), 16 * 1024)
    } catch {
      throw fail('invalid_sync_cutover', '切换提交密文校验失败。', 400)
    }
    const receipt = outgoing.cutoverReceipt
    if (!opened || opened.protocol !== PROTOCOL_VERSION || opened.requestId !== requestId
      || opened.generation !== receipt.generation) {
      throw fail('sync_cutover_stale', '切换提交与已完成的接管记录不一致。', 409)
    }
    const ack = sealJson(keys.seal, this._cutoverAckPayload(outgoing, receipt),
      aadFor('sync-cutover-commit-ack', outgoing.syncId, channelId, requestId))
    writeJson(res, 200, { protocol: PROTOCOL_VERSION, sealed: ack })
  }

  async _httpCutoverCommit(req, res, remote) {
    const svc = this.service
    const channelId = String(req.headers['x-dsh-sync-channel'] ?? '')
    if (!CHANNEL_PATTERN.test(channelId)) throw fail('invalid_sync_channel', '同步通道标识无效。', 400)
    const requestId = String(req.headers['x-dsh-cutover-request'] ?? '')
    if (!REQUEST_ID_PATTERN.test(requestId)) throw fail('invalid_sync_cutover', '切换请求标识无效。', 400)
    const body = await readJsonBody(req, 16 * 1024)
    if (body.protocol !== PROTOCOL_VERSION) throw fail('unsupported_protocol', '协议版本不匹配。', 400)
    if (!this.incoming) return this._httpCutoverCommitRetry(req, res, body, requestId, channelId)
    const record = this._requireIncoming(req)
    let opened
    try {
      opened = this._openRequest(record, 'sync-cutover-commit', [requestId], body.sealed, 16 * 1024)
    } catch {
      throw fail('invalid_sync_cutover', '切换提交密文校验失败。', 400)
    }
    if (!opened || opened.protocol !== PROTOCOL_VERSION || opened.requestId !== requestId) {
      throw fail('invalid_sync_cutover', '切换提交内容无效。', 400)
    }
    const expectedGeneration = this._ownership(record) + 1
    if (opened.generation !== expectedGeneration) throw fail('sync_cutover_stale', '切换请求的所有权代次无效。', 409)
    const cut = record.cutover
    if (!cut || cut.requestId !== requestId) throw fail('sync_cutover_not_found', '找不到待执行的接管请求。', 404)
    if (cut.state === 'rejected') throw fail('sync_cutover_rejected', '目标端用户已拒绝接管。', 409)
    if (cut.state !== 'approved' || cut.generation !== expectedGeneration) {
      throw fail('sync_cutover_not_approved', '目标端尚未批准该接管请求。', 409)
    }
    if (this._incomingBatch) throw fail('sync_batch_busy', '目标端仍在应用同步批次，不能接管。', 409)
    if (opened.batchSeq !== record.batchSeq) {
      throw fail('sync_cutover_verify_failed', '切换提交与目标端已确认的同步基线不一致。', 409)
    }
    if (Array.isArray(opened.workspaces)) {
      if (opened.workspaces.length !== (record.workspaces ?? []).length
        || (record.workspaces ?? []).some(workspace => {
          const digest = opened.workspaces.find(item => item.workspaceId === workspace.workspaceId)
          return !digest
            || digest.filesDigest !== hashJson(workspace.files ?? [])
            || digest.directoriesDigest !== hashJson(workspace.directories ?? [])
            || digest.sessionsDigest !== this._sessionsDigest(workspace.sessions)
        })) {
        throw fail('sync_cutover_verify_failed', '切换提交与目标端已确认的多工作区同步基线不一致。', 409)
      }
    } else if ((record.workspaces ?? []).length > 1
      || opened.filesDigest !== hashJson(record.files ?? [])
      || opened.directoriesDigest !== hashJson(record.directories ?? [])
      || opened.sessionsDigest !== this._sessionsDigest(record.sessions)) {
      throw fail('sync_cutover_verify_failed', '切换提交与目标端已确认的同步基线不一致。', 409)
    }
    const listener = this._validateCutoverListener(opened.listener)
    let sourceDevice
    try {
      sourceDevice = sanitizeDevice(opened.sourceDevice)
    } catch {
      sourceDevice = {
        name: typeof opened.sourceDevice?.name === 'string' ? opened.sourceDevice.name.slice(0, 200) : '',
        platform: typeof opened.sourceDevice?.platform === 'string' ? opened.sourceDevice.platform.slice(0, 80) : '',
      }
    }
    const normalizedOpen = { ...opened, sourceDevice }
    const now = iso(svc.now())
    const reverse = await svc._transferLock(`cutover:${record.syncId}:${requestId}`, async () => {
      if (this.incoming !== record) throw fail('sync_cutover_state_changed', '目标端关系状态已变化。', 409)
      if (this._incomingBatch) throw fail('sync_batch_busy', '目标端仍在应用同步批次，不能接管。', 409)
      if (record.cutover !== cut || record.cutover.state !== 'approved') {
        throw fail('sync_cutover_rejected', '目标端用户已撤回接管批准或切换状态已变化。', 409)
      }
      const extras = await this._verifyTargetBaseline(record)
      const nextDirection = this._direction(record) === 'reverse' ? 'forward' : 'reverse'
      const built = this._buildReverseOutgoing(record, normalizedOpen, listener, expectedGeneration, nextDirection, now, extras)
      this.incoming = null
      this.outgoing = built.outgoing
      this._incomingBatch = null
      this._progress = null
      // _saveOutgoing writes the new role first and then removes incoming.json;
      // if the process dies between writes, the higher ownership generation
      // wins on reload.
      await this._saveOutgoing()
      await this._releaseFence()
      this._markFileDirty()
      this._lastReconcileAt = 0
      this._ensureWatcher()
      this._ensureTimer()
      return built
    })
    const ackPayload = this._cutoverAckPayload(reverse.outgoing, {
      requestId,
      generation: expectedGeneration,
    })
    const ack = this._sealAck(record, 'sync-cutover-commit', [requestId], ackPayload)
    writeJson(res, 200, { protocol: PROTOCOL_VERSION, sealed: ack })
  }

  _commitIncoming(record, manifest, result, gitBaselines = null) {
    const sessionResults = this._sessionResultMap(result)
    for (const workspace of manifest.workspaces ?? []) {
      const state = this._workspaceState(record, workspace.workspaceId)
      if (!state) throw fail('sync_workspace_mismatch', '同步批次工作区与授权关系不一致。', 500)
      const wsResult = this._workspaceResult(result, workspace.workspaceId)
      if (wsResult?.targetWorkspaceId) state.targetWorkspaceId = String(wsResult.targetWorkspaceId)
      if (workspace.sync?.includeFiles === true) {
        state.files = workspace.sync.baselineFiles ?? []
        state.directories = workspace.directories ?? []
        if (gitBaselines?.has(workspace.workspaceId)) {
          state.gitRepositories = gitBaselines.get(workspace.workspaceId)
        }
      }
      const sessions = new Map((state.sessions ?? []).map(item => [item.sourceSessionId, item]))
      for (const item of workspace.sessions ?? []) {
      const mapped = sessionResults.get(item.sourceSessionId)
        if (!mapped) throw fail('sync_session_result_missing', `目标端未返回会话 ${item.sourceSessionId} 的同步结果。`, 500)
        const previous = sessions.get(item.sourceSessionId)
        const markerPositions = Array.isArray(mapped.markerPositions)
          ? mapped.markerPositions.filter(Number.isSafeInteger)
          : (Array.isArray(previous?.markerPositions) ? previous.markerPositions : [])
        const sourceMarkerPositions = Array.isArray(mapped.sourceMarkerPositions)
          ? mapped.sourceMarkerPositions.filter(Number.isSafeInteger)
          : (Array.isArray(previous?.sourceMarkerPositions) ? previous.sourceMarkerPositions : [])
        sessions.set(item.sourceSessionId, {
          sourceSessionId: item.sourceSessionId,
          targetSessionId: mapped.targetSessionId ?? item.targetSessionId,
          sourceEvents: item.sync.sourceEvents,
          sourceHash: item.sync.sourceHash,
          targetEvents: mapped.localBaselineEvents,
          targetHash: mapped.localEventsHash,
          root: item.root === true,
          archived: typeof item.archived === 'boolean' ? item.archived : previous?.archived === true,
          markerPositions,
          sourceMarkerPositions,
        })
      }
      for (const change of workspace.sync?.archiveChanges ?? []) {
        const previous = sessions.get(change.sourceSessionId)
        if (!previous || previous.targetSessionId !== change.targetSessionId) continue
        sessions.set(change.sourceSessionId, { ...previous, archived: change.archived === true })
      }
      state.sessions = [...sessions.values()]
    }
    record.batchSeq = manifest.sync.batchSeq
    record.lastSuccessAt = iso(this.service.now())
    record.lastBatchId = manifest.migrationId
    record.lastError = null
    record.updatedAt = iso(this.service.now())
    this._syncLegacyWorkspace(record)
  }
}
