/**
 * Host-side migration service. Phase 0 read-only planning/pairing is extended
 * with an experimental Phase 1 forward transfer: after explicit target approval
 * with path mappings and an explicit local "start" action, the source quiesces,
 * snapshots, and uploads encrypted chunks; the target verifies, backs up, and
 * restores regular files and nested Git repositories with rollback on failure.
 *
 * Mutating local methods are called only by the Client Remote service behind
 * DSH's authenticated browser transport. The agent-facing tool remains a
 * read-only projection and has no approve/start/cancel actions.
 */
import http from 'node:http'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, open, rename, rm, stat, truncate, writeFile } from 'node:fs/promises'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import {
  BINARY_SEAL_OVERHEAD,
  PROTOCOL_MAGIC,
  PROTOCOL_VERSION,
  ProtocolError,
  authenticate,
  computeSharedSecret,
  decodeBase64url,
  deriveDirectionKeys,
  derivePairKey,
  deviceFingerprint,
  formatPairingCode,
  generateEphemeralKeyPair,
  generatePairingCode,
  hashJson,
  isHexDigest,
  isPrivateIPv4,
  normalizePairingCode,
  openBytes,
  openJson,
  pairTranscript,
  pairingProof,
  sanitizeDevice,
  sealBytes,
  sealJson,
  sameSubnet,
  sha256Hex,
  verifyAuthentication,
  verifyPairingProof,
} from './protocol.js'
import {
  DEFAULT_LARGE_DIR_BYTES,
  buildPlanFromInventory,
  scanWorkspaces as defaultScanWorkspaces,
} from './inventory.js'
import {
  DiscoveryResponder,
  HttpError,
  listPrivateInterfaces,
  postJson,
  probeLan,
  readJsonBody,
  readRawBody,
  writeJson,
} from './transport.js'
import {
  assertSafeRelativePath,
  createSnapshot as defaultCreateSnapshot,
  isGitIgnoredPathTransferable,
  resolveGitExecutables,
  shouldExcludeGitPath,
} from './snapshot.js'
import {
  applyToTargets as defaultApplyToTargets,
  materializeTree as defaultMaterializeTree,
  verifyStagingBlobs as defaultVerifyStagingBlobs,
  validateTargetRoot,
} from './restore.js'
import {
  attachmentDigestOf,
  attachmentKey,
  attachmentRelativePaths,
  describeWorkspaceHistory,
} from './sessions.js'
import { PACK_MAX_ENTRIES } from './packs.js'
import { assertNoCaseInsensitiveCollisions } from './path-case.js'
import { ContinuousSyncManager, syncSelectedWorkspaces } from './sync.js'
import {
  DEVICE_FINGERPRINT_HEADER,
  DEVICE_HARDWARE_HEADER,
  DEVICE_PROOF_HEADER,
  DEVICE_PROOF_MAX_SKEW_MS,
  DEVICE_TIMESTAMP_HEADER,
  loadOrCreateDeviceIdentity,
  signDeviceProof,
  verifyDeviceProof,
} from './identity.js'

export const DEFAULT_LAN_PORT = 42819
export const DEFAULT_DISCOVERY_PORT = 42820
export const PAIRING_CODE_TTL_MS = 10 * 60 * 1000
export const HANDSHAKE_TTL_MS = 2 * 60 * 1000
export const PAIR_APPROVAL_TTL_MS = 5 * 60 * 1000
export const REQUEST_APPROVAL_TTL_MS = 30 * 60 * 1000
export const SEEN_REQUEST_TTL_MS = 24 * 60 * 60 * 1000
const MAX_LAN_REQUEST_BYTES = 2 * 1024 * 1024
// A sync status response carries the verified baseline of every workspace and
// is encrypted in one sealed JSON envelope. Several thousand files can make
// the sealed response exceed the 2 MiB default HTTP client limit.
const MAX_LAN_RESPONSE_BYTES = 16 * 1024 * 1024
const MAX_PLAN_REQUEST_BYTES = 48 * 1024 * 1024
const MAX_SMALL_BODY_BYTES = 64 * 1024
const MAX_TRANSFER_MANIFEST_BYTES = 48 * 1024 * 1024
const MAX_INVENTORY_AGE_MS = 30 * 1000
const DEFAULT_CHUNK_BYTES = 1024 * 1024
const MAX_CHUNK_BYTES = 1024 * 1024
const RATE_WINDOW_MS = 60_000
const DEFAULT_SYNC_CHUNK_RATE_LIMIT = 12_000
const RESTORE_TIMEOUT_MS = 10 * 60 * 1000
const DEFAULT_MAX_TRANSFER_BYTES = 50 * 1024 ** 3
const MAX_TRANSFER_BLOBS = 500_000
const MAX_TRANSFER_FILES = 1_000_000
const MAX_TRANSFER_SESSIONS = 10_000
const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{8,80}$/
const PAIRING_ID_PATTERN = /^[a-f0-9]{32}$/
const BLOB_ID_PATTERN = /^[a-f0-9]{64}$/
const INCOMING_REQUEST_STATUSES = new Set(['awaiting_user', 'approved', 'rejected', 'expired'])
// Transfer states that keep a flow role committed. A finished, failed, or
// cancelled transfer releases the role; the request keeps its transferId.
const ACTIVE_ROLE_JOB_STATUSES = new Set(['queued', 'freezing', 'snapshotting', 'uploading', 'verifying', 'restoring', 'receiving', 'cancelling'])
// Peers poll pair/request status at the background refresh cadence. A heart-
// beat-capable sender keeps polling approved-but-not-started items, and the
// receiver resets the panel if those polls stop arriving.
export const HEARTBEAT_TIMEOUT_MS = 10_000
export const OFFLINE_FAILURE_THRESHOLD = 3
const HEARTBEAT_HEADER = 'x-dsh-heartbeat'

export class MigrationError extends Error {
  constructor(code, message, status = 400) {
    super(message)
    this.name = 'MigrationError'
    this.code = code
    this.status = status
  }
}

function iso(ms) {
  return new Date(ms).toISOString()
}

function isPlain(value) {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
}

/** Plan content identity, ignoring per-send IDs and timestamps. */
function planIdentityHash(plan) {
  if (!isPlain(plan)) return null
  const { requestId, migrationId, createdAt, ...stable } = plan
  return hashJson(stable)
}

function restorePath(value) {
  if (typeof value !== 'string' || !value.trim()) return null
  const normalized = resolve(value)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function requireString(value, max, label) {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw new MigrationError('invalid_request', `${label} 无效`, 400)
  }
  return value
}

function requireCount(value, label) {
  if (!Number.isFinite(value) || value < 0) throw new MigrationError('invalid_plan', `${label} 无效`, 400)
  return value
}

function requireInteger(value, label) {
  if (!Number.isInteger(value) || value < 0) throw new MigrationError('invalid_plan', `${label} 无效`, 400)
  return value
}

function normalizeRemoteAddress(address) {
  if (typeof address !== 'string') return ''
  if (address.startsWith('::ffff:')) return address.slice(7)
  if (address === '::1') return '127.0.0.1'
  return address
}

function trimOldest(map, max) {
  while (map.size > max) {
    const first = map.keys().next().value
    if (first === undefined) break
    map.delete(first)
  }
}

const STORAGE_ROOTS_FILE = 'storage-roots.json'
const DEFAULT_SYNC_BACKUP_RETENTION = 10
const MAX_SYNC_BACKUP_RETENTION = 100

