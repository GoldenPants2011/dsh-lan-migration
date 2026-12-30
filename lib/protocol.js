/**
 * DSH LAN migration protocol primitives (Phase 0).
 *
 * The LAN channel is deliberately independent from DSH's browser transport:
 * X25519 establishes a one-time shared secret, a high-entropy pairing code is
 * mixed into HKDF, and all later control/plan payloads are AES-256-GCM sealed.
 * Only Node built-ins are used so the bundle does not need a native addon.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto'

export const PROTOCOL_VERSION = 1
export const PROTOCOL_MAGIC = 'DSH-LAN-MIGRATION'
/** nonce (12) + GCM tag (16) prepended to every binary-sealed payload. */
export const BINARY_SEAL_OVERHEAD = 28
export const PAIRING_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
export const PAIRING_CODE_LENGTH = 24
export const PAIRING_CODE_GROUPS = 6
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')

export class ProtocolError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ProtocolError'
    this.code = code
  }
}

/** Deterministic JSON used for hashes and proof transcripts. */
export function canonicalize(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new ProtocolError('invalid_json', 'non-finite numbers are not allowed')
    return value
  }
  if (Array.isArray(value)) return value.map(item => canonicalize(item))
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const out = {}
    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) continue
      out[key] = canonicalize(value[key])
    }
    return out
  }
  throw new ProtocolError('invalid_json', 'value is not plain JSON data')
}

export function canonicalJson(value) {
  return JSON.stringify(canonicalize(value))
}

export function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex')
}

export function hashJson(value) {
  return sha256Hex(canonicalJson(value))
}

export function isHexDigest(value, length = 64) {
  return typeof value === 'string' && value.length === length && /^[0-9a-f]+$/.test(value)
}

/** Crockford-style base32: 15 random bytes -> exactly 24 symbols / 120 bits. */
export function generatePairingCode() {
  const bytes = randomBytes(15)
  let buffer = 0
  let bits = 0
  let symbols = ''
  for (const byte of bytes) {
    buffer = ((buffer << 8) | byte) & 0xffff
    bits += 8
    while (bits >= 5) {
      bits -= 5
      symbols += PAIRING_CODE_ALPHABET[(buffer >>> bits) & 31]
    }
  }
  return symbols
}

export function formatPairingCode(raw) {
  return raw.match(/.{1,4}/g).join('-')
}

/** Accepts the displayed grouping and common Crockford look-alikes. */
export function normalizePairingCode(value) {
  if (typeof value !== 'string') return null
  let raw = value.toUpperCase().replace(/[\s-]+/g, '')
  raw = raw.replace(/O/g, '0').replace(/[IL]/g, '1')
  if (raw.length !== PAIRING_CODE_LENGTH) return null
  for (const char of raw) if (!PAIRING_CODE_ALPHABET.includes(char)) return null
  return raw
}

export function generateEphemeralKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('x25519')
  return { publicKey, privateKey, publicKeyRaw: rawX25519PublicKey(publicKey) }
}

export function rawX25519PublicKey(publicKey) {
  const der = publicKey.export({ format: 'der', type: 'spki' })
  if (!Buffer.isBuffer(der) || der.length !== X25519_SPKI_PREFIX.length + 32
    || !der.subarray(0, X25519_SPKI_PREFIX.length).equals(X25519_SPKI_PREFIX)) {
    throw new ProtocolError('invalid_key', 'unexpected X25519 public key encoding')
  }
  return Buffer.from(der.subarray(X25519_SPKI_PREFIX.length))
}

export function importX25519PublicKey(raw) {
  if (!Buffer.isBuffer(raw) || raw.length !== 32) throw new ProtocolError('invalid_key', 'X25519 public key must be 32 bytes')
  return createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, raw]),
    format: 'der',
    type: 'spki',
  })
}

export function computeSharedSecret(privateKey, peerPublicRaw) {
  return diffieHellman({ privateKey, publicKey: importX25519PublicKey(peerPublicRaw) })
}

export function pairTranscript(clientNonce, serverNonce, clientPublicRaw, serverPublicRaw) {
  return createHash('sha256')
    .update('dsh-lan-migration/v1/pair-transcript\0')
    .update(clientNonce)
    .update(serverNonce)
    .update(clientPublicRaw)
    .update(serverPublicRaw)
    .digest()
}

