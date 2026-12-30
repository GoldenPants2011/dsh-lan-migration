import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MigrationService } from '../lib/service.js'
import {
  hardwareSerialHash,
  loadOrCreateDeviceIdentity,
  signDeviceProof,
  verifyDeviceProof,
} from '../lib/identity.js'

const SERIAL_A = '4C4C4544-0031-3010-8051-B4C04F4A3232'
const SERIAL_B = '4C4C4544-0099-3010-8051-B4C04F4A3232'

function emptyRegistry() {
  return { list: () => [], environments: { get: () => undefined } }
}

test('persistent device identity survives restarts and hashes the optional hardware UUID', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-identity-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dataDir = join(root, 'data')
  const first = loadOrCreateDeviceIdentity(dataDir, {
    platform: 'win32',
    now: () => 1_700_000_000_000,
    hardwareSerial: () => SERIAL_A,
  })
  assert.match(first.fingerprint, /^[0-9a-f]{4}(-[0-9a-f]{4}){7}$/)
  assert.match(first.instanceId, /^device-[0-9a-f]{20}$/)
  assert.match(first.hardwareId, /^[a-f0-9]{64}$/)
  assert.equal(first.signPublicKeyRaw.length, 43)
  assert.equal(verifyDeviceProof(
    first.signPublicKeyRaw,
    { path: '/v1/sync/ping', context: 'channel', timestamp: '123' },
    signDeviceProof(first.signPrivateKey, { path: '/v1/sync/ping', context: 'channel', timestamp: '123' }),
  ), true)

  const again = loadOrCreateDeviceIdentity(dataDir, {
    platform: 'win32',
    hardwareSerial: () => SERIAL_A,
  })
  assert.equal(again.fingerprint, first.fingerprint)
  assert.equal(again.instanceId, first.instanceId)
  assert.equal(again.signPublicKeyRaw, first.signPublicKeyRaw)
  assert.equal(again.hardwareChanged, false)

  const changed = loadOrCreateDeviceIdentity(dataDir, {
    platform: 'win32',
    hardwareSerial: () => SERIAL_B,
  })
  assert.equal(changed.fingerprint, first.fingerprint, 'the key identity itself is unchanged')
  assert.equal(changed.hardwareChanged, true)
  assert.notEqual(changed.hardwareId, first.hardwareId)

  // An unavailable provider falls back to the recorded binding instead of
  // breaking an established relationship on a transient failure.
  const unavailable = loadOrCreateDeviceIdentity(dataDir, { platform: 'win32', hardwareSerial: () => null })
  assert.equal(unavailable.hardwareChanged, false)
  assert.equal(unavailable.hardwareId, first.hardwareId)

  const rawFile = await readFile(join(dataDir, 'device-identity.json'), 'utf8')
  assert.equal(rawFile.includes('4C4C4544'), false, 'the raw hardware UUID is never persisted')
  assert.equal(hardwareSerialHash(SERIAL_A), hardwareSerialHash('4c4c4544003130108051b4c04f4a3232'))
  assert.equal(hardwareSerialHash('00000000-0000-0000-0000-000000000000'), null)
  assert.equal(hardwareSerialHash('not-a-serial'), null)
})

