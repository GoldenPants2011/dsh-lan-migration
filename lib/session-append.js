/**
 * Live target-session append helpers.
 *
 * DSH's `live.append([type, data, opts])` cannot carry the persisted
 * `ignorable` marker of plugin records. DSH itself writes those records
 * through `appendPluginRecord` (exported by `@deepseek-ai/dsh-session-store`),
 * which commits `{ type, seq, time, data, ignorable: true }`. Without the
 * marker, a target DSH that does not know the source's plugin refuses the
 * whole session on the next cold read (`validateStoredEvents`).
 */

function appendError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

/** Whether an incoming event is a plugin record that must keep `ignorable: true`. */
export function isIgnorablePluginRecord(event) {
  return Boolean(event && event.ignorable === true
    && typeof event.type === 'string' && event.type.startsWith('plugin:'))
}

/** Translate one prepared event into the tuple accepted by `Session.append()`. */
export function liveAppendInput(event) {
  const { type, data, surfaceOp, sourceEventSeqs } = event
  if (surfaceOp !== undefined) {
    return sourceEventSeqs !== undefined
      ? [type, data, { surfaceOp, sourceEventSeqs }]
      : [type, data, { surfaceOp }]
  }
  return [type, data]
}

/**
 * Append the prepared suffix to a live DSH Session in order. Consecutive
 * ordinary events share a batch; each ignorable plugin record is committed
 * through `appendPluginRecord` so its `ignorable: true` marker survives.
 * @param live - live DSH Session from the `sessions` service.
 * @param events - prepared suffix events in sequence order.
 * @param appendPluginRecord - DSH's appendPluginRecord helper, when available.
 * @returns actual committed events in suffix order.
 */
export function appendEventsToLiveSession(live, events, appendPluginRecord) {
  const appended = []
  let batch = []
  const markPartial = (error, committed) => {
    if (committed) error.livePartialCommit = true
    return error
  }
  const flushBatch = () => {
    if (batch.length === 0) return
    let actual
    try {
      actual = live.append(batch)
    } catch (error) {
      throw markPartial(error, appended.length > 0)
    }
    if (!Array.isArray(actual) || actual.length !== batch.length) {
      throw markPartial(appendError('session_plugin_append_mismatch',
        '目标端直播会话返回的追加事件数量与预期不一致。'), true)
    }
    appended.push(...actual)
    batch = []
  }
  // Validate the capability before committing any ordinary batch; otherwise a
  // mixed suffix could be left half-applied and its live Session unrecoverable.
  if ((events ?? []).some(isIgnorablePluginRecord) && typeof appendPluginRecord !== 'function') {
    const first = (events ?? []).find(isIgnorablePluginRecord)
    throw appendError('session_plugin_record_unavailable',
      `目标端 DSH 不支持写入可忽略插件记录（${first?.type}），无法安全同步该会话。`)
  }
  for (const event of events ?? []) {
    if (!isIgnorablePluginRecord(event)) {
      batch.push(liveAppendInput(event))
      continue
    }
    flushBatch()
    let seq
    try {
      seq = appendPluginRecord(live, event.type, event.data)
    } catch (error) {
      throw markPartial(error, appended.length > 0)
    }
    const actual = typeof live.eventAt === 'function' ? live.eventAt(seq) : undefined
    if (!actual) {
      throw markPartial(appendError('session_plugin_append_mismatch',
        `目标端直播会话未返回已追加的插件记录（${event.type}）。`), true)
    }
    appended.push(actual)
  }
  flushBatch()
  return appended
}
