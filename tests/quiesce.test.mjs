import test from 'node:test'
import assert from 'node:assert/strict'
import { QuiesceController } from '../lib/quiesce.js'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

test('quiesce installs guard, waits for idle, flushes sessions, and releases cleanly', async () => {
  const idle = deferred()
  const events = []
  let guardFn = null
  let disposed = 0
  const tools = {
    guard(fn) { guardFn = fn; events.push('guard'); return () => { disposed++; events.push('guard-disposed') } },
  }
  const agents = {
    list: () => [{ id: 'running-agent', status: 'running', whenIdle: () => idle.promise }],
  }
  const sessions = {
    list: () => ['s1', 's2'],
    flush: async session => { events.push(`flush:${session}`) },
  }
  const persistence = {
    flush: async () => { events.push('persistence-flush') },
    drainFlushed: async () => { events.push('drain') },
  }
  const controller = new QuiesceController({ tools, agents, sessions, sessionPersistence: persistence })
  const acquiring = controller.acquire({ reason: 'snapshot', timeoutMs: 1000 })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(typeof guardFn, 'function')
  assert.equal(guardFn({ name: 'pwsh' }).info.code, 'QUIESCE_ACTIVE')
  assert.equal(guardFn({ name: 'read' }).info.code, 'QUIESCE_ACTIVE')
  assert.equal(guardFn({ name: 'lan_migration' }), undefined)
  assert.equal(controller.getState().active, true)
  assert.equal(controller.getState().stage, 'freezing')
  assert.deepEqual(controller.getState().waitingAgentIds, ['running-agent'])
  await assert.rejects(controller.acquire({ timeoutMs: 10 }), error => error.code === 'quiesce_busy')
  idle.resolve()
  const handle = await acquiring
  assert.equal(handle.getState().stage, 'frozen')
  assert.deepEqual(events, ['guard', 'flush:s1', 'flush:s2', 'persistence-flush', 'drain'])
  await handle.release()
  assert.equal(disposed, 1)
  assert.equal(controller.getState().active, false)
  assert.equal(controller.getState().stage, 'idle')
  await handle.release()
  assert.equal(disposed, 1, 'release is idempotent')
})

test('quiesce timeout fails closed, releases guard, and never cancels an agent', async () => {
  let guardFn = null
  let disposed = 0
  let cancelled = false
  const controller = new QuiesceController({
    tools: { guard(fn) { guardFn = fn; return () => { disposed++ } } },
    agents: {
      list: () => [{
        id: 'busy', status: 'running', whenIdle: () => new Promise(() => {}), cancel() { cancelled = true },
      }],
    },
    now: () => 123456789,
  })
  await assert.rejects(controller.acquire({ timeoutMs: 25 }), error => error.code === 'quiesce_timeout')
  assert.equal(cancelled, false)
  assert.equal(disposed, 1)
  assert.equal(guardFn({ name: 'write' }).info.code, 'QUIESCE_ACTIVE', 'the captured guard callback still denies even after disposal')
  assert.equal(controller.getState().active, false)
  assert.equal(controller.getState().lastError, 'quiesce_timeout')
})

test('native idle agents are skipped, idle status short-circuits, and abort releases the guard', async () => {
  let guardDisposed = 0
  let whenIdleCalls = 0
  const controller = new QuiesceController({
    tools: { guard() { return () => { guardDisposed++ } } },
    agents: {
      list: () => [
        { id: 'already-idle', status: 'idle' },
        { id: 'native-idle', status: 'idle', whenIdle: () => { whenIdleCalls++; return Promise.resolve() } },
      ],
    },
    sessions: { list: () => [], flush: async () => {} },
  })
  const handle = await controller.acquire({ timeoutMs: 100 })
  assert.equal(whenIdleCalls, 0)
  await handle.release()
  assert.equal(guardDisposed, 1)

  const aborter = new AbortController()
  const second = new QuiesceController({
    tools: { guard() { return () => { guardDisposed++ } } },
    agents: { list: () => [{ id: 'still-running', status: 'running', whenIdle: () => new Promise(() => {}) }] },
  })
  aborter.abort()
  await assert.rejects(second.acquire({ timeoutMs: 1000, signal: aborter.signal }), error => error.code === 'quiesce_cancelled')
  assert.equal(second.getState().active, false)
  assert.equal(guardDisposed, 2)
})

test('flush failure releases the guard and surfaces the failure', async () => {
  let disposed = 0
  const controller = new QuiesceController({
    tools: { guard() { return () => { disposed++ } } },
    agents: { list: () => [] },
    sessions: { list: () => ['s'], flush: async () => { throw new Error('disk full') } },
  })
  await assert.rejects(controller.acquire({ timeoutMs: 100 }), /disk full/)
  assert.equal(disposed, 1)
  assert.equal(controller.getState().active, false)
})
