/** Transactional target-side restore of imported DSH sessions and attachments. */
import { createHash, randomBytes } from 'node:crypto'
import { copyFile, lstat, mkdir, readFile, rename, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { createReadStream } from 'node:fs'
import {
  assertAttachmentRelativePath,
  attachmentDigestOf,
  attachmentKey,
  attachmentRelativePaths,
  collectAttachmentRefs,
  parseSessionExportFile,
  remapStructuredIds,
} from './sessions.js'
import { hashJson } from './protocol.js'

function fail(code, message) {
  const error = new Error(message)
  error.name = 'MigrationError'
  error.code = code
  return error
}

async function fileDigest(path) {
  const hash = createHash('sha256')
  let bytes = 0
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk)
    bytes += chunk.length
  }
  return { sha256: hash.digest('hex'), bytes }
}

async function lstatOrNull(path) {
  try { return await lstat(path) } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null
    throw error
  }
}

async function ensureImmutableFile({ sourceBlob, targetPath, sha256, bytes }) {
  const existing = await lstatOrNull(targetPath)
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile()) throw fail('session_attachment_target_conflict', `目标会话附件路径不是普通文件：${targetPath}`)
    const check = await fileDigest(targetPath)
    if (check.sha256 !== sha256 || check.bytes !== bytes) throw fail('session_attachment_target_conflict', `目标已有内容不同的附件：${targetPath}`)
    return false
  }
  await mkdir(dirname(targetPath), { recursive: true })
  const temp = `${targetPath}.lanm-${randomBytes(8).toString('hex')}.tmp`
  try {
    await copyFile(sourceBlob, temp)
    const check = await fileDigest(temp)
    if (check.sha256 !== sha256 || check.bytes !== bytes) throw fail('session_attachment_corrupt', '目标会话附件暂存内容校验失败。')
    const raced = await lstatOrNull(targetPath)
    if (raced) {
      const existingCheck = raced.isSymbolicLink() || !raced.isFile() ? null : await fileDigest(targetPath)
      if (!existingCheck || existingCheck.sha256 !== sha256 || existingCheck.bytes !== bytes) {
        throw fail('session_attachment_target_conflict', `目标已有内容不同的附件：${targetPath}`)
      }
      await rm(temp, { force: true })
      return false
    }
    await rename(temp, targetPath)
    return true
  } finally {
    await rm(temp, { force: true }).catch(() => {})
  }
}

async function rollbackEntries({ target, state }) {
  const errors = []
  for (const attached of [...state.attached].reverse()) {
    try { await target.detachSession(attached.workspaceId, attached.sessionId) }
    catch (error) { errors.push(`detach ${attached.sessionId}: ${error?.code ?? error?.message ?? 'failed'}`) }
  }
  for (const id of [...state.createdSessions].reverse()) {
    try { await target.deleteSession(id) }
    catch (error) { errors.push(`session ${id}: ${error?.code ?? error?.message ?? 'failed'}`) }
  }
  for (const id of [...state.createdWorkspaces].reverse()) {
    try { await target.deleteWorkspace(id) }
    catch (error) { errors.push(`workspace ${id}: ${error?.code ?? error?.message ?? 'failed'}`) }
  }
  for (const path of [...state.createdAttachments].reverse()) {
    try { await rm(path, { force: true }) }
    catch (error) { errors.push(`attachment ${path}: ${error?.code ?? error?.message ?? 'failed'}`) }
  }
  return errors
}

/**
 * Validate all session export blobs and preflight target collisions before
 * any target mutation. Returns null when the manifest has no session data.
 */
