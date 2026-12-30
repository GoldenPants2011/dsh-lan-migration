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
  alignReusedSurfaceReplacements,
  alignReusedSessionPrefix,
  collectAttachmentRefs,
  isTargetLocalSessionEvent,
  parseSessionExportFile,
  remapSessionSeqBetween,
  remapSessionSeqOffset,
  remapStructuredIds,
} from './sessions.js'
import { hashJson } from './protocol.js'

function fail(code, message) {
  const error = new Error(message)
  error.name = 'MigrationError'
  error.code = code
  return error
}

function assertDenseSeqFrom(events, startSeq, sessionId) {
  for (let index = 0; index < events.length; index++) {
    if (events[index].seq !== startSeq + index) {
      throw fail('sync_session_seq_offset_invalid', `目标端会话 ${sessionId} 的序号偏移结果不连续。`)
    }
  }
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
  for (const change of [...(state.archiveChanges ?? [])].reverse()) {
    try { await target.setSessionArchived(change.targetSessionId, change.previous) }
    catch (error) { errors.push(`archive ${change.targetSessionId}: ${error?.code ?? error?.message ?? 'failed'}`) }
  }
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
  const hasArchiveChanges = (manifest.workspaces ?? []).some(workspace => (workspace.sync?.archiveChanges?.length ?? 0) > 0)
  if (sessionWorkspaces.length === 0 && declaredAttachments.length === 0 && !hasArchiveChanges) return null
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
        parsed = await parseSessionExportFile(blobPath, {
          expectedBytes: record.size,
          expectedSha256: record.blobId,
          ...(record.sync && Number.isInteger(record.sync.sequenceStart) ? { sequenceStart: record.sync.sequenceStart } : {}),
        })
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
        localEventsHash: null, localId: parsed.header.id, localHeader: null, markerPositions: [],
        reusedSourceMarkerPositions: null,
      }
      if (record.sync) {
        if (!parsed.header || typeof parsed.header !== 'object') throw fail('invalid_session_header', '同步会话缺少有效头部。')
        if (record.sync.mode === 'append') {
          const baselineEvents = record.sync.targetBaselineEvents
          const sequenceStart = record.sync.sequenceStart
          const historyMarkers = Array.isArray(record.sync.markerPositions) ? record.sync.markerPositions : []
          let local = null
          if (typeof target.flushSession === 'function') {
            try { await target.flushSession(record.targetSessionId) } catch {}
          }
          try { local = await target.readSession(record.targetSessionId) } catch { local = null }
          const matchesBaseline = (candidate) => Boolean(candidate && Array.isArray(candidate.events)
            && Number.isSafeInteger(baselineEvents) && Number.isSafeInteger(sequenceStart)
            && baselineEvents >= sequenceStart && candidate.events.length >= baselineEvents
            && hashJson(candidate.events.slice(0, baselineEvents)) === record.sync.targetBaselineHash)
          if (!matchesBaseline(local)) {
            // DSH persists live Session.append() events through an asynchronous
            // JSONL write buffer. Even after the previous batch was acknowledged
            // (or a read-back confirmed its write), a read taken at the boundary
            // can briefly lag the durable artifact. Re-read for a bounded time
            // before declaring real divergence; a genuinely modified target log
            // keeps failing and still stops the relationship.
            for (const delay of [50, 150, 400, 800]) {
              await new Promise(resolve => setTimeout(resolve, delay))
              if (typeof target.flushSession === 'function') {
                try { await target.flushSession(record.targetSessionId) } catch {}
              }
              try { local = await target.readSession(record.targetSessionId) } catch { local = null }
              if (matchesBaseline(local)) break
            }
          }
          if (!matchesBaseline(local)) {
            const actualEvents = Array.isArray(local?.events) ? local.events.length : null
            const actualHash = actualEvents !== null && Number.isSafeInteger(baselineEvents)
              && baselineEvents >= 0 && actualEvents >= baselineEvents
              ? hashJson(local.events.slice(0, baselineEvents))
              : null
            const expectedHash = typeof record.sync.targetBaselineHash === 'string' ? record.sync.targetBaselineHash : ''
            const detail = actualEvents === null
              ? '未能读取目标端会话'
              : `预期前 ${baselineEvents} 条哈希 ${expectedHash.slice(0, 12)}…，实际读到 ${actualEvents} 条${actualHash ? `、前 ${baselineEvents} 条哈希 ${actualHash.slice(0, 12)}…` : ''}`
            throw fail('sync_target_session_diverged', `目标端会话 ${record.targetSessionId} 与上次同步基线不一致（${detail}），无法安全追加；请重新建立同步。`)
          }
          const extraMarkers = local.events.slice(baselineEvents)
          if (extraMarkers.some(event => !isTargetLocalSessionEvent(event))) {
            throw fail('sync_target_session_diverged', `目标端会话 ${record.targetSessionId} 在同步基线之外出现了非本地元数据事件（例如被继续写入）；请停止使用目标端会话或重新建立同步。`)
          }
          if (historyMarkers.length !== baselineEvents - sequenceStart
            || historyMarkers.some(value => !Number.isSafeInteger(value) || value < 0 || value > sequenceStart)) {
            throw fail('sync_session_baseline_mismatch', `目标端会话 ${record.targetSessionId} 的序号偏移基线无效。`)
          }
          const markerPositions = [
            ...historyMarkers,
            ...Array(extraMarkers.length).fill(sequenceStart),
          ].sort((a, b) => a - b)
          const shiftedSuffix = remapSessionSeqOffset(parsed.events, markerPositions)
          assertDenseSeqFrom(shiftedSuffix, local.events.length, record.targetSessionId)
          const writable = typeof target.canAppendSession === 'function'
            ? await target.canAppendSession(record.targetSessionId).catch(() => false)
            : true
          if (!writable) {
            throw fail('sync_target_session_not_writable', `目标端会话 ${record.targetSessionId} 当前不可安全追加；请停止使用目标端会话或重新建立同步。`)
          }
          entry.action = 'append'
          entry.localId = record.targetSessionId
          entry.originalEvents = local.events
          entry.appendSuffix = shiftedSuffix
          entry.localBaselineEvents = local.events.length + shiftedSuffix.length
          entry.localHeader = local.header ?? null
          entry.markerPositions = markerPositions
        } else if (record.sync.mode === 'create') {
          // A rebuilt relationship for the same peer device and target root
          // reuses the old target session ID. If that session still exists and
          // the full incoming export extends it exactly (ignoring target-local
          // end-seed markers and their sequence offsets), append the delta
          // instead of raising session_id_conflict or creating a duplicate.
          let local = null
          try { local = await target.readSession(record.targetSessionId) } catch { local = null }
          if (local && Array.isArray(local.events) && local.events.length > 0) {
            const alignment = alignReusedSessionPrefix(local.events, parsed.events)
            if (!alignment) {
              throw fail('sync_target_session_diverged', `目标端已存在会话 ${record.targetSessionId}，但其历史与本次完整导出不一致，无法安全复用；请先清理该旧副本或恢复目标端状态。`)
            }
            const shiftedSuffix = remapSessionSeqBetween(
              parsed.events.slice(alignment.prefixLength),
              alignment.sourceMarkerPositions,
              alignment.markerPositions,
            )
            assertDenseSeqFrom(shiftedSuffix, local.events.length, record.targetSessionId)
            const writable = typeof target.canAppendSession === 'function'
              ? await target.canAppendSession(record.targetSessionId).catch(() => false)
              : true
            if (!writable) {
              throw fail('sync_target_session_not_writable', `目标端会话 ${record.targetSessionId} 当前不可安全追加；请停止使用目标端会话或清理旧副本后重试。`)
            }
            entry.action = 'append'
            entry.localId = record.targetSessionId
            entry.originalEvents = local.events
            entry.appendSuffix = shiftedSuffix
            entry.localBaselineEvents = local.events.length + entry.appendSuffix.length
            entry.localHeader = local.header ?? null
            entry.markerPositions = alignment.markerPositions
            entry.reusedSourceMarkerPositions = alignment.sourceMarkerPositions
          }
        } else {
          throw fail('invalid_sync_session_mode', '同步会话模式无效。')
        }
      } else if (record.returnLineageId && typeof record.returnBaselineEvents === 'number') {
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
      entry.appendSuffix = alignReusedSurfaceReplacements(
        remapStructuredIds(entry.appendSuffix, actualIdMap),
        entry.originalEvents,
      )
      entry.localEventsHash = hashJson([...entry.originalEvents, ...entry.appendSuffix])
    } else {
      entry.events = remapStructuredIds(entry.events, actualIdMap)
      entry.localEventsHash = hashJson(entry.events)
    }
    const parent = entry.header.parentSession
    if (parent && !availableIds.has(parent)) {
      const existingParent = entry.record?.sync ? await target.sessionExists(parent).catch(() => false) : false
      if (!existingParent) throw fail('session_parent_missing', `导入会话 ${entry.header.id} 的父会话 ${parent} 不在本次映射中。`)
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
    if (!group || !group.packages.some(entry => entry.root)) {
      // Incremental sync batches may contain only non-root or appended
      // sessions; their root workspace was created by the initial seed.
      const incrementalSync = Boolean(group && group.packages.some(entry => entry.record?.sync))
      if (!incrementalSync) throw fail('session_root_missing', `工作区「${workspace.title}」没有标记为根的可挂接会话。`)
    }
  }
  const archiveEntries = []
  const archiveSeen = new Set()
  const addArchiveEntry = entry => {
    if (archiveSeen.has(entry.targetSessionId)) throw fail('session_archive_duplicate', `会话归档状态被重复声明：${entry.targetSessionId}`)
    archiveSeen.add(entry.targetSessionId)
    archiveEntries.push(entry)
  }
  for (const workspace of manifest.workspaces ?? []) {
    for (const record of workspace.sessions ?? []) {
      if (typeof record.archived !== 'boolean') continue
      const pkg = packages.find(entry => entry.record === record)
      if (!pkg) continue
      addArchiveEntry({
        targetSessionId: pkg.action === 'append' ? pkg.localId : pkg.header.id,
        sourceSessionId: record.sourceSessionId,
        archived: record.archived,
      })
    }
    for (const change of workspace.sync?.archiveChanges ?? []) {
      addArchiveEntry({
        targetSessionId: change.targetSessionId,
        sourceSessionId: change.sourceSessionId,
        archived: change.archived === true,
      })
    }
  }
  return new SessionRestoreTransaction({ manifest, target, packages, idMap, workspaceGroups, attachments, archiveEntries })
}

