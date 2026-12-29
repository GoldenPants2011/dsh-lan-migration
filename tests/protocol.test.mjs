import test from 'node:test'
import assert from 'node:assert/strict'
import {
  BINARY_SEAL_OVERHEAD,
  ProtocolError,
  authenticate,
  broadcastAddress,
  canonicalJson,
  computeSharedSecret,
  decodeBase64url,
  deriveDirectionKeys,
  derivePairKey,
  deviceFingerprint,
  formatPairingCode,
  generateEphemeralKeyPair,
  generatePairingCode,
  hashJson,
  isPrivateIPv4,
  normalizePairingCode,
  openBytes,
  openJson,
  pairTranscript,
  pairingProof,
  sealBytes,
  sealJson,
  verifyAuthentication,
  verifyPairingProof,
} from '../lib/protocol.js'

test('canonical JSON is stable and rejects non-JSON values', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: true, c: [2, { z: 1, y: 2 }] } }), '{"a":{"c":[2,{"y":2,"z":1}],"d":true},"b":1}')
  assert.equal(hashJson({ b: [1, 2], a: null }), hashJson({ a: null, b: [1, 2] }))
  assert.notEqual(hashJson({ a: 1 }), hashJson({ a: 2 }))
  assert.throws(() => canonicalJson({ n: Number.NaN }), ProtocolError)
  assert.throws(() => canonicalJson({ n: Infinity }), ProtocolError)
})

test('pairing codes are high-entropy Crockford base32 with six display groups', () => {
  const codes = new Set()
  for (let i = 0; i < 64; i++) {
    const raw = generatePairingCode()
    assert.equal(raw.length, 24)
    assert.match(raw, /^[0-9A-HJKMNP-TV-Z]{24}$/)
    const formatted = formatPairingCode(raw)
    assert.match(formatted, /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){5}$/)
    assert.equal(normalizePairingCode(formatted), raw)
    codes.add(raw)
  }
  assert.equal(codes.size, 64)
  assert.equal(normalizePairingCode('oooo-iiii-llll-uuuu-0000-1111'), null)
  assert.equal(normalizePairingCode('too-short'), null)
})

test('X25519 + pairing code derives identical direction keys on both sides', () => {
  const code = generatePairingCode()
  const sender = generateEphemeralKeyPair()
  const target = generateEphemeralKeyPair()
  const clientNonce = Buffer.alloc(16, 1)
  const serverNonce = Buffer.alloc(16, 2)
  const senderShared = computeSharedSecret(sender.privateKey, target.publicKeyRaw)
  const targetShared = computeSharedSecret(target.privateKey, sender.publicKeyRaw)
  assert.deepEqual(senderShared, targetShared)
  const transcript = pairTranscript(clientNonce, serverNonce, sender.publicKeyRaw, target.publicKeyRaw)
  const senderKey = derivePairKey(senderShared, transcript, code)
  const targetKey = derivePairKey(targetShared, transcript, code)
  assert.deepEqual(senderKey, targetKey)
  assert.notDeepEqual(senderKey, derivePairKey(senderShared, transcript, generatePairingCode()))
  const senderKeys = deriveDirectionKeys(senderKey)
  const targetKeys = deriveDirectionKeys(targetKey)
  assert.deepEqual(senderKeys, targetKeys)
  assert.notDeepEqual(senderKeys.c2s, senderKeys.s2c)
  assert.equal(deviceFingerprint(sender.publicKeyRaw).length, 39)
})

test('pairing proof is bound to the code-derived key and sanitized device', () => {
  const key = Buffer.alloc(32, 7)
  const transcript = Buffer.alloc(32, 9)
  const device = { instanceId: 'abc', name: 'PC', platform: 'win32', fingerprint: 'AAAA-BBBB' }
  const proof = pairingProof(key, transcript, device)
  assert.equal(verifyPairingProof(key, transcript, device, proof), true)
  assert.equal(verifyPairingProof(Buffer.alloc(32, 8), transcript, device, proof), false)
  assert.equal(verifyPairingProof(key, transcript, { ...device, name: 'Other' }, proof), false)
  assert.equal(verifyPairingProof(key, transcript, device, 'not-a-proof'), false)
})

