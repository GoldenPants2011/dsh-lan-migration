/** Pure session export, identity mapping, and attachment-reference helpers. */
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'

export const SESSION_EXPORT_VERSION = 1
export const MAX_SESSION_EXPORT_BYTES = 256 * 1024 * 1024
const SESSION_EXPORT_CHUNK_BYTES = 1024 * 1024
const ATTACHMENT_ID = /^sha256:([a-f0-9]{64})$/

function fail(code, message) {
  const error = new Error(message)
  error.name = 'MigrationError'
  error.code = code
  return error
}

export function assertSessionId(value, label = '会话 ID') {
  if (typeof value !== 'string' || value.length === 0 || value.length > 200 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw fail('invalid_session_id', `${label}无效。`)
  }
  return value
}

export function generateTargetSessionId() {
  return `session-${randomUUID()}`
}

export function sessionHeaderSnapshot(snapshot) {
  const header = snapshot?.header ?? snapshot
  if (!header || typeof header !== 'object' || typeof header.id !== 'string') return null
  return header
}

/**
 * Return the workspace's selected roots plus all stored descendants of those roots.
 * A root whose own parent is outside the closure is rejected at snapshot time;
 * description may include it so target approval can explain the count first.
 */
export function resolveSessionClosure(rootSessionIds, snapshots, { strict = true } = {}) {
  const byId = new Map()
  for (const snapshot of snapshots ?? []) {
    const header = sessionHeaderSnapshot(snapshot)
    if (!header) continue
    try { assertSessionId(header.id) } catch { continue }
    byId.set(header.id, snapshot)
  }
  const roots = []
  for (const raw of rootSessionIds ?? []) {
    const id = String(raw)
    if (byId.has(id) && !roots.includes(id)) roots.push(id)
  }
  const included = new Set(roots)
  let changed = true
  while (changed) {
    changed = false
    for (const [id, snapshot] of byId) {
      const parent = sessionHeaderSnapshot(snapshot)?.parentSession
      if (parent && included.has(String(parent)) && !included.has(id)) {
        included.add(id)
        changed = true
      }
    }
  }
  if (strict) {
    for (const id of included) {
      const parent = sessionHeaderSnapshot(byId.get(id))?.parentSession
      if (parent && !included.has(String(parent))) {
        throw fail('session_parent_outside_selection', `会话 ${id} 的父会话 ${parent} 不在所选工作区的历史范围内；已拒绝迁移不完整的会话族。`)
      }
    }
  }
  const rootSet = new Set(roots)
  const rootOrder = new Map(roots.map((id, index) => [id, index]))
  const sessions = [...included].map(id => ({ snapshot: byId.get(id), root: rootSet.has(id) }))
    .sort((a, b) => {
      if (a.root !== b.root) return Number(b.root) - Number(a.root)
      if (a.root && b.root) return rootOrder.get(a.snapshot.header.id) - rootOrder.get(b.snapshot.header.id)
      return Number(a.snapshot.header.createdAt ?? 0) - Number(b.snapshot.header.createdAt ?? 0)
        || String(a.snapshot.header.id).localeCompare(String(b.snapshot.header.id))
    })
  return { rootSessionIds: roots, sessions }
}

export function describeWorkspaceHistory(rootSessionIds, snapshots) {
  const closure = resolveSessionClosure(rootSessionIds, snapshots, { strict: false })
  return {
    rootSessionIds: closure.rootSessionIds,
    sessions: closure.sessions.map(({ snapshot, root }) => ({
      id: snapshot.header.id,
      createdAt: snapshot.header.createdAt,
      ...(snapshot.header.parentSession ? { parentSession: snapshot.header.parentSession } : {}),
      ...(snapshot.header.origin ? { origin: snapshot.header.origin } : {}),
      ...(snapshot.header.agentPreset ? { agentPreset: snapshot.header.agentPreset } : {}),
      root,
      ...(Number.isSafeInteger(snapshot.eventCount) ? { eventCount: snapshot.eventCount } : {}),
      ...(Number.isSafeInteger(snapshot.sizeBytes) ? { sizeBytes: snapshot.sizeBytes } : {}),
    })),
  }
}

function validateStoredHeader(header) {
  if (!header || typeof header !== 'object' || (header.type !== undefined && header.type !== 'session')) {
    throw fail('invalid_session_header', '会话导出缺少有效头部。')
  }
  assertSessionId(header.id)
  if (!Number.isInteger(header.version) || header.version <= 0) throw fail('invalid_session_header', '会话格式版本无效。')
  if (!Number.isFinite(header.createdAt)) throw fail('invalid_session_header', '会话创建时间无效。')
  if (typeof header.isSeeded !== 'boolean') throw fail('invalid_session_header', '会话 seed 标记无效。')
  if (header.cwd !== undefined && (typeof header.cwd !== 'string' || !isAbsolute(header.cwd))) throw fail('invalid_session_header', '会话工作目录无效。')
  if (header.parentSession !== undefined) assertSessionId(header.parentSession, '父会话 ID')
}

