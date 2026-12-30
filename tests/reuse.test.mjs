import test from 'node:test'
import assert from 'node:assert/strict'
import {
  alignReusedSurfaceReplacements,
  alignReusedSessionPrefix,
  isTargetLocalEndSeedMarker,
  isTargetLocalSessionEvent,
  mapSessionSeqWithMarkers,
  refreshLiveAgentTurnCounter,
  remapSessionSeqBetween,
  remapSessionSeqOffset,
  sessionEventsReuseDigest,
} from '../lib/sessions.js'

test('tool result surface replacements adopt reused target path spelling without changing content', () => {
  const original = {
    type: 'tool/result',
    seq: 7,
    time: 100,
    data: {
      turn: 2,
      step: 3,
      message: {
        role: 'tool',
        source: { kind: 'tool', callId: 'call-1' },
        toolCallId: 'call-1',
        content: [{ type: 'text', text: 'old tool output' }],
        isError: false,
        id: 'tool-result-1',
      },
      meta: { path: 'd:\\default-workspace\\src\\a.js', offset: 1, lines: [{ number: 1, text: 'const a = 1' }] },
    },
    surfaceOp: 'append',
  }
  const replacement = {
    type: 'tool/result',
    seq: 10,
    time: 200,
    data: {
      ...structuredClone(original.data),
      message: {
        ...structuredClone(original.data.message),
        content: [{ type: 'text', text: 'new tool output' }],
      },
      meta: { ...structuredClone(original.data.meta), path: 'D:\\default-workspace\\src\\a.js' },
    },
    surfaceOp: { op: 'replace', startSeq: 7, endSeq: 7 },
    sourceEventSeqs: [7],
  }
  const [aligned] = alignReusedSurfaceReplacements([replacement], [original])
  assert.equal(aligned.data.meta.path, 'd:\\default-workspace\\src\\a.js')
  assert.deepEqual(aligned.data.message.content, [{ type: 'text', text: 'new tool output' }])
  assert.equal(aligned.data.message.id, 'tool-result-1')
  assert.equal(aligned.surfaceOp.startSeq, 7)
  assert.equal(replacement.data.meta.path, 'D:\\default-workspace\\src\\a.js', 'the incoming replacement is not mutated')

  const changedOffset = structuredClone(replacement)
  changedOffset.data.meta.offset = 2
  assert.deepEqual(
    alignReusedSurfaceReplacements([changedOffset], [original])[0],
    changedOffset,
    'a real non-content difference is still left for DSH to reject',
  )
})

test('reuse prefix digest tolerates Windows path case and separators only under path fields', () => {
  const older = [{
    type: 'tool/result',
    seq: 3241,
    time: 1798091243497,
    data: {
      meta: { path: 'D:\\default-workspace\\star-positioning\\README.md' },
      message: { content: [{ type: 'text', text: 'D:\\keep-case-in-text' }] },
    },
  }]
  const rebuilt = structuredClone(older)
  rebuilt[0].data.meta.path = 'd:/default-workspace/star-positioning/README.md/'
  assert.equal(
    sessionEventsReuseDigest(older),
    sessionEventsReuseDigest(rebuilt),
    'same physical Windows path with different drive case, slashes and trailing slash is the same history',
  )

  const cwdOlder = [{ type: 'x', seq: 0, data: { cwd: 'C:\\Users\\Same\\Dir' } }]
  const cwdNewer = [{ type: 'x', seq: 0, data: { cwd: 'c:\\users\\same\\dir' } }]
  assert.equal(sessionEventsReuseDigest(cwdOlder), sessionEventsReuseDigest(cwdNewer))

  const differentFile = structuredClone(rebuilt)
  differentFile[0].data.meta.path = 'd:\\default-workspace\\star-positioning\\OTHER.md'
  assert.notEqual(sessionEventsReuseDigest(older), sessionEventsReuseDigest(differentFile))

  const differentText = structuredClone(older)
  differentText[0].data.message.content[0].text = 'd:\\keep-case-in-text'
  assert.notEqual(
    sessionEventsReuseDigest(older),
    sessionEventsReuseDigest(differentText),
    'free text is not normalized; a real content change is still rejected',
  )

  const posixOlder = [{ type: 'x', seq: 0, data: { path: '/home/User/file' } }]
  const posixNewer = [{ type: 'x', seq: 0, data: { path: '/home/user/file' } }]
  assert.notEqual(sessionEventsReuseDigest(posixOlder), sessionEventsReuseDigest(posixNewer), 'POSIX path case is significant')

  const appended = structuredClone(older)
  appended.push({ type: 'x', seq: 3242, data: {} })
  assert.notEqual(sessionEventsReuseDigest(older), sessionEventsReuseDigest(appended))
})

