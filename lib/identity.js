/**
 * Persistent device identity for dsh-lan-migration.
 *
 * - X25519 key pair: used as the static key in the authenticated pairing
 *   handshake, so the advertised device fingerprint is cryptographically bound
 *   to the pairing transcript instead of being a fresh random label per start.
 * - Ed25519 key pair: signs every /v1/sync/* request so a peer must prove
 *   possession of the persistent identity key, not only of copied sync keys.
 * - Optional hardware binding: the hardware UUID (Windows CSProduct UUID,
 *   Linux DMI product_uuid, macOS IOPlatformUUID) is hashed and stored with the
 *   identity. The hash is advertised in the device snapshot and pinned by the
 *   peer when a sync relationship is enrolled. Raw identifiers are never
 *   persisted or sent.
 *
 * The private keys live in <dataDir>/device-identity.json (mode 0600). On
 * Windows the file inherits the per-user profile ACL; DPAPI/TPM wrapping can
 * be added later without changing the protocol.
 */
import { execFileSync } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deviceFingerprint, rawX25519PublicKey } from './protocol.js'

const IDENTITY_VERSION = 1
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')
const SIGN_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/
const HARDWARE_HASH_PATTERN = /^[a-f0-9]{64}$/
export const DEVICE_PROOF_HEADER = 'x-dsh-device-proof'
export const DEVICE_FINGERPRINT_HEADER = 'x-dsh-device-fingerprint'
export const DEVICE_TIMESTAMP_HEADER = 'x-dsh-device-timestamp'
export const DEVICE_HARDWARE_HEADER = 'x-dsh-device-hardware'
export const DEVICE_PROOF_MAX_SKEW_MS = 5 * 60_000

let cachedHardware = null

function rawEd25519PublicKey(publicKey) {
  const der = publicKey.export({ format: 'der', type: 'spki' })
  if (!Buffer.isBuffer(der) || der.length !== ED25519_SPKI_PREFIX.length + 32
    || !der.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)) {
    throw new Error('unexpected Ed25519 public key encoding')
  }
  return Buffer.from(der.subarray(ED25519_SPKI_PREFIX.length))
}

function importEd25519PublicKey(raw) {
  if (!Buffer.isBuffer(raw) || raw.length !== 32) throw new Error('Ed25519 public key must be 32 bytes')
  return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' })
}

function deriveInstanceId(fingerprint) {
  const hex = fingerprint.replaceAll('-', '')
  return `device-${hex.slice(0, 20)}`
}

function normalizeHardwareUuid(value) {
  if (typeof value !== 'string') return null
  const normalized = value.replace(/[^0-9a-fA-F]/g, '').toLowerCase()
  if (normalized.length < 16 || !/^[0-9a-f]+$/.test(normalized)) return null
  if (/^0+$/.test(normalized) || /^f+$/.test(normalized)) return null
  return normalized
}

/** Hash a raw hardware UUID so only the digest is stored and transmitted. */
export function hardwareSerialHash(serial) {
  const normalized = normalizeHardwareUuid(serial)
  if (!normalized) return null
  return createHash('sha256').update(`dsh-lan-migration/v1/hardware\0${normalized}`).digest('hex')
}

function runQuiet(command, args) {
  try {
    const output = execFileSync(command, args, {
      encoding: 'utf8',
      timeout: 6000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return String(output || '').trim()
  } catch {
    return null
  }
}

/** Read the platform hardware UUID (raw); returns null when unavailable. */
export function readHardwareSerial(platformName = process.platform) {
  const key = `${platformName}`
  if (cachedHardware && cachedHardware.key === key) return cachedHardware.value
  let value = null
  try {
    if (platformName === 'win32') {
      value = runQuiet('powershell.exe', [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
        '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; (Get-CimInstance -ClassName Win32_ComputerSystemProduct).UUID',
      ])
      if (value) value = value.split(/\r?\n/).map(line => line.trim()).find(line => normalizeHardwareUuid(line)) ?? null
    } else if (platformName === 'linux') {
      value = existsSync('/sys/class/dmi/id/product_uuid')
        ? readFileSync('/sys/class/dmi/id/product_uuid', 'utf8').trim()
        : null
    } else if (platformName === 'darwin') {
      const output = runQuiet('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'])
      const match = typeof output === 'string' ? output.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/) : null
      value = match ? match[1] : null
    }
  } catch {
    value = null
  }
  cachedHardware = { key, value: normalizeHardwareUuid(value) ? value : null }
  return cachedHardware.value
}