test('AES-256-GCM binds AAD and rejects tampering or wrong keys', () => {
  const key = Buffer.alloc(32, 3)
  const other = Buffer.alloc(32, 4)
  const payload = { planHash: 'deadbeef', plan: { workspaces: [{ title: '示例' }] } }
  const aad = 'dsh-lan-migration/v1/request|pair|req|hash'
  const sealed = sealJson(key, payload, aad)
  assert.match(sealed, /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
  assert.deepEqual(openJson(key, sealed, aad), payload)
  assert.throws(() => openJson(other, sealed, aad), error => error.code === 'decrypt_failed')
  assert.throws(() => openJson(key, sealed, `${aad}x`), error => error.code === 'decrypt_failed')
  const parts = sealed.split('.')
  const flip = (parts[2][0] === 'A' ? 'B' : 'A') + parts[2].slice(1)
  assert.throws(() => openJson(key, [parts[0], parts[1], flip, parts[3]].join('.'), aad), error => error.code === 'decrypt_failed')
  assert.throws(() => openJson(key, 'v2.abc', aad), error => error.code === 'invalid_sealed')
  // The transfer manifest can legitimately exceed the old 4 MiB envelope cap.
  const largeKey = Buffer.alloc(32, 9)
  const largePayload = { padding: 'x'.repeat(4 * 1024 * 1024) }
  const largeSealed = sealJson(largeKey, largePayload, aad)
  assert.ok(largeSealed.length > 4 * 1024 * 1024)
  assert.throws(() => openJson(largeKey, largeSealed, aad), error => error.code === 'invalid_sealed')
  assert.deepEqual(openJson(largeKey, largeSealed, aad, 8 * 1024 * 1024), largePayload)
})

test('binary AES-256-GCM chunks keep the wire size fixed and reject tampering', () => {
  const key = Buffer.alloc(32, 7)
  const other = Buffer.alloc(32, 8)
  const plain = Buffer.from(Array.from({ length: 4096 }, (_, i) => i % 251))
  const aad = 'dsh-lan-migration/v1/transfer-chunk|pair|job|blob|0|' + 'a'.repeat(64)
  const sealed = sealBytes(key, plain, aad)
  assert.equal(sealed.length, plain.length + BINARY_SEAL_OVERHEAD)
  assert.ok(sealed.length < 4200, 'binary envelope does not double-encode the payload')
  assert.deepEqual(openBytes(key, sealed, aad), plain)
  assert.throws(() => openBytes(other, sealed, aad), error => error.code === 'decrypt_failed')
  assert.throws(() => openBytes(key, sealed, `${aad}x`), error => error.code === 'decrypt_failed')
  const tampered = Buffer.from(sealed)
  tampered[tampered.length - 1] ^= 1
  assert.throws(() => openBytes(key, tampered, aad), error => error.code === 'decrypt_failed')
  assert.throws(() => openBytes(key, sealed.subarray(0, 10), aad), error => error.code === 'invalid_sealed')
  assert.throws(() => sealBytes(key, 'not-buffer', aad), error => error.code === 'invalid_plaintext')
})

test('wrapper authentication is direction/purpose separated and constant-time checked', () => {
  const key = Buffer.alloc(32, 5)
  const mac = authenticate(key, 'pair-status', ['pairing-id'])
  assert.equal(verifyAuthentication(key, 'pair-status', ['pairing-id'], mac), true)
  assert.equal(verifyAuthentication(key, 'request-status', ['pairing-id'], mac), false)
  assert.equal(verifyAuthentication(key, 'pair-status', ['other'], mac), false)
  assert.equal(verifyAuthentication(key, 'pair-status', ['pairing-id'], 'short'), false)
  assert.equal(verifyAuthentication(Buffer.alloc(32, 6), 'pair-status', ['pairing-id'], mac), false)
})

test('IPv4 helpers accept only private/loopback literals and compute subnets', () => {
  for (const address of ['10.0.0.1', '172.16.0.1', '172.31.255.254', '192.168.1.20', '169.254.1.2']) {
    assert.equal(isPrivateIPv4(address), true, address)
  }
  for (const address of ['8.8.8.8', '172.15.0.1', '172.32.0.1', '192.169.1.1', 'localhost', '192.168.1.999', '::1', '']) {
    assert.equal(isPrivateIPv4(address), false, address)
  }
  assert.equal(isPrivateIPv4('127.0.0.1'), false)
  assert.equal(isPrivateIPv4('127.0.0.1', { allowLoopback: true }), true)
  assert.equal(broadcastAddress('192.168.1.20', '255.255.255.0'), '192.168.1.255')
  assert.equal(broadcastAddress('10.1.2.3', '255.255.0.0'), '10.1.255.255')
  assert.equal(decodeBase64url('%%%invalid', 32), null)
})