export async function prepareSessionRestore({ manifest, blobsDir, target, returnLedgerLookup = null }) {
  const sessionWorkspaces = (manifest.workspaces ?? []).filter(workspace => Array.isArray(workspace.sessions) && workspace.sessions.length > 0)
  const declaredAttachments = Array.isArray(manifest.sessionAttachments) ? manifest.sessionAttachments : []
  if (sessionWorkspaces.length === 0 && declaredAttachments.length === 0) return null
  if (!target) throw fail('session_target_unavailable', '目标端会话持久化或工作区服务不可用，无法恢复会话历史。')
  if (!blobsDir) throw fail('session_blobs_unavailable', '目标端缺少会话暂存目录。')
  const packages = []
  const idMap = new Map()
  const targetIds = new Set()
  const workspaceGroups = []
  for (const workspace of sessionWorkspaces) {
    const workspacePackages = []
    let returnLedger = null
    if (workspace.returnSync?.lineageId && typeof returnLedgerLookup === 'function') {
      try { returnLedger = await returnLedgerLookup(workspace.returnSync.lineageId) } catch { returnLedger = null }
    }
    for (const record of workspace.sessions) {
      const blobPath = join(blobsDir, record.blobId)
      let parsed
      try {
        parsed = await parseSessionExportFile(blobPath, { expectedBytes: record.size, expectedSha256: record.blobId })
      } catch (error) {
        if (error?.code === 'session_export_corrupt') {
          throw fail('session_export_corrupt', `会话 ${record.targetSessionId} 的导出内容与清单不一致。`)
        }
        throw error
      }
      if (parsed.header.id !== record.targetSessionId || parsed.events.length !== record.events) {
        throw fail('session_export_invalid', `会话 ${record.targetSessionId} 的导出身份或事件数不一致。`)
      }
      if (idMap.has(record.sourceSessionId) || targetIds.has(record.targetSessionId)) {
        throw fail('session_mapping_duplicate', '清单包含重复的源会话或目标会话映射。')
      }
      idMap.set(record.sourceSessionId, record.targetSessionId)
      targetIds.add(record.targetSessionId)
      const entry = {
        record, header: parsed.header, events: parsed.events, blobPath, root: record.root === true,
        action: 'create', originalEvents: null, appendSuffix: null, localBaselineEvents: parsed.events.length,
        localEventsHash: null, localId: parsed.header.id,
      }
      if (record.returnLineageId && typeof record.returnBaselineEvents === 'number') {
        const lineage = returnLedger?.sessions?.find(item => item.replicaSessionId === record.sourceSessionId)
        if (lineage && typeof lineage.localSessionId === 'string' && Number.isInteger(lineage.localBaselineEvents)
          && typeof lineage.localEventsHash === 'string' && lineage.localBaselineEvents === record.returnBaselineEvents) {
          let local = null
          try { local = await target.readSession(lineage.localSessionId) } catch { local = null }
          const writable = typeof target.canAppendSession === 'function'
            ? await target.canAppendSession(lineage.localSessionId).catch(() => false)
            : true
          if (local && Array.isArray(local.events) && local.events.length === lineage.localBaselineEvents
            && hashJson(local.events) === lineage.localEventsHash && writable) {
            entry.action = 'append'
            entry.localId = lineage.localSessionId
            entry.originalEvents = local.events
            entry.appendSuffix = parsed.events.slice(lineage.localBaselineEvents)
            entry.localBaselineEvents = local.events.length + entry.appendSuffix.length
          }
        }
      }
      packages.push(entry)
      workspacePackages.push(entry)
    }
    workspaceGroups.push({ ...workspace, packages: workspacePackages })
  }
  const actualIdMap = new Map(packages.filter(entry => entry.action === 'append').map(entry => [entry.header.id, entry.localId]))
  const availableIds = new Set([...targetIds, ...actualIdMap.values()])
  for (const entry of packages) {
    const mappedHeader = { ...entry.header, id: entry.action === 'append' ? entry.localId : entry.header.id }
    if (mappedHeader.parentSession && actualIdMap.has(mappedHeader.parentSession)) {
      mappedHeader.parentSession = actualIdMap.get(mappedHeader.parentSession)
    }
    entry.header = mappedHeader
    if (entry.action === 'append') {
      entry.appendSuffix = remapStructuredIds(entry.appendSuffix, actualIdMap)
      entry.localEventsHash = hashJson([...entry.originalEvents, ...entry.appendSuffix])
    } else {
      entry.events = remapStructuredIds(entry.events, actualIdMap)
      entry.localEventsHash = hashJson(entry.events)
    }
    const parent = entry.header.parentSession
    if (parent && !availableIds.has(parent)) {
      throw fail('session_parent_missing', `导入会话 ${entry.header.id} 的父会话 ${parent} 不在本次映射中。`)
    }
    if (entry.action === 'create' && await target.sessionExists(entry.header.id)) {
      throw fail('session_id_conflict', `目标端已存在会话 ${entry.header.id}；已拒绝覆盖。`)
    }
  }
  const required = new Map()
  for (const entry of packages) {
    for (const ref of collectAttachmentRefs(entry.events)) required.set(ref.key, ref)
  }
  const listed = new Map()
  const attachments = []
  for (const record of declaredAttachments) {
    const key = attachmentKey(record)
    if (listed.has(key)) throw fail('session_attachment_duplicate', '会话附件清单包含重复条目。')
    listed.set(key, record)
    const ref = required.get(key)
    if (!ref || ref.bytes !== record.bytes || String(ref.attachmentId) !== record.attachmentId) {
      throw fail('session_attachment_invalid', `会话附件 ${record.attachmentId} 不在事件引用中或元数据不一致。`)
    }
    const digest = attachmentDigestOf(record.attachmentId, record.kind)
    if (digest !== record.blobId) throw fail('session_attachment_invalid', '附件 ID 与内容地址不一致。')
    const blobPath = join(blobsDir, record.blobId)
    const buffer = await readFile(blobPath)
    if (buffer.byteLength !== record.bytes || createHash('sha256').update(buffer).digest('hex') !== digest) {
      throw fail('session_attachment_corrupt', `会话附件 ${record.attachmentId} 内容校验失败。`)
    }
    const relative = attachmentRelativePaths(record)
    assertAttachmentRelativePath(relative.alias)
    assertAttachmentRelativePath(relative.canonical)
    if (!target.home || !isAbsolute(target.home)) throw fail('session_attachment_store_unavailable', '目标端附件存储没有可写的宿主目录，无法导入会话附件。')
    const aliasPath = join(target.home, ...relative.alias.split('/'))
    const canonicalPath = join(target.home, ...relative.canonical.split('/'))
    for (const absolute of new Set([aliasPath, canonicalPath])) {
      const existing = await lstatOrNull(absolute)
      if (!existing) continue
      if (existing.isSymbolicLink() || !existing.isFile()) throw fail('session_attachment_target_conflict', `目标附件路径不是普通文件：${absolute}`)
      const check = await fileDigest(absolute)
      if (check.sha256 !== digest || check.bytes !== record.bytes) throw fail('session_attachment_target_conflict', `目标端已有内容不同的附件：${absolute}`)
    }
    attachments.push({ ...record, blobPath, aliasPath, canonicalPath, absent: !(await lstatOrNull(aliasPath)) })
  }
  if (listed.size !== required.size) throw fail('session_attachment_missing', '会话事件引用了迁移清单中没有的附件。')
  for (const workspace of sessionWorkspaces) {
    const group = workspaceGroups.find(item => item.workspaceId === workspace.workspaceId)
    if (!group || !group.packages.some(entry => entry.root)) throw fail('session_root_missing', `工作区「${workspace.title}」没有标记为根的可挂接会话。`)
  }
  return new SessionRestoreTransaction({ manifest, target, packages, idMap, workspaceGroups, attachments })
}