function validateStoredEvents(events) {
  if (!Array.isArray(events)) throw fail('invalid_session_events', '会话事件列表无效。')
  for (let index = 0; index < events.length; index++) {
    const event = events[index]
    if (!event || typeof event !== 'object' || Array.isArray(event)) throw fail('invalid_session_events', `会话事件 ${index} 无效。`)
    if (event.seq !== index) throw fail('invalid_session_events', `会话事件序号不连续：期望 ${index}，实际 ${String(event.seq)}。`)
    if (typeof event.type !== 'string' || event.type.length === 0) throw fail('invalid_session_events', `会话事件 ${index} 缺少类型。`)
    if (!Number.isFinite(event.time)) throw fail('invalid_session_events', `会话事件 ${index} 时间无效。`)
  }
}

/**
 * Yield one JSONL session export as bounded Buffers. Memory use stays bounded
 * by the chunk target (not the whole session), and the uncompressed export is
 * checked against the limit incrementally before anything is written.
 */
export function* sessionExportChunks(header, events, limitBytes = MAX_SESSION_EXPORT_BYTES) {
  validateStoredHeader(header)
  validateStoredEvents(events)
  const { type: _type, ...logicalHeader } = header
  const headerLine = { type: 'session', ...logicalHeader }
  let totalBytes = 0
  let parts = []
  let partBytes = 0
  const flush = () => {
    if (parts.length === 0) return null
    const chunk = parts.length === 1 ? parts[0] : Buffer.concat(parts, partBytes)
    parts = []
    partBytes = 0
    return chunk
  }
  const push = item => {
    const encoded = Buffer.from(`${JSON.stringify(item)}\n`, 'utf8')
    if (totalBytes + encoded.length > limitBytes) {
      throw fail('session_export_too_large', `会话 ${header.id} 导出超过 ${Math.floor(limitBytes / 1024 / 1024)} MiB 上限；请先归档或拆分该会话。`)
    }
    totalBytes += encoded.length
    parts.push(encoded)
    partBytes += encoded.length
    return partBytes >= SESSION_EXPORT_CHUNK_BYTES ? flush() : null
  }
  let chunk = push(headerLine)
  if (chunk) yield chunk
  for (const event of events) {
    chunk = push(event)
    if (chunk) yield chunk
  }
  chunk = flush()
  if (chunk) yield chunk
}

export function serializeSessionExport(header, events) {
  const chunks = [...sessionExportChunks(header, events)]
  const buffer = Buffer.concat(chunks)
  if (buffer.byteLength > MAX_SESSION_EXPORT_BYTES) {
    throw fail('session_export_too_large', `会话 ${header.id} 导出超过 ${Math.floor(MAX_SESSION_EXPORT_BYTES / 1024 / 1024)} MiB 上限；请先归档或拆分该会话。`)
  }
  return buffer
}

export function parseSessionExport(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.byteLength === 0) throw fail('invalid_session_export', '会话导出为空或类型无效。')
  if (buffer.byteLength > MAX_SESSION_EXPORT_BYTES) throw fail('session_export_too_large', '会话导出超过本机允许的上限。')
  const lines = buffer.toString('utf8').split('\n').filter(line => line.length > 0)
  if (lines.length === 0) throw fail('invalid_session_export', '会话导出没有记录。')
  let records
  try { records = lines.map(line => JSON.parse(line)) } catch { throw fail('invalid_session_export', '会话导出不是有效 JSONL。') }
  const [headerLine, ...events] = records
  if (!headerLine || headerLine.type !== 'session') throw fail('invalid_session_header', '会话导出首行不是会话头部。')
  const { type: _type, ...header } = headerLine
  validateStoredHeader(header)
  validateStoredEvents(events)
  return { header, events }
}

/**
 * Streaming counterpart of parseSessionExport used by target-side preflight.
 * It reads JSONL line by line (never holding the raw export or one giant
 * string), hashes the raw bytes, and checks size/digest before surfacing a
 * deferred parse error so corrupted blobs keep reporting corruption first.
 */