/** Current hardware binding hash using the platform UUID (cached per process). */
export function currentHardwareHash(platformName = process.platform) {
  return hardwareSerialHash(readHardwareSerial(platformName))
}

function buildFromRecord(record) {
  if (!record || record.version !== IDENTITY_VERSION) throw new Error('unsupported identity format')
  const xPublicRaw = Buffer.from(String(record.x25519?.publicKey ?? ''), 'base64url')
  const xPrivate = createPrivateKey({ key: Buffer.from(String(record.x25519?.privateKey ?? ''), 'base64'), format: 'der', type: 'pkcs8' })
  const sPublicRaw = Buffer.from(String(record.ed25519?.publicKey ?? ''), 'base64url')
  const sPrivate = createPrivateKey({ key: Buffer.from(String(record.ed25519?.privateKey ?? ''), 'base64'), format: 'der', type: 'pkcs8' })
  if (xPublicRaw.length !== 32 || sPublicRaw.length !== 32) throw new Error('identity key length mismatch')
  const xPublic = createPublicKey(xPrivate)
  const sPublic = createPublicKey(sPrivate)
  if (!rawX25519PublicKey(xPublic).equals(xPublicRaw)) throw new Error('identity x25519 public key mismatch')
  if (!rawEd25519PublicKey(sPublic).equals(sPublicRaw)) throw new Error('identity ed25519 public key mismatch')
  const fingerprint = deviceFingerprint(xPublicRaw)
  if (record.fingerprint && record.fingerprint !== fingerprint) throw new Error('identity fingerprint mismatch')
  const instanceId = typeof record.instanceId === 'string' && record.instanceId ? record.instanceId : deriveInstanceId(fingerprint)
  return {
    record,
    x25519: { publicKey: xPublic, privateKey: xPrivate, publicKeyRaw: xPublicRaw },
    ed25519: { publicKey: sPublic, privateKey: sPrivate, publicKeyRaw: sPublicRaw },
    fingerprint,
    instanceId,
  }
}

function createRecord(now, platformName, hardwareId) {
  const x = generateKeyPairSync('x25519')
  const s = generateKeyPairSync('ed25519')
  const xPublicRaw = rawX25519PublicKey(x.publicKey)
  const sPublicRaw = rawEd25519PublicKey(s.publicKey)
  const fingerprint = deviceFingerprint(xPublicRaw)
  return {
    version: IDENTITY_VERSION,
    algorithm: 'x25519+ed25519',
    createdAt: new Date(now).toISOString(),
    platform: String(platformName || ''),
    instanceId: deriveInstanceId(fingerprint),
    fingerprint,
    x25519: {
      publicKey: xPublicRaw.toString('base64url'),
      privateKey: x.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
    },
    ed25519: {
      publicKey: sPublicRaw.toString('base64url'),
      privateKey: s.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
    },
    ...(hardwareId ? { hardware: { id: hardwareId, recordedAt: new Date(now).toISOString() } } : {}),
  }
}

