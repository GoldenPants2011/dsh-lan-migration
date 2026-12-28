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