export async function parseSessionExportFile(filePath, { expectedBytes, expectedSha256, limitBytes = MAX_SESSION_EXPORT_BYTES } = {}) {
  const hash = createHash('sha256')
  const decoder = new StringDecoder('utf8')
  let bytes = 0
  let pending = ''
  let header = null
  const events = []
  let firstError = null
  const parseLine = rawLine => {
    if (firstError) return
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line.length === 0) return
    try {
      let record
      try { record = JSON.parse(line) } catch { throw fail('invalid_session_export', '会话导出不是有效 JSONL。') }
      if (!header) {
        if (!record || record.type !== 'session') throw fail('invalid_session_header', '会话导出首行不是会话头部。')
        const { type: _type, ...logicalHeader } = record
        validateStoredHeader(logicalHeader)
        header = logicalHeader
        return
      }
      events.push(record)
    } catch (error) {
      if (!firstError) firstError = error
    }
  }
  for await (const chunk of createReadStream(filePath)) {
    bytes += chunk.length
    if (bytes > limitBytes) {
      throw fail('session_export_too_large', `会话导出超过本机允许的 ${Math.floor(limitBytes / 1024 / 1024)} MiB 上限。`)
    }
    hash.update(chunk)
    pending += decoder.write(chunk)
    let index
    while ((index = pending.indexOf('\n')) >= 0) {
      parseLine(pending.slice(0, index))
      pending = pending.slice(index + 1)
    }
  }
  pending += decoder.end()
  if (pending.length > 0) parseLine(pending)
  const sha256 = hash.digest('hex')
  if (expectedBytes !== undefined && bytes !== expectedBytes) {
    throw fail('session_export_corrupt', '会话导出大小与清单不一致。')
  }
  if (expectedSha256 !== undefined && sha256 !== expectedSha256) {
    throw fail('session_export_corrupt', '会话导出内容与清单不一致。')
  }
  if (firstError) throw firstError
  if (!header) throw fail('invalid_session_export', '会话导出为空或类型无效。')
  validateStoredEvents(events)
  return { header, events, sha256, bytes }
}

/**
 * Build one target session package without changing source event sequence numbers.
 * Exact session-ID strings in structured event data are remapped. Path fields
 * named cwd/path are remapped when they point inside an approved source root;
 * free-form conversation text is intentionally left as historical evidence.
 */
export function remapSessionExport({ header, events, targetId, idMap, mapPath, mapOptionalPath = null }) {
  validateStoredHeader(header)
  validateStoredEvents(events)
  assertSessionId(targetId, '目标会话 ID')
  if (header.parentSession !== undefined) {
    if (!idMap.has(header.parentSession)) throw fail('session_parent_outside_selection', `会话 ${header.id} 的父会话未映射。`)
  }
  const mappedHeader = { ...header, id: targetId }
  if (mappedHeader.parentSession !== undefined) mappedHeader.parentSession = idMap.get(header.parentSession)
  if (typeof header.cwd === 'string') {
    const mappedCwd = mapPath(header.cwd)
    if (!mappedCwd) throw fail('session_cwd_unmapped', `会话 ${header.id} 的工作目录 ${header.cwd} 不在本次映射范围内。`)
    mappedHeader.cwd = mappedCwd
  }
  const walk = (value, key) => {
    if (typeof value === 'string') {
      if (idMap.has(value)) return idMap.get(value)
      if ((key === 'cwd' || key === 'path') && mapOptionalPath) {
        const mapped = mapOptionalPath(value)
        return mapped ?? value
      }
      return value
    }
    if (Array.isArray(value)) return value.map(item => walk(item, key))
    if (value && typeof value === 'object') {
      const copy = {}
      for (const [childKey, childValue] of Object.entries(value)) copy[childKey] = walk(childValue, childKey)
      return copy
    }
    return value
  }
  const mappedEvents = events.map(event => walk(event, ''))
  validateStoredEvents(mappedEvents)
  return { header: mappedHeader, events: mappedEvents }
}

/**
 * Remap exact session-ID strings in an already exported structured value.
 * Used by return sync when an existing local session becomes the final ID.
 */
export function remapStructuredIds(value, idMap) {
  if (typeof value === 'string') return idMap.get(value) ?? value
  if (Array.isArray(value)) return value.map(item => remapStructuredIds(item, idMap))
  if (value && typeof value === 'object') {
    const copy = {}
    for (const [key, child] of Object.entries(value)) copy[key] = remapStructuredIds(child, idMap)
    return copy
  }
  return value
}

function normalizedRoot(value) {
  return process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value)
}