test('target-local end-seed markers shift envelopes and audited same-log sequence references', () => {
  const events = [
    { type: 'user/message', seq: 3, time: 1, data: { text: 'a' }, surfaceOp: 'append', sourceEventSeqs: [1] },
    { type: 'tool/result', seq: 4, time: 2, data: { text: 'b' }, surfaceOp: { op: 'replace', startSeq: 2, endSeq: 3 }, sourceEventSeqs: [2, 3] },
    { type: 'session/title', seq: 5, time: 3, data: { title: 't', messageSeqs: [0, 3, 4] } },
    { type: 'developer/message', seq: 6, time: 4, data: { message: {}, step: 1, turn: 1, headerSeq: 3 } },
    { type: 'compaction/summary', seq: 7, time: 5, data: { shadowedRange: { start: 2, end: 4 }, shadowedSeqs: [2, 3, 4], omittedSeqs: [3] } },
    { type: 'image/offload', seq: 8, time: 6, data: { targets: [{ seq: 3 }, { seq: 4 }] } },
    { type: 'session-log-deepseek/delivery-accepted', seq: 9, time: 7, data: { sessionId: 's', throughSeq: 3 } },
    { type: 'plugin:translator/result', seq: 10, time: 8, data: { requestSeq: 4 } },
    { type: 'plugin:timeline/request', seq: 11, time: 9, data: { contextSeq: 5 } },
    { type: 'plugin:timeline/report', seq: 12, time: 10, data: { report: { contextSeq: 5 } } },
  ]
  const mapped = remapSessionSeqOffset(events, [3])
  assert.equal(mapped[0].seq, 4)
  assert.deepEqual(mapped[0].sourceEventSeqs, [1], 'references before the marker keep their coordinate')
  assert.deepEqual(mapped[1].sourceEventSeqs, [2, 4])
  assert.equal(mapped[1].seq, 5)
  assert.deepEqual(mapped[1].surfaceOp, { op: 'replace', startSeq: 2, endSeq: 4 })
  assert.deepEqual(mapped[2].data.messageSeqs, [0, 4, 5])
  assert.equal(mapped[3].data.headerSeq, 4)
  assert.deepEqual(mapped[4].data.shadowedRange, { start: 2, end: 5 })
  assert.deepEqual(mapped[4].data.shadowedSeqs, [2, 4, 5])
  assert.deepEqual(mapped[4].data.omittedSeqs, [4])
  assert.deepEqual(mapped[5].data.targets, [{ seq: 4 }, { seq: 5 }])
  assert.equal(mapped[6].seq, 10)
  assert.equal(mapped[6].data.throughSeq, 3, 'delivery throughSeq keeps its recorded coordinate')
  assert.equal(mapped[7].data.requestSeq, 5)
  assert.equal(mapped[8].data.contextSeq, 6)
  assert.equal(mapped[9].data.report.contextSeq, 6)
  assert.equal(events[0].seq, 3, 'input events are not mutated')

  const map = mapSessionSeqWithMarkers([3, 6])
  assert.equal(map(2), 2)
  assert.equal(map(3), 4)
  assert.equal(map(5), 6)
  assert.equal(map(6), 8)
  assert.equal(map(7), 9)
  assert.equal(isTargetLocalEndSeedMarker({ type: 'session/end-seed', data: {} }), true)
  assert.equal(isTargetLocalEndSeedMarker({ type: 'session/end-seed', data: { inherited: true } }), false)
  assert.equal(isTargetLocalEndSeedMarker({ type: 'user/message', data: {} }), false)
})