function writeIdentity(file, record, logger) {
  try {
    mkdirSync(join(file, '..'), { recursive: true })
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(temp, JSON.stringify(record, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, file)
    return true
  } catch (error) {
    logger?.warn?.('[dsh-lan-migration] could not persist device identity:', error?.message ?? String(error))
    return false
  }
}

/**
 * Load or create the persistent identity. Returns the key objects plus the
 * stable instanceId/fingerprint and the optional hardware hash.
 */
export function loadOrCreateDeviceIdentity(dataDir, {
  platform = process.platform,
  now = () => Date.now(),
  hardwareSerial = () => null,
  logger = null,
} = {}) {
  const file = join(dataDir, 'device-identity.json')
  let record = null
  let invalid = false
  if (existsSync(file)) {
    try {
      record = JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      invalid = true
    }
  }
  let built = null
  if (record && !invalid) {
    try {
      built = buildFromRecord(record)
    } catch {
      invalid = true
    }
  }
  if (invalid) {
    // Preserve the unreadable file for inspection; a new identity is generated.
    try { renameSync(file, `${file}.invalid-${Date.now()}`) } catch {}
  }
  const currentTime = typeof now === 'function' ? now() : now
  if (!built) {
    const recordNew = createRecord(currentTime, platform, null)
    record = recordNew
    built = buildFromRecord(record)
    writeIdentity(file, record, logger)
  }
  // Optional hardware binding: record the first observed hash, detect changes.
  let rawSerial = null
  try {
    rawSerial = typeof hardwareSerial === 'function' ? hardwareSerial() : hardwareSerial
  } catch {
    rawSerial = null
  }
  const currentHash = hardwareSerialHash(rawSerial)
  const storedId = HARDWARE_HASH_PATTERN.test(String(record.hardware?.id ?? '')) ? record.hardware.id : null
  let hardwareId = storedId
  let hardwareChanged = false
  if (currentHash && !storedId) {
    hardwareId = currentHash
    record.hardware = { id: currentHash, recordedAt: new Date(currentTime).toISOString() }
    writeIdentity(file, record, logger)
  } else if (currentHash && storedId && currentHash !== storedId) {
    hardwareChanged = true
    hardwareId = currentHash
  } else if (!currentHash && storedId) {
    // The UUID could not be read this time; keep using the recorded binding so a
    // transient provider failure does not break an established relationship.
    hardwareId = storedId
  }
  return {
    file,
    invalidRecovered: invalid,
    instanceId: built.instanceId,
    fingerprint: built.fingerprint,
    publicKey: built.x25519.publicKey,
    privateKey: built.x25519.privateKey,
    publicKeyRaw: built.x25519.publicKeyRaw,
    signPublicKey: built.ed25519.publicKey,
    signPrivateKey: built.ed25519.privateKey,
    signPublicKeyRaw: built.ed25519.publicKeyRaw.toString('base64url'),
    hardwareId,
    hardwareChanged,
    hardwarePresent: Boolean(rawSerial),
  }
}

/** Canonical string covered by a per-request device signature. */
export function deviceProofMessage({ path, context, timestamp }) {
  return [
    'dsh-lan-migration/v1/device-proof',
    String(path ?? ''),
    String(context ?? ''),
    String(timestamp ?? ''),
  ].join('\0')
}

export function signDeviceProof(signPrivateKey, parts) {
  return sign(null, Buffer.from(deviceProofMessage(parts)), signPrivateKey).toString('base64url')
}

export function verifyDeviceProof(signPublicKeyBase64, parts, signature) {
  try {
    const raw = Buffer.from(String(signPublicKeyBase64 ?? ''), 'base64url')
    if (raw.length !== 32) return false
    if (!SIGN_KEY_PATTERN.test(String(signPublicKeyBase64 ?? ''))) return false
    const signatureBytes = Buffer.from(String(signature ?? ''), 'base64url')
    if (signatureBytes.length !== 64) return false
    return verify(null, Buffer.from(deviceProofMessage(parts)), importEd25519PublicKey(raw), signatureBytes)
  } catch {
    return false
  }
}

/** Build the device snapshot advertised during pairing/plan exchange. */
export function deviceSnapshot(identity, { name, platform }) {
  return {
    instanceId: identity.instanceId,
    name,
    platform,
    fingerprint: identity.fingerprint,
    ...(identity.signPublicKeyRaw ? { signPublicKey: identity.signPublicKeyRaw } : {}),
    ...(identity.hardwareId && HARDWARE_HASH_PATTERN.test(identity.hardwareId) ? { hardwareId: identity.hardwareId } : {}),
  }
}