function isInside(root, candidate) {
  const rootNorm = normalizedRoot(root)
  const candidateNorm = normalizedRoot(candidate)
  if (candidateNorm === rootNorm) return ''
  const prefix = rootNorm.endsWith(sep) ? rootNorm : `${rootNorm}${sep}`
  if (!candidateNorm.startsWith(prefix)) return null
  return resolve(candidate).slice(resolve(root).length).replace(/^[\\/]+/, '')
}

/** Longest-prefix path mapping for an approved set of source -> target roots. */
export function makePathMapper(sourceToTarget) {
  const pairs = sourceToTarget
    .map(({ source, target }) => ({ source: resolve(source), target: resolve(target) }))
    .sort((a, b) => b.source.length - a.source.length)
  const mapOptionalPath = value => {
    if (typeof value !== 'string' || !isAbsolute(value)) return null
    for (const pair of pairs) {
      const tail = isInside(pair.source, value)
      if (tail === null) continue
      return tail ? resolve(pair.target, tail) : pair.target
    }
    return null
  }
  return {
    strict(value) {
      const mapped = mapOptionalPath(value)
      if (!mapped) throw fail('session_path_unmapped', `路径 ${value} 不在本次批准的工作区映射范围内。`)
      return mapped
    },
    optional: mapOptionalPath,
  }
}

export function collectAttachmentRefs(events) {
  const found = new Map()
  const visit = value => {
    if (!value || typeof value !== 'object') return
    if (Array.isArray(value)) { for (const item of value) visit(item); return }
    if ((value.type === 'image' || value.type === 'file') && value.attachment && typeof value.attachment === 'object') {
      const kind = value.type
      const ref = value.attachment
      const digest = attachmentDigest(ref.attachmentId, kind)
      if (!Number.isSafeInteger(ref.bytes) || ref.bytes < 0) throw fail('invalid_session_attachment', '会话附件引用字节数无效。')
      const name = kind === 'file' ? validateAttachmentLeaf(ref.name) : undefined
      const key = kind === 'file' ? `file|${digest}|${name}` : `image|${digest}`
      if (!found.has(key)) {
        found.set(key, { key, kind, attachmentId: String(ref.attachmentId), ...(name ? { name } : {}), bytes: ref.bytes, ref })
      }
    }
    for (const child of Object.values(value)) visit(child)
  }
  for (const event of events ?? []) visit(event)
  return [...found.values()]
}

function attachmentDigest(attachmentId, kind) {
  const match = ATTACHMENT_ID.exec(String(attachmentId))
  if (!match) throw fail('invalid_session_attachment', `${kind === 'image' ? '图片' : '文件'}附件 ID 无效。`)
  return match[1]
}

function validateAttachmentLeaf(name) {
  if (typeof name !== 'string' || !name || name.length > 255 || name.includes('/') || name.includes('\\')
    || name.includes('\0') || name === '.' || name === '..' || basename(name) !== name) {
    throw fail('invalid_session_attachment', '文件附件的存储名无效。')
  }
  return name
}

export function attachmentRelativePaths({ kind, attachmentId, name }) {
  const digest = attachmentDigest(attachmentId, kind)
  const prefix = digest.slice(0, 2)
  if (kind === 'image') {
    const path = `attachments/v1/objects/${prefix}/${digest}`
    return { alias: path, canonical: path }
  }
  const leaf = validateAttachmentLeaf(name)
  return {
    alias: `attachments/v1/files/${prefix}/${digest}/${leaf}`,
    canonical: `attachments/v1/file-objects/${prefix}/${digest}`,
  }
}

export function attachmentKey({ kind, attachmentId, name }) {
  const digest = attachmentDigest(attachmentId, kind)
  if (kind === 'file') return `file|${digest}|${validateAttachmentLeaf(name)}`
  return `image|${digest}`
}

export function attachmentDigestOf(attachmentId, kind) {
  return attachmentDigest(attachmentId, kind)
}

/** Validate a DSH-home-relative attachment location without trusting traversal. */
export function assertAttachmentRelativePath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 1024 || value.includes('\\') || value.includes('\0')
    || value.startsWith('/') || /^[A-Za-z]:/.test(value)) {
    throw fail('invalid_session_attachment_path', '会话附件的目标相对路径无效。')
  }
  const parts = value.split('/')
  if (parts.some(part => part === '' || part === '.' || part === '..') || parts[0] !== 'attachments' || parts[1] !== 'v1') {
    throw fail('invalid_session_attachment_path', '会话附件目标不在 attachments/v1 下。')
  }
  return value
}

export function sessionBufferDigest(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

export function relativeAttachmentPath(home, hostPath) {
  const rel = relative(resolve(home), resolve(hostPath)).split(sep).join('/')
  return assertAttachmentRelativePath(rel)
}