test('reuse alignment finds target-local markers and shifted seq prefixes, and rejects real content differences', () => {
  const source = [
    { type: 'user/message', seq: 0, time: 1, data: { text: 'zero' }, surfaceOp: 'append' },
    { type: 'assistant/message', seq: 1, time: 2, data: { text: 'one' } },
    { type: 'tool/result', seq: 2, time: 3, data: { text: 'two' }, sourceEventSeqs: [0] },
    { type: 'user/message', seq: 3, time: 4, data: { text: 'three' }, surfaceOp: 'append', sourceEventSeqs: [2] },
    { type: 'assistant/message', seq: 4, time: 5, data: { text: 'four' } },
  ]
  const localShifted = [
    { ...source[0], seq: 0 },
    { type: 'session/end-seed', seq: 1, time: 10, data: {} },
    { ...source[1], seq: 2 },
    { ...source[2], seq: 3, sourceEventSeqs: [0] },
  ]
  const aligned = alignReusedSessionPrefix(localShifted, source)
  assert.deepEqual(aligned, { prefixLength: 3, markerPositions: [1], sourceMarkerPositions: [] })
  const suffix = remapSessionSeqOffset(source.slice(aligned.prefixLength), aligned.markerPositions)
  assert.equal(suffix[0].seq, 4)
  assert.equal(suffix[1].seq, 5)
  assert.deepEqual(suffix[0].sourceEventSeqs, [3], 'marker at position 1 shifts a reference to source seq 2 to target 3')

  const trailingMarker = [...source.slice(0, 3), { type: 'session/end-seed', seq: 3, time: 10, data: {} }]
  assert.deepEqual(alignReusedSessionPrefix(trailingMarker, source), { prefixLength: 3, markerPositions: [3], sourceMarkerPositions: [] })

  const changed = structuredClone(localShifted)
  changed[3].data.text = 'modified on target'
  assert.equal(alignReusedSessionPrefix(changed, source), null)
  const extraEvent = [...source.slice(0, 2), { type: 'tool/call', seq: 2, time: 10, data: { id: 'x' } }]
  assert.equal(alignReusedSessionPrefix(extraEvent, source), null)
})

test('remapSessionSeqBetween maps markers on both sides through canonical content coordinates', () => {
  // Source-local markers at canonical [1, 3] occupy source event positions
  // 1 and 4; the target-local marker at canonical 2 occupies target position 2.
  const events = [{
    type: 'session/title', seq: 5, time: 1,
    data: { title: 't', messageSeqs: [5, 2] },
    sourceEventSeqs: [3],
    surfaceOp: { op: 'replace', startSeq: 2, endSeq: 5 },
  }]
  const out = remapSessionSeqBetween(events, [1, 3], [2])
  assert.equal(out[0].seq, 4)
  assert.deepEqual(out[0].data.messageSeqs, [4, 1])
  assert.deepEqual(out[0].sourceEventSeqs, [3])
  assert.deepEqual(out[0].surfaceOp, { op: 'replace', startSeq: 1, endSeq: 4 })
  const roundTrip = remapSessionSeqBetween(out, [2], [1, 3])
  assert.equal(roundTrip[0].seq, 5)
  assert.deepEqual(roundTrip[0].data.messageSeqs, [5, 2])
  assert.deepEqual(roundTrip[0].sourceEventSeqs, [3])
  assert.deepEqual(roundTrip[0].surfaceOp, { op: 'replace', startSeq: 2, endSeq: 5 })

  const delivery = {
    type: 'session-log-deepseek/delivery-accepted', seq: 5, time: 1,
    data: { sessionId: 'source', sessionFormatVersion: 4, throughSeq: 4 },
  }
  const mappedDelivery = remapSessionSeqBetween([delivery], [1, 3], [2])[0]
  assert.equal(mappedDelivery.seq, 4)
  assert.equal(mappedDelivery.data.throughSeq, 3, 'the delivery watermark follows the marker layout and stays before its event')
})

test('target-local session metadata includes DSH title and delivery records but not conversation content', () => {
  assert.equal(isTargetLocalSessionEvent({ type: 'session/end-seed', data: {} }), true)
  assert.equal(isTargetLocalEndSeedMarker({ type: 'session/end-seed', data: {} }), true)
  for (const type of ['session/title', 'session/title-llm-request', 'session-log-deepseek/delivery-accepted']) {
    assert.equal(isTargetLocalSessionEvent({ type, data: { title: 'local' } }), true, type)
  }
  assert.equal(isTargetLocalSessionEvent({ type: 'user/message', data: {} }), false)
  assert.equal(isTargetLocalSessionEvent({ type: 'session/end-seed', data: { reason: 'not-empty' } }), false)
})

