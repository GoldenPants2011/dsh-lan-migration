import test from 'node:test'
import assert from 'node:assert/strict'
import { LanMigrationRemote } from '../index.js'

test('Remote approveRequest forwards selection and target path mappings to the service', async () => {
  const calls = []
  const service = {
    async approveIncoming(...args) {
      calls.push(args)
      return { status: 'approved' }
    },
  }
  const remote = new LanMigrationRemote(service)
  const selection = {
    'ws-one': { included: true, optional: [] },
  }
  const pathMappings = { 'ws-one': 'D:\\MigrationTargets\\ws-one' }
  const result = await remote.approveRequest('request-one', selection, pathMappings)
  assert.deepEqual(result, { ok: true, value: { status: 'approved' } })
  assert.deepEqual(calls, [['request-one', selection, pathMappings]])
})

test('Remote forwards only the directory kind to the service opener', async () => {
  const calls = []
  const service = {
    async openDirectory(kind) {
      calls.push(kind)
      return { opened: kind }
    },
  }
  const remote = new LanMigrationRemote(service)
  const result = await remote.openDirectory('backups')
  assert.deepEqual(result, { ok: true, value: { opened: 'backups' } })
  assert.deepEqual(calls, ['backups'])
  assert.equal(typeof remote.openDirectory, 'function')
  const descriptor = LanMigrationRemote.prototype['@deepseek-ai/dsh-typert-protocol/remote-methods']
  assert.equal(descriptor.methods.some(entry => entry.method === 'openDirectory'), true, 'openDirectory is declared as a browser RPC method')
})