function pathWithin(parent, child) {
  const normalize = value => {
    const resolved = resolve(value)
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  const p = normalize(parent)
  const c = normalize(child)
  return c === p || c.startsWith(p.endsWith(sep) ? p : `${p}${sep}`)
}

function normalizeSyncBackupRetention(value, fallback = DEFAULT_SYNC_BACKUP_RETENTION) {
  return Number.isInteger(value) && value >= 1 && value <= MAX_SYNC_BACKUP_RETENTION ? value : fallback
}

// Open one of the fixed plugin-managed directories in the local desktop file
// manager. Never pass a client-supplied path to the OS opener or a shell.
export async function openLocalDirectory(directory, { platform = process.platform, spawnImpl = spawn } = {}) {
  const command = platform === 'win32' ? 'explorer.exe' : platform === 'darwin' ? 'open' : 'xdg-open'
  await new Promise((resolve, reject) => {
    let child
    let settled = false
    const finish = error => {
      if (settled) return
      settled = true
      if (error) reject(error)
      else resolve()
    }
    try {
      child = spawnImpl(command, [directory], { detached: true, stdio: 'ignore', windowsHide: true })
    } catch (error) {
      reject(error)
      return
    }
    child.once('error', finish)
    child.once('spawn', () => {
      child.unref?.()
      finish()
    })
  })
}

function publicError(error) {
  let info
  if (error instanceof HttpError) info = { code: error.code, message: error.message, status: error.status }
  else if (error instanceof MigrationError) info = { code: error.code, message: error.message, status: error.status }
  if (error?.name === 'MigrationError' && typeof error.code === 'string') {
    if (!info) info = { code: error.code, message: String(error.message ?? '局域网请求失败'), status: Number.isInteger(error.status) ? error.status : 400 }
  }
  if (!info) return { code: 'lan_internal_error', message: '局域网请求处理失败', status: 500 }
  if (Number.isFinite(error?.retryAfterMs) && error.retryAfterMs >= 0) info.retryAfterMs = Math.ceil(error.retryAfterMs)
  return info
}

export class MigrationService {
  constructor({
    registry,
    networkInterfaces = os.networkInterfaces,
    hostname = os.hostname,
    platform = () => process.platform,
    now = () => Date.now(),
    postJson: postJsonImpl = postJson,
    requestAgent = null,
    probeLan: probeLanImpl = probeLan,
    discoveryResponderFactory = options => new DiscoveryResponder(options),
    scan = defaultScanWorkspaces,
    largeDirBytes = DEFAULT_LARGE_DIR_BYTES,
    discoveryPort = DEFAULT_DISCOVERY_PORT,
    discoveryTargets = null,
    dataDir = join(process.env.DSH_HOME || join(os.homedir(), '.dsh'), 'lan-migration'),
    snapshotsRoot = null,
    transfersRoot = null,
    syncBackupRetention = null,
    openDirectoryImpl = openLocalDirectory,
    quiesce = null,
    quiesceTimeoutMs = 15_000,
    gitExecutable = process.env.DSH_GIT_EXECUTABLE || 'git',
    chunkBytes = DEFAULT_CHUNK_BYTES,
    rateLimitWindowMs = RATE_WINDOW_MS,
    syncChunkRateLimit = DEFAULT_SYNC_CHUNK_RATE_LIMIT,
    restoreTimeoutMs = RESTORE_TIMEOUT_MS,
    maxTransferBytes = DEFAULT_MAX_TRANSFER_BYTES,
    createSnapshot: createSnapshotImpl = defaultCreateSnapshot,
    verifyStagingBlobs: verifyStagingBlobsImpl = defaultVerifyStagingBlobs,
    materializeTree: materializeTreeImpl = defaultMaterializeTree,
    applyToTargets: applyToTargetsImpl = defaultApplyToTargets,
    sessionBridge = null,
    pluginVersion = '',
    hardwareSerial = () => null,
    logger = console,
  } = {}) {
    this.registry = registry
    this._networkInterfaces = networkInterfaces
    this._postJson = postJsonImpl
    this._requestAgent = requestAgent ?? new http.Agent({ keepAlive: true, maxSockets: 4 })
    this._probeLan = probeLanImpl
    this._makeDiscoveryResponder = discoveryResponderFactory
    this._scan = scan
    this._now = now
    this._hostname = hostname
    this._platform = platform
    this._largeDirBytes = largeDirBytes
    this._discoveryPort = discoveryPort
    this._discoveryTargets = discoveryTargets
    this.dataDir = dataDir
    this._openDirectory = openDirectoryImpl
    this.quiesce = quiesce
    this._quiesceTimeoutMs = quiesceTimeoutMs
    const gitInstallations = resolveGitExecutables(gitExecutable)
    this._gitExecutable = gitInstallations.primary
    this._gitLongPathExecutable = gitInstallations.longPath
    this._chunkBytes = Number.isInteger(chunkBytes) && chunkBytes > 0 && chunkBytes <= MAX_CHUNK_BYTES ? chunkBytes : DEFAULT_CHUNK_BYTES
    this._rateWindowMs = Number.isInteger(rateLimitWindowMs) && rateLimitWindowMs > 0 ? rateLimitWindowMs : RATE_WINDOW_MS
    this._syncChunkRateLimit = Number.isInteger(syncChunkRateLimit) && syncChunkRateLimit > 0 ? syncChunkRateLimit : DEFAULT_SYNC_CHUNK_RATE_LIMIT
    this._restoreTimeoutMs = restoreTimeoutMs
    this._maxTransferBytes = maxTransferBytes
    this._createSnapshot = createSnapshotImpl
    this._verifyStagingBlobs = verifyStagingBlobsImpl
    this._materializeTree = materializeTreeImpl
    this._applyToTargets = applyToTargetsImpl
    this._session = sessionBridge
    this._pluginVersion = String(pluginVersion || '')
    this._logger = logger
    this._defaultSnapshotsRoot = join(this.dataDir, 'snapshots')
    this._defaultTransfersRoot = join(this.dataDir, 'transfers')
    this._defaultSyncBackupRetention = DEFAULT_SYNC_BACKUP_RETENTION
    const storedRoots = this._loadStoredStorageRoots()
    this.snapshotsRoot = this._startupStorageRoot(snapshotsRoot, storedRoots.snapshotsRoot, this._defaultSnapshotsRoot)
    this.transfersRoot = this._startupStorageRoot(transfersRoot, storedRoots.transfersRoot, this._defaultTransfersRoot)
    if (pathWithin(this.snapshotsRoot, this.transfersRoot) || pathWithin(this.transfersRoot, this.snapshotsRoot)) {
      this._logger?.warn?.('[dsh-lan-migration] overlapping staging roots in settings; using defaults')
      this.snapshotsRoot = this._defaultSnapshotsRoot
      this.transfersRoot = this._defaultTransfersRoot
    }
    this.syncBackupRetention = normalizeSyncBackupRetention(
      syncBackupRetention ?? storedRoots.syncBackupRetention,
    )
    this._closed = false
    this._backgroundTimer = null
    this._refreshing = false

    // Persistent device identity: the fingerprint is derived from a key that is
    // generated once in the plugin data directory and reused across restarts.
    const identity = loadOrCreateDeviceIdentity(this.dataDir, {
      platform: String(platform()),
      now: () => this.now(),
      hardwareSerial,
      logger: this._logger,
    })
    this._identity = identity
    this._identityKey = {
      publicKey: identity.publicKey,
      privateKey: identity.privateKey,
      publicKeyRaw: identity.publicKeyRaw,
      signPublicKey: identity.signPublicKey,
      signPrivateKey: identity.signPrivateKey,
      signPublicKeyRaw: identity.signPublicKeyRaw,
    }
    const rawName = sanitizeDevice({
      instanceId: identity.instanceId,
      name: `${String(hostname()).trim() || 'Windows PC'} · DSH`,
      platform: String(platform()),
      fingerprint: identity.fingerprint,
      signPublicKey: identity.signPublicKeyRaw,
      ...(identity.hardwareId ? { hardwareId: identity.hardwareId } : {}),
    })
    this.device = Object.freeze({
      ...rawName,
      ...(identity.hardwareChanged ? { hardwareChanged: true } : {}),
    })

    this.listener = {
      active: false,
      host: null,
      port: null,
      discoveryPort: null,
      discoveryActive: false,
      discoveryError: null,
      startedAt: null,
      error: null,
    }
    this.httpServer = null
    this.discoveryResponder = null
    this.pairingWindow = null
    this.handshakes = new Map()
    this.pairings = new Map()
    this.incomingRequests = new Map()
    this.outgoingRequests = new Map()
    this.seenRequests = new Map()
    this.rateBuckets = new Map()
    this.transfers = new Map()
    this._transferLocks = new Map()
    this._outgoingSendInFlight = 0
    this._stateEpoch = 0
    this._resetInProgress = null
    this._lastReset = null
    this._activeOutgoingJobId = null
    this._activeOutgoingAbort = null
    this.discovered = []
    this.inventory = null
    this.scanPromise = null
    this.sync = new ContinuousSyncManager(this)
  }

  _startupStorageRoot(override, stored, fallback) {
    for (const candidate of [override, stored]) {
      if (typeof candidate !== 'string' || candidate.trim() === '') continue
      try { return validateTargetRoot(candidate.trim()) } catch { /* fall through to the default */ }
    }
    return fallback
  }

  _loadStoredStorageRoots() {
    const file = join(this.dataDir, STORAGE_ROOTS_FILE)
    if (!existsSync(file)) return {}
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (!isPlain(parsed)) return {}
      return {
        ...(typeof parsed.snapshotsRoot === 'string' ? { snapshotsRoot: parsed.snapshotsRoot } : {}),
        ...(typeof parsed.transfersRoot === 'string' ? { transfersRoot: parsed.transfersRoot } : {}),
        ...(Number.isInteger(parsed.syncBackupRetention) && parsed.syncBackupRetention >= 1 && parsed.syncBackupRetention <= MAX_SYNC_BACKUP_RETENTION
          ? { syncBackupRetention: parsed.syncBackupRetention }
          : {}),
      }
    } catch {
      return {}
    }
  }

  async _prepareStorageRoot(root, label) {
    try {
      await mkdir(root, { recursive: true })
      const info = await stat(root)
      if (!info.isDirectory()) throw new Error('不是目录')
      const probe = join(root, `.lanm-write-test-${randomBytes(6).toString('hex')}`)
      await writeFile(probe, 'ok', { flag: 'wx' })
      await rm(probe, { force: true })
    } catch (error) {
      throw new MigrationError('storage_root_unusable', `${label}不可用：${error?.message || '无法创建或写入'}`, 400)
    }
  }

  async _persistStorageRoots(
    snapshotsRoot = this.snapshotsRoot,
    transfersRoot = this.transfersRoot,
    syncBackupRetention = this.syncBackupRetention,
  ) {
    await mkdir(this.dataDir, { recursive: true })
    const file = join(this.dataDir, STORAGE_ROOTS_FILE)
    const temp = `${file}.${randomBytes(4).toString('hex')}.tmp`
    await writeFile(temp, JSON.stringify({ snapshotsRoot, transfersRoot, syncBackupRetention }, null, 2), 'utf8')
    await rename(temp, file)
  }

  /** Persist the local staging roots and warm-standby backup retention. */
  async setStorageRoots(input = {}) {
    if (!isPlain(input)) throw new MigrationError('invalid_storage_roots', '暂存目录设置无效。', 400)
    if (input.snapshotsRoot === undefined && input.transfersRoot === undefined && input.syncBackupRetention === undefined) {
      throw new MigrationError('invalid_storage_roots', '没有提供要保存的目录或备份保留设置。', 400)
    }
    const normalize = (value, fallback, label) => {
      if (value === undefined) return undefined
      if (value === null) return fallback
      if (typeof value !== 'string') throw new MigrationError('invalid_storage_root', `${label}必须是文本路径。`, 400)
      if (value.trim() === '') return fallback
      let normalized
      try {
        normalized = validateTargetRoot(value.trim())
      } catch {
        throw new MigrationError('invalid_storage_root', `${label}必须是绝对路径，且不能是磁盘根目录。`, 400)
      }
      if (pathWithin(this.dataDir, normalized) && pathWithin(normalized, this.dataDir)) {
        throw new MigrationError('invalid_storage_root', `${label}不能直接使用插件数据目录本身；请使用其子目录或其他目录。`, 400)
      }
      return normalized
    }
    const nextSnapshots = normalize(input.snapshotsRoot, this._defaultSnapshotsRoot, '快照生成暂存根目录')
    const nextTransfers = normalize(input.transfersRoot, this._defaultTransfersRoot, '接收暂存根目录')
    const snapshotsRoot = nextSnapshots === undefined ? this.snapshotsRoot : nextSnapshots
    const transfersRoot = nextTransfers === undefined ? this.transfersRoot : nextTransfers
    let syncBackupRetention = this.syncBackupRetention
    if (input.syncBackupRetention !== undefined) {
      const value = input.syncBackupRetention
      if (!Number.isInteger(value) || value < 1 || value > MAX_SYNC_BACKUP_RETENTION) {
        throw new MigrationError(
          'invalid_sync_backup_retention',
          `热备备份保留数量必须是 1 到 ${MAX_SYNC_BACKUP_RETENTION} 的整数。`,
          400,
        )
      }
      syncBackupRetention = value
    }
    if (pathWithin(snapshotsRoot, transfersRoot) || pathWithin(transfersRoot, snapshotsRoot)) {
      throw new MigrationError('storage_root_overlap', '快照生成根目录和接收暂存根目录不能相同或互相包含。', 400)
    }
    if (snapshotsRoot !== this.snapshotsRoot) await this._prepareStorageRoot(snapshotsRoot, '快照生成暂存根目录')
    if (transfersRoot !== this.transfersRoot) await this._prepareStorageRoot(transfersRoot, '接收暂存根目录')
    await this._persistStorageRoots(snapshotsRoot, transfersRoot, syncBackupRetention)
    this.snapshotsRoot = snapshotsRoot
    this.transfersRoot = transfersRoot
    this.syncBackupRetention = syncBackupRetention
    try {
      await this.sync?.pruneBackups?.()
    } catch (error) {
      this._logger?.warn?.('[dsh-lan-migration] could not prune sync backups after saving retention:', error?.code ?? error?.message ?? error)
    }
    return this.getUiState()
  }

  /** Open a fixed plugin-managed directory for local browsing. */
  async openDirectory(kind) {
    const directories = {
      data: this.dataDir,
      backups: join(this.dataDir, 'backups'),
      snapshots: this.snapshotsRoot,
      transfers: this.transfersRoot,
    }
    if (typeof kind !== 'string' || !Object.hasOwn(directories, kind)) {
      throw new MigrationError('invalid_directory_kind', '只能打开插件管理的数据、备份、快照暂存或接收暂存目录。', 400)
    }
    const directory = directories[kind]
    try {
      await mkdir(directory, { recursive: true })
    } catch (error) {
      throw new MigrationError('directory_unavailable', `无法创建要打开的目录：${error?.message || '创建失败'}`, 500)
    }
    try {
      await this._openDirectory(directory)
    } catch (error) {
      throw new MigrationError('directory_open_failed', `无法在系统文件管理器中打开目录：${error?.message || '打开失败'}`, 500)
    }
    return this.getUiState()
  }

  async startContinuousSync(requestId) {
    await this.sync.startContinuousSync(requestId)
    return this.getUiState()
  }

  async setSyncPaused(syncId, paused) {
    await this.sync.setSyncPaused(syncId, paused)
    return this.getUiState()
  }

  async requestCutover(syncId) {
    await this.sync.requestCutover(syncId)
    return this.getUiState()
  }

  async setCutoverDecision(syncId, approve) {
    await this.sync.setCutoverDecision(syncId, approve)
    return this.getUiState()
  }

  async cancelCutover(syncId) {
    await this.sync.cancelCutover(syncId)
    return this.getUiState()
  }

  async removeSync(syncId) {
    await this.sync.removeSync(syncId)
    return this.getUiState()
  }

  async syncTickNow() {
    await this.sync.tick()
    return this.getUiState()
  }

  _assertSnapshotRootSafeForPlan(plan) {
    for (const workspace of plan?.workspaces ?? []) {
      for (const directory of workspace.directories ?? []) {
        if (typeof directory.path === 'string' && pathWithin(directory.path, this.snapshotsRoot)) {
          throw new MigrationError('snapshot_root_inside_source',
            '快照生成暂存根目录不能位于待快照的工作区目录内；请在面板中更换暂存根目录后重试。', 400)
        }
      }
    }
  }

  _assertTransferRootSafeForDecision(decision) {
    for (const mapping of Object.values(decision?.pathMappings ?? {})) {
      if (typeof mapping !== 'string') continue
      let target
      try { target = validateTargetRoot(mapping) } catch { continue }
      if (pathWithin(target, this.transfersRoot)) {
        throw new MigrationError('transfer_root_inside_target',
          '接收暂存根目录不能位于目标恢复目录内；请在面板中更换暂存根目录后重试。', 409)
      }
    }
  }

  _lineageFile(kind, lineageId) {
    if (typeof lineageId !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(lineageId)) return null
    return join(this.dataDir, kind, `${lineageId}.json`)
  }

  _readLineageJson(kind, lineageId) {
    const path = this._lineageFile(kind, lineageId)
    if (!path || !existsSync(path)) return null
    try {
      const value = JSON.parse(readFileSync(path, 'utf8'))
      return isPlain(value) && value.version === 1 ? value : null
    } catch { return null }
  }

  _readLineageDirectory(kind) {
    const dir = join(this.dataDir, kind)
    if (!existsSync(dir)) return []
    const values = []
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue
      const value = this._readLineageJson(kind, name.slice(0, -5))
      if (value) values.push(value)
    }
    return values
  }

  _returnBindingFor(workspace, receipts) {
    const currentRoot = workspace.directories?.[0]?.path
    if (typeof currentRoot !== 'string') return undefined
    // A receipt outlives the sessions it describes: the user may delete or
    // detach a restored replica later. Only advertise mappings whose replica
    // session is still part of the current workspace history; stale mappings
    // would make the whole read-only plan fail target-side validation.
    // If history metadata is unavailable, keep the old behavior rather than
    // silently dropping every mapping; plans only pass target validation when
    // history was available on the sender.
    const knownSessions = Array.isArray(workspace.history?.sessions)
      ? new Set(workspace.history.sessions.map(item => item.id))
      : null
    for (const receipt of receipts) {
      const record = (receipt.workspaces ?? []).find(item => item.targetWorkspaceId === String(workspace.id))
      if (!record || restorePath(record.targetRootPath) !== restorePath(currentRoot)) continue
      const sessions = (receipt.sessions ?? []).filter(item => typeof item.replicaSessionId === 'string'
        && (knownSessions === null || knownSessions.has(item.replicaSessionId))
        && Number.isInteger(item.remoteBaselineEvents) && item.remoteBaselineEvents >= 0
        && typeof item.remoteEventsHash === 'string')
      return {
        version: 1,
        lineageId: receipt.lineageId,
        originalWorkspaceId: record.originalWorkspaceId,
        originalRootPath: record.originalRootPath,
        incremental: Array.isArray(record.files),
        ...(Array.isArray(record.files) ? { baselineFiles: record.files } : {}),
        sessions: sessions.map(item => ({
          sourceSessionId: item.replicaSessionId,
          originalSessionId: item.originalSessionId ?? item.replicaSessionId,
          baselineEvents: item.remoteBaselineEvents,
          baselineHash: item.remoteEventsHash,
        })),
      }
    }
    return undefined
  }

  _isReturnManifest(manifest) {
    return (manifest?.workspaces ?? []).some(workspace => workspace?.returnSync?.version === 1)
  }

  async _persistOutgoingLedger(job) {
    if (!job?.manifest || !job.result || this._isReturnManifest(job.manifest)) return
    const manifest = job.manifest
    const result = job.result
    const workspaceResults = new Map((result.sessionMigration?.workspaces ?? []).map(item => [item.sourceWorkspaceId, item]))
    const sessionResults = new Map((result.sessionMigration?.sessions ?? []).map(item => [item.sourceSessionId, item]))
    const workspaces = []
    const sessions = []
    for (const workspace of manifest.workspaces) {
      const mapped = workspaceResults.get(workspace.workspaceId)
      if (!mapped?.targetWorkspaceId) continue
      workspaces.push({
        originalWorkspaceId: workspace.workspaceId,
        title: workspace.title,
        originalRootPath: workspace.sourcePrimaryPath,
        targetWorkspaceId: mapped.targetWorkspaceId,
        targetEnvironmentId: mapped.targetEnvironmentId,
        targetRootPath: mapped.targetRootPath,
        files: (workspace.regularFiles ?? []).map(file => ({ path: file.path, size: file.size, sha256: file.sha256 ?? file.blobId })),
      })
      for (const record of workspace.sessions ?? []) {
        const mappedSession = sessionResults.get(record.sourceSessionId)
        if (!mappedSession?.targetSessionId) continue
        sessions.push({
          originalSessionId: record.sourceSessionId,
          replicaSessionId: mappedSession.targetSessionId,
          localSessionId: record.sourceSessionId,
          localBaselineEvents: record.events,
          localEventsHash: record.sourceEventsHash,
          root: record.root === true,
        })
      }
    }
    const ledger = {
      version: 1,
      lineageId: job.jobId,
      manifestHash: job.manifestHash,
      createdAt: iso(this.now()),
      workspaces,
      sessions,
    }
    await mkdir(join(this.dataDir, 'lineages'), { recursive: true })
    await writeFile(this._lineageFile('lineages', job.jobId), JSON.stringify(ledger, null, 2), 'utf8')
  }

  async _persistIncomingReceipt(job, result) {
    if (!job?.manifest || result?.status !== 'done' || this._isReturnManifest(job.manifest)) return
    const manifest = job.manifest
    const workspaceResults = new Map((result.sessionMigration?.workspaces ?? []).map(item => [item.sourceWorkspaceId, item]))
    const sessionResults = new Map((result.sessionMigration?.sessions ?? []).map(item => [item.sourceSessionId, item]))
    const workspaces = []
    const sessions = []
    for (const workspace of manifest.workspaces) {
      const mapped = workspaceResults.get(workspace.workspaceId)
      if (!mapped?.targetWorkspaceId) continue
      workspaces.push({
        originalWorkspaceId: workspace.workspaceId,
        title: workspace.title,
        originalRootPath: workspace.sourcePrimaryPath,
        targetWorkspaceId: mapped.targetWorkspaceId,
        targetEnvironmentId: mapped.targetEnvironmentId,
        targetRootPath: mapped.targetRootPath,
        files: (workspace.regularFiles ?? []).map(file => ({ path: file.path, size: file.size, sha256: file.sha256 ?? file.blobId })),
      })
      for (const record of workspace.sessions ?? []) {
        const mappedSession = sessionResults.get(record.sourceSessionId)
        if (!mappedSession?.targetSessionId || typeof record.sourceEventsHash !== 'string') continue
        sessions.push({
          originalSessionId: record.sourceSessionId,
          replicaSessionId: mappedSession.targetSessionId,
          remoteBaselineEvents: record.events,
          remoteEventsHash: record.sourceEventsHash,
          root: record.root === true,
        })
      }
    }
    const receipt = {
      version: 1,
      lineageId: job.jobId,
      manifestHash: job.manifestHash,
      createdAt: iso(this.now()),
      sourceDevice: manifest.sourceDevice,
      workspaces,
      sessions,
    }
    await mkdir(join(this.dataDir, 'receipts'), { recursive: true })
    await writeFile(this._lineageFile('receipts', job.jobId), JSON.stringify(receipt, null, 2), 'utf8')
  }

  async _updateReceiptAfterReturn(job, result) {
    if (!job?.manifest || result?.status !== 'done') return
    const returnWorkspace = job.manifest.workspaces.find(workspace => workspace.returnSync?.version === 1)
    const receipt = this._readLineageJson('receipts', returnWorkspace?.returnSync?.lineageId)
    if (!receipt) return
    const resultSessions = new Map((result.sessionMigration?.sessions ?? []).map(item => [item.sourceSessionId, item]))
    const existing = new Map((receipt.sessions ?? []).map(item => [item.replicaSessionId, item]))
    // A return batch may contain only files or only the session families that
    // changed. Rebuild only the mappings this batch actually carries, keeping
    // every other receipt mapping for a later incremental return; otherwise a
    // file-only return would erase the lineages and later returns would create
    // duplicate sessions instead of appending to the original replicas.
    const mergedSessions = new Map(existing)
    for (const workspace of job.manifest.workspaces ?? []) {
      for (const record of workspace.sessions ?? []) {
        const prior = existing.get(record.sourceSessionId)
        const mapped = resultSessions.get(record.sourceSessionId)
        mergedSessions.set(record.sourceSessionId, {
          originalSessionId: prior?.originalSessionId ?? mapped?.targetSessionId ?? record.sourceSessionId,
          replicaSessionId: record.sourceSessionId,
          remoteBaselineEvents: record.events,
          remoteEventsHash: record.sourceEventsHash,
          ...(mapped?.targetSessionId ? { localMirrorSessionId: mapped.targetSessionId } : {}),
          root: record.root === true,
        })
      }
    }
    receipt.sessions = [...mergedSessions.values()]
    const byId = new Map((receipt.workspaces ?? []).map(item => [item.targetWorkspaceId, item]))
    for (const workspace of job.manifest.workspaces) {
      const current = byId.get(workspace.workspaceId) ?? (receipt.workspaces ?? [])[0]
      if (!current) continue
      current.files = (workspace.returnBaselineFiles ?? workspace.regularFiles ?? []).map(file => ({ path: file.path, size: file.size, sha256: file.sha256 ?? file.blobId }))
    }
    receipt.updatedAt = iso(this.now())
    await writeFile(this._lineageFile('receipts', receipt.lineageId), JSON.stringify(receipt, null, 2), 'utf8')
  }

  async _updateLedgerAfterIncomingReturn(manifest, result) {
    const returnWorkspace = (manifest?.workspaces ?? []).find(workspace => workspace.returnSync?.version === 1)
    if (!returnWorkspace || result?.status !== 'done') return
    const ledger = this._readLineageJson('lineages', returnWorkspace.returnSync.lineageId)
    if (!ledger) return
    const mapped = new Map((result.sessionMigration?.sessions ?? []).map(item => [item.sourceSessionId, item]))
    for (const workspace of manifest.workspaces) {
      for (const record of workspace.sessions ?? []) {
        const target = mapped.get(record.sourceSessionId)
        if (!target?.targetSessionId) continue
        let entry = (ledger.sessions ?? []).find(item => item.replicaSessionId === record.sourceSessionId)
        if (!entry) {
          entry = { originalSessionId: target.targetSessionId, replicaSessionId: record.sourceSessionId }
          ledger.sessions.push(entry)
        }
        entry.localSessionId = target.targetSessionId
        entry.localBaselineEvents = target.localBaselineEvents ?? record.events
        entry.localEventsHash = target.localEventsHash ?? hashJson([])
        entry.root = record.root === true
      }
      const current = (ledger.workspaces ?? []).find(item => item.targetWorkspaceId === workspace.workspaceId)
      if (current) current.files = (workspace.returnBaselineFiles ?? workspace.regularFiles ?? []).map(file => ({ path: file.path, size: file.size, sha256: file.sha256 ?? file.blobId }))
    }
    ledger.updatedAt = iso(this.now())
    await writeFile(this._lineageFile('lineages', ledger.lineageId), JSON.stringify(ledger, null, 2), 'utf8')
  }

  now() {
    return this._now()
  }

  getUiState(options = {}) {
    this._prune()
    const now = this.now()
    const inventory = this.inventory ?? null
    const inventoryFinishedAt = inventory?.finishedAt ?? null
    const omitInventory = options?.includeInventory === false
      && (options?.inventoryFinishedAt ?? null) === inventoryFinishedAt
    const inventoryAge = inventory ? now - Date.parse(inventory.finishedAt) : null
    return {
      protocolVersion: PROTOCOL_VERSION,
      pluginVersion: this._pluginVersion,
      phase: 'phase1-experimental',
      readOnly: false,
      agentToolsReadOnly: true,
      capabilities: { planning: true, userConfirmedMigration: true, profileMigration: false, threeWayMerge: false },
      quiesce: this.quiesce?.getState() ?? null,
      lastReset: this._lastReset ? { ...this._lastReset } : null,
      generatedAt: iso(now),
      device: this.device,
      paths: {
        dataDir: this.dataDir,
        backupsDir: join(this.dataDir, 'backups'),
        syncDir: join(this.dataDir, 'sync'),
        snapshotsDir: this.snapshotsRoot,
        transfersDir: this.transfersRoot,
        defaultSnapshotsDir: this._defaultSnapshotsRoot,
        defaultTransfersDir: this._defaultTransfersRoot,
        syncBackupRetention: this.syncBackupRetention,
        defaultSyncBackupRetention: this._defaultSyncBackupRetention,
      },
      listener: {
        ...this.listener,
        pairingCode: this.listener.active && this.pairingWindow ? this.pairingWindow.formatted : null,
        pairingCodeExpiresAt: this.pairingWindow ? iso(this.pairingWindow.expiresAt) : null,
        pairingCodeExpiresInMs: this.pairingWindow ? Math.max(0, this.pairingWindow.expiresAt - now) : 0,
      },
      interfaces: this.listInterfaces(),
      ...(omitInventory ? {} : { inventory }),
      inventoryFinishedAt,
      inventoryAgeMs: inventoryAge,
      scanning: this.scanPromise !== null,
      incomingPairings: [...this.pairings.values()]
        .filter(pair => pair.direction === 'incoming' && !pair.syncEnrolled)
        .map(pair => this._publicPairing(pair)),
      outgoingPairings: [...this.pairings.values()]
        .filter(pair => pair.direction === 'outgoing' && !pair.syncEnrolled)
        .map(pair => this._publicPairing(pair)),
      incomingRequests: [...this.incomingRequests.values()].map(request => this._publicIncomingRequest(request)),
      outgoingRequests: [...this.outgoingRequests.values()].map(request => this._publicOutgoingRequest(request)),
      transfers: [...this.transfers.values()].map(job => this._publicTransfer(job)),
      sync: this.sync.getUiState(),
      discovered: this.discovered,
      defaults: {
        port: DEFAULT_LAN_PORT,
        discoveryPort: DEFAULT_DISCOVERY_PORT,
      },
      limits: {
        pairingCodeTtlMs: PAIRING_CODE_TTL_MS,
        pairApprovalTtlMs: PAIR_APPROVAL_TTL_MS,
        requestApprovalTtlMs: REQUEST_APPROVAL_TTL_MS,
        largeDirThresholdBytes: this._largeDirBytes,
        chunkBytes: this._chunkBytes,
      },
    }
  }

  listInterfaces() {
    return listPrivateInterfaces(this._networkInterfaces())
  }

  _publicPairing(pair) {
    return {
      pairingId: pair.pairingId,
      direction: pair.direction,
      status: pair.status,
      createdAt: pair.createdAt,
      updatedAt: pair.updatedAt,
      ...(pair.expiresAt ? { expiresAt: iso(pair.expiresAt) } : {}),
      ...(pair.approvedAt ? { approvedAt: pair.approvedAt } : {}),
      ...(pair.rejectedAt ? { rejectedAt: pair.rejectedAt } : {}),
      peer: pair.peer,
      ...(pair.endpoint ? { endpoint: pair.endpoint } : {}),
      ...(pair.lastPollError ? { lastPollError: pair.lastPollError } : {}),
    }
  }

  _publicIncomingRequest(request) {
    return {
      requestId: request.requestId,
      pairingId: request.pairingId,
      status: request.status,
      receivedAt: request.receivedAt,
      updatedAt: request.updatedAt,
      expiresAt: iso(request.expiresAt),
      planHash: request.planHash,
      plan: request.plan,
      decision: request.decision,
      targetChecks: request.targetChecks,
      ...(request.transferId ? { transferId: request.transferId } : {}),
    }
  }

  _publicOutgoingRequest(request) {
    return {
      requestId: request.requestId,
      pairingId: request.pairingId,
      status: request.status,
      targetStatus: request.targetStatus,
      createdAt: request.createdAt,
      updatedAt: request.updatedAt,
      expiresAt: iso(request.expiresAt),
      planHash: request.planHash,
      plan: request.plan,
      decision: request.decision,
      target: request.target,
      ...(request.error ? { error: request.error } : {}),
      ...(request.transferId ? { transferId: request.transferId } : {}),
    }
  }

  _publicTransfer(job) {
    const manifest = job.manifest
    return {
      jobId: job.jobId,
      direction: job.direction,
      requestId: job.requestId,
      pairingId: job.pairingId,
      status: job.status,
      phase: job.phase,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      progress: { ...job.progress },
      totals: manifest?.totals ?? job.totals ?? null,
      target: job.target ?? null,
      resumable: job.resumable === true,
      ...(job.flowDetached ? { flowDetached: true } : {}),
      ...(job.error ? { error: job.error } : {}),
      ...(job.result ? { result: job.result } : {}),
      ...(job.snapshotReadyAt ? { snapshotReadyAt: job.snapshotReadyAt } : {}),
      ...(job.manifestHash ? { manifestHash: job.manifestHash } : {}),
      ...(job.metrics ? { metrics: job.metrics } : {}),
      ...(job.direction === 'outgoing'
        ? { snapshotDir: job.snapshotDir || join(this.snapshotsRoot, job.jobId) }
        : { receiveDir: job.jobDir || job.blobsDir || join(this.transfersRoot, job.jobId) }),
    }
  }

  _roundMetric(value, digits = 1) {
    if (!Number.isFinite(value)) return null
    const factor = 10 ** digits
    return Math.round(Math.max(0, value) * factor) / factor
  }

  _initJobMetrics(job, now) {
    job._metricStartedMs = now
    job._metricChunkSumMs = 0
    job._metricChunkMaxMs = 0
    const base = { startedAt: iso(now), finishedAt: null, totalMs: null }
    if (job.direction === 'incoming') {
      job.metrics = {
        ...base,
        phases: { receivingMs: null, verifyMs: null, materializeMs: null, applyMs: null },
        receive: { bytes: 0, chunks: 0, avgChunkMs: null, maxChunkMs: null, throughputMiBps: null },
      }
    } else {
      job.metrics = {
        ...base,
        phases: { snapshotMs: null, uploadMs: null, completeMs: null },
        chunkBytes: this._chunkBytes,
        upload: {
          bytes: 0,
          chunks: 0,
          failedChunks: 0,
          resumedBytes: 0,
          avgChunkMs: null,
          maxChunkMs: null,
          throughputMiBps: null,
        },
        target: null,
      }
    }
  }

  _refreshUploadMetrics(job) {
    const upload = job.metrics?.upload
    const phases = job.metrics?.phases
    if (!upload || !phases) return
    const elapsed = Number(phases.uploadMs)
    if (Number.isFinite(elapsed) && elapsed > 0) {
      const bytes = Math.max(0, Number(job.progress?.bytesDone) || 0)
      upload.throughputMiBps = this._roundMetric((bytes / 1048576) / (elapsed / 1000), 2)
    } else {
      upload.throughputMiBps = null
    }
  }

  _updateLiveUploadMetrics(job) {
    if (!job.metrics || job._uploadStartedMs == null) return
    const elapsed = this._now() - job._uploadStartedMs
    job.metrics.phases.uploadMs = this._roundMetric((job._uploadBaseMs ?? 0) + elapsed, 1)
    this._refreshUploadMetrics(job)
  }

  _recordOutgoingChunk(job, durationMs, bytes) {
    const upload = job.metrics?.upload
    if (!upload) return
    const ms = Math.max(0, Number(durationMs) || 0)
    upload.bytes += bytes
    upload.chunks += 1
    job._metricChunkSumMs = (job._metricChunkSumMs ?? 0) + ms
    job._metricChunkMaxMs = Math.max(job._metricChunkMaxMs ?? 0, ms)
    upload.avgChunkMs = this._roundMetric(job._metricChunkSumMs / upload.chunks, 1)
    upload.maxChunkMs = this._roundMetric(job._metricChunkMaxMs, 1)
  }

  _recordIncomingChunk(job, durationMs, bytes) {
    const receive = job.metrics?.receive
    if (!receive) return
    const ms = Math.max(0, Number(durationMs) || 0)
    receive.bytes += bytes
    receive.chunks += 1
    job._metricChunkSumMs = (job._metricChunkSumMs ?? 0) + ms
    job._metricChunkMaxMs = Math.max(job._metricChunkMaxMs ?? 0, ms)
    receive.avgChunkMs = this._roundMetric(job._metricChunkSumMs / receive.chunks, 1)
    receive.maxChunkMs = this._roundMetric(job._metricChunkMaxMs, 1)
    const elapsed = Math.max(0, this._now() - job._metricStartedMs)
    job.metrics.phases.receivingMs = this._roundMetric(elapsed, 1)
    const bytesDone = Math.max(0, Number(job.progress?.bytesDone) || 0)
    receive.throughputMiBps = elapsed > 0 ? this._roundMetric((bytesDone / 1048576) / (elapsed / 1000), 2) : null
  }

  _finishJobMetrics(job, now = this._now()) {
    if (!job.metrics) return
    job.metrics.finishedAt = iso(now)
    if (Number.isFinite(job._metricStartedMs)) {
      job.metrics.totalMs = this._roundMetric(now - job._metricStartedMs, 1)
    }
  }

  /** Read-only projection for the model-facing tool. Never includes the pairing code or keys. */
  async readOnlyForAgent(action = 'status') {
    if (!['status', 'dry_run', 'requests', 'pairings'].includes(action)) {
      throw new MigrationError('invalid_action', '只读工具仅支持 status、dry_run、requests、pairings。')
    }
    if (action === 'dry_run' && !this.inventory) await this.scanInventory()
    this._prune()
    const state = this.getUiState()
    if (action === 'dry_run') {
      return {
        readOnly: true,
        note: '这是本地只读盘点，未发送或写入任何文件。',
        inventory: state.inventory,
      }
    }
    if (action === 'requests') {
      return {
        readOnly: true,
        note: '批准、拒绝、修改选择、开始/取消传输只能由用户在 Plugins → 局域网迁移 中完成；Agent 不能代为确认或启动迁移。',
        incomingRequests: state.incomingRequests,
        outgoingRequests: state.outgoingRequests,
        transfers: state.transfers,
      }
    }
    if (action === 'pairings') {
      return {
        readOnly: true,
        note: '配对码不会提供给 Agent。配对和请求批准只能由用户在本地面板操作。',
        incomingPairings: state.incomingPairings,
        outgoingPairings: state.outgoingPairings,
      }
    }
    return {
      readOnly: true,
      phase: state.phase,
      note: '此工具只读。用户可在本地面板批准并显式启动 Phase 1 正向工作区迁移；Agent 不能批准配对/计划、开始或取消迁移，也不能编辑目标端配置。',
      device: state.device,
      listener: {
        active: state.listener.active,
        host: state.listener.host,
        port: state.listener.port,
        discoveryActive: state.listener.discoveryActive,
        pairingCodeActive: typeof state.listener.pairingCode === 'string',
      },
      totals: state.inventory?.totals ?? null,
      counts: {
        incomingPairingsPending: state.incomingPairings.filter(pair => pair.status === 'awaiting_target_approval').length,
        incomingRequestsPending: state.incomingRequests.filter(request => request.status === 'awaiting_user').length,
        outgoingRequestsPending: state.outgoingRequests.filter(request => request.status === 'pending_target').length,
        transfersActive: state.transfers.filter(job => ['queued', 'freezing', 'snapshotting', 'uploading', 'verifying', 'restoring'].includes(job.status)).length,
        transfersDone: state.transfers.filter(job => job.status === 'done').length,
        transfersFailed: state.transfers.filter(job => job.status === 'failed').length,
      },
      quiesce: state.quiesce,
      transfers: state.transfers,
      pendingIncomingRequests: state.incomingRequests
        .filter(request => request.status === 'awaiting_user')
        .map(request => ({
          requestId: request.requestId,
          source: request.plan.senderDevice,
          receivedAt: request.receivedAt,
          planHash: request.planHash,
          totals: request.plan.totals,
          workspaces: request.plan.workspaces.map(workspace => ({
            workspaceId: workspace.workspaceId,
            title: workspace.title,
            included: workspace.included,
            includedBytes: workspace.includedBytes,
          })),
        })),
    }
  }

  async scanInventory() {
    if (this.scanPromise !== null) return this.scanPromise
    this.scanPromise = (async () => {
      const workspaces = await this.getWorkspaceDescriptors()
      const inventory = await this._scan(workspaces, { largeDirBytes: this._largeDirBytes })
      this.inventory = inventory
      return inventory
    })()
    try {
      return await this.scanPromise
    } finally {
      this.scanPromise = null
    }
  }

  async getWorkspaceDescriptors() {
    if (!this.registry || typeof this.registry.list !== 'function') {
      throw new MigrationError('workspace_service_unavailable', 'DSH 工作区注册表不可用，无法只读盘点。', 503)
    }
    const workspaces = this.registry.list()
    let sessionSnapshots = null
    let sessionHistoryError = null
    const sessionSnapshotRequested = Boolean(this._session && typeof this._session.listSnapshots === 'function')
    if (sessionSnapshotRequested) {
      try { sessionSnapshots = await this._session.listSnapshots() }
      catch (error) { sessionHistoryError = String(error?.message ?? 'session history unavailable').slice(0, 300) }
    }
    const returnReceipts = this._readLineageDirectory('receipts')
    const descriptors = []
    for (const workspace of workspaces) {
      const directories = []
      const envStore = this.registry.environments
      const environment = envStore?.get?.(workspace.defaultEnvironmentId)
      for (const resource of environment?.resources ?? []) {
        if (resource?.kind !== 'dir' || typeof resource.path !== 'string') continue
        directories.push({ path: resource.path, role: directories.length === 0 ? 'primary' : 'additional' })
      }
      if (directories.length === 0 && typeof envStore?.mainDirectory === 'function') {
        try {
          const path = envStore.mainDirectory(workspace.defaultEnvironmentId)
          if (typeof path === 'string' && path) directories.push({ path, role: 'primary' })
        } catch {}
      }
      let history
      if (Array.isArray(sessionSnapshots)) {
        history = describeWorkspaceHistory(Array.isArray(workspace.sessionIds) ? workspace.sessionIds : [], sessionSnapshots)
      } else if (sessionSnapshotRequested) {
        history = { rootSessionIds: [], sessions: [], error: sessionHistoryError || 'session history unavailable' }
      }
      const descriptor = {
        id: String(workspace.id),
        title: String(workspace.title ?? workspace.id),
        environmentId: String(workspace.defaultEnvironmentId ?? ''),
        sessionCount: Array.isArray(workspace.sessionIds) ? workspace.sessionIds.length : 0,
        ...(history ? { history } : {}),
        directories,
      }
      const returnSync = this._returnBindingFor(descriptor, returnReceipts)
      if (returnSync) descriptor.returnSync = returnSync
      descriptors.push(descriptor)
    }
    return descriptors
  }

  _localBindAddresses() {
    const addresses = new Set(['127.0.0.1'])
    for (const iface of this.listInterfaces()) addresses.add(iface.address)
    return addresses
  }

  async startListening(input) {
    if (this.listener.active && this.httpServer) return this.getUiState()
    if (!isPlain(input)) throw new MigrationError('invalid_request', '请选择局域网网卡并填写端口。')
    const host = String(input.host ?? '').trim()
    if (!this._localBindAddresses().has(host)) {
      throw new MigrationError('invalid_bind_address', '只能绑定本机已分配的局域网 IPv4 地址。')
    }
    const port = input.port === '' || input.port === undefined || input.port === null ? DEFAULT_LAN_PORT : Number(input.port)
    const discoveryPort = input.discoveryPort === undefined || input.discoveryPort === ''
      ? this._discoveryPort
      : Number(input.discoveryPort)
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new MigrationError('invalid_port', '监听端口无效。')
    if (!Number.isInteger(discoveryPort) || discoveryPort < 0 || discoveryPort > 65535) {
      throw new MigrationError('invalid_discovery_port', '发现端口无效。')
    }
    const server = http.createServer((req, res) => {
      this._handleLanRequest(req, res).catch(error => {
        const info = publicError(error)
        if (info.status >= 500) this._logger?.warn?.('[dsh-lan-migration] LAN handler failed:', error?.code ?? 'internal')
        const errorBody = { code: info.code, message: info.message }
        if (info.retryAfterMs !== undefined) {
          errorBody.retryAfterMs = info.retryAfterMs
          if (!res.headersSent) res.setHeader('retry-after', String(Math.max(1, Math.ceil(info.retryAfterMs / 1000))))
        }
        writeJson(res, info.status, { ok: false, error: errorBody })
      })
    })
    server.maxConnections = 48
    server.headersTimeout = 10_000
    server.requestTimeout = 15_000
    server.keepAliveTimeout = 5_000
    server.on('clientError', (_error, socket) => { try { socket.destroy() } catch {} })
    try {
      await new Promise((resolve, reject) => {
        const onError = error => { server.removeListener('listening', onListening); reject(error) }
        const onListening = () => { server.removeListener('error', onError); resolve() }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen({ port, host, exclusive: true })
      })
    } catch (error) {
      try { server.close() } catch {}
      throw new MigrationError('listen_failed', `无法监听 ${host}:${port}：${error?.code ?? 'bind failed'}`, 409)
    }
    const actualPort = server.address().port
    server.on('error', error => { this.listener.error = `HTTP 监听异常：${error?.code ?? 'unknown'}` })
    this.httpServer = server
    this.listener = {
      active: true,
      host,
      port: actualPort,
      discoveryPort: discoveryPort || null,
      discoveryActive: false,
      discoveryError: null,
      startedAt: iso(this.now()),
      error: null,
    }
    this._rotatePairingWindow()
    if (discoveryPort > 0) {
      try {
        const responder = this._makeDiscoveryResponder({
          bindAddress: host,
          port: discoveryPort,
          getAnnouncement: probeId => ({
            magic: PROTOCOL_MAGIC,
            v: PROTOCOL_VERSION,
            type: 'announcement',
            probeId,
            device: this.device,
            port: actualPort,
          }),
          isAllowedPeer: remote => this._isAllowedDiscoveryPeer(remote),
        })
        await responder.start()
        this.discoveryResponder = responder
        this.listener.discoveryActive = true
      } catch (error) {
        this.listener.discoveryError = `UDP 发现端口 ${discoveryPort} 不可用（${error?.code ?? 'unknown'}）；仍可手动输入 IP:端口。`
        this.discoveryResponder = null
      }
    }
    this._lastReset = null
    return this.getUiState()
  }

  _isAllowedDiscoveryPeer(remote) {
    const address = normalizeRemoteAddress(remote)
    if (!isPrivateIPv4(address, { allowLoopback: true })) return false
    const host = this.listener.host
    if (host === '127.0.0.1') return address === '127.0.0.1'
    const iface = this.listInterfaces().find(item => item.address === host)
    if (!iface) return false
    return sameSubnet(address, host, iface.netmask)
  }

  _rotatePairingWindow() {
    const raw = generatePairingCode()
    const now = this.now()
    this.pairingWindow = {
      id: randomBytes(8).toString('hex'),
      raw,
      formatted: formatPairingCode(raw),
      expiresAt: now + PAIRING_CODE_TTL_MS,
    }
    this.handshakes.clear()
  }

  rotatePairingCode() {
    if (!this.listener.active) throw new MigrationError('not_listening', '请先开始接收，再生成配对码。')
    this._rotatePairingWindow()
    return this.getUiState()
  }

  async stopListening() {
    if (this._closed) return this.getUiState()
    if (this.sync?.hasAny()) {
      throw new MigrationError('sync_active', '持续同步进行中；请先暂停或移除持续同步关系，再停止接收。', 409)
    }
    const server = this.httpServer
    const responder = this.discoveryResponder
    this.httpServer = null
    this.discoveryResponder = null
    this.pairingWindow = null
    this.handshakes.clear()
    for (const pair of this.pairings.values()) {
      if (pair.direction === 'incoming' && pair.status === 'awaiting_target_approval') {
        pair.status = 'expired'
        pair.updatedAt = iso(this.now())
      }
    }
    if (responder) {
      try { await responder.close() } catch {}
    }
    if (server) {
      await new Promise(resolve => {
        let settled = false
        const done = () => { if (!settled) { settled = true; resolve() } }
        try { server.close(done) } catch { done() }
        try { server.closeAllConnections?.() } catch {}
        const timer = setTimeout(done, 2000)
        timer.unref?.()
      })
    }
    this.listener = {
      active: false,
      host: null,
      port: null,
      discoveryPort: null,
      discoveryActive: false,
      discoveryError: null,
      startedAt: null,
      error: null,
    }
    return this.getUiState()
  }

  async scanLan() {
    const interfaces = this.listInterfaces()
    const targets = this._discoveryTargets ?? [...new Set([
      ...interfaces.map(iface => iface.broadcast),
      '255.255.255.255',
    ])]
    const result = await this._probeLan({
      targets,
      discoveryPort: this._discoveryPort,
      timeoutMs: 1400,
    })
    this.discovered = result.devices.map(item => ({ ...item, discoveredAt: iso(this.now()) }))
    return this.getUiState()
  }

  startBackground() {
    if (this._backgroundTimer !== null) return
    this.sync.start()
    this._backgroundTimer = setInterval(() => {
      this.refresh().catch(error => this._logger?.warn?.('[dsh-lan-migration] refresh failed:', error?.code ?? error?.message ?? 'unknown'))
    }, 1200)
    this._backgroundTimer.unref?.()
  }

  async close() {
    this._closed = true
    try { await this.sync.close() } catch {}
    try { this._requestAgent?.destroy() } catch {}
    if (this._backgroundTimer !== null) {
      clearInterval(this._backgroundTimer)
      this._backgroundTimer = null
    }
    try { this._activeOutgoingAbort?.abort() } catch {}
    try { await this.quiesce?.release?.() } catch {}
    // Stop explicitly even when marked closed: stopListening returns early on _closed.
    const server = this.httpServer
    const responder = this.discoveryResponder
    this.httpServer = null
    this.discoveryResponder = null
    this.pairingWindow = null
    this.handshakes.clear()
    if (responder) { try { await responder.close() } catch {} }
    if (server) {
      await new Promise(resolve => {
        let settled = false
        const done = () => { if (!settled) { settled = true; resolve() } }
        try { server.close(done) } catch { done() }
        try { server.closeAllConnections?.() } catch {}
        const timer = setTimeout(done, 2000)
        timer.unref?.()
      })
    }
    this.listener = {
      active: false, host: null, port: null, discoveryPort: null,
      discoveryActive: false, discoveryError: null, startedAt: null, error: null,
    }
  }

  _prune() {
    const now = this.now()
    if (this.listener.active && this.pairingWindow && this.pairingWindow.expiresAt <= now) {
      this._rotatePairingWindow()
    }
    for (const [id, handshake] of this.handshakes) {
      if (handshake.expiresAt <= now || !this.pairingWindow || handshake.windowId !== this.pairingWindow.id) {
        this.handshakes.delete(id)
      }
    }
    for (const pair of this.pairings.values()) {
      if (pair.status === 'awaiting_target_approval' && pair.expiresAt && pair.expiresAt <= now) {
        pair.status = 'expired'
        pair.updatedAt = iso(now)
      }
    }
    for (const request of this.incomingRequests.values()) {
      if (request.status === 'awaiting_user' && request.expiresAt <= now) {
        request.status = 'expired'
        request.updatedAt = iso(now)
      }
    }
    for (const request of this.outgoingRequests.values()) {
      if (request.status === 'pending_target' && request.expiresAt <= now) {
        request.status = 'expired'
        request.updatedAt = iso(now)
      }
    }
    for (const [id, seenAt] of this.seenRequests) if (now - seenAt > SEEN_REQUEST_TTL_MS) this.seenRequests.delete(id)
    for (const [key, hits] of this.rateBuckets) {
      const fresh = hits.filter(stamp => now - stamp < this._rateWindowMs)
      if (fresh.length === 0) this.rateBuckets.delete(key)
      else this.rateBuckets.set(key, fresh)
    }
  }

  _checkRate(ip, bucket, max) {
    const key = `${bucket}|${ip}`
    const now = this.now()
    const hits = (this.rateBuckets.get(key) ?? []).filter(stamp => now - stamp < this._rateWindowMs)
    if (hits.length >= max) {
      const error = new MigrationError('rate_limited', '请求过于频繁，请稍后再试。', 429)
      // The next request may succeed as soon as the oldest hit leaves the
      // sliding window. Callers retry the same request after this delay.
      error.retryAfterMs = Math.max(1, Math.ceil(hits[0] + this._rateWindowMs - now))
      throw error
    }
    hits.push(now)
    this.rateBuckets.set(key, hits)
  }

  // ---------------------------------------------------------------------------
  // Flow-level role interlock. The panel applies the same rules; these checks
  // make them authoritative for every normal/legacy client and close the race
  // where both machines start sending a plan at the same moment. Callers run
  // _prune() first so expired pending requests no longer hold a role.
  // ---------------------------------------------------------------------------
  _hasActiveIncomingFlow() {
    for (const request of this.incomingRequests.values()) {
      if (request.status === 'awaiting_user') return true
      if (request.status === 'approved' && !request.transferId) return true
    }
    for (const job of this.transfers.values()) {
      if (job.direction === 'incoming' && ACTIVE_ROLE_JOB_STATUSES.has(job.status)) return true
    }
    return false
  }

  _hasActiveOutgoingFlow() {
    // Counting the local send attempt as a commitment is what makes two
    // simultaneous plans safe: both sides reject the other's plan before it is
    // accepted, so at most one direction can succeed and both users retry.
    if (this._outgoingSendInFlight > 0) return true
    for (const request of this.outgoingRequests.values()) {
      if (request.status === 'pending_target') return true
      if (request.status === 'approved' && !request.transferId) return true
    }
    for (const job of this.transfers.values()) {
      if (job.direction === 'outgoing' && ACTIVE_ROLE_JOB_STATUSES.has(job.status)) return true
    }
    return false
  }

  _hasActiveTransferJob() {
    for (const job of this.transfers.values()) {
      if (ACTIVE_ROLE_JOB_STATUSES.has(job.status)) return true
    }
    return false
  }

  async _performResetLocalPanel(reason, deviceName = null) {
    this._stateEpoch += 1
    await this.stopListening()
    this.pairings.clear()
    this.handshakes.clear()
    this.pairingWindow = null
    this.outgoingRequests.clear()
    this.incomingRequests.clear()
    this.discovered = []
    this.inventory = null
    for (const job of this.transfers.values()) {
      // Finished/failed jobs stay visible as history, but no longer drive the
      // top flow chain or offer a retry that would need the cleared pairing.
      job.flowDetached = true
      if (job.direction === 'outgoing' && job.resumable) job.resumable = false
    }
    this._lastReset = { at: iso(this.now()), reason, deviceName: deviceName || null }
    return this.getUiState()
  }

  /** Stop and reinitialize all pre-migration panel state without touching job history. */
  async _resetLocalPanel({ reason, deviceName = null } = {}) {
    if (this._hasActiveTransferJob()) {
      throw new MigrationError('migration_busy', '迁移任务正在运行，不能停止计划；请等待任务完成或先取消。', 409)
    }
    if (this._resetInProgress) return this._resetInProgress
    const operation = this._performResetLocalPanel(reason, deviceName)
    this._resetInProgress = operation
    try {
      return await operation
    } finally {
      if (this._resetInProgress === operation) this._resetInProgress = null
    }
  }

  async _notifyPeersStopPlan() {
    const targets = new Map()
    for (const pair of this.pairings.values()) {
      if (pair.direction !== 'outgoing' || !pair.endpoint) continue
      if (pair.status !== 'awaiting_target_approval' && pair.status !== 'approved') continue
      targets.set(pair.pairingId, pair)
    }
    if (targets.size === 0) return
    const results = await Promise.allSettled([...targets.values()].map(async pair => {
      const headers = {
        'x-dsh-pairing-id': pair.pairingId,
        'x-dsh-auth': authenticate(pair.keys.pairKey, 'plan-stop', pair.pairingId),
      }
      let response
      try {
        response = await this._postTarget(pair.endpoint.address, pair.endpoint.port, '/v1/plan/stop', {}, headers, 2500)
      } catch {
        // Peer already offline: leave it to its own offline detection.
        return
      }
      const code = response?.body?.error?.code
      if (response.status === 200 || code === 'pairing_not_found' || code === 'not_found') return
      if (code === 'migration_busy' || response.status === 409) {
        throw new MigrationError('migration_busy', '对端迁移任务正在运行，不能停止计划。', 409)
      }
    }))
    const busy = results.find(result => result.status === 'rejected' && result.reason?.code === 'migration_busy')
    if (busy) throw busy.reason
  }

  /** Owner action: stop pre-migration plans on both sides and reset this panel to initial standby. */
  async stopPlan() {
    this._prune()
    if (this.sync?.hasAny()) {
      throw new MigrationError('sync_active', '持续同步进行中；请先暂停或移除持续同步关系，再停止计划。', 409)
    }
    if (this._hasActiveTransferJob()) {
      throw new MigrationError('migration_busy', '迁移任务正在运行，不能停止计划；请等待任务完成或先取消。', 409)
    }
    if (this._outgoingSendInFlight > 0) {
      throw new MigrationError('send_in_progress', '本机正在发送只读计划，请稍候再停止。', 409)
    }
    if (this._resetInProgress) return this._resetInProgress
    await this._notifyPeersStopPlan()
    return this._resetLocalPanel({ reason: 'local_stop' })
  }

  // ---------------------------------------------------------------------------
  // Local owner actions: pairing and user confirmation
  // ---------------------------------------------------------------------------

  approvePairing(pairingId) {
    this._prune()
    this._requirePairingId(pairingId)
    const pair = this.pairings.get(pairingId)
    if (!pair || pair.direction !== 'incoming') throw new MigrationError('pairing_not_found', '找不到这个配对请求。', 404)
    if (pair.status !== 'awaiting_target_approval') throw new MigrationError('pairing_not_pending', '该配对请求已处理或已过期。', 409)
    if (!this.listener.active) throw new MigrationError('not_listening', '接收已停止，无法批准配对。', 409)
    const now = this.now()
    pair.status = 'approved'
    pair.approvedAt = iso(now)
    pair.updatedAt = iso(now)
    pair.expiresAt = null
    return this.getUiState()
  }

  rejectPairing(pairingId) {
    this._prune()
    this._requirePairingId(pairingId)
    const pair = this.pairings.get(pairingId)
    if (!pair || pair.direction !== 'incoming') throw new MigrationError('pairing_not_found', '找不到这个配对请求。', 404)
    if (pair.status !== 'awaiting_target_approval') throw new MigrationError('pairing_not_pending', '该配对请求已处理或已过期。', 409)
    const now = this.now()
    pair.status = 'rejected'
    pair.rejectedAt = iso(now)
    pair.updatedAt = iso(now)
    return this.getUiState()
  }

  _requirePairingId(pairingId) {
    if (typeof pairingId !== 'string' || !PAIRING_ID_PATTERN.test(pairingId)) {
      throw new MigrationError('invalid_pairing_id', '配对标识无效。')
    }
  }

  approveIncoming(requestId, selection, pathMappings) {
    this._prune()
    if (!this.listener.active) throw new MigrationError('not_listening', '接收已停止，无法确认并回传决策。请先重新开始接收。', 409)
    const request = this._pendingIncoming(requestId)
    if (!isPlain(selection)) throw new MigrationError('invalid_selection', '批准选项无效。')
    const allowedWorkspaceIds = new Set(request.plan.workspaces.map(workspace => workspace.workspaceId))
    for (const key of Object.keys(selection)) {
      if (!allowedWorkspaceIds.has(key)) throw new MigrationError('invalid_selection', '批准选项包含未知工作区。')
    }
    const approvedSelection = {}
    let selectedBytes = 0
    let selectedFiles = 0
    let includedWorkspaces = 0
    let selectedSessions = 0
    let selectedSessionRecords = 0
    for (const workspace of request.plan.workspaces) {
      const choice = selection[workspace.workspaceId]
      if (!isPlain(choice) || typeof choice.included !== 'boolean') {
        throw new MigrationError('invalid_selection', '请为每个工作区明确选择是否包含。')
      }
      const optionalChoice = choice.optional === undefined ? [] : choice.optional
      if (!Array.isArray(optionalChoice)) throw new MigrationError('invalid_selection', '可选目录选择无效。')
      const knownOptional = new Map(workspace.optionalEntries.map(entry => [entry.key, entry]))
      const optional = []
      const seen = new Set()
      for (const key of optionalChoice) {
        if (typeof key !== 'string' || !knownOptional.has(key) || seen.has(key)) {
          throw new MigrationError('invalid_selection', '可选目录不在原计划中。')
        }
        seen.add(key)
        optional.push(key)
      }
      if (!choice.included && optional.length > 0) {
        throw new MigrationError('invalid_selection', '已排除的工作区不能同时包含大目录。')
      }
      if (choice.sessions !== undefined && typeof choice.sessions !== 'boolean') {
        throw new MigrationError('invalid_selection', '会话历史选择无效。')
      }
      const sessions = choice.sessions === true
      const history = workspace.history
      const historySessions = Array.isArray(history?.sessions) ? history.sessions : []
      const historyRoots = Array.isArray(history?.rootSessionIds) ? history.rootSessionIds : []
      if (!choice.included && sessions) throw new MigrationError('invalid_selection', '已排除的工作区不能同时迁移会话历史。')
      if (sessions && (historySessions.length === 0 || historyRoots.length === 0)) {
        throw new MigrationError('session_history_empty', `工作区「${workspace.title}」没有可迁移的历史会话。`)
      }
      approvedSelection[workspace.workspaceId] = { included: choice.included, optional, sessions }
      if (choice.included) {
        includedWorkspaces++
        selectedBytes += workspace.includedBytes
        selectedFiles += workspace.includedFiles
        for (const key of optional) {
          selectedBytes += knownOptional.get(key).sizeBytes
          selectedFiles += knownOptional.get(key).fileCount
        }
        if (sessions) {
          selectedSessions += historyRoots.length
          selectedSessionRecords += historySessions.length
        }
      }
    }
    if (includedWorkspaces === 0) throw new MigrationError('empty_selection', '至少需要选择一个工作区。')
    if (request.plan.syncProposal) {
      syncSelectedWorkspaces(request.plan, approvedSelection)
    }
    if (!isPlain(pathMappings)) throw new MigrationError('invalid_target_path', '请为每个纳入迁移的工作区填写目标路径。')
    for (const key of Object.keys(pathMappings)) {
      if (!allowedWorkspaceIds.has(key)) throw new MigrationError('invalid_target_path', '目标路径包含未知工作区。')
    }
    const normalizedMappings = {}
    const seenTargets = new Set()
    for (const workspace of request.plan.workspaces) {
      if (!approvedSelection[workspace.workspaceId].included) continue
      if (workspace.directories.length !== 1 || workspace.directories[0].role !== 'primary') {
        throw new MigrationError('multiple_directories_unsupported', 'Phase 1 暂只支持单一主目录工作区。')
      }
      let targetRoot
      try { targetRoot = validateTargetRoot(pathMappings[workspace.workspaceId]) } catch (error) {
        throw new MigrationError(error?.code ?? 'invalid_target_path', `工作区「${workspace.title}」：${error?.message ?? '目标路径无效。'}`, 400)
      }
      const key = process.platform === 'win32' ? targetRoot.toLowerCase() : targetRoot
      if (seenTargets.has(key)) throw new MigrationError('target_root_overlap', '多个工作区不能映射到同一个目标路径。')
      seenTargets.add(key)
      normalizedMappings[workspace.workspaceId] = targetRoot
    }
    let hasReturnSync = false
    for (const workspace of request.plan.workspaces) {
      if (!approvedSelection[workspace.workspaceId].included || !workspace.returnSync) continue
      hasReturnSync = true
      const binding = workspace.returnSync
      const ledger = this._readLineageJson('lineages', binding.lineageId)
      const lineage = ledger?.workspaces?.find(item => item.originalWorkspaceId === binding.originalWorkspaceId
        && item.targetWorkspaceId === workspace.workspaceId)
      if (!lineage || restorePath(lineage.originalRootPath) !== restorePath(binding.originalRootPath)
        || restorePath(lineage.targetRootPath) !== restorePath(workspace.directories?.[0]?.path)) {
        throw new MigrationError('return_lineage_invalid', '本机找不到与这次回传匹配的原始迁移记录；已拒绝写回。', 409)
      }
      if (restorePath(normalizedMappings[workspace.workspaceId]) !== restorePath(lineage.originalRootPath)) {
        throw new MigrationError('return_target_mismatch', `回传必须写回原始工作区 ${lineage.originalRootPath}；不能改投其他目录。`, 409)
      }
    }
    const now = this.now()
    const approvedAt = iso(now)
    const decision = {
      approvedAt,
      approvedBy: 'local-user',
      originalPlanHash: request.planHash,
      originalRequestId: request.requestId,
      selection: approvedSelection,
      pathMappings: normalizedMappings,
      selected: {
        workspaces: includedWorkspaces,
        bytes: selectedBytes,
        files: selectedFiles,
        sessions: selectedSessions,
        sessionRecords: selectedSessionRecords,
      },
      approvedPlanHash: hashJson({
        originalPlanHash: request.planHash,
        selection: approvedSelection,
        pathMappings: normalizedMappings,
      }),
      note: hasReturnSync
        ? '本机用户已批准回传：远端版本覆盖原工作区前会先备份；本机未继续的原会话追加远端新事件，已分叉的会话新建本机分支。'
        : '目标端用户已批准 Phase 1 正向迁移计划与目标路径；尚未传输或写入任何文件。',
    }
    request.status = 'approved'
    request.decision = decision
    request.updatedAt = iso(now)
    return this.getUiState()
  }

  rejectIncoming(requestId) {
    this._prune()
    if (!this.listener.active) throw new MigrationError('not_listening', '接收已停止，无法确认并回传决策。请先重新开始接收。', 409)
    const request = this._pendingIncoming(requestId)
    const now = this.now()
    request.status = 'rejected'
    request.decision = {
      rejectedAt: iso(now),
      rejectedBy: 'local-user',
      originalPlanHash: request.planHash,
      originalRequestId: request.requestId,
      note: '用户拒绝了此计划；未传输或改写任何文件。',
    }
    request.updatedAt = iso(now)
    return this.getUiState()
  }

  _pendingIncoming(requestId) {
    if (typeof requestId !== 'string' || !REQUEST_ID_PATTERN.test(requestId)) {
      throw new MigrationError('invalid_request_id', '迁移请求标识无效。')
    }
    const request = this.incomingRequests.get(requestId)
    if (!request) throw new MigrationError('request_not_found', '找不到这个迁移请求。', 404)
    if (request.status !== 'awaiting_user') {
      throw new MigrationError('request_not_pending', '该迁移请求已处理或已过期。', 409)
    }
    return request
  }

  /** Sender-side: reach a chosen target and complete code-authenticated pairing. */
  async pairWithTarget(input) {
    this._prune()
    this._lastReset = null
    if (!isPlain(input)) throw new MigrationError('invalid_request', '请输入目标地址、端口和配对码。')
    const address = String(input.address ?? '').trim()
    const port = Number(input.port)
    if (!isPrivateIPv4(address, { allowLoopback: true })) {
      throw new MigrationError('invalid_target_address', '目标必须是局域网或本机回环的 IPv4 地址。')
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new MigrationError('invalid_target_port', '目标端口无效。')
    const code = normalizePairingCode(input.code)
    if (!code) throw new MigrationError('invalid_pairing_code', '配对码格式无效，应为 6 组 4 位字符。')
    const keyPair = this._identityKey
    const clientNonce = randomBytes(16)
    const requestId = randomUUID()
    const begin = await this._postTarget(address, port, '/v1/pair/begin', {
      protocol: PROTOCOL_VERSION,
      requestId,
      device: this.device,
      clientPublicKey: keyPair.publicKeyRaw.toString('base64url'),
      clientNonce: clientNonce.toString('base64url'),
    }, {}, 6000)
    if (begin.status !== 200) throw this._targetError(begin, '目标端拒绝了配对开始请求。')
    const serverPublicKey = decodeBase64url(begin.body?.serverPublicKey, 32)
    const serverNonce = decodeBase64url(begin.body?.serverNonce, 16)
    if (begin.body?.protocol !== PROTOCOL_VERSION || begin.body?.requestId !== requestId || !serverPublicKey || !serverNonce) {
      throw new MigrationError('invalid_target_response', '目标端握手响应无效。')
    }
    let serverDevice
    try { serverDevice = sanitizeDevice(begin.body.device) } catch { throw new MigrationError('invalid_target_response', '目标端设备信息无效。') }
    if (serverDevice.fingerprint !== deviceFingerprint(serverPublicKey) || !serverDevice.signPublicKey) {
      throw new MigrationError('target_identity_mismatch', '目标端设备指纹与握手密钥不一致；请确认两端插件版本一致（0.14.0+）后重新配对。')
    }
    const shared = computeSharedSecret(keyPair.privateKey, serverPublicKey)
    const transcript = pairTranscript(clientNonce, serverNonce, keyPair.publicKeyRaw, serverPublicKey)
    const pairKey = derivePairKey(shared, transcript, code)
    const proof = pairingProof(pairKey, transcript, this.device)
    const confirm = await this._postTarget(address, port, '/v1/pair/confirm', {
      protocol: PROTOCOL_VERSION,
      requestId,
      proof,
    }, {}, 6000)
    if (confirm.status !== 200) throw this._targetError(confirm, '配对确认失败；请检查配对码是否仍然有效。')
    const pairingId = confirm.body?.pairingId
    if (confirm.body?.protocol !== PROTOCOL_VERSION || typeof pairingId !== 'string' || !PAIRING_ID_PATTERN.test(pairingId)) {
      throw new MigrationError('invalid_target_response', '目标端配对确认响应无效。')
    }
    const keys = deriveDirectionKeys(pairKey)
    const now = this.now()
    const pair = {
      pairingId,
      direction: 'outgoing',
      requestId,
      status: 'awaiting_target_approval',
      createdAt: iso(now),
      updatedAt: iso(now),
      expiresAt: now + PAIR_APPROVAL_TTL_MS,
      peer: { device: serverDevice, address, port },
      endpoint: { address, port },
      lastPollError: null,
      keys: { pairKey, c2s: keys.c2s, s2c: keys.s2c },
    }
    this.pairings.set(pairingId, pair)
    trimOldest(this.pairings, 60)
    return this.getUiState()
  }

  async _postTarget(address, port, path, body, headers, timeoutMs) {
    const requestHeaders = this._deviceProofHeaders(path, headers)
    try {
      return await this._postJson({
        address,
        port,
        path,
        headers: requestHeaders,
        body,
        timeoutMs,
        agent: this._requestAgent,
        maxResponseBytes: MAX_LAN_RESPONSE_BYTES,
      })
    } catch (error) {
      const reason = error?.code === 'ETIMEDOUT' ? '连接超时' : (error?.code ?? '网络错误')
      throw new MigrationError('target_unreachable', `无法连接目标设备：${reason}`, 502)
    }
  }

  /** Sign /v1/sync/* requests with the persistent Ed25519 device key. */
  _deviceProofHeaders(path, headers) {
    const base = { ...(headers || {}) }
    if (!String(path).startsWith('/v1/sync/') || !this._identityKey?.signPrivateKey) return base
    const timestamp = String(this.now())
    // Enrollment uses the pairing id as context; every other sync request uses
    // the sync channel id, matching what the target verifies.
    const context = String(base['x-dsh-sync-channel'] ?? base['x-dsh-pairing-id'] ?? '')
    const proof = signDeviceProof(this._identityKey.signPrivateKey, { path: String(path), context, timestamp })
    return {
      ...base,
      [DEVICE_FINGERPRINT_HEADER]: this.device.fingerprint,
      [DEVICE_TIMESTAMP_HEADER]: timestamp,
      [DEVICE_PROOF_HEADER]: proof,
      ...(this.device.hardwareId ? { [DEVICE_HARDWARE_HEADER]: this.device.hardwareId } : {}),
    }
  }

  /**
   * Verify a signed sync request against the peer device snapshot pinned in the
   * relationship. Returns false (and skips verification) for legacy
   * relationships created before persistent device identity existed.
   */
  _verifyDeviceRequest(req, expected, { context = '' } = {}) {
    if (!expected || typeof expected !== 'object' || !expected.fingerprint || !expected.signPublicKey) return false
    const fingerprint = String(req.headers[DEVICE_FINGERPRINT_HEADER] ?? '')
    if (fingerprint !== expected.fingerprint) {
      throw new MigrationError('device_identity_mismatch', '对端持久设备身份与已保存关系不一致（可能复制了数据目录或更换了设备）；请在原设备恢复，并在两端确认后重新配对。', 403)
    }
    if (expected.hardwareId) {
      const hardware = String(req.headers[DEVICE_HARDWARE_HEADER] ?? '')
      if (hardware !== expected.hardwareId) {
        throw new MigrationError('device_hardware_mismatch', '对端硬件序列绑定与已保存关系不一致（硬件序列 UUID 可能已变化）；请在两端确认后重新配对。', 403)
      }
    }
    const timestampRaw = String(req.headers[DEVICE_TIMESTAMP_HEADER] ?? '')
    const timestamp = Number(timestampRaw)
    if (!Number.isFinite(timestamp) || Math.abs(this.now() - timestamp) > DEVICE_PROOF_MAX_SKEW_MS) {
      throw new MigrationError('device_proof_expired', '对端设备身份签名的时间戳已过期，请检查两端时钟后重试。', 403)
    }
    const path = new URL(req.url ?? '/', 'http://lan.invalid').pathname
    const signature = String(req.headers[DEVICE_PROOF_HEADER] ?? '')
    if (!verifyDeviceProof(expected.signPublicKey, { path, context, timestamp: timestampRaw }, signature)) {
      throw new MigrationError('device_proof_invalid', '对端设备身份签名校验失败；请确认两端版本一致并重新配对。', 403)
    }
    return true
  }

  _targetError(response, fallback) {
    const remoteMessage = response?.body?.error?.message
    const suffix = response?.status ? `（HTTP ${response.status}${response.body?.error?.code ? `，${response.body.error.code}` : ''}）` : ''
    const error = new MigrationError(
      response?.body?.error?.code ?? 'target_rejected',
      typeof remoteMessage === 'string' && remoteMessage.length < 200 ? `${remoteMessage}${suffix}` : `${fallback}${suffix}`,
      502,
    )
    const bodyDelay = response?.body?.error?.retryAfterMs
    const headerDelay = Number(response?.headers?.['retry-after'])
    if (Number.isFinite(bodyDelay) && bodyDelay >= 0) error.retryAfterMs = bodyDelay
    else if (Number.isFinite(headerDelay) && headerDelay >= 0) error.retryAfterMs = headerDelay * 1000
    return error
  }

  /** Sender-side: build the dry-run plan locally and send only its encrypted body. */
  async sendRequest(pairingId, options = {}) {
    this._prune()
    if (this.sync?.hasAny()) throw new MigrationError('sync_active', '本机已启用持续同步；请先暂停或移除持续同步关系。', 409)
    if (this.sync?.outgoing || this.sync?.incoming) throw new MigrationError('sync_active', '本机已启用持续同步。', 409)
    this._requirePairingId(pairingId)
    const pair = this.pairings.get(pairingId)
    if (!pair || pair.direction !== 'outgoing') throw new MigrationError('pairing_not_found', '找不到这个已配对目标。', 404)
    if (pair.status !== 'approved') throw new MigrationError('pairing_not_approved', '目标端尚未批准配对，或配对已失效。', 409)
    if (this._hasActiveIncomingFlow()) {
      throw new MigrationError('role_locked_receiver', '本机正在作为接收端参与一个活动流程，流程结束前不能发送反向计划。', 409)
    }
    if (this._outgoingSendInFlight > 0) throw new MigrationError('send_in_progress', '本机正在发送另一份只读计划，请稍候再试。', 409)
    // From this point until the HTTP response settles, a plan is on its way
    // out; both the local guard and the peer's incoming endpoint treat that as
    // an outgoing commitment so two simultaneous sends cannot both be accepted.
    this._outgoingSendInFlight += 1
    try {
      return await this._sendRequestPlan(pairingId, pair, options?.continuous === true)
    } finally {
      this._outgoingSendInFlight -= 1
    }
  }

  /** Build and send the plan while the caller holds the in-flight marker. */
  async _sendRequestPlan(pairingId, pair, continuous = false) {
    this._lastReset = null
    if (continuous && this.sync?.hasAny()) throw new MigrationError('sync_active', '本机已启用持续同步，不能再发送同步提议。', 409)
    const inventoryAge = this.inventory ? this.now() - Date.parse(this.inventory.finishedAt) : Infinity
    const inventory = inventoryAge > MAX_INVENTORY_AGE_MS ? await this.scanInventory() : this.inventory
    const returnWorkspaces = inventory.workspaces.filter(workspace => workspace.returnSync?.version === 1)
    // Continuous warm standby has its own selection/approval and never writes
    // back into an original workspace. Do not narrow its plan to return-sync
    // workspaces and never carry returnSync receipts into a sync plan: the
    // snapshot/manifest path treats those as a return batch and rejects them
    // for continuous sync. Normal one-shot/return plans keep their behavior.
    const sendInventory = continuous ? {
      ...inventory,
      workspaces: inventory.workspaces.map(workspace => {
        if (!workspace.returnSync) return workspace
        const { returnSync: _returnSync, ...rest } = workspace
        return rest
      }),
    } : returnWorkspaces.length === 0 ? inventory : {
      ...inventory,
      workspaces: returnWorkspaces,
      totals: {
        workspaces: returnWorkspaces.length,
        scannedBytes: returnWorkspaces.reduce((sum, item) => sum + item.totalBytes, 0),
        scannedFiles: returnWorkspaces.reduce((sum, item) => sum + item.totalFiles, 0),
        proposedBytes: returnWorkspaces.reduce((sum, item) => sum + item.includedBytes, 0),
        proposedFiles: returnWorkspaces.reduce((sum, item) => sum + item.includedFiles, 0),
      },
    }
    const requestId = randomUUID()
    const migrationId = randomUUID()
    const plan = buildPlanFromInventory(sendInventory, {
      requestId,
      migrationId,
      createdAt: iso(this.now()),
      senderDevice: this.device,
      features: { sessions: Boolean(this._session), attachments: Boolean(this._session) },
    })
    if (continuous) plan.syncProposal = { version: 1 }
    // Sending the same read-only plan again is idempotent while the peer has
    // not yet started a transfer. Reuse the existing card instead of creating
    // another request on both sides; a changed inventory produces a new plan.
    const identity = planIdentityHash(plan)
    const duplicate = identity ? [...this.outgoingRequests.values()].find(request =>
      request.pairingId === pairingId
      && request.plan
      && planIdentityHash(request.plan) === identity
      && ((request.status === 'pending_target' && !request.error) || (request.status === 'approved' && !request.transferId))
    ) : null
    if (duplicate) return this.getUiState()
    const planHash = hashJson(plan)
    const sealed = sealJson(
      pair.keys.c2s,
      { plan, planHash },
      `dsh-lan-migration/v1/request|${pairingId}|${requestId}|${planHash}`,
    )
    const headers = {
      'x-dsh-pairing-id': pairingId,
      'x-dsh-request-id': requestId,
      'x-dsh-plan-hash': planHash,
    }
    const response = await this._postTarget(
      pair.endpoint.address,
      pair.endpoint.port,
      '/v1/requests',
      { protocol: PROTOCOL_VERSION, sealed },
      headers,
      7000,
    )
    if (response.status !== 200 || response.body?.accepted !== true || response.body?.requestId !== requestId) {
      throw this._targetError(response, '目标端未接受迁移请求。')
    }
    const now = this.now()
    const request = {
      requestId,
      migrationId,
      pairingId,
      status: 'pending_target',
      targetStatus: 'awaiting_user',
      createdAt: iso(now),
      updatedAt: iso(now),
      expiresAt: now + REQUEST_APPROVAL_TTL_MS,
      plan,
      planHash,
      decision: null,
      target: { device: pair.peer.device, address: pair.endpoint.address, port: pair.endpoint.port },
      error: null,
    }
    this.outgoingRequests.set(requestId, request)
    trimOldest(this.outgoingRequests, 80)
    return this.getUiState()
  }

  // ---------------------------------------------------------------------------
  // Phase 1 source-side migration (explicit local user action only)
  // ---------------------------------------------------------------------------

  _requireJobId(value, label = '迁移任务标识') {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(value)) {
      throw new MigrationError('invalid_job_id', `${label}无效。`)
    }
    return value
  }

  startMigration(requestId) {
    this._prune()
    if (typeof requestId !== 'string' || !REQUEST_ID_PATTERN.test(requestId)) throw new MigrationError('invalid_request_id', '迁移请求标识无效。')
    const request = this.outgoingRequests.get(requestId)
    if (!request) throw new MigrationError('request_not_found', '找不到这个迁移请求。', 404)
    if (request.plan?.syncProposal) throw new MigrationError('sync_proposal_requires_continuous', '该请求是持续同步提议；请点击“开始持续同步”。', 409)
    if (this.sync?.hasAny()) throw new MigrationError('sync_active', '本机已启用持续同步，不能开始一次性迁移。', 409)
    if (request.status !== 'approved') throw new MigrationError('request_not_approved', '目标端尚未批准该迁移请求，不能开始传输。', 409)
    const decision = request.decision
    if (!decision || decision.originalPlanHash !== request.planHash || !isPlain(decision.pathMappings)) {
      throw new MigrationError('approval_invalid', '目标端批准记录缺少匹配的计划哈希或目标路径。', 409)
    }
    if (this._hasActiveIncomingFlow()) {
      throw new MigrationError('role_locked_receiver', '本机正在作为接收端参与一个活动流程，流程结束前不能开始反向迁移。', 409)
    }
    const jobId = this._requireJobId(request.plan.migrationId)
    if (this.transfers.has(jobId)) throw new MigrationError('migration_exists', '该迁移任务已开始；可查看进度或在失败后重试。', 409)
    if (this._activeOutgoingJobId !== null) throw new MigrationError('migration_busy', '本机已有迁移任务正在执行，请等待完成或先取消。', 409)
    if (!this.quiesce) throw new MigrationError('quiesce_unavailable', '插件级冻结控制器不可用，拒绝在未冻结状态下创建快照。', 503)
    this._assertSnapshotRootSafeForPlan(request.plan)
    const pair = this.pairings.get(request.pairingId)
    if (!pair || pair.direction !== 'outgoing' || pair.status !== 'approved') {
      throw new MigrationError('pairing_not_approved', '与目标端的配对已失效，请重新配对并发送计划。', 409)
    }
    const now = this.now()
    const job = {
      jobId,
      direction: 'outgoing',
      requestId,
      pairingId: request.pairingId,
      status: 'queued',
      phase: 'queued',
      createdAt: iso(now),
      updatedAt: iso(now),
      progress: { bytesTotal: 0, bytesDone: 0, blobsTotal: 0, blobsDone: 0 },
      totals: request.plan.totals,
      target: request.target,
      error: null,
      result: null,
      manifest: null,
      manifestHash: null,
      snapshotDir: null,
      snapshotReadyAt: null,
      resumable: false,
      _abort: null,
    }
    this._initJobMetrics(job, now)
    this.transfers.set(jobId, job)
    request.transferId = jobId
    request.updatedAt = iso(now)
    this._launchOutgoingJob(job, pair, request)
    return this.getUiState()
  }

  retryMigration(migrationId) {
    this._prune()
    this._requireJobId(migrationId)
    const job = this.transfers.get(migrationId)
    if (!job || job.direction !== 'outgoing') throw new MigrationError('transfer_not_found', '找不到这个本机迁移任务。', 404)
    if (job.status === 'done') throw new MigrationError('migration_done', '该迁移已完成。', 409)
    if (!job.resumable) throw new MigrationError('retry_not_available', '该失败无法在当前会话续传；请重新发起配对与迁移请求。', 409)
    if (this._activeOutgoingJobId !== null) throw new MigrationError('migration_busy', '本机已有迁移任务正在执行。', 409)
    if (this._hasActiveIncomingFlow()) {
      throw new MigrationError('role_locked_receiver', '本机正在作为接收端参与一个活动流程，流程结束前不能重试反向迁移。', 409)
    }
    const request = this.outgoingRequests.get(job.requestId)
    const pair = request ? this.pairings.get(request.pairingId) : null
    if (!request || !pair || pair.status !== 'approved') throw new MigrationError('pairing_not_approved', '配对已失效，无法续传。', 409)
    if (!job.manifest) this._assertSnapshotRootSafeForPlan(request.plan)
    job.status = 'queued'
    job.phase = 'queued'
    job.error = null
    job.result = null
    job.resumable = false
    if (job.metrics) {
      job.metrics.finishedAt = null
      job.metrics.totalMs = null
      job.metrics.target = null
    }
    job.updatedAt = iso(this.now())
    this._launchOutgoingJob(job, pair, request)
    return this.getUiState()
  }

  cancelMigration(migrationId) {
    this._requireJobId(migrationId)
    const job = this.transfers.get(migrationId)
    if (!job || job.direction !== 'outgoing') throw new MigrationError('transfer_not_found', '找不到这个本机迁移任务。', 404)
    if (!['queued', 'freezing', 'snapshotting', 'uploading', 'verifying', 'cancelling'].includes(job.status)) {
      throw new MigrationError('migration_not_active', '该迁移任务没有在运行。', 409)
    }
    job.status = 'cancelling'
    job.phase = 'cancelling'
    job.updatedAt = iso(this.now())
    try { job._abort?.abort() } catch {}
    return this.getUiState()
  }

  _launchOutgoingJob(job, pair, request) {
    if (this._activeOutgoingJobId !== null) throw new MigrationError('migration_busy', '本机已有迁移任务正在执行。', 409)
    const controller = new AbortController()
    this._activeOutgoingJobId = job.jobId
    this._activeOutgoingAbort = controller
    job._abort = controller
    this._runOutgoingJob(job, pair, request, controller.signal).catch(error => {
      this._markOutgoingFailed(job, error, controller.signal)
    }).finally(() => {
      job._abort = null
      if (this._activeOutgoingJobId === job.jobId) {
        this._activeOutgoingJobId = null
        this._activeOutgoingAbort = null
      }
    })
  }

  _markOutgoingFailed(job, error, signal) {
    const cancelled = signal?.aborted || error?.code === 'migration_cancelled' || error?.code === 'snapshot_cancelled' || error?.code === 'quiesce_cancelled'
    const code = cancelled ? 'migration_cancelled' : (typeof error?.code === 'string' ? error.code : 'migration_failed')
    const message = cancelled ? '迁移已取消；源快照保留，可在配对仍有效时重试。' : (error?.message || '迁移未完成。')
    job.status = cancelled ? 'cancelled' : 'failed'
    job.phase = job.status
    job.error = { code, message }
    job.updatedAt = iso(this.now())
    const uploadPhase = ['uploading', 'verifying'].includes(job._phaseBeforeError)
    // A pre-snapshot freeze timeout is transient: nothing was captured or sent,
    // but the same approved request must be able to retry with a fresh freeze.
    const retryableBeforeSnapshot = !job.manifest && ['quiesce_timeout', 'quiesce_busy', 'snapshot_root_inside_source'].includes(code)
    job.resumable = cancelled || (Boolean(job.manifest) && uploadPhase) || retryableBeforeSnapshot
    if (job.manifest) job.progress.bytesTotal = job.manifest.totals.bytes
    this._finishJobMetrics(job)
  }

  async _runOutgoingJob(job, pair, request, signal) {
    let quiesceHandle = null
    try {
      if (!job.manifest) {
        const snapshotStartedMs = this._now()
        job._snapshotStartedMs = snapshotStartedMs
        this._assertSnapshotRootSafeForPlan(request.plan)
        job.status = 'freezing'
        job.phase = 'freezing'
        job.updatedAt = iso(this.now())
        quiesceHandle = await this.quiesce.acquire({ reason: `snapshot ${job.jobId}`, timeoutMs: this._quiesceTimeoutMs, signal })
        job.status = 'snapshotting'
        job.phase = 'snapshotting'
        job.updatedAt = iso(this.now())
        const snapshot = await this._createSnapshot({
          plan: request.plan,
          decision: request.decision,
          dataDir: this.dataDir,
          snapshotsRoot: this.snapshotsRoot,
          gitExecutable: this._gitExecutable,
          gitLongPathExecutable: this._gitLongPathExecutable,
          now: this._now,
          signal,
          sessionSource: this._session,
          onProgress: progress => {
            if (progress.phase === 'snapshotting') {
              job.progress.filesDone = progress.filesDone
              job.progress.bytesDone = progress.bytesDone
              job.progress.current = progress.current ?? null
              job.updatedAt = iso(this.now())
            } else if (progress.phase === 'snapshot_ready') {
              job.progress.filesDone = progress.filesDone
              job.progress.bytesDone = progress.bytesDone
              job.progress.current = null
              job.updatedAt = iso(this.now())
            }
          },
        })
        await quiesceHandle.release()
        quiesceHandle = null
        job.manifest = snapshot.manifest
        job.manifestHash = snapshot.manifestHash
        job.snapshotDir = snapshot.snapshotDir
        job.blobsDir = snapshot.blobsDir
        job.snapshotReadyAt = iso(this.now())
        job.totals = snapshot.manifest.totals
        job.progress = {
          bytesTotal: snapshot.manifest.totals.bytes,
          bytesDone: 0,
          blobsTotal: snapshot.manifest.blobs.length,
          blobsDone: 0,
          filesDone: job.progress.filesDone ?? 0,
          current: null,
        }
        job.updatedAt = iso(this.now())
        job.metrics.phases.snapshotMs = this._roundMetric(this._now() - snapshotStartedMs, 1)
        job._snapshotStartedMs = null
      } else if (job.snapshotDir && !job.blobsDir) {
        job.blobsDir = join(job.snapshotDir, 'blobs')
      }
      job.status = 'uploading'
      job.phase = 'uploading'
      job.resumable = false
      job.error = null
      job.updatedAt = iso(this.now())
      job._uploadStartedMs = this._now()
      job._uploadBaseMs = job.metrics?.phases?.uploadMs ?? 0
      try {
        await this._uploadManifestAndBlobs(job, pair, signal)
      } finally {
        if (job._uploadStartedMs != null) {
          if (job.metrics) {
            job.metrics.phases.uploadMs = this._roundMetric(
              (job._uploadBaseMs ?? 0) + (this._now() - job._uploadStartedMs), 1,
            )
            this._refreshUploadMetrics(job)
          }
          job._uploadStartedMs = null
        }
      }
      if (job.status !== 'done' && job.status !== 'failed') {
        job.status = 'verifying'
        job.phase = 'verifying'
        job.updatedAt = iso(this.now())
        const completeStartedMs = this._now()
        let result
        try {
          result = await this._completeRemoteTransfer(job, pair, signal)
        } finally {
          if (job.metrics) job.metrics.phases.completeMs = this._roundMetric(this._now() - completeStartedMs, 1)
        }
        if (job.metrics) job.metrics.target = result?.metrics ?? null
        if (result?.status === 'done') {
          job.status = 'done'
          job.phase = 'done'
          job.result = result
          job.error = null
          job.progress.bytesDone = job.progress.bytesTotal
          job.progress.blobsDone = job.progress.blobsTotal
          job.updatedAt = iso(this.now())
          this._finishJobMetrics(job)
          try {
            if (this._isReturnManifest(job.manifest)) await this._updateReceiptAfterReturn(job, result)
            else await this._persistOutgoingLedger(job)
          } catch (error) {
            this._logger?.warn?.('[dsh-lan-migration] could not persist lineage after outgoing job:', error?.code ?? 'write_failed')
          }
          if (job.snapshotDir) await rm(job.snapshotDir, { recursive: true, force: true }).catch(() => {})
        } else {
          job.status = 'failed'
          job.phase = 'failed'
          job.result = result ?? null
          job.error = { code: result?.code ?? 'restore_failed', message: result?.message ?? '目标端恢复失败。' }
          job.resumable = false
          job.updatedAt = iso(this.now())
          this._finishJobMetrics(job)
        }
      }
    } catch (error) {
      if (job.metrics && !job.manifest && job._snapshotStartedMs != null) {
        job.metrics.phases.snapshotMs = this._roundMetric(this._now() - job._snapshotStartedMs, 1)
        job._snapshotStartedMs = null
      }
      job._phaseBeforeError = job.phase
      this._markOutgoingFailed(job, error, signal)
    } finally {
      if (quiesceHandle) { try { await quiesceHandle.release() } catch {} }
    }
  }

  _transferAad(purpose, ...parts) {
    return `dsh-lan-migration/v1/${purpose}|${parts.join('|')}`
  }

  async _uploadManifestAndBlobs(job, pair, signal) {
    if (signal.aborted) throw new MigrationError('migration_cancelled', '迁移已取消。')
    const manifest = job.manifest
    const beginAad = this._transferAad('transfer-begin', pair.pairingId, job.requestId, job.jobId, job.manifestHash)
    const beginSealed = sealJson(pair.keys.c2s, { protocol: PROTOCOL_VERSION, manifest }, beginAad)
    const beginHeaders = {
      'x-dsh-pairing-id': pair.pairingId,
      'x-dsh-request-id': job.requestId,
      'x-dsh-migration-id': job.jobId,
      'x-dsh-manifest-hash': job.manifestHash,
    }
    const beginResponse = await this._postTarget(
      pair.endpoint.address, pair.endpoint.port, '/v1/transfers/begin',
      { protocol: PROTOCOL_VERSION, sealed: beginSealed }, beginHeaders, 30_000,
    )
    if (beginResponse.status !== 200) throw this._targetError(beginResponse, '目标端未接受迁移传输。')
    let beginAck
    try {
      beginAck = openJson(pair.keys.s2c, beginResponse.body?.sealed, this._transferAad('transfer-begin-ack', pair.pairingId, job.jobId, job.manifestHash))
    } catch { throw new MigrationError('tampered_transfer_ack', '目标端传输响应未通过认证。', 502) }
    if (beginAck.protocol !== PROTOCOL_VERSION || beginAck.accepted !== true || beginAck.jobId !== job.jobId) {
      throw new MigrationError('invalid_transfer_ack', '目标端传输响应无效。', 502)
    }
    if (beginAck.status === 'done' && beginAck.result) return
    if (beginAck.status !== 'receiving') throw new MigrationError('target_busy', `目标端传输状态为 ${beginAck.status}，暂不能继续上传。`, 409)
    const progressMap = beginAck.progress && typeof beginAck.progress === 'object' ? beginAck.progress : {}
    let bytesDone = 0
    let blobsDone = 0
    let resumedBytes = 0
    for (const blob of manifest.blobs) {
      let received = progressMap[blob.id]
      if (!Number.isInteger(received) || received < 0 || received > blob.size) received = 0
      bytesDone += received
      if (received > 0) resumedBytes += received
      if (received === blob.size) blobsDone++
      job.progress.bytesTotal = manifest.totals.bytes
      job.progress.blobsTotal = manifest.blobs.length
      job.progress.bytesDone = bytesDone
      job.progress.blobsDone = blobsDone
    }
    if (job.metrics) job.metrics.upload.resumedBytes += resumedBytes
    job.updatedAt = iso(this.now())
    const blobsDir = job.blobsDir || join(job.snapshotDir, 'blobs')
    for (const blob of manifest.blobs) {
      let offset = progressMap[blob.id]
      if (!Number.isInteger(offset) || offset < 0 || offset > blob.size) offset = 0
      if (offset === blob.size) continue
      const blobPath = join(blobsDir, blob.id)
      const handle = await open(blobPath, 'r')
      try {
        while (offset < blob.size) {
          if (signal.aborted) throw new MigrationError('migration_cancelled', '迁移已取消。')
          const length = Math.min(this._chunkBytes, blob.size - offset)
          const buffer = Buffer.allocUnsafe(length)
          let readTotal = 0
          while (readTotal < length) {
            const { bytesRead } = await handle.read(buffer, readTotal, length - readTotal, offset + readTotal)
            if (bytesRead <= 0) throw new MigrationError('snapshot_corrupt', '源快照 blob 长度小于清单记录。')
            readTotal += bytesRead
          }
          const chunkStartedMs = this._now()
          let ack
          try {
            const chunkHash = sha256Hex(buffer)
            const chunkAad = this._transferAad('transfer-chunk', pair.pairingId, job.jobId, blob.id, String(offset), chunkHash)
            const sealedChunk = sealBytes(pair.keys.c2s, buffer, chunkAad)
            const response = await this._postTarget(
              pair.endpoint.address,
              pair.endpoint.port,
              '/v1/transfers/chunk',
              sealedChunk,
              {
                'x-dsh-pairing-id': pair.pairingId,
                'x-dsh-migration-id': job.jobId,
                'x-dsh-blob-id': blob.id,
                'x-dsh-offset': String(offset),
                'x-dsh-protocol': String(PROTOCOL_VERSION),
                'x-dsh-chunk-sha256': chunkHash,
              },
              30_000,
            )
            if (response.status !== 200) throw this._targetError(response, '目标端拒绝了上传分块。')
            try {
              ack = openJson(pair.keys.s2c, response.body?.sealed, this._transferAad('transfer-chunk-ack', pair.pairingId, job.jobId, blob.id, String(offset)))
            } catch { throw new MigrationError('tampered_transfer_ack', '目标端分块确认未通过认证。', 502) }
            if (ack.protocol !== PROTOCOL_VERSION || ack.jobId !== job.jobId || ack.blobId !== blob.id
              || !Number.isInteger(ack.blobReceived) || ack.blobReceived !== offset + length) {
              throw new MigrationError('invalid_transfer_ack', '目标端分块确认无效。', 502)
            }
            this._recordOutgoingChunk(job, this._now() - chunkStartedMs, length)
          } catch (error) {
            if (job.metrics) job.metrics.upload.failedChunks += 1
            throw error
          }
          offset = ack.blobReceived
          bytesDone += length
          if (offset === blob.size) blobsDone++
          job.progress.bytesDone = bytesDone
          job.progress.blobsDone = blobsDone
          job.progress.current = `${blob.id.slice(0, 12)}… ${offset}/${blob.size}`
          job.updatedAt = iso(this.now())
          this._updateLiveUploadMetrics(job)
        }
      } finally {
        await handle.close().catch(() => {})
      }
    }
    job.progress.bytesDone = manifest.totals.bytes
    job.progress.blobsDone = manifest.blobs.length
    job.progress.current = null
    job.updatedAt = iso(this.now())
    this._updateLiveUploadMetrics(job)
  }

  async _completeRemoteTransfer(job, pair, signal) {
    if (signal.aborted) throw new MigrationError('migration_cancelled', '迁移已取消。')
    const aad = this._transferAad('transfer-complete', pair.pairingId, job.jobId, job.manifestHash)
    const sealed = sealJson(pair.keys.c2s, { protocol: PROTOCOL_VERSION }, aad)
    const response = await this._postTarget(
      pair.endpoint.address,
      pair.endpoint.port,
      '/v1/transfers/complete',
      { protocol: PROTOCOL_VERSION, sealed },
      {
        'x-dsh-pairing-id': pair.pairingId,
        'x-dsh-migration-id': job.jobId,
        'x-dsh-manifest-hash': job.manifestHash,
      },
      this._restoreTimeoutMs,
    )
    if (response.status !== 200) throw this._targetError(response, '目标端未返回恢复结果。')
    let ack
    try {
      ack = openJson(pair.keys.s2c, response.body?.sealed, this._transferAad('transfer-complete-ack', pair.pairingId, job.jobId, job.manifestHash))
    } catch { throw new MigrationError('tampered_transfer_ack', '目标端恢复结果未通过认证。', 502) }
    if (ack.protocol !== PROTOCOL_VERSION || ack.jobId !== job.jobId || !ack.result || !['done', 'failed'].includes(ack.result.status)) {
      throw new MigrationError('invalid_transfer_ack', '目标端恢复结果无效。', 502)
    }
    return ack.result
  }

  /**
   * Poll pending peer decisions and liveness without blocking local UI reads.
   * A prober counts consecutive failures and resets the panel after the
   * threshold. A receiver watches the heartbeat headers on the sender's polls
   * and resets when they stop arriving; peers without heartbeat support never
   * get expired this way.
   */
  async refresh() {
    if (this._closed || this._refreshing) return
    this._refreshing = true
    const epoch = this._stateEpoch
    try {
      this._prune()
      if (this.sync?.hasAny()) return
      const offlineSignals = []
      const pairTasks = []
      for (const pair of [...this.pairings.values()]) {
        if (pair.direction !== 'outgoing') continue
        if (pair.status !== 'awaiting_target_approval' && pair.status !== 'approved') continue
        pairTasks.push(this._probeOutgoingPair(pair, epoch, offlineSignals))
      }
      await Promise.allSettled(pairTasks)
      if (this._stateEpoch !== epoch) return
      const requestTasks = []
      for (const request of [...this.outgoingRequests.values()]) {
        const watching = request.status === 'pending_target'
          || (request.status === 'approved' && !request.transferId)
        if (!watching) continue
        const pair = this.pairings.get(request.pairingId)
        if (!pair || pair.direction !== 'outgoing' || pair.status !== 'approved') continue
        requestTasks.push(this._probeOutgoingRequest(pair, request, epoch, offlineSignals))
      }
      await Promise.allSettled(requestTasks)
      if (this._stateEpoch !== epoch) return
      if (offlineSignals.length === 0) {
        const missed = this._heartbeatExpired()
        if (missed) offlineSignals.push(missed)
      }
      if (offlineSignals.length > 0 && !this._hasActiveTransferJob() && this._outgoingSendInFlight === 0) {
        const signal = offlineSignals[0]
        await this._resetLocalPanel({ reason: 'peer_offline', deviceName: signal.deviceName ?? null })
      }
    } finally {
      this._refreshing = false
    }
  }

  async _probeOutgoingPair(pair, epoch, offlineSignals) {
    const awaiting = pair.status === 'awaiting_target_approval'
    try {
      const status = await this._pollPairStatus(pair)
      if (this._stateEpoch !== epoch) return
      pair.lastPollError = null
      pair.offlineFailures = 0
      if (awaiting) {
        if (status === 'approved' || status === 'rejected' || status === 'expired') {
          pair.status = status
          pair.updatedAt = iso(this.now())
          if (status === 'approved') {
            pair.approvedAt = iso(this.now())
            pair.expiresAt = null
          } else if (status === 'rejected') {
            pair.rejectedAt = iso(this.now())
          }
        }
      } else if (status !== 'approved') {
        offlineSignals.push({ deviceName: pair.peer?.device?.name || '', reason: 'peer_state_lost' })
      }
    } catch (error) {
      if (this._stateEpoch !== epoch) return
      pair.lastPollError = error instanceof MigrationError ? error.message : '目标端暂时不可达'
      if (error?.code === 'pairing_expired') {
        pair.status = 'expired'
        pair.updatedAt = iso(this.now())
        offlineSignals.push({ deviceName: pair.peer?.device?.name || '', reason: 'peer_state_lost' })
      } else {
        pair.offlineFailures = (pair.offlineFailures || 0) + 1
        if (pair.offlineFailures >= OFFLINE_FAILURE_THRESHOLD) {
          offlineSignals.push({ deviceName: pair.peer?.device?.name || '', reason: 'peer_unreachable' })
        }
      }
    }
  }

  async _probeOutgoingRequest(pair, request, epoch, offlineSignals) {
    try {
      const result = await this._pollRequestStatus(pair, request)
      if (this._stateEpoch !== epoch) return
      request.targetStatus = result.status
      if (result.status === 'awaiting_user') {
        request.status = 'pending_target'
      } else {
        request.status = result.status === 'approved' ? 'approved' : (result.status === 'rejected' ? 'rejected' : 'expired')
        request.decision = result.decision ?? null
      }
      request.updatedAt = iso(this.now())
      request.error = null
      request.offlineFailures = 0
    } catch (error) {
      if (this._stateEpoch !== epoch) return
      request.error = error instanceof MigrationError ? error.message : '目标端暂时不可达'
      if (error?.code === 'pairing_expired' || error?.code === 'request_not_found') {
        offlineSignals.push({ deviceName: pair.peer?.device?.name || '', reason: 'peer_state_lost' })
      } else {
        request.offlineFailures = (request.offlineFailures || 0) + 1
        if (request.offlineFailures >= OFFLINE_FAILURE_THRESHOLD) {
          offlineSignals.push({ deviceName: pair.peer?.device?.name || '', reason: 'peer_unreachable' })
        }
      }
    }
  }

  _heartbeatExpired() {
    // Never tear down the panel while a transfer job is running.
    if (this._hasActiveTransferJob()) return null
    const now = this.now()
    const freshPairings = new Set()
    for (const pair of this.pairings.values()) {
      if (pair.direction !== 'incoming' || pair.heartbeat !== true) continue
      if (pair.status !== 'awaiting_target_approval' && pair.status !== 'approved') continue
      if (now - (pair.lastSeenAt || 0) > HEARTBEAT_TIMEOUT_MS) {
        return { deviceName: pair.peer?.device?.name || '', reason: 'heartbeat_timeout' }
      }
      freshPairings.add(pair.pairingId)
    }
    for (const request of this.incomingRequests.values()) {
      if (request.heartbeat !== true) continue
      if (request.status !== 'awaiting_user' && !(request.status === 'approved' && !request.transferId)) continue
      // Starting a migration stops request-status polls while the Sender
      // snapshots. Its pair-status heartbeat keeps going, so a fresh pairing
      // heartbeat proves the peer is alive and a stale request heartbeat is
      // not an offline condition in that window.
      if (freshPairings.has(request.pairingId)) continue
      if (now - (request.lastSeenAt || 0) > HEARTBEAT_TIMEOUT_MS) {
        return { deviceName: request.plan?.senderDevice?.name || '', reason: 'heartbeat_timeout' }
      }
    }
    return null
  }

  async _pollPairStatus(pair) {
    const headers = {
      'x-dsh-pairing-id': pair.pairingId,
      'x-dsh-auth': authenticate(pair.keys.pairKey, 'pair-status', pair.pairingId),
      [HEARTBEAT_HEADER]: '1',
    }
    const response = await this._postTarget(pair.endpoint.address, pair.endpoint.port, '/v1/pair/status', {}, headers, 4000)
    if (response.status !== 200) {
      if (response.status === 404) throw new MigrationError('pairing_expired', '目标端已不再识别此配对，请重新配对。', 404)
      throw this._targetError(response, '无法读取配对状态。')
    }
    let opened
    try {
      opened = openJson(pair.keys.s2c, response.body?.sealed, `dsh-lan-migration/v1/pair-status|${pair.pairingId}`)
    } catch {
      throw new MigrationError('tampered_status', '配对状态响应未通过认证。', 502)
    }
    if (opened.protocol !== PROTOCOL_VERSION || opened.pairingId !== pair.pairingId
      || !['awaiting_target_approval', 'approved', 'rejected', 'expired'].includes(opened.status)) {
      throw new MigrationError('invalid_status', '配对状态响应无效。', 502)
    }
    return opened.status
  }

  async _pollRequestStatus(pair, request) {
    const headers = {
      'x-dsh-pairing-id': pair.pairingId,
      'x-dsh-request-id': request.requestId,
      'x-dsh-auth': authenticate(pair.keys.pairKey, 'request-status', pair.pairingId, request.requestId),
      [HEARTBEAT_HEADER]: '1',
    }
    const response = await this._postTarget(pair.endpoint.address, pair.endpoint.port, '/v1/requests/status', {}, headers, 4000)
    if (response.status !== 200) {
      const code = response.body?.error?.code
      if (response.status === 404 && code === 'pairing_not_found') {
        throw new MigrationError('pairing_expired', '目标端已不再识别此配对，请重新配对。', 404)
      }
      if (response.status === 404 && code === 'request_not_found') {
        throw new MigrationError('request_not_found', '目标端找不到该请求（可能已重启）。', 404)
      }
      throw this._targetError(response, '无法读取迁移请求状态。')
    }
    let opened
    try {
      opened = openJson(
        pair.keys.s2c,
        response.body?.sealed,
        `dsh-lan-migration/v1/request-status|${pair.pairingId}|${request.requestId}`,
      )
    } catch {
      throw new MigrationError('tampered_status', '请求状态响应未通过认证。', 502)
    }
    if (opened.protocol !== PROTOCOL_VERSION || opened.requestId !== request.requestId || !INCOMING_REQUEST_STATUSES.has(opened.status)) {
      throw new MigrationError('invalid_status', '请求状态响应无效。', 502)
    }
    return opened
  }

  // ---------------------------------------------------------------------------
  // Independent LAN HTTP server (not DSH's browser server)
  // ---------------------------------------------------------------------------

  async _handleLanRequest(req, res) {
    res.setHeader('x-content-type-options', 'nosniff')
    const remote = normalizeRemoteAddress(req.socket.remoteAddress)
    if (!isPrivateIPv4(remote, { allowLoopback: true })) throw new MigrationError('forbidden_source', '只接受局域网来源。', 403)
    if (req.method !== 'POST') throw new MigrationError('method_not_allowed', '仅支持 POST。', 405)
    let pathname = '/'
    try { pathname = new URL(req.url ?? '/', 'http://lan.invalid').pathname } catch {}
    if (pathname.startsWith('/v1/sync/')) return this.sync.handleHttp(req, res, remote, pathname)
    switch (pathname) {
      case '/v1/pair/begin': return this._httpPairBegin(req, res, remote)
      case '/v1/pair/confirm': return this._httpPairConfirm(req, res, remote)
      case '/v1/pair/status': return this._httpPairStatus(req, res, remote)
      case '/v1/requests': return this._httpRequest(req, res, remote)
      case '/v1/requests/status': return this._httpRequestStatus(req, res, remote)
      case '/v1/plan/stop': return this._httpPlanStop(req, res, remote)
      case '/v1/transfers/begin': return this._httpTransferBegin(req, res, remote)
      case '/v1/transfers/chunk': return this._httpTransferChunk(req, res, remote)
      case '/v1/transfers/complete': return this._httpTransferComplete(req, res, remote)
      default: throw new MigrationError('not_found', '未知的局域网迁移接口。', 404)
    }
  }

  async _httpPairBegin(req, res, remote) {
    this._prune()
    if (!this.listener.active || !this.pairingWindow) throw new MigrationError('pairing_closed', '目标端未开启接收。', 403)
    this._checkRate(remote, 'pair-begin', 12)
    const body = await readJsonBody(req, MAX_SMALL_BODY_BYTES)
    if (body.protocol !== PROTOCOL_VERSION) throw new MigrationError('unsupported_protocol', '协议版本不匹配。', 400)
    const requestId = String(body.requestId ?? '')
    if (!REQUEST_ID_PATTERN.test(requestId)) throw new MigrationError('invalid_request_id', '请求标识无效。', 400)
    let device
    try { device = sanitizeDevice(body.device) } catch { throw new MigrationError('invalid_device', '来源设备信息无效。', 400) }
    const clientPublicRaw = decodeBase64url(body.clientPublicKey, 32)
    const clientNonce = decodeBase64url(body.clientNonce, 16)
    if (!clientPublicRaw || !clientNonce) throw new MigrationError('invalid_handshake', '握手参数无效。', 400)
    if (device.fingerprint !== deviceFingerprint(clientPublicRaw) || !device.signPublicKey) {
      throw new MigrationError('device_identity_mismatch', '来源设备指纹与握手密钥不一致；请确认两端插件版本一致（0.14.0+）后重新配对。', 400)
    }
    if (this.handshakes.has(requestId)) throw new MigrationError('duplicate_handshake', '握手请求重复。', 409)
    const server = this._identityKey
    const serverNonce = randomBytes(16)
    let shared
    try { shared = computeSharedSecret(server.privateKey, clientPublicRaw) } catch { throw new MigrationError('invalid_handshake', '握手参数无效。', 400) }
    const transcript = pairTranscript(clientNonce, serverNonce, clientPublicRaw, server.publicKeyRaw)
    const pairKey = derivePairKey(shared, transcript, this.pairingWindow.raw)
    const now = this.now()
    this.handshakes.set(requestId, {
      requestId,
      device,
      remoteAddress: remote,
      serverPrivateKey: server.privateKey,
      serverPublicKeyRaw: server.publicKeyRaw,
      serverNonce,
      transcript,
      pairKey,
      failures: 0,
      windowId: this.pairingWindow.id,
      createdAt: now,
      expiresAt: now + HANDSHAKE_TTL_MS,
    })
    trimOldest(this.handshakes, 100)
    writeJson(res, 200, {
      protocol: PROTOCOL_VERSION,
      requestId,
      serverPublicKey: server.publicKeyRaw.toString('base64url'),
      serverNonce: serverNonce.toString('base64url'),
      device: this.device,
    })
  }

  async _httpPairConfirm(req, res, remote) {
    this._prune()
    if (!this.listener.active || !this.pairingWindow) throw new MigrationError('pairing_closed', '目标端未开启接收。', 403)
    this._checkRate(remote, 'pair-confirm', 40)
    const body = await readJsonBody(req, 16 * 1024)
    if (body.protocol !== PROTOCOL_VERSION) throw new MigrationError('unsupported_protocol', '协议版本不匹配。', 400)
    const requestId = String(body.requestId ?? '')
    const handshake = this.handshakes.get(requestId)
    if (!handshake || handshake.remoteAddress !== remote || handshake.expiresAt <= this.now()
      || handshake.windowId !== this.pairingWindow.id) {
      if (handshake) this.handshakes.delete(requestId)
      throw new MigrationError('pairing_expired', '配对握手已过期，请重新发起配对。', 403)
    }
    if (!verifyPairingProof(handshake.pairKey, handshake.transcript, handshake.device, body.proof)) {
      handshake.failures++
      if (handshake.failures >= 5) this.handshakes.delete(requestId)
      throw new MigrationError('pairing_code_incorrect', '配对码不正确或已过期。', 403)
    }
    this.handshakes.delete(requestId)
    // The code is one-time: rotate immediately after a successful proof so a
    // captured or mistyped code cannot enrol another device during its TTL.
    this._rotatePairingWindow()
    const now = this.now()
    const pairingId = randomBytes(16).toString('hex')
    const keys = deriveDirectionKeys(handshake.pairKey)
    const record = {
      pairingId,
      direction: 'incoming',
      requestId,
      status: 'awaiting_target_approval',
      createdAt: iso(now),
      updatedAt: iso(now),
      expiresAt: now + PAIR_APPROVAL_TTL_MS,
      peer: { device: handshake.device, address: remote, port: null },
      lastSeenAt: now,
      heartbeat: false,
      keys: { pairKey: handshake.pairKey, c2s: keys.c2s, s2c: keys.s2c },
    }
    this.pairings.set(pairingId, record)
    trimOldest(this.pairings, 60)
    writeJson(res, 200, { protocol: PROTOCOL_VERSION, pairingId, status: 'awaiting_target_approval' })
  }

  async _httpPairStatus(req, res, remote) {
    this._prune()
    const pairingId = String(req.headers['x-dsh-pairing-id'] ?? '')
    const pair = this.pairings.get(pairingId)
    if (!pair || pair.direction !== 'incoming') throw new MigrationError('pairing_not_found', '找不到该配对。', 404)
    if (pair.peer.address !== remote) throw new MigrationError('forbidden_source', '配对来源地址不匹配。', 403)
    this._checkRate(remote, 'pair-status', 300)
    if (!verifyAuthentication(pair.keys.pairKey, 'pair-status', [pairingId], req.headers['x-dsh-auth'])) {
      throw new MigrationError('authentication_failed', '配对状态认证失败。', 403)
    }
    const now = this.now()
    if (req.headers[HEARTBEAT_HEADER] === '1') {
      pair.heartbeat = true
      pair.lastSeenAt = now
    }
    const payload = {
      protocol: PROTOCOL_VERSION,
      pairingId,
      status: pair.status,
      updatedAt: iso(now),
    }
    const sealed = sealJson(pair.keys.s2c, payload, `dsh-lan-migration/v1/pair-status|${pairingId}`)
    writeJson(res, 200, { protocol: PROTOCOL_VERSION, sealed })
  }

  async _httpRequest(req, res, remote) {
    this._prune()
    const pairingId = String(req.headers['x-dsh-pairing-id'] ?? '')
    const requestId = String(req.headers['x-dsh-request-id'] ?? '')
    const planHash = String(req.headers['x-dsh-plan-hash'] ?? '')
    const pair = this.pairings.get(pairingId)
    if (!pair || pair.direction !== 'incoming') throw new MigrationError('pairing_not_found', '找不到该配对。', 404)
    if (pair.status !== 'approved') throw new MigrationError('pairing_not_approved', '目标端尚未批准配对。', 403)
    if (pair.peer.address !== remote) throw new MigrationError('forbidden_source', '来源地址与已配对设备不一致。', 403)
    this._checkRate(remote, 'requests', 80)
    if (this.sync?.hasAny()) throw new MigrationError('sync_active', '本机已启用持续同步，不能开始新的一次性迁移计划。', 409)
    if (!REQUEST_ID_PATTERN.test(requestId)) throw new MigrationError('invalid_request_id', '迁移请求标识无效。', 400)
    if (!isHexDigest(planHash)) throw new MigrationError('invalid_plan_hash', '计划哈希无效。', 400)
    if (this.incomingRequests.has(requestId) || this.seenRequests.has(requestId)) {
      throw new MigrationError('replay_detected', '重复的迁移请求已被拒绝。', 409)
    }
    if (this._hasActiveOutgoingFlow()) {
      throw new MigrationError('role_locked_sender', '本机正在作为发送端参与一个活动流程，暂不接受相反方向的只读计划。', 409)
    }
    const body = await readJsonBody(req, MAX_PLAN_REQUEST_BYTES)
    if (body.protocol !== PROTOCOL_VERSION) throw new MigrationError('unsupported_protocol', '协议版本不匹配。', 400)
    let opened
    try {
      opened = openJson(
        pair.keys.c2s,
        body.sealed,
        `dsh-lan-migration/v1/request|${pairingId}|${requestId}|${planHash}`,
        MAX_PLAN_REQUEST_BYTES,
      )
    } catch {
      throw new MigrationError('invalid_sealed_plan', '迁移计划密文校验失败，未接受请求。', 400)
    }
    if (!isPlain(opened) || !isPlain(opened.plan) || opened.planHash !== planHash || hashJson(opened.plan) !== planHash) {
      throw new MigrationError('plan_hash_mismatch', '迁移计划哈希不一致，未接受请求。', 400)
    }
    this._validatePlan(opened.plan, { requestId, planHash, pair })
    const now = this.now()
    // Old or mixed-version senders may still emit multiple wire requests for
    // the same reviewed content. Keep only the newest pending card on the
    // target; older request IDs stay in seenRequests, so they cannot replay.
    const incomingIdentity = planIdentityHash(opened.plan)
    if (incomingIdentity) {
      for (const [existingId, existing] of [...this.incomingRequests.entries()]) {
        if (existing.status !== 'awaiting_user') continue
        if (planIdentityHash(existing.plan) === incomingIdentity) this.incomingRequests.delete(existingId)
      }
    }
    const targetChecks = await this._targetPathChecks(opened.plan)
    pair.lastSeenAt = now
    const record = {
      requestId,
      pairingId,
      status: 'awaiting_user',
      receivedAt: iso(now),
      updatedAt: iso(now),
      lastSeenAt: now,
      heartbeat: false,
      expiresAt: now + REQUEST_APPROVAL_TTL_MS,
      planHash,
      plan: opened.plan,
      decision: null,
      targetChecks,
    }
    this.incomingRequests.set(requestId, record)
    this.seenRequests.set(requestId, now)
    trimOldest(this.incomingRequests, 80)
    writeJson(res, 200, { protocol: PROTOCOL_VERSION, accepted: true, requestId })
  }

  async _httpRequestStatus(req, res, remote) {
    this._prune()
    const pairingId = String(req.headers['x-dsh-pairing-id'] ?? '')
    const requestId = String(req.headers['x-dsh-request-id'] ?? '')
    const pair = this.pairings.get(pairingId)
    if (!pair || pair.direction !== 'incoming') throw new MigrationError('pairing_not_found', '找不到该配对。', 404)
    if (pair.peer.address !== remote) throw new MigrationError('forbidden_source', '来源地址与已配对设备不一致。', 403)
    this._checkRate(remote, 'request-status', 300)
    if (!verifyAuthentication(pair.keys.pairKey, 'request-status', [pairingId, requestId], req.headers['x-dsh-auth'])) {
      throw new MigrationError('authentication_failed', '请求状态认证失败。', 403)
    }
    const request = this.incomingRequests.get(requestId)
    if (!request || request.pairingId !== pairingId) throw new MigrationError('request_not_found', '找不到该迁移请求。', 404)
    if (req.headers[HEARTBEAT_HEADER] === '1') {
      const now = this.now()
      pair.heartbeat = true
      pair.lastSeenAt = now
      request.heartbeat = true
      request.lastSeenAt = now
    }
    const payload = {
      protocol: PROTOCOL_VERSION,
      requestId,
      status: request.status,
      decision: request.decision,
    }
    const sealed = sealJson(
      pair.keys.s2c,
      payload,
      `dsh-lan-migration/v1/request-status|${pairingId}|${requestId}`,
    )
    writeJson(res, 200, { protocol: PROTOCOL_VERSION, sealed })
  }

  async _httpPlanStop(req, res, remote) {
    this._prune()
    const pairingId = String(req.headers['x-dsh-pairing-id'] ?? '')
    const pair = this.pairings.get(pairingId)
    if (!pair || pair.direction !== 'incoming') throw new MigrationError('pairing_not_found', '找不到该配对。', 404)
    if (pair.peer.address !== remote) throw new MigrationError('forbidden_source', '来源地址与已配对设备不一致。', 403)
    this._checkRate(remote, 'plan-stop', 60)
    if (!verifyAuthentication(pair.keys.pairKey, 'plan-stop', [pairingId], req.headers['x-dsh-auth'])) {
      throw new MigrationError('authentication_failed', '停止计划请求认证失败。', 403)
    }
    const deviceName = pair.peer?.device?.name || ''
    if (this._hasActiveTransferJob()) {
      throw new MigrationError('migration_busy', '本机迁移任务正在运行，不能停止计划。', 409)
    }
    writeJson(res, 200, { protocol: PROTOCOL_VERSION, stopped: true })
    // Let the response leave before closing the listener that served it.
    setTimeout(() => {
      this._resetLocalPanel({ reason: 'peer_stopped', deviceName }).catch(error => {
        this._logger?.warn?.('[dsh-lan-migration] peer stop reset failed:', error?.code ?? error?.message ?? 'unknown')
      })
    }, 50)
  }

  // ---------------------------------------------------------------------------
  // Phase 1 target-side encrypted transfer and restore
  // ---------------------------------------------------------------------------

  _transferLock(jobId, operation) {
    const previous = this._transferLocks.get(jobId) ?? Promise.resolve()
    let releaseNext
    const gate = new Promise(resolve => { releaseNext = resolve })
    this._transferLocks.set(jobId, previous.then(() => gate))
    return previous.catch(() => {}).then(async () => {
      try { return await operation() } finally { releaseNext() }
    })
  }

  _validateTransferManifest(manifest, { request, pairingId, requestId, jobId, manifestHash, sync = null }) {
    const invalid = message => { throw new MigrationError('invalid_transfer_manifest', `迁移快照清单无效：${message}`, 400) }
    const syncMode = sync !== null && sync !== undefined
    if (!isPlain(manifest)) invalid('manifest')
    if (manifest.schemaVersion !== 1 && manifest.schemaVersion !== 2) invalid('schemaVersion')
    if (syncMode) {
      if (!isPlain(manifest.sync) || manifest.sync.version !== 1
        || manifest.sync.syncId !== sync.syncId
        || manifest.sync.batchId !== manifest.migrationId
        || manifest.sync.batchSeq !== sync.batchSeq + 1
        || typeof manifest.sync.includeFiles !== 'boolean') invalid('sync manifest')
    } else if (manifest.sync !== undefined) invalid('unexpected sync metadata')
    if (manifest.migrationId !== jobId || manifest.requestId !== requestId) invalid('identity')
    if (manifest.planHash !== request.planHash) invalid('planHash')
    const decision = request.decision
    if (!decision || request.status !== 'approved' || decision.originalPlanHash !== request.planHash) invalid('approval')
    if (decision.approvedPlanHash && manifest.approvedPlanHash !== decision.approvedPlanHash) invalid('approvedPlanHash')
    if (!Array.isArray(manifest.workspaces) || manifest.workspaces.length === 0 || manifest.workspaces.length > 64) invalid('workspaces')
    const includedIds = Object.entries(decision.selection ?? {}).filter(([, choice]) => choice.included).map(([id]) => id)
    if (manifest.workspaces.length !== includedIds.length) invalid('workspace selection')
    const seenWorkspaces = new Set()
    const seenSessionSources = new Set()
    const seenSessionTargets = new Set()
    let sessionCount = 0
    const blobMap = new Map()
    if (!Array.isArray(manifest.blobs) || manifest.blobs.length > MAX_TRANSFER_BLOBS) invalid('blobs')
    let totalBytes = 0
    for (const blob of manifest.blobs) {
      if (!isPlain(blob) || typeof blob.id !== 'string' || !BLOB_ID_PATTERN.test(blob.id) || blob.sha256 !== blob.id
        || !Number.isInteger(blob.size) || blob.size < 0) invalid('blob record')
      if (blobMap.has(blob.id)) invalid('duplicate blob')
      blobMap.set(blob.id, blob)
      totalBytes += blob.size
      if (totalBytes > this._maxTransferBytes) throw new MigrationError('transfer_too_large', '迁移快照超过本机允许的最大传输体积。', 413)
    }
    const referenced = new Set()
    let fileCount = 0
    const referenceBlob = id => {
      if (typeof id !== 'string' || !blobMap.has(id)) invalid('referenced blob missing')
      referenced.add(id)
    }
    for (const workspace of manifest.workspaces) {
      if (!isPlain(workspace) || typeof workspace.workspaceId !== 'string' || seenWorkspaces.has(workspace.workspaceId)
        || !includedIds.includes(workspace.workspaceId)) invalid('workspace identity')
      seenWorkspaces.add(workspace.workspaceId)
      const planWorkspace = request.plan.workspaces.find(item => item.workspaceId === workspace.workspaceId)
      if (!planWorkspace || !Array.isArray(planWorkspace.directories) || planWorkspace.directories.length !== 1) invalid('plan workspace')
      const planDirectory = planWorkspace.directories[0]
      if (planDirectory.role !== 'primary') invalid('plan directory')
      let expectedRoot
      try { expectedRoot = validateTargetRoot(decision.pathMappings?.[workspace.workspaceId]) } catch { invalid('approved target path') }
      let manifestRoot
      try { manifestRoot = validateTargetRoot(workspace.targetRootPath) } catch { invalid('targetRootPath') }
      if ((process.platform === 'win32' ? expectedRoot.toLowerCase() : expectedRoot) !== (process.platform === 'win32' ? manifestRoot.toLowerCase() : manifestRoot)) {
        invalid('targetRootPath does not match approval')
      }
      const selectedOptionals = new Set(decision.selection[workspace.workspaceId].optional ?? [])
      const sessionsSelected = decision.selection[workspace.workspaceId].sessions === true
      if (planWorkspace.returnSync) {
        if (!isPlain(workspace.returnSync) || hashJson(workspace.returnSync) !== hashJson(planWorkspace.returnSync)) invalid('returnSync metadata')
        if (workspace.returnSync.incremental === true) {
          if (!isPlain(workspace.returnChanges) || !Array.isArray(workspace.returnChanges.deletedFiles)) invalid('returnChanges')
          if (!Array.isArray(workspace.returnBaselineFiles)) invalid('returnBaselineFiles')
          const deletedSeen = new Set()
          for (const relative of workspace.returnChanges.deletedFiles) {
            let safe
            try { safe = assertSafeRelativePath(relative) } catch { invalid('deleted file path') }
            if (deletedSeen.has(safe)) invalid('duplicate deleted file path')
            deletedSeen.add(safe)
          }
          const baselineSeen = new Set()
          for (const file of workspace.returnBaselineFiles) {
            if (!isPlain(file) || !Number.isInteger(file.size) || file.size < 0 || !isHexDigest(file.sha256 ?? '')
              || (file.mode !== undefined && (!Number.isInteger(file.mode) || file.mode < 0 || file.mode > 0o777))) invalid('return baseline file')
            let safe
            try { safe = assertSafeRelativePath(file.path) } catch { invalid('return baseline file path') }
            if (baselineSeen.has(safe)) invalid('duplicate return baseline file')
            baselineSeen.add(safe)
          }
          for (const file of workspace.regularFiles ?? []) {
            if (deletedSeen.has(file.path)) invalid('deleted path also present in snapshot')
          }
          for (const repo of workspace.gitRepositories ?? []) {
            const repoPath = assertSafeRelativePath(repo.repoPath)
            for (const relative of deletedSeen) {
              if (relative === repoPath || relative.startsWith(`${repoPath}/`)) invalid('deleted path inside git repository')
            }
          }
          assertNoCaseInsensitiveCollisions({
            files: workspace.returnBaselineFiles.map(file => file.path),
            directories: Array.isArray(workspace.directories) ? workspace.directories : [],
            deleted: workspace.returnChanges.deletedFiles,
          }, invalid)
        }
      } else if (workspace.returnSync !== undefined) invalid('unexpected returnSync metadata')
      if (syncMode) {
        if (planWorkspace.returnSync || workspace.returnSync !== undefined) invalid('sync workspace with return metadata')
        const workspaceSync = workspace.sync
        if (!isPlain(workspaceSync) || typeof workspaceSync.includeFiles !== 'boolean'
          || workspaceSync.includeFiles !== manifest.sync.includeFiles
          || !Array.isArray(workspaceSync.deletedFiles) || !Array.isArray(workspaceSync.baselineFiles)) invalid('sync workspace metadata')
        const baselineMap = new Map()
        for (const relative of workspaceSync.deletedFiles) {
          let safe
          try { safe = assertSafeRelativePath(relative) } catch { invalid('sync deleted file path') }
          if (baselineMap.has(safe)) invalid('duplicate sync deleted file path')
          baselineMap.set(safe, { deleted: true })
        }
        const syncBaseline = new Map()
        for (const file of workspaceSync.baselineFiles) {
          if (!isPlain(file) || !Number.isInteger(file.size) || file.size < 0 || !isHexDigest(file.sha256 ?? '')
            || (file.mtimeMs !== undefined && !Number.isFinite(file.mtimeMs))
            || (file.mode !== undefined && (!Number.isInteger(file.mode) || file.mode < 0 || file.mode > 0o777))) invalid('sync baseline file')
          let safe
          try { safe = assertSafeRelativePath(file.path) } catch { invalid('sync baseline file path') }
          if (syncBaseline.has(safe) || baselineMap.has(safe)) invalid('duplicate sync baseline file')
          syncBaseline.set(safe, file)
        }
        if (!workspaceSync.includeFiles) {
          if (workspaceSync.baselineFiles.length > 0 || workspaceSync.deletedFiles.length > 0
            || (workspace.regularFiles ?? []).length > 0 || (workspace.directories ?? []).length > 0
            || (workspace.gitRepositories ?? []).length > 0) invalid('sessions-only sync batch contains files')
        } else {
          for (const file of workspace.regularFiles ?? []) {
            if (!isPlain(file) || typeof file.path !== 'string') invalid('sync file record')
            const base = syncBaseline.get(file.path)
            if (!base || base.size !== file.size || !isHexDigest(file.sha256 ?? '') || base.sha256 !== file.sha256) invalid('sync changed file not in baseline')
          }
        }
        assertNoCaseInsensitiveCollisions({
          files: workspaceSync.baselineFiles.map(file => file.path),
          directories: Array.isArray(workspace.directories) ? workspace.directories : [],
          deleted: workspaceSync.deletedFiles,
        }, invalid)
        const archiveChanges = workspaceSync.archiveChanges === undefined ? [] : workspaceSync.archiveChanges
        if (!Array.isArray(archiveChanges)) invalid('sync archive changes')
        const archiveSources = new Set()
        for (const change of archiveChanges) {
          if (!isPlain(change) || typeof change.sourceSessionId !== 'string' || !change.sourceSessionId
            || typeof change.targetSessionId !== 'string'
            || !/^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(change.targetSessionId)
            || typeof change.archived !== 'boolean') invalid('sync archive change')
          if (archiveSources.has(change.sourceSessionId)) invalid('duplicate sync archive change')
          archiveSources.add(change.sourceSessionId)
        }
      } else if (workspace.sync !== undefined) invalid('unexpected sync metadata')
      if (workspace.sessions !== undefined && !Array.isArray(workspace.sessions)) invalid('session selection')
      const workspaceSessions = Array.isArray(workspace.sessions) ? workspace.sessions : []
      if (!sessionsSelected && workspaceSessions.length > 0) invalid('session selection')
      if (sessionsSelected && workspaceSessions.length === 0 && workspace.returnSync?.incremental !== true && !syncMode) invalid('selected sessions missing')
      if (workspaceSessions.length > MAX_TRANSFER_SESSIONS) invalid('too many sessions')
      for (const session of workspaceSessions) {
        if (!isPlain(session)) invalid('session record')
        if (typeof session.sourceSessionId !== 'string' || !session.sourceSessionId || session.sourceSessionId.length > 200
          || /[\u0000-\u001f\u007f]/.test(session.sourceSessionId)) invalid('session source id')
        if (typeof session.targetSessionId !== 'string'
          || !/^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(session.targetSessionId)) invalid('session target id')
        if (seenSessionSources.has(session.sourceSessionId) || seenSessionTargets.has(session.targetSessionId)) invalid('duplicate session mapping')
        seenSessionSources.add(session.sourceSessionId)
        seenSessionTargets.add(session.targetSessionId)
        if (typeof session.root !== 'boolean') invalid('session root flag')
        requireCount(session.events, 'session.events')
        requireCount(session.size, 'session.size')
        if (session.sourceEventsHash !== undefined && (typeof session.sourceEventsHash !== 'string' || !isHexDigest(session.sourceEventsHash))) invalid('session events hash')
        if (session.archived !== undefined && typeof session.archived !== 'boolean') invalid('session archived flag')
        if (session.returnLineageId !== undefined) {
          if (!workspace.returnSync || session.returnLineageId !== workspace.returnSync.lineageId) invalid('return session lineage')
          requireString(session.returnOriginalSessionId, 200, 'return original session id')
          requireCount(session.returnBaselineEvents, 'return baseline events')
          if (!isHexDigest(session.sourceEventsHash ?? '')) invalid('return session events hash')
        }
        if (syncMode) {
          const info = session.sync
          if (!isPlain(info) || info.version !== 1 || !['create', 'append'].includes(info.mode)
            || !Number.isInteger(info.sequenceStart) || info.sequenceStart < 0
            || !Number.isInteger(info.sourceEvents)
            || !isHexDigest(info.sourceHash ?? '') || info.sourceHash !== session.sourceEventsHash
            || !isHexDigest(session.sourceEventsHash ?? '')) invalid('sync session metadata')
          const markerPositions = info.markerPositions === undefined ? [] : info.markerPositions
          if (!Array.isArray(markerPositions)
            || markerPositions.some((value, index) => !Number.isSafeInteger(value) || value < 0 || value > info.sequenceStart || (index > 0 && value < markerPositions[index - 1]))) {
            invalid('sync session marker positions')
          }
          const sourceMarkerPositions = info.sourceMarkerPositions === undefined ? [] : info.sourceMarkerPositions
          if (!Array.isArray(sourceMarkerPositions)
            || sourceMarkerPositions.some((value, index) => !Number.isSafeInteger(value) || value < 0 || value > info.sequenceStart || (index > 0 && value < sourceMarkerPositions[index - 1]))) {
            invalid('sync session source marker positions')
          }
          if (info.sourceEvents !== info.sequenceStart + session.events + sourceMarkerPositions.length) {
            invalid('sync session source sequence')
          }
          if (info.mode === 'append') {
            if (!Number.isInteger(info.targetBaselineEvents) || info.targetBaselineEvents < info.sequenceStart
              || info.targetBaselineEvents - info.sequenceStart !== markerPositions.length
              || !isHexDigest(info.targetBaselineHash ?? '')) invalid('sync append session baseline')
          } else if (info.sequenceStart !== 0 || info.targetBaselineEvents !== 0 || info.targetBaselineHash !== null
            || markerPositions.length !== 0 || sourceMarkerPositions.length !== 0) {
            invalid('sync create session baseline')
          }
        } else if (session.sync !== undefined) invalid('unexpected session sync metadata')
        referenceBlob(session.blobId)
        sessionCount++
      }
      const allowedTop = new Set()
      for (const entry of planDirectory.topLevel ?? []) {
        const rel = assertSafeRelativePath(String(entry.relativePath))
        // An explicitly selected opt-in directory is approved even though its
        // defaultSelected flag is false; non-optional entries still have to be
        // selected by default. This mirrors snapshot.js's capture rule.
        if (entry.optional === true) {
          if (!selectedOptionals.has(`0:${rel}`)) continue
        } else if (entry.defaultSelected === false) {
          continue
        }
        allowedTop.add(rel)
      }
      const allowedPath = (relative, allowEmpty = false) => {
        const safe = assertSafeRelativePath(relative, { allowEmpty })
        if (!allowEmpty) {
          const top = safe.split('/')[0]
          if (!allowedTop.has(top)) invalid('path outside approved selection')
          if (shouldExcludeGitPath(safe) !== null) invalid('default-excluded path')
        } else {
          const top = safe.split('/')[0]
          if (!allowedTop.has(top) || shouldExcludeGitPath(safe) !== null) invalid('git repository outside approval')
        }
        return safe
      }
      if (!Array.isArray(workspace.directories) || workspace.directories.length > 50_000) invalid('directories')
      for (const directory of workspace.directories) allowedPath(directory)
      if (!Array.isArray(workspace.regularFiles) || !Array.isArray(workspace.gitRepositories)) invalid('entries')
      if (!syncMode && workspace.returnSync?.incremental !== true) {
        assertNoCaseInsensitiveCollisions({
          files: workspace.regularFiles.filter(file => isPlain(file) && typeof file.path === 'string').map(file => file.path),
          directories: workspace.directories,
          deleted: [],
        }, invalid)
      }
      fileCount += workspace.regularFiles.length
      if (fileCount > MAX_TRANSFER_FILES) throw new MigrationError('transfer_too_large', '迁移快照文件数超过本机上限。', 413)
      const packRanges = new Map()
      const packEntryCounts = new Map()
      const blobHasKind = (blob, kind) => Array.isArray(blob.kinds) && blob.kinds.includes(kind)
      for (const file of workspace.regularFiles) {
        if (!isPlain(file) || typeof file.size !== 'number' || !Number.isFinite(file.size) || file.size < 0
          || (file.mode !== undefined && (!Number.isInteger(file.mode) || file.mode < 0 || file.mode > 0o777))) invalid('file metadata')
        allowedPath(file.path)
        referenceBlob(file.blobId)
        const blob = blobMap.get(file.blobId)
        const packed = file.packOffset !== undefined || file.packLength !== undefined
        if (!packed) {
          if (blobHasKind(blob, 'file-pack')) invalid('file-pack blob used as a whole file')
          // A normal file's declared metadata must match the content-addressed
          // blob it is restored from; otherwise a manifest could restore bytes
          // that differ from the list/hash the receiver verified and recorded
          // as its new baseline.
          if (file.size !== blob.size) invalid('file blob size mismatch')
          if (typeof file.sha256 !== 'string' || !isHexDigest(file.sha256) || file.sha256 !== blob.sha256) {
            invalid('file blob hash mismatch')
          }
          continue
        }
        if (!Number.isInteger(file.packOffset) || file.packOffset < 0
          || !Number.isInteger(file.packLength) || file.packLength !== file.size
          || typeof file.sha256 !== 'string' || !isHexDigest(file.sha256)
          || file.packOffset + file.packLength > blob.size
          || !blobHasKind(blob, 'file-pack')) invalid('packed file metadata')
        const count = (packEntryCounts.get(file.blobId) ?? 0) + 1
        if (count > PACK_MAX_ENTRIES) invalid('too many entries in one pack')
        packEntryCounts.set(file.blobId, count)
        if (!packRanges.has(file.blobId)) packRanges.set(file.blobId, [])
        packRanges.get(file.blobId).push([file.packOffset, file.packOffset + file.packLength])
      }
      for (const ranges of packRanges.values()) {
        ranges.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]))
        let previousEnd = -1
        for (const [start, end] of ranges) {
          if (end > start && start < previousEnd) invalid('overlapping packed file ranges')
          if (end > previousEnd) previousEnd = end
        }
      }
      if (workspace.gitRepositories.length > 5000) invalid('git repositories')
      for (const repo of workspace.gitRepositories) {
        if (!isPlain(repo)) invalid('git repo')
        allowedPath(repo.repoPath, true)
        if (typeof repo.headCommit !== 'string' || !/^[a-f0-9]{40,64}$/.test(repo.headCommit)) invalid('git head')
        if (repo.headBranch !== null && (typeof repo.headBranch !== 'string' || repo.headBranch.length > 512)) invalid('git branch')
        if (repo.incremental !== undefined && typeof repo.incremental !== 'boolean') invalid('git incremental flag')
        if (repo.incremental === true) {
          // Repository-internal file-level update: the target keeps its
          // existing Git state and only applies these worktree files and
          // deletions in place.
          if (repo.bundleBlobId !== undefined || repo.patchBlobId !== undefined) invalid('incremental git blob fields')
          if (!Array.isArray(repo.files) || repo.files.length > MAX_TRANSFER_FILES
            || !Array.isArray(repo.deletedFiles) || repo.deletedFiles.length > MAX_TRANSFER_FILES) invalid('git incremental files')
          const repoWorktreePaths = new Set()
          const lowerWorktreePaths = new Set()
          const addWorktreePath = (rel, label) => {
            if (repoWorktreePaths.has(rel)) invalid(label)
            const key = rel.toLowerCase()
            if (process.platform === 'win32' && lowerWorktreePaths.has(key)) invalid(label)
            repoWorktreePaths.add(rel)
            lowerWorktreePaths.add(key)
          }
          for (const file of repo.files) {
            if (!isPlain(file)) invalid('incremental git file')
            const rel = assertSafeRelativePath(String(file.path))
            if (!['tracked', 'untracked', 'ignored'].includes(file.kind)) invalid('incremental git file kind')
            if (file.kind === 'untracked' ? shouldExcludeGitPath(rel) !== null : !isGitIgnoredPathTransferable(rel)) {
              invalid('excluded incremental git file')
            }
            if (typeof file.sha256 !== 'string' || !isHexDigest(file.sha256)
              || !Number.isInteger(file.size) || file.size < 0
              || (file.mode !== undefined && (!Number.isInteger(file.mode) || file.mode < 0 || file.mode > 0o777))) invalid('incremental git file metadata')
            addWorktreePath(rel, 'duplicate git worktree file')
            referenceBlob(file.blobId)
            const blob = blobMap.get(file.blobId)
            if (blob.sha256 !== file.sha256 || blob.size !== file.size) invalid('incremental git file blob mismatch')
            if (file.packOffset !== undefined || file.packLength !== undefined) invalid('incremental git file pack')
            fileCount++
            if (fileCount > MAX_TRANSFER_FILES) throw new MigrationError('transfer_too_large', '迁移快照文件数超过本机上限。', 413)
          }
          for (const deleted of repo.deletedFiles) {
            if (!isPlain(deleted)) invalid('incremental git deleted file')
            const rel = assertSafeRelativePath(String(deleted.path))
            if (!['tracked', 'untracked', 'ignored'].includes(deleted.kind)) invalid('incremental git deleted kind')
            if (deleted.kind === 'untracked' ? shouldExcludeGitPath(rel) !== null : !isGitIgnoredPathTransferable(rel)) {
              invalid('excluded incremental git deletion')
            }
            if (repoWorktreePaths.has(rel)) invalid('incremental git path both written and deleted')
            addWorktreePath(rel, 'duplicate incremental git deletion')
          }
        } else {
          referenceBlob(repo.bundleBlobId)
          if (repo.patchBlobId) referenceBlob(repo.patchBlobId)
          if (!Array.isArray(repo.untrackedFiles) || repo.untrackedFiles.length > MAX_TRANSFER_FILES) invalid('git untracked')
          const repoWorktreePaths = new Set()
          for (const untracked of repo.untrackedFiles) {
            if (!isPlain(untracked)) invalid('untracked file')
            const rel = assertSafeRelativePath(String(untracked.path))
            if (shouldExcludeGitPath(rel) !== null) invalid('excluded untracked file')
            referenceBlob(untracked.blobId)
            repoWorktreePaths.add(rel)
            fileCount++
            if (fileCount > MAX_TRANSFER_FILES) throw new MigrationError('transfer_too_large', '迁移快照文件数超过本机上限。', 413)
          }
          if (repo.ignoredFiles !== undefined) {
            if (!Array.isArray(repo.ignoredFiles) || repo.ignoredFiles.length > MAX_TRANSFER_FILES) invalid('git ignored files')
            for (const ignored of repo.ignoredFiles) {
              if (!isPlain(ignored)) invalid('ignored file')
              const rel = assertSafeRelativePath(String(ignored.path))
              if (!isGitIgnoredPathTransferable(rel)) invalid('protected ignored file')
              if (repoWorktreePaths.has(rel)) invalid('duplicate git worktree file')
              referenceBlob(ignored.blobId)
              repoWorktreePaths.add(rel)
              fileCount++
              if (fileCount > MAX_TRANSFER_FILES) throw new MigrationError('transfer_too_large', '迁移快照文件数超过本机上限。', 413)
            }
          }
        }
        if (!Array.isArray(repo.refs) || repo.refs.length > 100_000) invalid('git refs')
        for (const ref of repo.refs) {
          if (!isPlain(ref) || typeof ref.name !== 'string' || !/^refs\/(heads|tags)\//.test(ref.name) || /[\0\r\n]/.test(ref.name)
            || typeof ref.commit !== 'string' || !/^[a-f0-9]{40,64}$/.test(ref.commit)) invalid('git ref')
        }
        if (!Array.isArray(repo.remotes) || repo.remotes.length > 1000) invalid('git remotes')
        for (const remote of repo.remotes) {
          if (!isPlain(remote) || typeof remote.name !== 'string' || !/^[A-Za-z0-9._-]+$/.test(remote.name)
            || typeof remote.url !== 'string' || !remote.url || remote.url.length > 4096 || /[\0\r\n]/.test(remote.url)) invalid('git remote')
        }
      }
    }
    if (seenWorkspaces.size !== includedIds.length) invalid('workspace selection')
    const declaredAttachments = manifest.sessionAttachments
    if (declaredAttachments !== undefined) {
      if (!Array.isArray(declaredAttachments) || declaredAttachments.length > MAX_TRANSFER_FILES) invalid('session attachments')
      const attachmentKeys = new Set()
      for (const attachment of declaredAttachments) {
        if (!isPlain(attachment) || !['image', 'file'].includes(attachment.kind)) invalid('session attachment')
        if (typeof attachment.key !== 'string' || typeof attachment.attachmentId !== 'string' || typeof attachment.blobId !== 'string'
          || !Number.isInteger(attachment.bytes) || attachment.bytes < 0) invalid('session attachment fields')
        let expectedKey, digest, relative
        try {
          expectedKey = attachmentKey(attachment)
          digest = attachmentDigestOf(attachment.attachmentId, attachment.kind)
          relative = attachmentRelativePaths(attachment)
        } catch { invalid('session attachment identity') }
        if (attachment.key !== expectedKey || attachment.blobId !== digest || attachmentKeys.has(attachment.key)) invalid('session attachment mapping')
        if (attachment.kind === 'file' && typeof attachment.name !== 'string') invalid('session attachment name')
        if (attachment.relativePath !== relative.alias) invalid('session attachment path')
        if (relative.canonical !== relative.alias) {
          if (attachment.objectPath !== relative.canonical) invalid('session attachment object path')
        } else if (attachment.objectPath !== undefined) invalid('session attachment object path')
        attachmentKeys.add(attachment.key)
        referenceBlob(attachment.blobId)
      }
      if (declaredAttachments.length > 0 && sessionCount === 0) invalid('orphan session attachments')
    }
    if (referenced.size !== blobMap.size) invalid('unreferenced blobs')
    if (hashJson(manifest) !== manifestHash) invalid('hash')
    return { totalBytes }
  }

  async _httpTransferBegin(req, res, remote) {
    this._prune()
    if (this.sync?.hasAny()) throw new MigrationError('sync_active', '本机已启用持续同步，不能开始新的一次性迁移传输。', 409)
    const pairingId = String(req.headers['x-dsh-pairing-id'] ?? '')
    const requestId = String(req.headers['x-dsh-request-id'] ?? '')
    const jobId = String(req.headers['x-dsh-migration-id'] ?? '')
    const manifestHash = String(req.headers['x-dsh-manifest-hash'] ?? '')
    const pair = this.pairings.get(pairingId)
    if (!pair || pair.direction !== 'incoming') throw new MigrationError('pairing_not_found', '找不到该配对。', 404)
    if (pair.status !== 'approved') throw new MigrationError('pairing_not_approved', '目标端尚未批准配对。', 403)
    if (pair.peer.address !== remote) throw new MigrationError('forbidden_source', '来源地址与已配对设备不一致。', 403)
    this._checkRate(remote, 'transfer-begin', 120)
    if (this._hasActiveOutgoingFlow()) {
      throw new MigrationError('role_locked_sender', '本机正在作为发送端参与另一个活动流程，不能同时接收这个迁移。', 409)
    }
    if (!REQUEST_ID_PATTERN.test(requestId) || !/^[A-Za-z0-9_-]{8,80}$/.test(jobId) || !isHexDigest(manifestHash)) {
      throw new MigrationError('invalid_transfer_request', '传输开始请求标识无效。', 400)
    }
    const request = this.incomingRequests.get(requestId)
    if (!request || request.pairingId !== pairingId) throw new MigrationError('request_not_found', '找不到该迁移请求。', 404)
    if (request.status !== 'approved') throw new MigrationError('request_not_approved', '该迁移请求尚未由目标端用户批准。', 403)
    if (request.plan.migrationId !== jobId) throw new MigrationError('transfer_mismatch', '迁移任务 ID 与已批准计划不一致。', 409)
    const body = await readJsonBody(req, MAX_TRANSFER_MANIFEST_BYTES)
    if (body.protocol !== PROTOCOL_VERSION) throw new MigrationError('unsupported_protocol', '协议版本不匹配。', 400)
    const aad = this._transferAad('transfer-begin', pairingId, requestId, jobId, manifestHash)
    let opened
    // The transfer manifest can be several MiB (one record per file/blob), so
    // allow the same sealed length as the request body instead of the small
    // 4 MiB limit used for ordinary control messages.
    try { opened = openJson(pair.keys.c2s, body.sealed, aad, MAX_TRANSFER_MANIFEST_BYTES) } catch {
      throw new MigrationError('invalid_transfer_manifest', '迁移快照清单密文校验失败。', 400)
    }
    if (!isPlain(opened) || opened.protocol !== PROTOCOL_VERSION || !isPlain(opened.manifest)) {
      throw new MigrationError('invalid_transfer_manifest', '迁移快照清单结构无效。', 400)
    }
    const manifest = opened.manifest
    if (hashJson(manifest) !== manifestHash) throw new MigrationError('manifest_hash_mismatch', '迁移快照清单哈希不一致。', 400)
    const { totalBytes } = this._validateTransferManifest(manifest, { request, pairingId, requestId, jobId, manifestHash })
    let job = this.transfers.get(jobId)
    if (job) {
      if (job.direction !== 'incoming' || job.pairingId !== pairingId || job.requestId !== requestId || job.manifestHash !== manifestHash) {
        throw new MigrationError('transfer_conflict', '迁移任务 ID 已被另一个传输占用。', 409)
      }
      if (job.status === 'failed') throw new MigrationError('transfer_failed', '目标端上一次恢复失败；该任务不再接受续传。', 409)
    } else {
      this._assertTransferRootSafeForDecision(request.decision)
      const jobDir = join(this.transfersRoot, jobId)
      const blobsDir = join(jobDir, 'blobs')
      await mkdir(blobsDir, { recursive: true })
      const progressMap = {}
      for (const blob of manifest.blobs) {
        const path = join(blobsDir, blob.id)
        let size = 0
        try {
          const info = await stat(path)
          if (info.isFile() && info.size <= blob.size) size = info.size
          else await rm(path, { force: true })
        } catch {}
        if (size > 0) progressMap[blob.id] = size
      }
      const now = this.now()
      job = {
        jobId,
        direction: 'incoming',
        requestId,
        pairingId,
        status: 'receiving',
        phase: 'receiving',
        createdAt: iso(now),
        updatedAt: iso(now),
        manifest,
        manifestHash,
        jobDir,
        blobsDir,
        progressMap,
        progress: {
          bytesTotal: totalBytes,
          bytesDone: Object.values(progressMap).reduce((sum, value) => sum + value, 0),
          blobsTotal: manifest.blobs.length,
          blobsDone: manifest.blobs.filter(blob => progressMap[blob.id] === blob.size).length,
        },
        totals: manifest.totals,
        error: null,
        result: null,
        resumable: true,
        target: { device: pair.peer.device, address: remote },
      }
      this._initJobMetrics(job, now)
      this.transfers.set(jobId, job)
      trimOldest(this.transfers, 160)
      request.transferId = jobId
      request.updatedAt = iso(now)
    }
    const ackAad = this._transferAad('transfer-begin-ack', pairingId, jobId, manifestHash)
    const sealed = sealJson(pair.keys.s2c, {
      protocol: PROTOCOL_VERSION,
      accepted: true,
      jobId,
      status: job.status,
      progress: job.status === 'receiving' ? job.progressMap : {},
      ...(job.status === 'done' && job.result ? { result: job.result } : {}),
    }, ackAad)
    writeJson(res, 200, { protocol: PROTOCOL_VERSION, sealed })
  }

  async _appendChunkAt(path, offset, raw) {
    let handle
    try {
      handle = await open(path, offset === 0 ? 'w' : 'r+')
      let written = 0
      while (written < raw.length) {
        const result = await handle.write(raw, written, raw.length - written, offset + written)
        if (result.bytesWritten <= 0) throw new Error('short write')
        written += result.bytesWritten
      }
      await handle.close()
      handle = null
    } catch (error) {
      try { if (handle) await handle.close() } catch {}
      try { if (offset === 0) await rm(path, { force: true }); else await truncate(path, offset) } catch {}
      throw error
    }
  }

  async _httpTransferChunk(req, res, remote) {
    const startedMs = this._now()
    this._prune()
    const pairingId = String(req.headers['x-dsh-pairing-id'] ?? '')
    const jobId = String(req.headers['x-dsh-migration-id'] ?? '')
    const blobId = String(req.headers['x-dsh-blob-id'] ?? '')
    const offsetText = String(req.headers['x-dsh-offset'] ?? '')
    const pair = this.pairings.get(pairingId)
    if (!pair || pair.direction !== 'incoming') throw new MigrationError('pairing_not_found', '找不到该配对。', 404)
    if (pair.status !== 'approved') throw new MigrationError('pairing_not_approved', '目标端尚未批准配对。', 403)
    if (pair.peer.address !== remote) throw new MigrationError('forbidden_source', '来源地址与已配对设备不一致。', 403)
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(jobId) || !BLOB_ID_PATTERN.test(blobId) || !/^\d{1,16}$/.test(offsetText)) {
      throw new MigrationError('invalid_transfer_chunk', '分块参数无效。', 400)
    }
    const offset = Number(offsetText)
    if (!Number.isSafeInteger(offset) || offset < 0) throw new MigrationError('invalid_transfer_chunk', '分块偏移无效。', 400)
    let raw
    const expectedChunkSha = { value: null }
    const contentType = String(req.headers['content-type'] ?? '').toLowerCase()
    if (contentType.startsWith('application/octet-stream')) {
      if (String(req.headers['x-dsh-protocol'] ?? '') !== String(PROTOCOL_VERSION)) {
        throw new MigrationError('unsupported_protocol', '协议版本不匹配。', 400)
      }
      const chunkSha = String(req.headers['x-dsh-chunk-sha256'] ?? '')
      if (!isHexDigest(chunkSha)) throw new MigrationError('invalid_transfer_chunk', '分块校验值无效。', 400)
      const sealedChunk = await readRawBody(req, MAX_CHUNK_BYTES + BINARY_SEAL_OVERHEAD)
      if (sealedChunk.length <= BINARY_SEAL_OVERHEAD || sealedChunk.length > MAX_CHUNK_BYTES + BINARY_SEAL_OVERHEAD) {
        throw new MigrationError('invalid_transfer_chunk', '分块长度无效。', 400)
      }
      const chunkAad = this._transferAad('transfer-chunk', pairingId, jobId, blobId, String(offset), chunkSha)
      try { raw = openBytes(pair.keys.c2s, sealedChunk, chunkAad) } catch {
        throw new MigrationError('invalid_transfer_chunk', '分块密文校验失败。', 400)
      }
      if (raw.length === 0 || raw.length > MAX_CHUNK_BYTES || sha256Hex(raw) !== chunkSha) {
        throw new MigrationError('invalid_transfer_chunk', '分块长度或哈希无效。', 400)
      }
      expectedChunkSha.value = chunkSha
    } else {
      const body = await readJsonBody(req, MAX_LAN_REQUEST_BYTES)
      if (body.protocol !== PROTOCOL_VERSION) throw new MigrationError('unsupported_protocol', '协议版本不匹配。', 400)
      const chunkAad = this._transferAad('transfer-chunk', pairingId, jobId, blobId, String(offset))
      let opened
      try { opened = openJson(pair.keys.c2s, body.sealed, chunkAad) } catch {
        throw new MigrationError('invalid_transfer_chunk', '分块密文校验失败。', 400)
      }
      if (!isPlain(opened) || opened.protocol !== PROTOCOL_VERSION || typeof opened.data !== 'string'
        || typeof opened.sha256 !== 'string' || !BLOB_ID_PATTERN.test(opened.sha256)) {
        throw new MigrationError('invalid_transfer_chunk', '分块内容无效。', 400)
      }
      try { raw = Buffer.from(opened.data, 'base64') } catch { throw new MigrationError('invalid_transfer_chunk', '分块编码无效。', 400) }
      if (raw.length === 0 || raw.length > MAX_CHUNK_BYTES || raw.toString('base64') !== opened.data || sha256Hex(raw) !== opened.sha256) {
        throw new MigrationError('invalid_transfer_chunk', '分块长度或哈希无效。', 400)
      }
      expectedChunkSha.value = opened.sha256
    }
    const ackSealed = await this._transferLock(jobId, async () => {
      const job = this.transfers.get(jobId)
      if (!job || job.direction !== 'incoming' || job.pairingId !== pairingId || job.requestId == null) {
        throw new MigrationError('transfer_not_found', '找不到该传输任务。', 404)
      }
      if (job.status !== 'receiving') throw new MigrationError('transfer_not_receiving', `目标端当前传输状态为 ${job.status}。`, 409)
      const blob = job.manifest.blobs.find(candidate => candidate.id === blobId)
      if (!blob) throw new MigrationError('unknown_blob', '分块不属于已批准的迁移清单。', 400)
      if (offset + raw.length > blob.size) throw new MigrationError('offset_out_of_range', '分块超出 blob 范围。', 400)
      const path = join(job.blobsDir, blobId)
      let currentSize = 0
      try {
        const info = await stat(path)
        if (!info.isFile()) throw new MigrationError('staging_conflict', '目标暂存 blob 不是普通文件。', 409)
        currentSize = info.size
      } catch (error) {
        if (error instanceof MigrationError) throw error
        if (error?.code !== 'ENOENT') throw error
      }
      if (currentSize === offset) {
        await this._appendChunkAt(path, offset, raw)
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
          if (readTotal !== raw.length || sha256Hex(existing) !== expectedChunkSha.value) {
            throw new MigrationError('offset_mismatch', '分块偏移与目标端暂存进度不一致。', 409)
          }
        } finally { await handle.close().catch(() => {}) }
      } else {
        throw new MigrationError('offset_mismatch', '分块偏移与目标端暂存进度不一致。', 409)
      }
      const newSize = offset + raw.length
      job.progressMap[blobId] = newSize
      job.progress.bytesDone = Object.values(job.progressMap).reduce((sum, value) => sum + value, 0)
      job.progress.blobsDone = job.manifest.blobs.filter(item => job.progressMap[item.id] === item.size).length
      this._recordIncomingChunk(job, this._now() - startedMs, raw.length)
      job.updatedAt = iso(this.now())
      const ackAad = this._transferAad('transfer-chunk-ack', pairingId, jobId, blobId, String(offset))
      return sealJson(pair.keys.s2c, {
        protocol: PROTOCOL_VERSION,
        accepted: true,
        jobId,
        blobId,
        blobReceived: newSize,
        blobSize: blob.size,
      }, ackAad)
    })
    writeJson(res, 200, { protocol: PROTOCOL_VERSION, sealed: ackSealed })
  }

  async _httpTransferComplete(req, res, remote) {
    this._prune()
    const pairingId = String(req.headers['x-dsh-pairing-id'] ?? '')
    const jobId = String(req.headers['x-dsh-migration-id'] ?? '')
    const manifestHash = String(req.headers['x-dsh-manifest-hash'] ?? '')
    const pair = this.pairings.get(pairingId)
    if (!pair || pair.direction !== 'incoming') throw new MigrationError('pairing_not_found', '找不到该配对。', 404)
    if (pair.status !== 'approved') throw new MigrationError('pairing_not_approved', '目标端尚未批准配对。', 403)
    if (pair.peer.address !== remote) throw new MigrationError('forbidden_source', '来源地址与已配对设备不一致。', 403)
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(jobId) || !isHexDigest(manifestHash)) throw new MigrationError('invalid_transfer_request', '完成请求参数无效。', 400)
    const body = await readJsonBody(req, MAX_SMALL_BODY_BYTES)
    if (body.protocol !== PROTOCOL_VERSION) throw new MigrationError('unsupported_protocol', '协议版本不匹配。', 400)
    const aad = this._transferAad('transfer-complete', pairingId, jobId, manifestHash)
    try {
      const opened = openJson(pair.keys.c2s, body.sealed, aad)
      if (!isPlain(opened) || opened.protocol !== PROTOCOL_VERSION) throw new Error('bad')
    } catch { throw new MigrationError('invalid_transfer_complete', '完成请求密文校验失败。', 400) }
    const sealedAck = await this._transferLock(jobId, async () => {
      const job = this.transfers.get(jobId)
      if (!job || job.direction !== 'incoming' || job.pairingId !== pairingId) throw new MigrationError('transfer_not_found', '找不到该传输任务。', 404)
      if (job.manifestHash !== manifestHash) throw new MigrationError('transfer_mismatch', '迁移清单哈希不一致。', 409)
      const ackAad = this._transferAad('transfer-complete-ack', pairingId, jobId, manifestHash)
      if (job.status === 'done' && job.result) {
        return sealJson(pair.keys.s2c, { protocol: PROTOCOL_VERSION, jobId, result: job.result }, ackAad)
      }
      if (job.status === 'failed' && job.result) {
        return sealJson(pair.keys.s2c, { protocol: PROTOCOL_VERSION, jobId, result: job.result }, ackAad)
      }
      if (job.status !== 'receiving') throw new MigrationError('transfer_busy', '目标端正在处理该传输任务。', 409)
      const treeDir = join(job.jobDir, 'tree')
      let result
      const receivingEndMs = this._now()
      if (job.metrics) {
        const receivingMs = Math.max(0, receivingEndMs - job._metricStartedMs)
        job.metrics.phases.receivingMs = this._roundMetric(receivingMs, 1)
        const received = Math.max(0, Number(job.progress.bytesDone) || 0)
        job.metrics.receive.throughputMiBps = receivingMs > 0
          ? this._roundMetric((received / 1048576) / (receivingMs / 1000), 2)
          : null
      }
      try {
        job.status = 'verifying'
        job.phase = 'verifying'
        job.updatedAt = iso(this.now())
        const verifyStartedMs = this._now()
        try {
          await this._verifyStagingBlobs(job.manifest, job.blobsDir)
        } finally {
          if (job.metrics) job.metrics.phases.verifyMs = this._roundMetric(this._now() - verifyStartedMs, 1)
        }
        job.status = 'restoring'
        job.phase = 'restoring'
        job.updatedAt = iso(this.now())
        const materializeStartedMs = this._now()
        try {
          await this._materializeTree({
            manifest: job.manifest,
            blobsDir: job.blobsDir,
            treeDir,
            gitExecutable: this._gitExecutable,
            gitLongPathExecutable: this._gitLongPathExecutable,
          })
        } finally {
          if (job.metrics) job.metrics.phases.materializeMs = this._roundMetric(this._now() - materializeStartedMs, 1)
        }
        const applyStartedMs = this._now()
        try {
          result = await this._applyToTargets({
            manifest: job.manifest,
            treeDir,
            dataDir: this.dataDir,
            jobId: job.jobId,
            blobsDir: job.blobsDir,
            gitExecutable: this._gitExecutable,
            gitLongPathExecutable: this._gitLongPathExecutable,
            sessionTarget: this._session,
            returnLedgerLookup: lineageId => this._readLineageJson('lineages', lineageId),
            now: this._now,
            onProgress: progress => {
              if (progress.phase === 'restoring') {
                job.progress.filesDone = progress.filesDone
                job.progress.filesTotal = progress.filesTotal
                job.updatedAt = iso(this.now())
              }
            },
          })
        } finally {
          if (job.metrics) job.metrics.phases.applyMs = this._roundMetric(this._now() - applyStartedMs, 1)
        }
      } catch (error) {
        result = {
          status: 'failed',
          jobId: job.jobId,
          code: error?.code ?? 'restore_failed',
          message: error?.message ?? '目标端恢复失败。',
          rollback: 'not_started',
        }
      }
      if (job.metrics) {
        const finishedMs = this._now()
        job.metrics.finishedAt = iso(finishedMs)
        job.metrics.totalMs = this._roundMetric(finishedMs - job._metricStartedMs, 1)
        result = { ...result, metrics: job.metrics }
      }
      job.result = result
      job.updatedAt = iso(this.now())
      if (result.status === 'done') {
        job.status = 'done'
        job.phase = 'done'
        job.error = null
        job.resumable = false
        job.progress.bytesDone = job.progress.bytesTotal
        job.progress.blobsDone = job.progress.blobsTotal
        try {
          await this._updateLedgerAfterIncomingReturn(job.manifest, result)
          await this._persistIncomingReceipt(job, result)
        } catch (error) {
          this._logger?.warn?.('[dsh-lan-migration] could not persist return baseline:', error?.code ?? 'write_failed')
        }
        await rm(treeDir, { recursive: true, force: true }).catch(() => {})
        await rm(job.blobsDir, { recursive: true, force: true }).catch(() => {})
      } else {
        job.status = 'failed'
        job.phase = 'failed'
        job.error = { code: result.code ?? 'restore_failed', message: result.message ?? '目标端恢复失败。' }
        job.resumable = false
      }
      try {
        await mkdir(job.jobDir, { recursive: true })
        await writeFile(join(job.jobDir, 'transfer-result.json'), JSON.stringify({ jobId, manifestHash, ...result }, null, 2), 'utf8')
      } catch {}
      return sealJson(pair.keys.s2c, { protocol: PROTOCOL_VERSION, jobId, result }, ackAad)
    })
    writeJson(res, 200, { protocol: PROTOCOL_VERSION, sealed: sealedAck })
  }

  async _targetPathChecks(plan) {
    const paths = []
    for (const workspace of plan.workspaces) {
      for (const directory of workspace.directories) paths.push(directory.path)
    }
    const unique = [...new Set(paths)]
    const checks = await Promise.all(unique.map(async path => {
      try {
        const info = await stat(path)
        return [path, { exists: true, isDirectory: info.isDirectory() }]
      } catch (error) {
        return [path, { exists: false, isDirectory: false, code: typeof error?.code === 'string' ? error.code : 'STAT_ERROR' }]
      }
    }))
    return Object.fromEntries(checks)
  }

  /** Defensive validation of the paired peer's decrypted plan before exposing it in UI. */
  _validatePlan(plan, { requestId, planHash, pair }) {
    const invalid = (label) => { throw new MigrationError('invalid_plan', `迁移计划结构无效：${label}`, 400) }
    if (!isPlain(plan)) invalid('plan')
    if (plan.protocol !== PROTOCOL_VERSION || plan.schemaVersion !== 1 || plan.mode !== 'forward' || plan.readOnly !== true) invalid('header')
    if (plan.syncProposal !== undefined) {
      if (!isPlain(plan.syncProposal) || plan.syncProposal.version !== 1 || Object.keys(plan.syncProposal).length !== 1) invalid('syncProposal')
    }
    if (plan.requestId !== requestId) invalid('requestId')
    requireString(plan.migrationId, 128, 'migrationId')
    const created = Date.parse(plan.createdAt)
    if (!Number.isFinite(created) || Math.abs(this.now() - created) > 15 * 60 * 1000) invalid('createdAt')
    let sender
    try { sender = sanitizeDevice(plan.senderDevice) } catch { invalid('senderDevice') }
    if (sender.instanceId !== pair.peer.device.instanceId) invalid('sender identity')
    if (!Array.isArray(plan.workspaces) || plan.workspaces.length === 0 || plan.workspaces.length > 64) invalid('workspaces')
    const ids = new Set()
    for (const workspace of plan.workspaces) {
      if (!isPlain(workspace)) invalid('workspace')
      const id = requireString(workspace.workspaceId, 128, 'workspaceId')
      if (ids.has(id)) invalid('duplicate workspaceId')
      ids.add(id)
      requireString(workspace.title, 256, 'title')
      if (workspace.included !== true) invalid('workspace.included')
      requireCount(workspace.totalBytes, 'totalBytes')
      requireCount(workspace.totalFiles, 'totalFiles')
      requireCount(workspace.includedBytes, 'includedBytes')
      requireCount(workspace.includedFiles, 'includedFiles')
      if (workspace.includedBytes > workspace.totalBytes || workspace.includedFiles > workspace.totalFiles) invalid('workspace totals')
      if (!Array.isArray(workspace.directories) || workspace.directories.length === 0 || workspace.directories.length > 32) invalid('directories')
      for (const directory of workspace.directories) {
        if (!isPlain(directory)) invalid('directory')
        requireString(directory.path, 2048, 'directory.path')
        if (!Array.isArray(directory.topLevel) || directory.topLevel.length > 20_000) invalid('topLevel')
        for (const entry of directory.topLevel) {
          if (!isPlain(entry)) invalid('topLevel entry')
          requireString(entry.relativePath, 1024, 'relativePath')
          if (typeof entry.kind !== 'string' || entry.kind.length > 16) invalid('entry.kind')
          requireCount(entry.sizeBytes, 'entry.sizeBytes')
          requireInteger(entry.fileCount, 'entry.fileCount')
          if (typeof entry.optional !== 'boolean' || typeof entry.defaultSelected !== 'boolean') invalid('entry flags')
        }
        if (!Array.isArray(directory.excludedTopLevel) || directory.excludedTopLevel.length > 20_000) invalid('excludedTopLevel')
        for (const entry of directory.excludedTopLevel) {
          if (!isPlain(entry)) invalid('excluded entry')
          requireString(entry.relativePath, 1024, 'excluded.relativePath')
          if (typeof entry.category !== 'string' || entry.category.length > 64) invalid('excluded.category')
        }
        if (!isPlain(directory.excludedCounts)) invalid('excludedCounts')
        for (const value of Object.values(directory.excludedCounts)) requireInteger(value, 'excludedCounts')
      }
      if (!Array.isArray(workspace.optionalEntries) || workspace.optionalEntries.length > 20_000) invalid('optionalEntries')
      const optionalKeys = new Set()
      for (const entry of workspace.optionalEntries) {
        if (!isPlain(entry)) invalid('optional entry')
        const key = requireString(entry.key, 1100, 'optional.key')
        if (optionalKeys.has(key)) invalid('duplicate optional key')
        optionalKeys.add(key)
        requireString(entry.relativePath, 1024, 'optional.relativePath')
        requireCount(entry.sizeBytes, 'optional.sizeBytes')
        requireInteger(entry.fileCount, 'optional.fileCount')
      }
      if (workspace.history !== undefined) {
        const history = workspace.history
        if (!isPlain(history) || !Array.isArray(history.rootSessionIds) || history.rootSessionIds.length > MAX_TRANSFER_SESSIONS
          || !Array.isArray(history.sessions) || history.sessions.length > MAX_TRANSFER_SESSIONS) invalid('history')
        for (const rootId of history.rootSessionIds) requireString(rootId, 200, 'history.rootSessionId')
        for (const session of history.sessions) {
          if (!isPlain(session)) invalid('history.session')
          requireString(session.id, 200, 'history.session.id')
          if (!Number.isFinite(session.createdAt)) invalid('history.session.createdAt')
          if (session.parentSession !== undefined) requireString(session.parentSession, 200, 'history.session.parentSession')
          if (session.root !== undefined && typeof session.root !== 'boolean') invalid('history.session.root')
          if (session.eventCount !== undefined) requireCount(session.eventCount, 'history.session.eventCount')
          if (session.sizeBytes !== undefined) requireCount(session.sizeBytes, 'history.session.sizeBytes')
        }
        if (history.error !== undefined) requireString(history.error, 300, 'history.error')
      }
      if (workspace.returnSync !== undefined) {
        const binding = workspace.returnSync
        if (!isPlain(binding) || binding.version !== 1) invalid('returnSync')
        if (typeof binding.lineageId !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(binding.lineageId)) invalid('returnSync.lineageId')
        requireString(binding.originalWorkspaceId, 128, 'returnSync.originalWorkspaceId')
        requireString(binding.originalRootPath, 2048, 'returnSync.originalRootPath')
        if (binding.incremental !== undefined && typeof binding.incremental !== 'boolean') invalid('returnSync.incremental')
        if (binding.baselineFiles !== undefined) {
          if (!Array.isArray(binding.baselineFiles) || binding.baselineFiles.length > MAX_TRANSFER_FILES) invalid('returnSync.baselineFiles')
          const seenBaseline = new Set()
          for (const file of binding.baselineFiles) {
            if (!isPlain(file)) invalid('returnSync.baselineFile')
            let safe
            try { safe = assertSafeRelativePath(file.path) } catch { invalid('returnSync.baselineFile.path') }
            if (seenBaseline.has(safe) || !Number.isInteger(file.size) || file.size < 0 || !isHexDigest(file.sha256 ?? '')) invalid('returnSync.baselineFile fields')
            seenBaseline.add(safe)
          }
        }
        if (!Array.isArray(binding.sessions) || binding.sessions.length > MAX_TRANSFER_SESSIONS) invalid('returnSync.sessions')
        const knownHistory = new Set((workspace.history?.sessions ?? []).map(item => item.id))
        const seenReturn = new Set()
        for (const item of binding.sessions) {
          if (!isPlain(item)) invalid('returnSync.session')
          requireString(item.sourceSessionId, 200, 'returnSync.sourceSessionId')
          requireString(item.originalSessionId, 200, 'returnSync.originalSessionId')
          requireCount(item.baselineEvents, 'returnSync.baselineEvents')
          requireString(item.baselineHash, 128, 'returnSync.baselineHash')
          if (seenReturn.has(item.sourceSessionId) || !knownHistory.has(item.sourceSessionId)) invalid('returnSync.session mapping')
          seenReturn.add(item.sourceSessionId)
        }
      }
    }
    if (!isPlain(plan.totals)) invalid('totals')
    for (const key of ['workspaces', 'scannedBytes', 'scannedFiles', 'proposedBytes', 'proposedFiles']) {
      requireCount(plan.totals[key], `totals.${key}`)
    }
    if (!isPlain(plan.exclusions) || !isPlain(plan.features)) invalid('policy')
    if (plan.features.transfer !== false) invalid('phase 0 features')
    // The hash is over the original plan, not a sanitized copy.
    if (hashJson(plan) !== planHash || planHash.length !== 64) invalid('hash')
  }
}