test('reuse alignment ignores DSH-regenerated target timestamps but still rejects changed content', () => {
  const source = [
    { type: 'session/title', seq: 0, time: 1002, data: { title: 'Shared title' } },
    { type: 'user/message', seq: 1, time: 1003, data: { role: 'user', source: { kind: 'user' }, id: 'message-1', content: [{ type: 'text', text: 'hello' }] } },
  ]
  const target = structuredClone(source)
  target.forEach((event, index) => { event.time = 9000 + index })
  target.push({ type: 'session/title-llm-request', seq: 2, time: 9002, data: { titleProvider: 'test', messageSeqs: [1] } })
  target.push({ type: 'session-log-deepseek/delivery-accepted', seq: 3, time: 9003, data: { sessionId: 'target', throughSeq: 0 } })
  target.push({ type: 'session/title', seq: 4, time: 9004, data: { title: 'Local title', messageSeqs: [1], source: { kind: 'model' } } })
  assert.deepEqual(alignReusedSessionPrefix(target, source), { prefixLength: 2, markerPositions: [2, 2, 2], sourceMarkerPositions: [] })
  const changed = structuredClone(target)
  changed[1].data.content[0].text = 'changed on target'
  assert.equal(alignReusedSessionPrefix(changed, source), null)

  // Real 0.16.2 site shape: the source itself carries an end-seed marker
  // (the peer's own lifecycle record); the target copy has the same marker
  // plus an additional target-local end-seed inserted right after it, and
  // DSH title/delivery metadata after the imported tail. The extra marker
  // sits at source coordinate 2 (after the source's own end-seed), not 1.
  const seededSource = [
    { type: 'user/message', seq: 0, time: 2000, data: { role: 'user', source: { kind: 'user' }, id: 'seed-1', content: [{ type: 'text', text: 'seed' }] } },
    { type: 'session/end-seed', seq: 1, time: 2001, data: {} },
    { type: 'user/message', seq: 2, time: 2002, data: { role: 'user', source: { kind: 'user' }, id: 'seed-2', content: [{ type: 'text', text: 'seed tail' }] } },
  ]
  const seededTarget = [
    structuredClone(seededSource[0]),
    { ...structuredClone(seededSource[1]), time: 3001 },
    { type: 'session/end-seed', seq: 2, time: 3002, data: {} },
    { ...structuredClone(seededSource[2]), seq: 3, time: 3003 },
    { type: 'session/title-llm-request', seq: 4, time: 3004, data: { titleProvider: 'test', messageSeqs: [2] } },
    { type: 'session-log-deepseek/delivery-accepted', seq: 5, time: 3005, data: { sessionId: 'target', throughSeq: 3 } },
    { type: 'session/title', seq: 6, time: 3006, data: { title: 'Local', messageSeqs: [2], source: { kind: 'model' } } },
  ]
  assert.deepEqual(
    alignReusedSessionPrefix(seededTarget, seededSource),
    { prefixLength: 3, markerPositions: [2, 3, 3, 3], sourceMarkerPositions: [] },
  )
})