function hkdf(ikm, salt, info, length = 32) {
  return Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from(info), length))
}

/** Pair key = HKDF(ECDH, transcript, high-entropy one-time code). */
export function derivePairKey(sharedSecret, transcript, normalizedCode) {
  return hkdf(
    sharedSecret,
    transcript,
    `dsh-lan-migration/v1/pair-key\0${normalizedCode}`,
    32,
  )
}

export function deriveDirectionKeys(pairKey) {
  if (!Buffer.isBuffer(pairKey) || pairKey.length !== 32) throw new ProtocolError('invalid_key', 'pair key must be 32 bytes')
  const salt = Buffer.from('dsh-lan-migration/v1/directional')
  return {
    c2s: hkdf(pairKey, salt, 'dsh-lan-migration/v1/client-to-target'),
    s2c: hkdf(pairKey, salt, 'dsh-lan-migration/v1/target-to-client'),
  }
}

export function sanitizeDevice(value) {
  const pick = (key, max) => {
    if (typeof value?.[key] !== 'string') return ''
    return value[key].replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
  }
  const instanceId = pick('instanceId', 64)
  const name = pick('name', 64)
  const platform = pick('platform', 32)
  const fingerprint = pick('fingerprint', 64)
  const signPublicKey = pick('signPublicKey', 64)
  const hardwareId = pick('hardwareId', 64)
  if (!instanceId || !name || !platform) throw new ProtocolError('invalid_device', 'device metadata is incomplete')
  return {
    instanceId,
    name,
    platform,
    ...(fingerprint ? { fingerprint } : {}),
    ...(/^[A-Za-z0-9_-]{43}$/.test(signPublicKey) ? { signPublicKey } : {}),
    ...(/^[a-f0-9]{64}$/.test(hardwareId) ? { hardwareId } : {}),
  }
}

export function deviceFingerprint(publicKeyRaw) {
  const hex = createHash('sha256').update(publicKeyRaw).digest('hex').slice(0, 32)
  return hex.match(/.{1,4}/g).join('-')
}

export function pairingProof(pairKey, transcript, device) {
  return createHmac('sha256', pairKey)
    .update('dsh-lan-migration/v1/pair-proof\0')
    .update(transcript)
    .update('\0')
    .update(canonicalJson(sanitizeDevice(device)))
    .digest('base64url')
}

export function verifyPairingProof(pairKey, transcript, device, proof) {
  if (typeof proof !== 'string') return false
  let provided
  try { provided = Buffer.from(proof, 'base64url') } catch { return false }
  const expected = Buffer.from(pairingProof(pairKey, transcript, device), 'base64url')
  return provided.length === expected.length && timingSafeEqual(provided, expected)
}

/** Authenticate wrapper/status calls that are not themselves encrypted. */
export function authenticate(pairKey, purpose, ...parts) {
  const hmac = createHmac('sha256', pairKey)
  hmac.update(`dsh-lan-migration/v1/${purpose}`)
  for (const part of parts) {
    hmac.update('\0')
    hmac.update(String(part))
  }
  return hmac.digest('base64url')
}

export function verifyAuthentication(pairKey, purpose, parts, provided) {
  if (typeof provided !== 'string') return false
  let given
  try { given = Buffer.from(provided, 'base64url') } catch { return false }
  const expected = Buffer.from(authenticate(pairKey, purpose, ...parts), 'base64url')
  return given.length === expected.length && timingSafeEqual(given, expected)
}

/** AES-256-GCM; AAD binds each payload to its pair/request IDs and plan hash. */
export function sealJson(key, value, aad) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new ProtocolError('invalid_key', 'sealing key must be 32 bytes')
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 })
  cipher.setAAD(Buffer.from(String(aad)))
  const ciphertext = Buffer.concat([cipher.update(canonicalJson(value), 'utf8'), cipher.final()])
  return `v1.${nonce.toString('base64url')}.${ciphertext.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}`
}