test('service identity is stable across restarts and the pairing handshake pins both fingerprints', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-pair-identity-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const make = (name, serial = SERIAL_A) => new MigrationService({
    registry: emptyRegistry(),
    hostname: () => name,
    platform: () => 'win32',
    discoveryPort: 0,
    dataDir: join(root, 'data'),
    hardwareSerial: () => serial,
  })
  const alpha = make('Alpha')
  const beta = new MigrationService({
    registry: emptyRegistry(),
    hostname: () => 'Beta',
    platform: () => 'win32',
    discoveryPort: 0,
    dataDir: join(root, 'beta-data'),
    hardwareSerial: () => SERIAL_B,
  })
  t.after(async () => {
    await alpha.close().catch(() => {})
    await beta.close().catch(() => {})
  })
  assert.equal(alpha.device.signPublicKey.length, 43)
  assert.match(alpha.device.hardwareId, /^[a-f0-9]{64}$/)
  const started = await beta.startListening({ host: '127.0.0.1', port: 0, discoveryPort: 0 })
  await alpha.pairWithTarget({ address: '127.0.0.1', port: started.listener.port, code: started.listener.pairingCode })
  const outgoing = alpha.getUiState().outgoingPairings[0]
  assert.equal(outgoing.peer.device.fingerprint, beta.device.fingerprint)
  assert.equal(outgoing.peer.device.signPublicKey, beta.device.signPublicKey)
  assert.equal(outgoing.peer.device.hardwareId, beta.device.hardwareId)
  const incoming = beta.getUiState().incomingPairings[0]
  assert.equal(incoming.peer.device.fingerprint, alpha.device.fingerprint)
  assert.equal(incoming.peer.device.signPublicKey, alpha.device.signPublicKey)
  assert.equal(incoming.peer.device.hardwareId, alpha.device.hardwareId)

  const alphaFingerprint = alpha.device.fingerprint
  const alphaInstanceId = alpha.device.instanceId
  await alpha.close()
  const alphaAgain = make('Alpha')
  t.after(async () => { await alphaAgain.close().catch(() => {}) })
  assert.equal(alphaAgain.device.fingerprint, alphaFingerprint)
  assert.equal(alphaAgain.device.instanceId, alphaInstanceId)
  assert.equal(alphaAgain.device.hardwareChanged, undefined)
})

test('hardware change is surfaced and sync request signatures bind identity, hardware, path and time', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-lanm-proof-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const make = serial => new MigrationService({
    registry: emptyRegistry(),
    discoveryPort: 0,
    dataDir: join(root, 'data'),
    hardwareSerial: () => serial,
  })
  const service = make(SERIAL_A)
  t.after(async () => { await service.close().catch(() => {}) })
  const channelId = 'a'.repeat(32)
  const expected = service.device
  const headers = service._deviceProofHeaders('/v1/sync/ping', { 'x-dsh-sync-channel': channelId })
  const request = (overrides = {}, url = '/v1/sync/ping') => ({ url, headers: { ...headers, ...overrides } })
  assert.equal(service._verifyDeviceRequest(request(), expected, { context: channelId }), true)
  assert.equal(service._verifyDeviceRequest(request(), 'Legacy-Mac · DSH', { context: channelId }), false)

  assert.throws(
    () => service._verifyDeviceRequest(request({ 'x-dsh-device-hardware': 'f'.repeat(64) }), expected, { context: channelId }),
    error => error.code === 'device_hardware_mismatch',
  )
  assert.throws(
    () => service._verifyDeviceRequest(request({ 'x-dsh-device-fingerprint': '0000-0000-0000-0000-0000-0000-0000-0000' }), expected, { context: channelId }),
    error => error.code === 'device_identity_mismatch',
  )
  assert.throws(
    () => service._verifyDeviceRequest(request({ 'x-dsh-device-proof': 'A'.repeat(86) }), expected, { context: channelId }),
    error => error.code === 'device_proof_invalid',
  )
  assert.throws(
    () => service._verifyDeviceRequest(request({}, '/v1/sync/status'), expected, { context: channelId }),
    error => error.code === 'device_proof_invalid',
  )
  assert.throws(
    () => service._verifyDeviceRequest(request({ 'x-dsh-device-timestamp': String(service.now() - 10 * 60_000) }), expected, { context: channelId }),
    error => error.code === 'device_proof_expired',
  )

  await service.close()
  const changed = make(SERIAL_B)
  t.after(async () => { await changed.close().catch(() => {}) })
  assert.equal(changed.device.hardwareChanged, true)
  assert.notEqual(changed.device.hardwareId, expected.hardwareId)
  assert.equal(changed.device.fingerprint, expected.fingerprint)
  const changedHeaders = changed._deviceProofHeaders('/v1/sync/ping', { 'x-dsh-sync-channel': channelId })
  assert.throws(
    () => changed._verifyDeviceRequest({ url: '/v1/sync/ping', headers: changedHeaders }, expected, { context: channelId }),
    error => error.code === 'device_hardware_mismatch',
    'a peer pinned to the old hardware rejects the changed device even with a valid identity key',
  )
})