test('reuse alignment tolerates source-local markers from a previous target role and reports them in canonical coordinates', () => {
  const message = (seq, id) => ({
    type: 'user/message', seq, time: 1000 + seq,
    data: { role: 'user', source: { kind: 'user' }, id, content: [{ type: 'text', text: id }] },
  })
  const endSeed = seq => ({ type: 'session/end-seed', seq, time: 1000 + seq, data: {} })
  const titleRequest = seq => ({
    type: 'session/title-llm-request', seq, time: 1000 + seq,
    data: { titleProvider: 'test', messageSeqs: [0] },
  })
  // The existing target is the old source. The new source (previously the
  // target) has one extra local end-seed inserted after the shared end-seed;
  // after the target's last matching event the source still carries title
  // metadata and the new turn content. Only the extra end-seed is a
  // source-local marker; everything after target exhaustion is transferred.
  const target = [message(0, 'u0'), endSeed(1), message(2, 'u1'), endSeed(3)]
  const source = [
    message(0, 'u0'), endSeed(1), endSeed(2), message(3, 'u1'), endSeed(4),
    titleRequest(5), titleRequest(6), message(7, 'u2'),
  ]
  const aligned = alignReusedSessionPrefix(target, source)
  assert.deepEqual(aligned, { prefixLength: 5, markerPositions: [], sourceMarkerPositions: [2] })
  const suffix = remapSessionSeqBetween(source.slice(aligned.prefixLength), aligned.sourceMarkerPositions, aligned.markerPositions)
  assert.deepEqual(suffix.map(event => event.seq), [4, 5, 6], 'source marker at 2 shifts the suffix back to the target positions after target length 4')
  assert.deepEqual(suffix.map(event => event.type), ['session/title-llm-request', 'session/title-llm-request', 'user/message'])

  // When both sides carry local markers at the same canonical boundary, both
  // lists are reported in canonical coordinates and remapping still works.
  const targetWithMarker = [message(0, 'u0'), endSeed(1), titleRequest(2), message(3, 'u1'), endSeed(4)]
  const sourceWithMarker = [message(0, 'u0'), endSeed(1), endSeed(2), message(3, 'u1'), endSeed(4), message(5, 'u2')]
  const mixed = alignReusedSessionPrefix(targetWithMarker, sourceWithMarker)
  assert.deepEqual(mixed, { prefixLength: 5, markerPositions: [2], sourceMarkerPositions: [2] })
  const mixedSuffix = remapSessionSeqBetween(sourceWithMarker.slice(mixed.prefixLength), mixed.sourceMarkerPositions, mixed.markerPositions)
  assert.deepEqual(mixedSuffix.map(event => event.seq), [5])
})

test('live Agent turn counter is lifted to the session projection after synced turns, only while idle', () => {
  const session = {}
  const agent = { id: 'session-a', session, phase: { kind: 'idle', lastTurn: 1 } }
  const boundary = { openTurnStartSeq: null, lastTurn: 2 }
  const agents = {
    get: id => (id === 'session-a' ? agent : undefined),
    turnBoundaryOf: value => {
      assert.equal(value, session)
      return boundary
    },
  }

  // A peer turn was appended while this Agent was idle at turn 1. The live
  // Session projection now reports turn 2; the captured counter must follow
  // so the next locally started turn is 3, not a duplicate 2.
  assert.equal(refreshLiveAgentTurnCounter(agents, 'session-a'), true)
  assert.equal(agent.phase.lastTurn, 2)
  assert.equal(agent.phase.lastTurn + 1, 3)
  assert.equal(refreshLiveAgentTurnCounter(agents, 'session-a'), false, 'already current is a no-op')
  assert.equal(refreshLiveAgentTurnCounter(agents, 'session-missing'), false)

  agent.phase = { kind: 'maintenance', lastTurn: 2 }
  boundary.lastTurn = 3
  assert.equal(refreshLiveAgentTurnCounter(agents, 'session-a'), true)
  assert.equal(agent.phase.lastTurn, 3)

  agent.phase = { kind: 'running', turn: 2, lastTurn: 3 }
  boundary.lastTurn = 4
  assert.equal(refreshLiveAgentTurnCounter(agents, 'session-a'), false)
  assert.equal(agent.phase.lastTurn, 3, 'a running Agent is never renumbered')

  agent.phase = { kind: 'idle', lastTurn: 3 }
  boundary.openTurnStartSeq = 9
  boundary.lastTurn = 4
  assert.equal(refreshLiveAgentTurnCounter(agents, 'session-a'), false)
  assert.equal(agent.phase.lastTurn, 3, 'an open turn is not a completed boundary')

  assert.equal(refreshLiveAgentTurnCounter(null, 'session-a'), false)
  assert.equal(refreshLiveAgentTurnCounter({ get: () => agent }, 'session-a'), false)
  assert.equal(
    refreshLiveAgentTurnCounter({ get: () => agent, turnBoundaryOf: () => { throw new Error('unavailable') } }, 'session-a'),
    false,
  )
})