export function openJson(key, sealed, aad, maxSealedChars = 4 * 1024 * 1024) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new ProtocolError('invalid_key', 'opening key must be 32 bytes')
  if (typeof sealed !== 'string' || sealed.length > maxSealedChars) throw new ProtocolError('invalid_sealed', 'invalid sealed payload')
  const parts = sealed.split('.')
  if (parts.length !== 4 || parts[0] !== 'v1') throw new ProtocolError('invalid_sealed', 'invalid sealed payload')
  try {
    const nonce = Buffer.from(parts[1], 'base64url')
    const ciphertext = Buffer.from(parts[2], 'base64url')
    const tag = Buffer.from(parts[3], 'base64url')
    if (nonce.length !== 12 || tag.length !== 16) throw new Error('bad lengths')
    const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 })
    decipher.setAAD(Buffer.from(String(aad)))
    decipher.setAuthTag(tag)
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
    return JSON.parse(plaintext)
  } catch {
    throw new ProtocolError('decrypt_failed', 'the encrypted payload could not be authenticated')
  }
}

/**
 * Binary AES-256-GCM envelope for bulk chunk data. Unlike sealJson it never
 * base64-encodes the payload, so wire size is plaintext + a fixed 28 bytes.
 * Layout: nonce (12) | tag (16) | ciphertext. AAD is identical for both sides.
 */
export function sealBytes(key, plaintext, aad) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new ProtocolError('invalid_key', 'sealing key must be 32 bytes')
  if (!Buffer.isBuffer(plaintext)) throw new ProtocolError('invalid_plaintext', 'binary payload must be a Buffer')
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 })
  cipher.setAAD(Buffer.from(String(aad)))
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext])
}

export function openBytes(key, sealed, aad) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new ProtocolError('invalid_key', 'opening key must be 32 bytes')
  if (!Buffer.isBuffer(sealed) || sealed.length < BINARY_SEAL_OVERHEAD) {
    throw new ProtocolError('invalid_sealed', 'invalid binary sealed payload')
  }
  const nonce = sealed.subarray(0, 12)
  const tag = sealed.subarray(12, BINARY_SEAL_OVERHEAD)
  const ciphertext = sealed.subarray(BINARY_SEAL_OVERHEAD)
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 })
    decipher.setAAD(Buffer.from(String(aad)))
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } catch {
    throw new ProtocolError('decrypt_failed', 'the encrypted payload could not be authenticated')
  }
}

export function decodeBase64url(value, expectedLength) {
  if (typeof value !== 'string' || value.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(value)) return null
  try {
    const bytes = Buffer.from(value, 'base64url')
    return expectedLength === undefined || bytes.length === expectedLength ? bytes : null
  } catch {
    return null
  }
}

export function ipv4ToInt(address) {
  if (typeof address !== 'string') return null
  const pieces = address.split('.')
  if (pieces.length !== 4) return null
  let result = 0
  for (const piece of pieces) {
    if (!/^\d{1,3}$/.test(piece)) return null
    const octet = Number(piece)
    if (octet < 0 || octet > 255) return null
    result = ((result << 8) | octet) >>> 0
  }
  return result
}

export function intToIpv4(value) {
  return [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255].join('.')
}

export function isPrivateIPv4(address, { allowLoopback = false, allowLinkLocal = true } = {}) {
  const ip = ipv4ToInt(address)
  if (ip === null) return false
  const first = ip >>> 24
  const second = (ip >>> 16) & 255
  if (allowLoopback && first === 127) return true
  if (first === 10) return true
  if (first === 172 && second >= 16 && second <= 31) return true
  if (first === 192 && second === 168) return true
  if (allowLinkLocal && first === 169 && second === 254) return true
  return false
}

export function sameSubnet(addressA, addressB, netmask) {
  const a = ipv4ToInt(addressA)
  const b = ipv4ToInt(addressB)
  const mask = ipv4ToInt(netmask)
  if (a === null || b === null || mask === null) return false
  return ((a & mask) >>> 0) === ((b & mask) >>> 0)
}

export function broadcastAddress(address, netmask) {
  const ip = ipv4ToInt(address)
  const mask = ipv4ToInt(netmask)
  if (ip === null || mask === null) return null
  return intToIpv4(((ip & mask) | (~mask >>> 0)) >>> 0)
}