export class SessionRestoreTransaction {
  constructor({ target, packages, idMap, workspaceGroups, attachments }) {
    this.target = target
    this.packages = packages
    this.idMap = idMap
    this.workspaceGroups = workspaceGroups
    this.attachments = attachments
    this.state = { attached: [], createdSessions: [], appendedSessions: [], checkpoints: [], createdWorkspaces: [], createdAttachments: [], createdAttachmentKeys: [] }
    this._rolledBack = false
  }

  async apply() {
    const { target, state } = this
    // Immutable content-addressed objects first; rollback removes only files created here.
    for (const attachment of this.attachments) {
      const digest = attachmentDigestOf(attachment.attachmentId, attachment.kind)
      let createdAny = false
      for (const path of new Set([attachment.canonicalPath, attachment.aliasPath])) {
        const createdFile = await ensureImmutableFile({
          sourceBlob: attachment.blobPath,
          targetPath: path,
          sha256: digest,
          bytes: attachment.bytes,
        })
        if (createdFile) {
          state.createdAttachments.push(path)
          createdAny = true
        }
      }
      if (createdAny) state.createdAttachmentKeys.push(attachment.key)
    }
    // Persist complete logs before exposing any ID through workspace accounting.
    for (const entry of this.packages) {
      if (entry.action === 'append') continue
      const created = await target.createSession(entry.header, entry.events)
      entry.inheritedEventCount = Number.isInteger(created?.inheritedEventCount) ? created.inheritedEventCount : 0
      state.createdSessions.push(entry.header.id)
    }
    const workspaceMappings = []
    for (const group of this.workspaceGroups) {
      const found = await target.findWorkspacesByRoot(group.targetRootPath)
      let workspace = found[0]
      let created = false
      if (!workspace) {
        workspace = await target.createWorkspace(group.targetRootPath, group.title)
        state.createdWorkspaces.push(workspace.id)
        created = true
      }
      const rootMappings = []
      const rootPackages = group.packages.filter(item => item.root)
      const existingRoots = new Set(typeof target.getWorkspaceRoots === 'function' ? await target.getWorkspaceRoots(workspace.id) : [])
      // Workspace.attachSession prepends; attach oldest-last source order in
      // reverse so the target's newest-first accounting matches the source.
      for (const entry of [...rootPackages].reverse()) {
        if (entry.action === 'append' && existingRoots.has(entry.localId)) continue
        await target.attachSession(workspace.id, entry.header.id)
        state.attached.push({ workspaceId: workspace.id, sessionId: entry.header.id })
      }
      for (const entry of rootPackages) rootMappings.push({ sourceSessionId: entry.record.sourceSessionId, targetSessionId: entry.header.id })
      workspaceMappings.push({
        sourceWorkspaceId: group.workspaceId,
        targetWorkspaceId: workspace.id,
        targetEnvironmentId: workspace.defaultEnvironmentId,
        targetTitle: workspace.title,
        targetRootPath: group.targetRootPath,
        workspaceCreated: created,
        rootSessions: rootMappings,
      })
    }
    // Appending to an existing original is the final mutation. Every new
    // session/workspace has already succeeded; a failed append restores the
    // raw checkpoint and rolls back those new objects.
    for (const entry of this.packages) {
      if (entry.action !== 'append') continue
      const checkpoint = typeof target.checkpointSession === 'function' ? await target.checkpointSession(entry.header.id) : null
      if (checkpoint) state.checkpoints.push(checkpoint)
      state.appendedSessions.push(entry.header.id)
      if (entry.appendSuffix.length > 0) await target.appendSession(entry.header.id, entry.appendSuffix)
    }
    for (const checkpoint of state.checkpoints) {
      try { await target.discardSessionCheckpoint?.(checkpoint) } catch {}
    }
    // Restored logs were written directly through sessionPersistence, so the
    // live DSH clients received no session-added event and the cold list has no
    // title projection rows yet. Publish the rows best-effort after every
    // durable mutation has succeeded; a display refresh failure never rolls
    // back a completed restore.
    if (typeof target.publishRestoredSession === 'function') {
      for (const entry of this.packages) {
        if (entry.action !== 'create') continue
        try {
          await target.publishRestoredSession({
            header: entry.header,
            events: entry.events,
            inheritedEventCount: entry.inheritedEventCount ?? 0,
          })
        } catch {
          // Presentation-only path; migration correctness is already secured.
        }
      }
    }
    return {
      sessionMigration: {
        version: 1,
        sessions: this.packages.map(entry => ({
          sourceSessionId: entry.record.sourceSessionId,
          targetSessionId: entry.header.id,
          sourceWorkspaceId: entry.record.workspaceId,
          root: entry.root,
          action: entry.action,
          localBaselineEvents: entry.action === 'append' ? entry.localBaselineEvents : entry.events.length,
          localEventsHash: entry.localEventsHash,
        })),
        workspaces: workspaceMappings,
        attachments: {
          images: this.attachments.filter(item => item.kind === 'image').length,
          files: this.attachments.filter(item => item.kind === 'file').length,
        },
      },
      createdSessions: state.createdSessions.length,
      appliedSessions: this.packages.length,
      updatedSessions: state.appendedSessions.length,
      createdAttachments: state.createdAttachmentKeys.length,
    }
  }

  async rollback() {
    if (this._rolledBack) return []
    this._rolledBack = true
    const errors = await rollbackEntries({ target: this.target, state: this.state })
    for (const checkpoint of [...this.state.checkpoints].reverse()) {
      try {
        await this.target.restoreSessionCheckpoint(checkpoint)
        await this.target.discardSessionCheckpoint?.(checkpoint)
      } catch (error) {
        errors.push(`restore session ${checkpoint.id}: ${error?.code ?? error?.message ?? 'failed'}`)
      }
    }
    return errors
  }
}