export class SessionRestoreTransaction {
  constructor({ target, packages, idMap, workspaceGroups, attachments, archiveEntries = [] }) {
    this.target = target
    this.packages = packages
    this.idMap = idMap
    this.workspaceGroups = workspaceGroups
    this.attachments = attachments
    this.archiveEntries = archiveEntries
    this.state = { attached: [], createdSessions: [], appendedSessions: [], checkpoints: [], createdWorkspaces: [], createdAttachments: [], createdAttachmentKeys: [], archiveChanges: [], liveAppendedSessions: [] }
    this._rolledBack = false
  }

  async apply(options = {}) {
    const { target, state } = this
    const onProgress = typeof options === 'function' ? options : (options?.onProgress ?? (() => {}))
    const sessionsTotal = this.packages.length
    const attachmentsTotal = this.attachments.length
    let sessionsDone = 0
    let attachmentsDone = 0
    const report = (stage, extra = {}) => onProgress({
      phase: 'restoring',
      stage,
      sessionsDone,
      sessionsTotal,
      attachmentsDone,
      attachmentsTotal,
      ...extra,
    })
    report(attachmentsTotal > 0 ? 'attachments' : 'sessions')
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
      attachmentsDone += 1
      report('attachments')
    }
    report('sessions')
    // Persist complete logs before exposing any ID through workspace accounting.
    for (const entry of this.packages) {
      if (entry.action === 'append') continue
      const created = await target.createSession(entry.header, entry.events)
      entry.inheritedEventCount = Number.isInteger(created?.inheritedEventCount) ? created.inheritedEventCount : 0
      state.createdSessions.push(entry.header.id)
      sessionsDone += 1
      report('sessions')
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
    const appendPackages = this.packages.filter(entry => entry.action === 'append')
    const liveById = new Map()
    for (const entry of appendPackages) {
      let live = false
      if (typeof target.isSessionLive === 'function') {
        try { live = Boolean(await target.isSessionLive(entry.header.id)) } catch { live = false }
      }
      liveById.set(entry.header.id, live)
    }
    // Cold (persistence-handle) sessions first, then live Sessions. The target
    // DSH may legitimately have several sessions loaded (for example after a
    // restart with auto-resume); refusing to append more than one live session
    // makes such a relationship permanently unable to catch up. If a live
    // append or any later step fails, rollback marks every live Session that
    // already received events in this batch unsafe, so the target DSH must be
    // restarted before further live appends can touch them.
    const orderedAppendPackages = [...appendPackages]
      .sort((left, right) => Number(liveById.get(left.header.id)) - Number(liveById.get(right.header.id)))
    for (const entry of orderedAppendPackages) {
      const checkpoint = typeof target.checkpointSession === 'function' ? await target.checkpointSession(entry.header.id) : null
      if (checkpoint) state.checkpoints.push(checkpoint)
      state.appendedSessions.push(entry.header.id)
      const appendedEvents = entry.appendSuffix.length > 0
        ? await target.appendSession(entry.header.id, entry.appendSuffix)
        : []
      if (entry.appendSuffix.length > 0 && liveById.get(entry.header.id)) {
        state.liveAppendedSessions.push(entry.header.id)
      }
      // A live DSH Session.append() regenerates event envelopes (notably
      // `time`), so the persisted target log can differ from the prepared
      // suffix even though type/data/sequence are identical. The real bridge
      // returns the actual events; record the hash of those, otherwise every
      // following batch would compare the target against a hash it can never
      // reproduce (sync_target_session_diverged).
      if (Array.isArray(appendedEvents)) {
        if (appendedEvents.length !== entry.appendSuffix.length) {
          throw fail('sync_target_append_mismatch', `目标端会话 ${entry.header.id} 实际追加事件数量与预期不一致。`)
        }
        entry.localEventsHash = hashJson([...entry.originalEvents, ...appendedEvents])
      }
      sessionsDone += 1
      report('sessions')
    }
    for (const checkpoint of state.checkpoints) {
      try { await target.discardSessionCheckpoint?.(checkpoint) } catch {}
    }
    // Archive state lives in the DSH workspace registry, not in session logs.
    // Apply it only after every session event is durable so a failure here can
    // still roll the sessions and files back together.
    if (this.archiveEntries.length > 0) {
      if (typeof target.getArchivedSessionIds !== 'function' || typeof target.setSessionArchived !== 'function') {
        throw fail('session_archive_unavailable', '目标端 DSH 不支持读写会话归档状态，无法同步归档操作。')
      }
      const currentlyArchived = new Set((await target.getArchivedSessionIds()).map(String))
      for (const entry of this.archiveEntries) {
        const previous = currentlyArchived.has(entry.targetSessionId)
        if (previous === entry.archived) continue
        await target.setSessionArchived(entry.targetSessionId, entry.archived)
        state.archiveChanges.push({ targetSessionId: entry.targetSessionId, previous })
        if (entry.archived) currentlyArchived.add(entry.targetSessionId)
        else currentlyArchived.delete(entry.targetSessionId)
      }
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
          markerPositions: Array.isArray(entry.markerPositions) ? entry.markerPositions : [],
          sourceMarkerPositions: Array.isArray(entry.reusedSourceMarkerPositions)
            ? entry.reusedSourceMarkerPositions.slice()
            : Array.isArray(entry.record?.sync?.sourceMarkerPositions)
              ? entry.record.sync.sourceMarkerPositions.slice()
              : [],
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
    const errors = []
    // DSH does not expose a safe way to unload a live Session. If this batch
    // already appended to live Sessions before failing, their in-memory state
    // may now disagree with the restored on-disk checkpoint; block further
    // appends until the target DSH is restarted.
    for (const id of [...new Set(this.state.liveAppendedSessions ?? [])].reverse()) {
      try {
        if (typeof this.target.markSessionAppendUnsafe === 'function') {
          await this.target.markSessionAppendUnsafe(id)
        }
      } catch (error) {
        errors.push(`mark live session ${id} unsafe: ${error?.code ?? error?.message ?? 'failed'}`)
      }
    }
    errors.push(...await rollbackEntries({ target: this.target, state: this.state }))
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
