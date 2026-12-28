/**
 * Make sessions written directly to session persistence visible to live DSH
 * clients without waiting for a DSH restart.
 *
 * DSH only forwards `api-session/added` from its live Session Store. Its cold
 * session list reads title/metadata projections from the persisted projection
 * cache instead of folding the log. A migrated session therefore needs both:
 * its small list projection rows written to the cache and an `api-session/added`
 * summary pushed to connected clients. The original log stays untouched.
 */

const TITLE_STATE_VERSION = 1
const LIST_METADATA_STATE_VERSION = 1
const DEFAULT_SCAN_BATCH = 2000

export function createSessionSummaryState() {
  return { title: null, blank: true, lastPromptAt: null, lastSeq: -1 }
}

/** Fold only the display metadata DSH needs for a cold sidebar row. */
export function accumulateSessionSummary(state, events) {
  for (const event of events ?? []) {
    if (!event || typeof event !== 'object') continue
    if (Number.isInteger(event.seq) && event.seq > state.lastSeq) state.lastSeq = event.seq
    if (event.type === 'session/title' && typeof event.data?.title === 'string') state.title = event.data.title
    if (event.type === 'turn/start') state.blank = false
    if (event.type === 'user/message' && event.data?.source?.kind === 'user' && Number.isFinite(event.time)) state.lastPromptAt = event.time
  }
  return state
}

export function summarizeSessionEvents(events) {
  return accumulateSessionSummary(createSessionSummaryState(), events)
}

function summaryOf(header, state) {
  const title = typeof state.title === 'string' && state.title.length > 0 ? state.title : null
  const metadata = {
    blank: state.blank === true,
    lastPromptAt: Number.isFinite(state.lastPromptAt) ? state.lastPromptAt : null,
  }
  const values = { sessionListMetadata: metadata }
  if (title !== null) values.title = title
  const summary = {
    sessionId: header.id,
    updatedAt: Math.max(Number.isFinite(header.createdAt) ? header.createdAt : 0, metadata.lastPromptAt ?? 0),
    agentAvailable: false,
    formatStatus: 'current',
    running: false,
    blank: metadata.blank,
    ...(header.parentSession === undefined ? {} : { parentSessionId: header.parentSession }),
    ...(header.origin === undefined ? {} : { origin: header.origin }),
    ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
    projections: { kind: 'cached', asOfSeq: Number.isInteger(state.lastSeq) ? state.lastSeq : -1, values },
  }
  return { summary, title, metadata, values }
}

/**
 * Warm the title/list metadata projection rows and push one session summary.
 * Both operations are best-effort: a display failure must never fail a
 * completed restore.
 */
export async function publishSessionProjection(ctx, { header, inheritedEventCount = 0, state, logger = null } = {}) {
  const safeState = state ?? createSessionSummaryState()
  const { summary, title, metadata } = summaryOf(header, safeState)
  const lastSeq = summary.projections.asOfSeq
  const result = { summary, cached: false, emitted: false }
  const cache = typeof ctx.get === 'function' ? ctx.get('sessionProjectionCache') : undefined
  if (cache && typeof cache.write === 'function') {
    try {
      const rowMeta = (seq, stateVersion) => ({ seq, stateVersion, registered: true, error: false })
      const fakeSession = {
        id: header.id,
        header,
        inheritedEventCount: Number.isInteger(inheritedEventCount) && inheritedEventCount >= 0 ? inheritedEventCount : 0,
        readonlyView: () => ({
          getStates: () => ({
            meta: {
              title: rowMeta(lastSeq, TITLE_STATE_VERSION),
              sessionListMetadata: rowMeta(lastSeq, LIST_METADATA_STATE_VERSION),
            },
            states: {
              title,
              sessionListMetadata: metadata,
            },
          }),
        }),
      }
      // The public cache writer only reads the session view, header and
      // inherited cut. A lightweight view keeps this bounded to two rows.
      await cache.write(fakeSession)
      result.cached = true
    } catch (error) {
      logger?.warn?.('[dsh-lan-migration] could not warm session list projection:', error?.message ?? String(error))
    }
  }
  try {
    if (typeof ctx.emit === 'function') {
      ctx.emit('api-session/added', summary)
      result.emitted = true
    }
  } catch (error) {
    logger?.warn?.('[dsh-lan-migration] could not publish restored session summary:', error?.message ?? String(error))
  }
  return result
}

/** Summarize one persisted session log in bounded slices (never a whole big log). */
export async function scanSessionSummary(persistence, header, { batchSize = DEFAULT_SCAN_BATCH } = {}) {
  const handle = await persistence.open(header.id, 'read')
  try {
    const state = createSessionSummaryState()
    let offset = 0
    for (;;) {
      const slice = await handle.read(offset, batchSize)
      const events = Array.isArray(slice?.events) ? slice.events : []
      accumulateSessionSummary(state, events)
      offset += events.length
      if (events.length < batchSize) break
    }
    return {
      header: handle.header ?? header,
      inheritedEventCount: Number.isInteger(handle.inheritedEventCount) ? handle.inheritedEventCount : 0,
      state,
    }
  } finally {
    try { await handle.close() } catch {}
  }
}

/** Publish a newly restored session (called from the restore transaction). */
export async function publishRestoredSession(ctx, { header, events, inheritedEventCount = 0, logger = null } = {}) {
  return publishSessionProjection(ctx, {
    header,
    inheritedEventCount,
    state: summarizeSessionEvents(events),
    logger,
  })
}

/**
 * Fill missing cold-list projection rows for sessions written outside DSH's
 * live Session Store (for example sessions restored by an earlier release).
 * Existing cache records are never overwritten from this path.
 */
export async function backfillSessionProjections(ctx, { batchSize = DEFAULT_SCAN_BATCH, logger = null } = {}) {
  const get = name => typeof ctx.get === 'function' ? ctx.get(name) : undefined
  const persistence = get('sessionPersistence')
  const sessionData = get('sessionData')
  const sessions = get('sessions')
  const cache = get('sessionProjectionCache')
  if (!persistence || typeof persistence.list !== 'function' || !cache || typeof cache.write !== 'function'
    || !sessionData || typeof sessionData.getStatesFromCache !== 'function') {
    return { scanned: 0, published: 0 }
  }
  let snapshots
  try {
    snapshots = await persistence.list()
  } catch (error) {
    logger?.warn?.('[dsh-lan-migration] could not list sessions for projection backfill:', error?.message ?? String(error))
    return { scanned: 0, published: 0 }
  }
  let scanned = 0
  let published = 0
  for (const snapshot of snapshots) {
    const header = snapshot?.header
    if (!header || typeof header.id !== 'string' || typeof header.cwd !== 'string') continue
    if (sessions && typeof sessions.get === 'function' && sessions.get(header.id)) continue
    let cached
    try { cached = sessionData.getStatesFromCache(header) } catch { /* treat as uncached */ }
    if (cached?.states && Object.keys(cached.states).length > 0) continue
    try {
      const info = await scanSessionSummary(persistence, header, { batchSize })
      scanned++
      const result = await publishSessionProjection(ctx, { ...info, logger })
      if (result.emitted) published++
    } catch (error) {
      logger?.warn?.(`[dsh-lan-migration] could not backfill session ${header.id}:`, error?.message ?? String(error))
    }
    // Yield between sessions so a large backfill never blocks live RPCs.
    await new Promise(resolve => setImmediate(resolve))
  }
  return { scanned, published }
}
