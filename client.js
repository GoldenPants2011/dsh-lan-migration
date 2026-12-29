/* Client half of the DSH LAN migration bundle. Plain lazy CJS factory, no JSX. */
window.__ModuleLoader__.load({
  id: 'dsh-lan-migration',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useState, useRef } = React
    const NS = 'lanMigration'

    const EN = {
      title: 'LAN migration',
      phaseBadge: 'Phase 1 · Experimental',
      subtitle: 'Dedicated migration operation panel. Open it from the sidebar LAN migration icon or Plugins → LAN migration. Inventory stays read-only; a transfer writes only to target paths you approve and only after the source user explicitly starts it.',
      readOnlyTitle: 'Phase 1 writes to the target only after explicit user approval and start',
      readOnlyBody: 'The target user chooses each target path, approves the plan, and opts in per workspace to conversation history. The source user then starts the migration. Source snapshots are frozen and hashed; target data is verified, backed up, restored, and rolled back on apply failure. Profiles, credentials, settings, and toolchains are not migrated; only explicitly selected conversation history and referenced attachments are included.',
      'sessionNotice.title': 'Migrations change the session environment',
      'sessionNotice.body': 'Conversation sessions are migrated and restored from the original machine into a new environment: the target assigns new session IDs and remaps working directories and structured paths. DSH prompt/model caches are not copied with the session, so cache hit rates can change in the new environment and the first continued turn may be slower than on the original machine.',
      errorTitle: 'Something needs attention',
      loading: 'Loading LAN migration…',
      'guide.title': 'How to run a transfer',
      'guide.step1': 'Prepare the receiver: click Start receiving and share the one-time pairing code.',
      'guide.step2': 'Initiator: enter the address and code to pair; the other side approves the pairing.',
      'guide.step3': 'Initiator: scan and send the read-only plan. The first side to send a plan becomes the Sender; the other side is the Receiver and approves it.',
      'guide.step4': 'Sender: click Start migration; both sides watch the job. For return sync, the other side sends a new plan and the roles swap.',
      'flow.roleLabel': 'Local',
      'flow.sender': 'Sender',
      'flow.receiver': 'Receiver',
      'flow.standby': 'Standby',
      'flow.standbyDesc': 'No active flow. Starting to receive only makes this machine available to pair; after pairing, the first side to send a read-only plan becomes the Sender.',
      'flow.standbyHint': 'Start receiving and pair first. Both sides stay on Standby until one side sends a read-only plan.',
      'flow.lockSender': 'Role locked: this machine is the Sender. Finish or cancel this flow before switching to Receiver.',
      'flow.lockReceiver': 'Role locked: this machine is the Receiver. Finish this flow before sending a return plan from this machine.',
      'flow.unlocked': 'Flow finished. Roles are unlocked; for return sync, the other side sends a new read-only plan.',
      'flow.senderDesc': 'This machine initiates the migration: pair → send the read-only plan → start after approval.',
      'flow.receiverDesc': 'This machine receives and restores: start receiving → approve pairing and the plan → watch the restore.',
      'flow.peer': 'Peer',
      'flow.noPeer': 'Not selected yet',
      'flow.roleHint': 'The terminal that sends the read-only plan first is the Sender; send/receive roles can only be swapped after the flow ends.',
      'flow.current': 'Current local flow',
      'flow.step.pair': 'Pair',
      'flow.step.firstPlan': 'One side sends plan',
      'flow.step.sendPlan': 'Send plan',
      'flow.step.planApproved': 'Plan approved',
      'flow.step.start': 'Start migration',
      'flow.step.complete': 'Migration complete',
      'flow.step.listenPair': 'Receive & pair',
      'flow.step.receivePlan': 'Receive plan',
      'flow.step.approvePlan': 'Approve plan',
      'flow.step.waitStart': 'Await start',
      'flow.step.restoreComplete': 'Restore complete',
      'flow.state.done': 'Done',
      'flow.state.current': 'In progress',
      'flow.state.pending': 'Upcoming',
      'flow.state.error': 'Needs attention',
      'flow.planRejected': 'The plan was rejected. The Sender can send a new plan.',
      'flow.planExpired': 'The plan expired. The Sender can send a new plan.',
      'flow.failed': 'The migration failed: {message}',
      'flow.cancelled': 'The migration was cancelled.',
      'flow.peerOffline': 'Peer offline: {device} is no longer reachable (DSH exited or stopped receiving). Local receiving was stopped and the panel was reset. Start DSH on the peer, then start receiving and pair again.',
      'flow.peerStopped': 'The peer {device} stopped the plan and reset its panel. This panel was reset as well.',
      'flow.unknownPeer': 'the peer',
      'flow.stopPlanHint': 'Stop the current pre-migration plan, notify the peer, stop local receiving, clear pairings and pending requests, and reset this panel to initial standby. Finished or failed job history is kept.',
      'flow.stopPlanBusy': 'A migration job is running. Wait for it to finish or cancel it before stopping the plan.',
      'actions.scan': 'Scan workspaces',
      'actions.rescan': 'Scan again',
      'actions.startListening': 'Start receiving',
      'actions.stopListening': 'Stop receiving',
      'actions.rotateCode': 'New code',
      'actions.copyCode': 'Copy code',
      'actions.scanLan': 'Scan LAN',
      'actions.useAddress': 'Use',
      'actions.pair': 'Pair with target',
      'actions.sendPlan': 'Send read-only plan',
      'actions.approvePair': 'Approve pairing',
      'actions.rejectPair': 'Reject',
      'actions.approvePlan': 'Approve read-only plan',
      'actions.rejectPlan': 'Reject plan',
      'actions.stopPlan': 'Stop plan',
      'actions.working': 'Working…',
      'actions.saveStorageRoots': 'Save staging roots',
      'notice.scanDone': 'Workspace inventory refreshed. Nothing was sent.',
      'notice.listening': 'Receiving is on. Only the selected LAN address is listening; pairing still needs your approval.',
      'notice.stopped': 'Receiving stopped and the one-time code was cleared.',
      'notice.codeRotated': 'A new one-time pairing code was generated. The old code no longer works.',
      'notice.discoveryDone': 'LAN scan finished. Discovery is only a hint; pairing still requires the code and approval.',
      'notice.pairSent': 'Pairing request sent. The target user must approve it in their own DSH window.',
      'notice.pairingApproved': 'Pairing approved for this DSH session.',
      'notice.pairingRejected': 'Pairing request rejected.',
      'notice.requestSent': 'Read-only plan sent. Waiting for the target user to confirm.',
      'notice.requestApproved': 'Plan approved. This is a recorded decision only; no files were transferred.',
      'notice.requestRejected': 'Plan rejected. Nothing was transferred.',
      'notice.migrationStarted': 'Migration started. Keep DSH open while the source snapshots, uploads, and the target verifies and restores.',
      'notice.migrationRetried': 'Migration retry requested. Upload resumes from the target offsets already received.',
      'notice.migrationCancelled': 'Cancellation requested. No new chunks will be sent.',
      'notice.codeCopied': 'Pairing code copied.',
      'notice.planStopped': 'Plan stopped. The panel has been reset to initial standby.',
      'notice.storageRootsSaved': 'Staging roots saved. New jobs will use the new directories.',
      'local.title': 'This machine',
      'local.listening': 'Receiving',
      'local.stopped': 'Not listening',
      'local.fingerprint': 'Runtime fingerprint',
      'local.platform': 'Platform',
      'local.listeningAt': 'Listening only on {address}',
      'local.discoveryOn': 'UDP discovery hint is on',
      'local.discoveryHint': 'UDP discovery hint is off',
      'local.pairingCode': 'One-time pairing code',
      'local.pairingCodeHint': 'Give this code to the source user. It works once, expires automatically, and never grants approval by itself.',
      'local.codeExpires': 'Valid until {time}',
      'local.listenHint': 'Receiving is off by default. Starting it binds only the LAN interface you choose. The source user must enter your code, and you must approve the pairing here.',
      'local.storageRootsTitle': 'Staging root directories',
      'local.storageRootsHint': 'Snapshot generation and receive staging roots. Leave a field empty and save to restore its default. Changes apply to new jobs; running or resumable jobs keep their current directory.',
      'local.interface': 'LAN interface',
      'local.port': 'Port',
      'local.noInterfaces': 'No private LAN IPv4 interface was found. Connect to a LAN, then reopen this tab.',
      'local.chooseInterface': 'Choose an interface',
      'discover.title': 'Find a target',
      'discover.subtitle': 'Start receiving on the other machine first, then scan or enter its address and pairing code.',
      'discover.scanning': 'Scanning…',
      'discover.noDevices': 'No DSH migration listeners found yet (they must be receiving). You can still enter the address manually.',
      'discover.manualTitle': 'Pair by address',
      'discover.address': 'IP address',
      'discover.port': 'Port',
      'discover.code': 'One-time pairing code',
      'discover.addressPlaceholder': '192.168.1.20',
      'discover.codePlaceholder': 'XXXX-XXXX-XXXX-XXXX-XXXX-XXXX',
      'discover.foundAt': 'from {address}',
      'discover.pairingHint': 'Only private LAN or loopback IPv4 literals are accepted. Pairing is protected by X25519 and a high-entropy one-time code; a human must still approve it on the target.',
      'pairs.title': 'Targets paired from this machine',
      'pairs.empty': 'No outgoing pairing yet.',
      'pairs.current': 'Active',
      'pairs.sendPending': 'Sending plan…',
      'pendingPairs.title': 'Pairing requests for you',
      'pendingPairs.subtitle': 'These requests come from a device that knows your one-time code. Only you can approve them here.',
      'pendingPairs.from': 'Device',
      'pendingPairs.address': 'LAN source',
      'pendingPairs.requestedAt': 'Requested',
      'pendingPairs.trustedTitle': 'Approved pairings',
      'pendingPairs.nonePending': 'No pairing is waiting for your approval.',
      'inventory.title': 'Registered workspaces · read-only inventory',
      'inventory.subtitle': 'Discovered from the live DSH workspace registry, including non-Git folders. Only directory names and file metadata are read; file contents are never opened.',
      'inventory.scanning': 'Counting files and sizes without reading contents…',
      'inventory.empty': 'No inventory yet. Scan workspaces to preview what could be selected later. This does not create a request or send anything.',
      'inventory.workspaceCount': 'Workspaces',
      'inventory.scannedSize': 'Total scanned',
      'inventory.scannedFiles': 'Files scanned',
      'inventory.planSize': 'Default plan size',
      'inventory.planFiles': 'Default plan files',
      'inventory.scannedAt': 'Scan finished {time} · policy {policy}',
      'inventory.colEntry': 'Entry',
      'inventory.colSize': 'Size',
      'inventory.colFiles': 'Files',
      'inventory.git': 'Git repository',
      'inventory.hasOptional': 'Has opt-in large folder',
      'inventory.optional': 'Opt-in',
      'inventory.defaultExcluded': 'Not in default plan',
      'inventory.files': '{count} files',
      'inventory.sessions': '{count} sessions',
      'inventory.topLevelTitle': 'Top-level entries on the source',
      'inventory.excludedTitle': 'Excluded by default (metadata only)',
      'inventory.excludedNone': 'No excluded entries found at this level.',
      'inventory.optionalHint': 'Large folders such as _work are listed separately and stay out of the default plan. You can opt them in later on the target approval card.',
      'inventory.missing': 'Directory is missing or unavailable; it is reported, not created.',
      'inventory.warnings': '{count} scan warnings; some entries could not be read.',
      'inventory.truncated': 'Scan limit reached; counts are partial.',
      'inventory.additional': 'Additional directory',
      'inventory.primary': 'Primary directory',
      'inventory.moreExclusions': 'Nested exclusions counted',
      'incoming.title': 'Migration requests for you',
      'incoming.subtitle': 'Every request is bound to its paired device, request ID, and plan hash. Only you can approve, reject, or change the selection here.',
      'incoming.empty': 'No migration request yet. After pairing is approved, the source can send a read-only plan.',
      'incoming.source': 'From',
      'incoming.receivedAt': 'Received {time}',
      'incoming.planHash': 'Plan hash',
      'incoming.expected': '{workspaces} workspaces · {size} · {files} files by default',
      'incoming.readOnlyNote': 'Approving below only stores your selection. It does not start a transfer.',
      'incoming.phase1Note': 'Approval authorizes the mapping below. Files are written and selected conversation history is rebuilt only after the source user clicks Start migration. Existing files are backed up; existing Git repositories are never replaced, and conversation history is always imported under new session IDs without overwriting existing sessions.',
      'incoming.includeWorkspace': 'Include workspace',
      'incoming.includeSessions': 'Migrate conversation history ({count})',
      'incoming.returnSource': 'Return sync from a previous migration. It writes back to the original local workspace; remote versions overwrite after backup. Unchanged original sessions receive the remote suffix; diverged sessions become new local branches.',
      'incoming.sessionChild': 'Child session',
      'incoming.sessionHint': 'Off by default. When checked, full DSH conversation logs for this workspace and their child sessions are encrypted, imported under new session IDs, and attached to the target workspace. Credentials, settings, and provider keys are not copied. Paths quoted inside historical messages remain as historical text.',
      'incoming.includeOptional': 'Include opt-in large folder',
      'incoming.optionalDefaultOff': 'off by default',
      'incoming.targetExists': 'Target path exists',
      'incoming.targetMissing': 'Target path does not exist yet',
      'incoming.targetNotDirectory': 'Target path exists but is not a directory',
      'incoming.decisionTitle': 'Recorded decision',
      'incoming.decisionApproved': 'You approved this read-only plan.',
      'incoming.decisionRejected': 'You rejected this plan.',
      'incoming.decisionSelected': 'Selected: {workspaces} workspaces · {size} · {files} files · {sessions} conversations',
      'incoming.decisionApprovedHash': 'Approved selection hash',
      'incoming.expired': 'This request expired before a decision was made.',
      'incoming.moreDetails': 'Show directories, large folders, and exclusions',
      'incoming.willBeExcluded': 'Excluded from this selection',
      'incoming.noWorkspaceSelected': 'Select at least one workspace to approve.',
      'incoming.listeningRequired': 'Receiving is stopped. Keep receiving on so your decision can be returned to the source.',
      'incoming.selectionPreview': 'Current selection: {workspaces} workspaces · {size} · {files} files · {sessions} conversations',
      'incoming.expiresAt': 'Decision window ends {time}',
      'incoming.targetPath': 'Target path on this machine',
      'incoming.targetPathPlaceholder': 'D:\\Restored\\my-workspace',
      'incoming.targetPathRequired': 'Enter an absolute target path for every included workspace before approving.',
      'incoming.targetPathHint': 'Must be an absolute non-root path outside the plugin data directory. For a workspace containing a nested Git repository, the repository path must not already exist on the target.',
      'outgoing.title': 'Requests sent by this machine',
      'outgoing.subtitle': 'These are encrypted plans sent to approved targets and the decisions returned by their users.',
      'outgoing.target': 'Target',
      'outgoing.sentAt': 'Sent {time}',
      'outgoing.error': 'Last status check: {message}',
      'outgoing.decisionApproved': 'Target approved {workspaces} workspaces · {size} · {files} files · {sessions} conversations.',
      'outgoing.decisionRejected': 'Target rejected this plan.',
      'outgoing.noTransfer': 'Reminder: this plan targets real workspace paths. Files are written only when the source user starts the migration; existing Git repositories are never replaced.',
      'outgoing.included': 'Included',
      'outgoing.selectedOptionals': 'Selected opt-in folders: {names}',
      'outgoing.awaitingStart': 'The target user approved this plan and its target paths. No files have been written yet. Start the migration from this machine when ready.',
      'outgoing.startedNote': 'Migration job created. See “Migration jobs and progress” below for live status.',
      'outgoing.startMigration': 'Start migration',
      'outgoing.retryMigration': 'Retry transfer',
      'outgoing.cancelMigration': 'Cancel migration',
      'outgoing.starting': 'Starting…',
      'outgoing.expired': 'The request expired before a decision was returned.',
      'dirs.snapshotSource': 'Snapshot source directory',
      'dirs.snapshotReceive': 'Snapshot receive directory',
      'dirs.senderSide': 'on the sending machine',
      'dirs.receiverSide': 'on the receiving machine',
      'dirs.notChosen': 'Not chosen yet',
      'dirs.storageRoot': 'Snapshot and receive staging root',
      'dirs.storageSource': 'Snapshot storage directory',
      'dirs.storageReceive': 'Receive staging directory',
      'jobs.title': 'Migration jobs and progress',
      'jobs.subtitle': 'Source jobs show freeze, snapshot, upload, and verification. Target jobs appear when the source starts and end with a verified restore, rollback, or failure.',
      'jobs.empty': 'No migration job has been started yet.',
      'jobs.direction.outgoing': 'Source · sending',
      'jobs.direction.incoming': 'Target · receiving and restoring',
      'jobs.progress': '{done} of {total} · {percent}%',
      'jobs.blobs': '{done} / {total} blobs',
      'jobs.files': '{done} files snapshotted',
      'jobs.filesRestored': '{done} / {total} files restored',
      'jobs.waitingBytes': 'Preparing snapshot…',
      'jobs.resultDone': 'Restore completed: {workspaces} workspaces, {files} files, {repos} Git repositories, {sessions} conversation sessions. Backup: {backup}',
      'jobs.resultFailed': 'Target restore failed ({code}); rollback: {rollback}. Backup: {backup}',
      'jobs.resultFailedNoBackup': 'Target restore failed before writing ({code}). Nothing was applied.',
      'jobs.error': '{code}: {message}',
      'jobs.quiesceNote': 'Plugin-level quiesce is active. External programs are not frozen; snapshot aborts if a file changes while being read.',
      'jobs.quiesceTitle': 'Source snapshot in progress',
      'jobs.doneNote': 'Source snapshot was removed after success. Target backups remain for manual recovery.',
      'jobs.sessionMapping': 'Session ID remapping ({count})',
      'jobs.sessionMappingMore': '… {count} more mappings are stored in session-mapping.json on the target.',
      'jobs.cancelDuringVerify': 'The target is verifying or restoring; this phase cannot be interrupted from the source.',
      'jobs.metrics.outgoing': 'Snapshot {snapshot} · Upload {upload} · Target {target}',
      'jobs.metrics.uploadStats': 'Upload {speed} · {chunks} chunks · avg {avg}/chunk · retries {failed}',
      'jobs.metrics.target': 'Target: verify {verify} · materialize {materialize} · apply {apply}',
      'jobs.metrics.incoming': 'Receive {receive} · Verify {verify} · Materialize {materialize} · Apply {apply}',
      'jobs.metrics.receiveStats': 'Receive {speed} · {chunks} chunks · avg {avg}/chunk',
      'jobStatus.queued': 'Queued',
      'jobStatus.freezing': 'Freezing source',
      'jobStatus.snapshotting': 'Snapshotting',
      'jobStatus.uploading': 'Encrypting and uploading',
      'jobStatus.verifying': 'Verifying / restoring on target',
      'jobStatus.restoring': 'Restoring on target',
      'jobStatus.done': 'Done',
      'jobStatus.failed': 'Failed',
      'jobStatus.cancelled': 'Cancelled',
      'jobStatus.cancelling': 'Cancelling…',
      'jobStatus.receiving': 'Receiving',
      'reqStatus.pending_target': 'Waiting for target user',
      'reqStatus.awaiting_user': 'Waiting for target user',
      'reqStatus.approved': 'Approved · read-only',
      'reqStatus.rejected': 'Rejected',
      'reqStatus.expired': 'Expired',
      'reqStatus.failed': 'Failed',
      'pairStatus.awaiting_target_approval': 'Waiting for target approval',
      'pairStatus.approved': 'Paired',
      'pairStatus.rejected': 'Rejected',
      'pairStatus.expired': 'Expired',
      'exclusions.private_material': 'Private material / keys',
      'exclusions.credentials': 'Credentials / env files',
      'exclusions.machine_local': 'Machine-local config',
      'exclusions.git_metadata': 'Git metadata (future bundle/patch)',
      'exclusions.cache': 'Rebuildable cache',
      'exclusions.runtime_state': 'Runtime state',
      'exclusions.dependencies': 'Dependencies (reinstall later)',
      'exclusions.build_output': 'Build output',
      'exclusions.temporary': 'Temporary / autosave files',
      'exclusions.reparse_point': 'Symlink / junction (not followed)',
      'exclusions.special_file': 'Special file',
      'platform.win32': 'Windows',
      'platform.darwin': 'macOS',
      'platform.linux': 'Linux',
      'err.target_unreachable': 'Could not reach the target. Check that it is receiving on the same LAN and the address/port are correct.',
      'err.pairing_code_incorrect': 'That pairing code is incorrect or expired. Check the code on the target and try a fresh one.',
      'err.pairing_expired': 'The pairing expired or the target no longer recognizes it. Pair again.',
      'err.pairing_not_approved': 'The target user has not approved this pairing yet.',
      'err.pairing_not_pending': 'That pairing was already handled or expired.',
      'err.request_not_pending': 'That request was already handled or expired.',
      'err.invalid_pairing_code': 'Enter the full 6-group pairing code shown on the target.',
      'err.invalid_target_address': 'Enter a private LAN or loopback IPv4 address.',
      'err.invalid_target_port': 'Enter a valid target port.',
      'err.invalid_bind_address': 'Choose a local LAN interface first.',
      'err.invalid_port': 'Enter a valid listening port.',
      'err.listen_failed': 'The selected address and port could not be opened. Try another port.',
      'err.not_listening': 'Start receiving first.',
      'err.invalid_selection': 'The selection could not be applied. Review the workspace and large-folder checkboxes.',
      'err.empty_selection': 'Select at least one workspace before approving.',
      'err.rate_limited': 'Too many attempts in a short time. Wait a minute and try again.',
      'err.pairing_closed': 'The target is not receiving right now.',
      'err.invalid_target_response': 'The target returned an invalid handshake. Make sure both machines run the same plugin version.',
      'err.target_rejected': 'The target rejected the request.',
      'err.unsupported_protocol': 'The two plugin versions use different protocols. Install the same version on both machines.',
      'err.transport': 'DSH could not deliver the action to the Host. Check the connection and try again.',
      'err.copyFailed': 'Copy failed. Select the code and copy it manually.',
      'err.operationFailed': 'The action did not finish. Try again or check the DSH log.',
      'err.invalidRequest': 'The action parameters were incomplete or invalid.',
      'err.tampered': 'The target response did not pass authentication. The request was not applied.',
      'err.invalidTargetPath': 'Enter a valid absolute target path outside the plugin data directory; a drive/filesystem root is not allowed.',
      'err.multipleDirectories': 'This workspace environment contains multiple directories; Phase 1 supports only a single primary directory.',
      'err.requestNotApproved': 'The target user has not approved this migration request, or its approval no longer matches the plan.',
      'err.quiesceTimeout': 'Timed out waiting for active sessions to become idle. No session was cancelled. Retry when this conversation is idle.',
      'err.quiesceBusy': 'Another migration snapshot is already freezing this Host, or quiesce is unavailable.',
      'err.migrationBusy': 'This machine already has a migration job running. Wait for it to finish or cancel it.',
      'err.migrationExists': 'This migration job has already been started.',
      'err.migrationNotActive': 'That migration job is not running.',
      'err.retryUnavailable': 'This failure cannot be resumed in the current Host session. Create a new request after checking the target.',
      'err.roleLockedReceiver': 'This machine is the Receiver in an active flow. Finish it before sending, starting, or retrying a return plan.',
      'err.roleLockedSender': 'The other machine is the Sender in an active flow and does not accept a reverse plan right now. Wait for its flow to finish, then try again.',
      'err.sendInProgress': 'This machine is already sending a read-only plan. Wait for it to finish and try again.',
      'err.gitUnavailable': 'Git is not available to the process performing the snapshot or restore. Install Git or set DSH_GIT_EXECUTABLE, then retry with a new request.',
      'err.gitUnsupported': 'This Git repository uses a layout Phase 1 does not support yet (workspace-root repository, submodules, or an empty repository).',
      'err.gitSensitive': 'A Git repository tracks a default-excluded sensitive path. The snapshot was stopped before uploading its history; remove or untrack that path first.',
      'err.snapshotChanged': 'A source file changed while its snapshot was being read, or disappeared. Retry when external writers have stopped.',
      'err.targetGitExists': 'A Git repository already exists at the approved target path. Phase 1 never overwrites existing Git repositories; choose a new target path and request approval again.',
      'err.targetPathConflict': 'A target path conflicts with an existing non-directory, symlink, or unsafe root. Nothing was overwritten.',
      'err.transferTooLarge': 'The snapshot exceeds this target\'s transfer size or file-count limit.',
      'err.chunkRejected': 'The target rejected a data chunk. Retry if the job is resumable; otherwise create a new request.',
      'err.manifestRejected': 'The target could not verify the migration manifest. Confirm both sides run compatible versions, then retry; a resumable job reuses the existing snapshot.',
      'err.transferMismatch': 'The migration job ID does not match the approved plan. Send a new read-only plan and try again.',
      'err.invalidStorageRoot': 'Enter an absolute staging directory that is not a disk root and not the plugin data directory itself.',
      'err.invalidStorageRoots': 'Staging root settings are invalid.',
      'err.storageRootOverlap': 'Snapshot generation and receive staging roots cannot be the same or contain each other.',
      'err.storageRootUnusable': 'The staging directory could not be created or written. Choose another directory.',
      'err.snapshotRootInsideSource': 'The snapshot staging root cannot be inside a workspace being snapshotted. Change it in the panel and retry.',
      'err.transferRootInsideTarget': 'The receive staging root cannot be inside a restore target directory. Change it in the panel and retry.',
    }

    const ZH = {
      title: '局域网迁移',
      phaseBadge: 'Phase 1 · 实验版',
      subtitle: '独立的迁移操作面板。点击侧边栏“局域网迁移”图标或 Plugins → 局域网迁移 即可打开。盘点保持只读；只有你批准目标路径且发起端用户显式开始后，才会写入目标端。',
      readOnlyTitle: 'Phase 1 仅在用户明确批准并开始后写入目标端',
      readOnlyBody: '目标端用户选择每个目标路径、批准计划，并逐工作区选择是否迁移历史会话；随后由发起端用户点击开始。源端冻结并哈希快照；目标端校验、备份、恢复，应用阶段失败会回滚。不迁移 profile、凭据、设置或工具链；只包含明确勾选的历史会话及其引用到的附件。',
      'sessionNotice.title': '迁移会改变会话（session）环境',
      'sessionNotice.body': '历史会话会从原终端迁移并恢复到新环境中：目标端会重新生成会话 ID，并重新映射工作目录与结构化路径。DSH 的提示词/模型等缓存不会随会话复制，因此新环境中的缓存命中率会发生变化，恢复后的首次继续对话可能比原终端慢。',
      errorTitle: '需要注意',
      loading: '正在加载局域网迁移…',
      'guide.title': '使用流程',
      'guide.step1': '准备接收的一端：点击“开始接收”，把一次性配对码交给对端。',
      'guide.step2': '发起配对的一端：填写地址与配对码发起配对；对端批准配对。',
      'guide.step3': '发起端：扫描并发送只读计划。先发送只读计划的一方成为发送端，对端成为接收端并批准计划。',
      'guide.step4': '发送端：点击“开始迁移”，双方查看任务进度。回传时由另一方发送新计划，发送端与接收端互换。',
      'flow.roleLabel': '本机',
      'flow.sender': '发送端',
      'flow.receiver': '接收端',
      'flow.standby': '待命',
      'flow.standbyDesc': '当前没有进行中的流程。开启接收只表示本机可被配对；配对后，先发送只读计划的一方成为发送端。',
      'flow.standbyHint': '可先开启接收并完成配对；发送计划前，双方都保持待命。',
      'flow.lockSender': '角色已锁定：本机为发送端，流程结束前不能切换到接收端。',
      'flow.lockReceiver': '角色已锁定：本机为接收端，流程结束前不能发起反向计划。',
      'flow.unlocked': '流程已结束，角色已解锁；需要回传时，由另一方发送新的只读计划。',
      'flow.senderDesc': '本机发起迁移：完成配对 → 发送只读计划 → 对端批准后开始。',
      'flow.receiverDesc': '本机接收并恢复：开启接收 → 批准配对与计划 → 查看恢复结果。',
      'flow.peer': '当前对端',
      'flow.noPeer': '尚未选择对端',
      'flow.roleHint': '先发送只读计划的终端为发送端；流程结束后才可互换收发角色。',
      'flow.current': '本机当前流程',
      'flow.step.pair': '配对',
      'flow.step.firstPlan': '一方发送计划',
      'flow.step.sendPlan': '发送计划',
      'flow.step.planApproved': '对端批准',
      'flow.step.start': '开始迁移',
      'flow.step.complete': '迁移完成',
      'flow.step.listenPair': '接收并配对',
      'flow.step.receivePlan': '收到计划',
      'flow.step.approvePlan': '批准计划',
      'flow.step.waitStart': '等待开始',
      'flow.step.restoreComplete': '恢复完成',
      'flow.state.done': '已完成',
      'flow.state.current': '进行中',
      'flow.state.pending': '待完成',
      'flow.state.error': '需处理',
      'flow.planRejected': '计划被拒绝，发送端可重新发送计划。',
      'flow.planExpired': '计划已过期，发送端可重新发送计划。',
      'flow.failed': '迁移失败：{message}',
      'flow.cancelled': '迁移已取消。',
      'flow.peerOffline': '对端已离线：{device} 已不可达（DSH 已退出或已停止接收）。本机已停止接收并重置面板；请在对端启动 DSH 后重新开始接收并配对。',
      'flow.peerStopped': '对端 {device} 已停止计划并重置了面板；本机面板已同步重置。',
      'flow.unknownPeer': '未知设备',
      'flow.stopPlanHint': '停止当前待迁移计划并通知对端，停止本机接收、清除配对和待迁移请求，把本面板重置到初始待命；已完成或失败的任务历史保留。',
      'flow.stopPlanBusy': '迁移任务正在运行；请等待任务完成或先取消迁移，再停止计划。',
      'actions.scan': '扫描工作区',
      'actions.rescan': '重新扫描',
      'actions.startListening': '开始接收',
      'actions.stopListening': '停止接收',
      'actions.rotateCode': '换一个配对码',
      'actions.copyCode': '复制配对码',
      'actions.scanLan': '扫描局域网',
      'actions.useAddress': '使用',
      'actions.pair': '发起配对',
      'actions.sendPlan': '发送只读计划',
      'actions.approvePair': '批准配对',
      'actions.rejectPair': '拒绝',
      'actions.approvePlan': '批准只读计划',
      'actions.rejectPlan': '拒绝计划',
      'actions.stopPlan': '停止计划',
      'actions.working': '处理中…',
      'actions.saveStorageRoots': '保存暂存目录',
      'notice.scanDone': '工作区盘点已刷新，没有发送任何内容。',
      'notice.listening': '接收已开启。只监听所选局域网地址；配对仍需要你本人批准。',
      'notice.stopped': '接收已停止，一次性配对码已清除。',
      'notice.codeRotated': '已生成新的一次性配对码，旧码立即失效。',
      'notice.discoveryDone': '局域网扫描完成。发现结果只是提示，配对仍需配对码与你本人批准。',
      'notice.pairSent': '配对请求已发送。目标端用户必须亲自在 DSH 窗口中批准。',
      'notice.pairingApproved': '已在本次 DSH 会话中批准该配对。',
      'notice.pairingRejected': '已拒绝该配对请求。',
      'notice.requestSent': '只读计划已发送，等待目标端用户确认。',
      'notice.requestApproved': '计划已批准。这里只记录决策，没有传输任何文件。',
      'notice.requestRejected': '计划已拒绝，没有传输任何内容。',
      'notice.migrationStarted': '迁移已开始，请保持 DSH 开启，直到源端快照、上传以及目标端校验恢复完成。',
      'notice.migrationRetried': '已请求重试，将从目标端已接收的偏移继续上传。',
      'notice.migrationCancelled': '已请求取消，正在停止后续分块发送。',
      'notice.codeCopied': '配对码已复制。',
      'notice.planStopped': '计划已停止，面板已重置到初始待命。',
      'notice.storageRootsSaved': '暂存根目录已保存；新任务将使用新目录。',
      'local.title': '本机',
      'local.listening': '接收中',
      'local.stopped': '未监听',
      'local.fingerprint': '运行时指纹',
      'local.platform': '平台',
      'local.listeningAt': '仅在 {address} 上监听',
      'local.discoveryOn': 'UDP 发现提示已开启',
      'local.discoveryHint': 'UDP 发现提示已关闭',
      'local.pairingCode': '一次性配对码',
      'local.pairingCodeHint': '把此码交给发起端用户。仅可使用一次、会自动过期，本身并不代表批准。',
      'local.codeExpires': '有效至 {time}',
      'local.listenHint': '接收默认关闭。开启后只绑定你选择的局域网网卡。发起端用户输入配对码后，仍需你在这里亲自批准配对。',
      'local.storageRootsTitle': '暂存根目录设置',
      'local.storageRootsHint': '快照生成与接收暂存根目录。留空保存即恢复该目录默认值。修改对新任务生效；正在进行或可续传的任务继续使用原目录。',
      'local.interface': '局域网网卡',
      'local.port': '端口',
      'local.noInterfaces': '没有找到私有局域网的 IPv4 网卡。请先连接局域网，再重新打开此标签页。',
      'local.chooseInterface': '选择网卡',
      'discover.title': '发现目标',
      'discover.subtitle': '先在另一台机器上开启接收，然后扫描局域网，或手动填写地址与配对码。',
      'discover.scanning': '扫描中…',
      'discover.noDevices': '暂未发现正在接收的 DSH 迁移插件，仍可手动输入地址。',
      'discover.manualTitle': '按地址配对',
      'discover.address': 'IP 地址',
      'discover.port': '端口',
      'discover.code': '一次性配对码',
      'discover.addressPlaceholder': '192.168.1.20',
      'discover.codePlaceholder': 'XXXX-XXXX-XXXX-XXXX-XXXX-XXXX',
      'discover.foundAt': '来自 {address}',
      'discover.pairingHint': '只接受私有局域网或本机回环的 IPv4 字面地址。配对通道使用 X25519 和高熵一次性配对码保护；目标端仍必须由人批准。',
      'pairs.title': '本机已发起配对的目标',
      'pairs.empty': '尚未向任何目标发起配对。',
      'pairs.current': '当前生效',
      'pairs.sendPending': '正在发送计划…',
      'pendingPairs.title': '需要你确认的配对',
      'pendingPairs.subtitle': '这些设备已经知道你的一次性配对码，但只有你能在这里批准它们。',
      'pendingPairs.from': '设备',
      'pendingPairs.address': '局域网来源',
      'pendingPairs.requestedAt': '请求时间',
      'pendingPairs.trustedTitle': '已批准的配对',
      'pendingPairs.nonePending': '目前没有等待你批准的配对。',
      'inventory.title': '已注册工作区 · 只读盘点',
      'inventory.subtitle': '从 DSH 实时工作区注册表发现，包括非 Git 目录。只读取目录名和文件元数据，从不打开文件内容。',
      'inventory.scanning': '正在统计文件数、体积与排除项，不读取内容…',
      'inventory.empty': '尚无盘点结果。扫描工作区可预览以后可能选择的迁移内容；这不会创建请求，也不会发送任何内容。',
      'inventory.workspaceCount': '工作区',
      'inventory.scannedSize': '扫描总量',
      'inventory.scannedFiles': '扫描文件数',
      'inventory.planSize': '默认计划体积',
      'inventory.planFiles': '默认计划文件数',
      'inventory.scannedAt': '扫描完成于 {time} · 策略 {policy}',
      'inventory.colEntry': '条目',
      'inventory.colSize': '大小',
      'inventory.colFiles': '文件数',
      'inventory.git': 'Git 仓库',
      'inventory.hasOptional': '含需单独勾选的大目录',
      'inventory.optional': '需单独勾选',
      'inventory.defaultExcluded': '未进入默认计划',
      'inventory.files': '{count} 个文件',
      'inventory.sessions': '{count} 个会话',
      'inventory.topLevelTitle': '发起端顶层条目',
      'inventory.excludedTitle': '默认排除项（仅元数据）',
      'inventory.excludedNone': '这一层没有发现被排除的条目。',
      'inventory.optionalHint': '像 _work 这样的大目录会单独列出，不进入默认计划。后续可在目标端批准卡片中显式勾选。',
      'inventory.missing': '目录不存在或不可用；只报告，不会创建。',
      'inventory.warnings': '{count} 条扫描警告；部分条目未能读取。',
      'inventory.truncated': '已达到扫描上限，计数可能不完整。',
      'inventory.additional': '附加目录',
      'inventory.primary': '主目录',
      'inventory.moreExclusions': '嵌套排除计数',
      'incoming.title': '需要你确认的迁移请求',
      'incoming.subtitle': '每个请求都绑定已配对设备、请求 ID 和计划哈希。只有你能在这里批准、拒绝或修改选择。',
      'incoming.empty': '尚无迁移请求。配对获批后，发起端可以发送只读计划。',
      'incoming.source': '来源',
      'incoming.receivedAt': '接收于 {time}',
      'incoming.planHash': '计划哈希',
      'incoming.expected': '{workspaces} 个工作区 · 默认 {size} · {files} 个文件',
      'incoming.readOnlyNote': '在下方批准只记录你的选择，不会开始传输。',
      'incoming.phase1Note': '批准将授权下方路径映射；只有发起端用户点击“开始迁移”后才会写文件并重建已勾选的历史会话。已有文件会先备份，已有 Git 仓库绝不覆盖；历史会话始终使用新 ID 导入，不覆盖已有会话。',
      'incoming.includeWorkspace': '包含此工作区',
      'incoming.includeSessions': '同时迁移历史会话（{count} 个）',
      'incoming.returnSource': '这是此前迁移的回传。将写回本机原始工作区：远端版本在先备份后覆盖；本机未继续的原会话追加远端新事件，已分叉的会话新建本机分支。',
      'incoming.sessionChild': '子会话',
      'incoming.sessionHint': '默认不勾选。勾选后会加密迁移该工作区及其子会话的完整 DSH 会话日志，在目标端使用新会话 ID 重建并挂入目标工作区。不复制凭据、设置或模型密钥；历史消息中引用的旧路径仍作为历史文本保留。',
      'incoming.includeOptional': '包含需单独勾选的大目录',
      'incoming.optionalDefaultOff': '默认不选',
      'incoming.targetExists': '目标端路径已存在',
      'incoming.targetMissing': '目标端路径尚不存在',
      'incoming.targetNotDirectory': '目标端路径存在但不是目录',
      'incoming.decisionTitle': '已记录的决策',
      'incoming.decisionApproved': '你批准了这份只读计划。',
      'incoming.decisionRejected': '你拒绝了这份计划。',
      'incoming.decisionSelected': '已选择：{workspaces} 个工作区 · {size} · {files} 个文件 · {sessions} 个会话',
      'incoming.decisionApprovedHash': '批准选择哈希',
      'incoming.expired': '此请求在决策前已过期。',
      'incoming.moreDetails': '展开目录、大目录与排除项',
      'incoming.willBeExcluded': '不包含在当前选择中',
      'incoming.noWorkspaceSelected': '批准前至少选择一个工作区。',
      'incoming.listeningRequired': '接收已停止。请保持接收开启，决策才能回传给发起端。',
      'incoming.selectionPreview': '当前选择：{workspaces} 个工作区 · {size} · {files} 个文件 · {sessions} 个会话',
      'incoming.expiresAt': '决策有效期至 {time}',
      'incoming.targetPath': '本机目标路径',
      'incoming.targetPathPlaceholder': 'D:\\迁移恢复\\我的工作区',
      'incoming.targetPathRequired': '批准前，请为每个纳入迁移的工作区填写绝对目标路径。',
      'incoming.targetPathHint': '必须是插件数据目录之外的绝对非根路径。若工作区含嵌套 Git 仓库，仓库对应的目标路径必须尚不存在。',
      'outgoing.title': '本机发出的请求',
      'outgoing.subtitle': '这里显示发往已配对目标的加密计划，以及目标端用户返回的决策。',
      'outgoing.target': '目标',
      'outgoing.sentAt': '发送于 {time}',
      'outgoing.error': '最近一次状态检查：{message}',
      'outgoing.decisionApproved': '目标端批准了 {workspaces} 个工作区 · {size} · {files} 个文件 · {sessions} 个会话。',
      'outgoing.decisionRejected': '目标端拒绝了这份计划。',
      'outgoing.noTransfer': '提醒：该计划会写入真实工作区路径。只有发起端用户点击开始迁移后才会写入；已有 Git 仓库不会被替换。',
      'outgoing.included': '已包含',
      'outgoing.selectedOptionals': '已勾选的大目录：{names}',
      'outgoing.awaitingStart': '目标端用户已批准计划与目标路径，但尚未写入任何文件。准备好后请在本机点击“开始迁移”。',
      'outgoing.startedNote': '迁移任务已创建，请在下方“迁移任务与进度”查看实时状态。',
      'outgoing.startMigration': '开始迁移',
      'outgoing.retryMigration': '重试续传',
      'outgoing.cancelMigration': '取消迁移',
      'outgoing.starting': '正在开始…',
      'outgoing.expired': '请求在返回决策前已过期。',
      'dirs.snapshotSource': '快照生成目录',
      'dirs.snapshotReceive': '快照接收目录',
      'dirs.senderSide': '发送端本机',
      'dirs.receiverSide': '接收端本机',
      'dirs.notChosen': '尚未填写',
      'dirs.storageRoot': '快照与接收暂存根目录',
      'dirs.storageSource': '快照生成暂存目录',
      'dirs.storageReceive': '快照接收暂存目录',
      'jobs.title': '迁移任务与进度',
      'jobs.subtitle': '发起端任务显示冻结、快照、上传和校验；发起端开始后目标端出现接收与恢复任务，最终显示恢复成功、回滚或失败。',
      'jobs.empty': '尚未开始任何迁移任务。',
      'jobs.direction.outgoing': '发起端 · 发送',
      'jobs.direction.incoming': '目标端 · 接收并恢复',
      'jobs.progress': '{done} / {total} · {percent}%',
      'jobs.blobs': '{done} / {total} 个 blob',
      'jobs.files': '已快照 {done} 个文件',
      'jobs.filesRestored': '已恢复 {done} / {total} 个文件',
      'jobs.waitingBytes': '正在准备快照…',
      'jobs.resultDone': '恢复完成：{workspaces} 个工作区、{files} 个文件、{repos} 个 Git 仓库、{sessions} 个会话。备份位置：{backup}',
      'jobs.resultFailed': '目标端恢复失败（{code}）；回滚：{rollback}。备份位置：{backup}',
      'jobs.resultFailedNoBackup': '目标端在写入前失败（{code}），没有应用任何内容。',
      'jobs.error': '{code}：{message}',
      'jobs.quiesceNote': '正在执行插件级冻结。外部程序未被冻结；若文件在读取时发生变化，快照会中止。',
      'jobs.quiesceTitle': '正在冻结源端生成快照',
      'jobs.doneNote': '成功后源端快照已清理，目标端备份保留用于人工恢复。',
      'jobs.sessionMapping': '会话 ID 新映射（{count}）',
      'jobs.sessionMappingMore': '……其余 {count} 条映射保存在目标端 session-mapping.json。',
      'jobs.cancelDuringVerify': '目标端正在校验或恢复，此阶段无法从发起端中断。',
      'jobs.metrics.outgoing': '快照 {snapshot} · 上传 {upload} · 目标处理 {target}',
      'jobs.metrics.uploadStats': '上传速度 {speed} · 分块 {chunks} · 平均 {avg}/块 · 重试 {failed}',
      'jobs.metrics.target': '目标端：校验 {verify} · 物化 {materialize} · 应用 {apply}',
      'jobs.metrics.incoming': '接收 {receive} · 校验 {verify} · 物化 {materialize} · 应用 {apply}',
      'jobs.metrics.receiveStats': '接收速度 {speed} · 分块 {chunks} · 平均 {avg}/块',
      'jobStatus.queued': '排队中',
      'jobStatus.freezing': '正在冻结源端',
      'jobStatus.snapshotting': '正在生成快照',
      'jobStatus.uploading': '正在加密上传',
      'jobStatus.verifying': '正在校验 / 目标端恢复',
      'jobStatus.restoring': '目标端正在恢复',
      'jobStatus.done': '已完成',
      'jobStatus.failed': '失败',
      'jobStatus.cancelled': '已取消',
      'jobStatus.cancelling': '正在取消…',
      'jobStatus.receiving': '正在接收',
      'reqStatus.pending_target': '等待目标端用户',
      'reqStatus.awaiting_user': '等待目标端用户',
      'reqStatus.approved': '已批准 · 只读',
      'reqStatus.rejected': '已拒绝',
      'reqStatus.expired': '已过期',
      'reqStatus.failed': '失败',
      'pairStatus.awaiting_target_approval': '等待目标端批准',
      'pairStatus.approved': '已配对',
      'pairStatus.rejected': '已拒绝',
      'pairStatus.expired': '已过期',
      'exclusions.private_material': '私有材料 / 密钥',
      'exclusions.credentials': '凭据 / 环境变量文件',
      'exclusions.machine_local': '机器相关配置',
      'exclusions.git_metadata': 'Git 元数据（后续用 bundle/patch）',
      'exclusions.cache': '可重建缓存',
      'exclusions.runtime_state': '运行时状态',
      'exclusions.dependencies': '依赖目录（以后重装）',
      'exclusions.build_output': '构建产物',
      'exclusions.temporary': '临时 / 自动保存文件',
      'exclusions.reparse_point': '符号链接 / 目录联接（不跟随）',
      'exclusions.special_file': '特殊文件',
      'platform.win32': 'Windows',
      'platform.darwin': 'macOS',
      'platform.linux': 'Linux',
      'err.target_unreachable': '无法连接目标端。请确认它在同一局域网开启接收，并检查地址和端口。',
      'err.pairing_code_incorrect': '配对码不正确或已过期。请核对目标端当前显示的配对码，必要时换一个新码。',
      'err.pairing_expired': '配对已过期，或目标端已不再识别它。请重新配对。',
      'err.pairing_not_approved': '目标端用户尚未批准这次配对。',
      'err.pairing_not_pending': '该配对已处理或已过期。',
      'err.request_not_pending': '该请求已处理或已过期。',
      'err.invalid_pairing_code': '请输入目标端显示的完整 6 组配对码。',
      'err.invalid_target_address': '请输入私有局域网或本机回环的 IPv4 地址。',
      'err.invalid_target_port': '请输入有效的目标端口。',
      'err.invalid_bind_address': '请先选择本机局域网网卡。',
      'err.invalid_port': '请输入有效的监听端口。',
      'err.listen_failed': '无法打开所选地址和端口，请换一个端口。',
      'err.not_listening': '请先开始接收。',
      'err.invalid_selection': '选择无法应用。请检查工作区和大目录复选框。',
      'err.empty_selection': '批准前至少选择一个工作区。',
      'err.rate_limited': '短时间内尝试次数过多，请等待一分钟后再试。',
      'err.pairing_closed': '目标端当前没有开启接收。',
      'err.invalid_target_response': '目标端返回了无效握手。请确认两台机器安装的是同一版本插件。',
      'err.target_rejected': '目标端拒绝了请求。',
      'err.unsupported_protocol': '两端插件版本使用了不同的协议。请在两台机器安装同一版本。',
      'err.transport': 'DSH 未能把操作送达 Host。请检查连接后重试。',
      'err.copyFailed': '复制失败，请手动选中配对码复制。',
      'err.operationFailed': '操作未完成，请重试或查看 DSH 日志。',
      'err.invalidRequest': '操作参数不完整或无效。',
      'err.tampered': '目标端响应未通过认证，请求未生效。',
      'err.invalidTargetPath': '请输入有效的绝对目标路径，且不能位于插件数据目录内或为磁盘根目录。',
      'err.multipleDirectories': '该工作区环境含多个目录；Phase 1 暂只支持单一主目录。',
      'err.requestNotApproved': '目标端用户尚未批准此迁移请求，或批准内容已与当前计划不一致。',
      'err.quiesceTimeout': '等待活动会话空闲超时；没有强制取消任何会话。请等待当前对话空闲后重试。',
      'err.quiesceBusy': '已有另一个迁移快照正在冻结本机，或冻结控制器不可用。',
      'err.migrationBusy': '本机已有迁移任务正在运行，请等待完成或先取消。',
      'err.migrationExists': '该迁移任务已经启动。',
      'err.migrationNotActive': '该迁移任务没有在运行。',
      'err.retryUnavailable': '该失败无法在当前 Host 会话续传；检查目标端后请重新发起请求。',
      'err.roleLockedReceiver': '本机正在作为接收端参与活动流程，流程结束前不能发送、启动或重试反向计划。',
      'err.roleLockedSender': '对端正在作为发送端参与活动流程，暂时不接受反向计划。请等对端流程结束后重试。',
      'err.sendInProgress': '本机正在发送另一份只读计划，请稍候再试。',
      'err.gitUnavailable': '执行快照或恢复的进程找不到 Git。请安装 Git 或配置 DSH_GIT_EXECUTABLE，然后重新发起请求。',
      'err.gitUnsupported': '该 Git 仓库使用了 Phase 1 暂不支持的形态（工作区根级仓库、子模块或空仓库）。',
      'err.gitSensitive': '某个 Git 仓库跟踪了默认禁止迁移的敏感路径，快照已在上传历史前停止；请先移除或取消跟踪该路径。',
      'err.snapshotChanged': '快照读取期间源文件发生变化或消失；请等外部写入程序停止后重试。',
      'err.targetGitExists': '已批准的目标路径中已存在 Git 仓库。Phase 1 绝不覆盖已有仓库；请选择新的目标路径并重新请求批准。',
      'err.targetPathConflict': '目标路径与已有普通文件、符号链接冲突，或目标根路径不安全；没有覆盖任何内容。',
      'err.transferTooLarge': '快照超过目标端允许的传输体积或文件数上限。',
      'err.chunkRejected': '目标端拒绝了数据分块；若任务可续传请重试，否则请重新发起请求。',
      'err.manifestRejected': '目标端未能校验迁移清单。请确认两端版本一致后重试；可续传的任务会复用已有快照。',
      'err.transferMismatch': '迁移任务标识与已批准计划不一致；请重新发送只读计划后再开始迁移。',
      'err.invalidStorageRoot': '请输入绝对暂存目录，且不能是磁盘根目录或插件数据目录本身。',
      'err.invalidStorageRoots': '暂存目录设置无效。',
      'err.storageRootOverlap': '快照生成根目录和接收暂存根目录不能相同或互相包含。',
      'err.storageRootUnusable': '暂存目录无法创建或写入，请更换目录后重试。',
      'err.snapshotRootInsideSource': '快照生成暂存根目录不能位于待快照的工作区目录内；请在面板中更换后重试。',
      'err.transferRootInsideTarget': '接收暂存根目录不能位于目标恢复目录内；请在面板中更换后重试。',
    }

    const ERROR_KEYS = {
      target_unreachable: 'err.target_unreachable',
      pairing_code_incorrect: 'err.pairing_code_incorrect',
      pairing_expired: 'err.pairing_expired',
      pairing_not_approved: 'err.pairing_not_approved',
      pairing_not_pending: 'err.pairing_not_pending',
      request_not_pending: 'err.request_not_pending',
      invalid_pairing_code: 'err.invalid_pairing_code',
      invalid_target_address: 'err.invalid_target_address',
      invalid_target_port: 'err.invalid_target_port',
      invalid_bind_address: 'err.invalid_bind_address',
      invalid_port: 'err.invalid_port',
      listen_failed: 'err.listen_failed',
      not_listening: 'err.not_listening',
      invalid_selection: 'err.invalid_selection',
      empty_selection: 'err.empty_selection',
      rate_limited: 'err.rate_limited',
      pairing_closed: 'err.pairing_closed',
      invalid_target_response: 'err.invalid_target_response',
      target_rejected: 'err.target_rejected',
      unsupported_protocol: 'err.unsupported_protocol',
      invalid_request: 'err.invalidRequest',
      internal: 'err.operationFailed',
      operation_failed: 'err.operationFailed',
      copy_failed: 'err.copyFailed',
      interface_unavailable: 'err.operationFailed',
      tampered_status: 'err.tampered',
      invalid_status: 'err.tampered',
      tampered_plan: 'err.tampered',
      invalid_plan: 'err.tampered',
      invalid_target_path: 'err.invalidTargetPath',
      unsafe_target_root: 'err.invalidTargetPath',
      target_inside_plugin_data: 'err.invalidTargetPath',
      multiple_directories_unsupported: 'err.multipleDirectories',
      request_not_approved: 'err.requestNotApproved',
      approval_invalid: 'err.requestNotApproved',
      approval_missing: 'err.requestNotApproved',
      approval_mismatch: 'err.requestNotApproved',
      quiesce_timeout: 'err.quiesceTimeout',
      quiesce_busy: 'err.quiesceBusy',
      quiesce_unavailable: 'err.quiesceBusy',
      migration_busy: 'err.migrationBusy',
      migration_exists: 'err.migrationExists',
      migration_not_active: 'err.migrationNotActive',
      retry_not_available: 'err.retryUnavailable',
      role_locked_receiver: 'err.roleLockedReceiver',
      role_locked_sender: 'err.roleLockedSender',
      send_in_progress: 'err.sendInProgress',
      git_unavailable: 'err.gitUnavailable',
      git_root_unsupported: 'err.gitUnsupported',
      git_submodules_unsupported: 'err.gitUnsupported',
      git_empty_repo: 'err.gitUnsupported',
      git_tracked_sensitive: 'err.gitSensitive',
      snapshot_source_changed: 'err.snapshotChanged',
      snapshot_source_changed_or_missing: 'err.snapshotChanged',
      target_git_conflict: 'err.targetGitExists',
      target_root_overlap: 'err.targetPathConflict',
      target_path_conflict: 'err.targetPathConflict',
      target_file_conflict: 'err.targetPathConflict',
      transfer_too_large: 'err.transferTooLarge',
      invalid_transfer_chunk: 'err.chunkRejected',
      invalid_transfer_manifest: 'err.manifestRejected',
      transfer_mismatch: 'err.transferMismatch',
      invalid_storage_roots: 'err.invalidStorageRoots',
      invalid_storage_root: 'err.invalidStorageRoot',
      storage_root_overlap: 'err.storageRootOverlap',
      storage_root_unusable: 'err.storageRootUnusable',
      snapshot_root_inside_source: 'err.snapshotRootInsideSource',
      transfer_root_inside_target: 'err.transferRootInsideTarget',
    }

    const CSS = `
.dsh-lanm-root {
  box-sizing: border-box;
  width: 100%;
  max-width: 1120px;
  margin: 0 auto;
  padding: 24px 28px 56px;
  --lanm-accent: var(--dsw-alias-state-business-primary, var(--dsw-static-blue-500, #3b82f6));
  --lanm-accent-soft: color-mix(in srgb, var(--lanm-accent) 13%, var(--dsw-alias-bg-base));
  --lanm-accent-border: color-mix(in srgb, var(--lanm-accent) 55%, var(--dsw-alias-border-l1));
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 13px;
  line-height: 1.55;
}
.dsh-lanm-panel { width: 100%; height: 100%; min-height: 0; overflow-y: auto; overflow-x: hidden; background: var(--dsw-alias-bg-base); }
.dsh-lanm-root * { box-sizing: border-box; }
.dsh-lanm-header { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 12px 20px; margin-bottom: 16px; }
.dsh-lanm-title-block { min-width: 0; max-width: 800px; }
.dsh-lanm-title-row { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.dsh-lanm-title { margin: 0; font-size: 22px; line-height: 1.25; font-weight: 650; letter-spacing: -0.01em; }
.dsh-lanm-subtitle { margin: 8px 0 0; color: var(--dsw-alias-label-secondary); font-size: 13px; }
.dsh-lanm-badge { display: inline-flex; align-items: center; gap: 5px; flex: 0 0 auto; max-width: 100%; padding: 2px 8px; border: 1px solid currentColor; border-radius: 999px; font-size: 11px; line-height: 1.45; font-weight: 550; white-space: nowrap; background: var(--dsw-alias-bg-layer-1); }
.dsh-lanm-badge-neutral { color: var(--dsw-alias-label-secondary); }
.dsh-lanm-badge-brand { color: var(--dsw-alias-brand-primary); }
.dsh-lanm-badge-success { color: var(--dsw-alias-state-success-primary); }
.dsh-lanm-badge-warn { color: var(--dsw-alias-state-warn-primary); }
.dsh-lanm-badge-error { color: var(--dsw-alias-state-error-primary); }
.dsh-lanm-alert { display: flex; align-items: flex-start; gap: 10px; padding: 11px 13px; margin-top: 12px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); }
.dsh-lanm-alert strong { display: block; font-weight: 600; margin-bottom: 2px; }
.dsh-lanm-alert-info { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 45%, var(--dsw-alias-border-l1)); }
.dsh-lanm-alert-info .dsh-lanm-alert-icon { color: var(--dsw-alias-brand-primary); }
.dsh-lanm-alert-success { border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 55%, var(--dsw-alias-border-l1)); color: var(--dsw-alias-state-success-primary); }
.dsh-lanm-alert-warn { border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 55%, var(--dsw-alias-border-l1)); color: var(--dsw-alias-state-warn-primary); }
.dsh-lanm-alert-error { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 55%, var(--dsw-alias-border-l1)); color: var(--dsw-alias-state-error-primary); }
.dsh-lanm-alert-icon { flex: 0 0 auto; margin-top: 2px; display: inline-flex; }
.dsh-lanm-alert-body { min-width: 0; }
.dsh-lanm-readonly { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1); }
.dsh-lanm-readonly span { color: var(--dsw-alias-label-secondary); }
.dsh-lanm-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 16px; margin-top: 16px; align-items: start; }
.dsh-lanm-card { min-width: 0; padding: 17px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; background: var(--dsw-alias-bg-layer-1); }
.dsh-lanm-section { margin-top: 22px; }
.dsh-lanm-section-head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 10px 16px; margin-bottom: 10px; }
.dsh-lanm-section h2 { margin: 0; font-size: 15px; line-height: 1.4; font-weight: 650; }
.dsh-lanm-section-title-row, .dsh-lanm-card-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.dsh-lanm-section-desc { margin: 5px 0 0; max-width: 760px; color: var(--dsw-alias-label-secondary); font-size: 12.5px; }
.dsh-lanm-card-head { align-items: flex-start; margin-bottom: 10px; }
.dsh-lanm-card-title { margin: 0; font-size: 14px; line-height: 1.4; font-weight: 650; }
.dsh-lanm-muted { color: var(--dsw-alias-label-secondary); }
.dsh-lanm-small { font-size: 12px; }
.dsh-lanm-mono { font-family: ui-monospace, "Cascadia Code", Consolas, "SFMono-Regular", monospace; font-variant-ligatures: none; }
.dsh-lanm-kv { display: flex; flex-wrap: wrap; gap: 4px 10px; align-items: baseline; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dsh-lanm-kv-label { min-width: 92px; }
.dsh-lanm-kv-value { min-width: 0; color: var(--dsw-alias-label-primary); word-break: break-all; }
.dsh-lanm-kv-row { display: flex; flex-wrap: wrap; gap: 2px 10px; padding: 3px 0; }
.dsh-lanm-status-line { display: flex; align-items: center; gap: 8px; margin-top: 12px; font-weight: 550; }
.dsh-lanm-status-line.is-success { color: var(--dsw-alias-state-success-primary); }
.dsh-lanm-dot { width: 8px; height: 8px; border-radius: 50%; background: currentColor; flex: 0 0 auto; }
.dsh-lanm-code-box { margin-top: 12px; padding: 12px 13px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-base); }
.dsh-lanm-code { margin-top: 5px; font-family: ui-monospace, "Cascadia Code", Consolas, monospace; font-size: clamp(16px, 2vw, 21px); line-height: 1.4; font-weight: 650; letter-spacing: 0.04em; color: var(--dsw-alias-label-primary); word-break: break-all; user-select: all; }
.dsh-lanm-row { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 10px; margin-top: 12px; }
.dsh-lanm-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; flex: 1 1 150px; }
.dsh-lanm-field.is-narrow { flex: 0 1 96px; }
.dsh-lanm-field.is-code { flex-basis: 100%; }
.dsh-lanm-field-label { font-size: 12px; font-weight: 550; color: var(--dsw-alias-label-secondary); }
.dsh-lanm-input, .dsh-lanm-select { width: 100%; min-width: 0; height: 34px; padding: 0 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font: inherit; }
.dsh-lanm-input::placeholder { color: var(--dsw-alias-label-secondary); opacity: 0.72; }
.dsh-lanm-input:focus, .dsh-lanm-select:focus { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; border-color: transparent; }
/* Keep the target-path field visibly highlighted; disabled fields stay muted. */
.dsh-lanm-input-highlight { border-color: var(--lanm-accent-border); background: var(--lanm-accent-soft); box-shadow: 0 0 0 1px color-mix(in srgb, var(--lanm-accent) 20%, transparent); }
.dsh-lanm-input-highlight:focus { outline: 2px solid var(--lanm-accent); outline-offset: 1px; border-color: var(--lanm-accent); background: var(--dsw-alias-bg-base); }
.dsh-lanm-input-highlight:disabled { opacity: 0.6; background: var(--dsw-alias-bg-base); border-color: var(--dsw-alias-border-l1); box-shadow: none; }
.dsh-lanm-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 32px; padding: 5px 12px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font: inherit; font-weight: 550; line-height: 1.3; cursor: pointer; white-space: nowrap; }
.dsh-lanm-btn:hover:not(:disabled) { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-brand-primary); }
.dsh-lanm-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.dsh-lanm-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.dsh-lanm-btn-primary { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-bg-base); }
.dsh-lanm-btn-primary:hover:not(:disabled) { color: var(--dsw-alias-bg-base); filter: brightness(1.06); }
/* Persistent blue emphasis for the primary entry actions (not only on hover). */
.dsh-lanm-btn-highlight { background: var(--lanm-accent-soft); border-color: var(--lanm-accent-border); color: var(--lanm-accent); font-weight: 650; box-shadow: 0 0 0 1px color-mix(in srgb, var(--lanm-accent) 16%, transparent); }
.dsh-lanm-btn-highlight:hover:not(:disabled) { border-color: var(--lanm-accent); color: var(--lanm-accent); background: color-mix(in srgb, var(--lanm-accent) 22%, var(--dsw-alias-bg-base)); }
.dsh-lanm-btn-highlight:focus-visible { outline-color: var(--lanm-accent); }
.dsh-lanm-btn-highlight:disabled { opacity: 0.55; }
.dsh-lanm-btn-danger { color: var(--dsw-alias-state-error-primary); }
.dsh-lanm-btn-danger:hover:not(:disabled) { border-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); }
.dsh-lanm-btn-row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
.dsh-lanm-hint { margin: 10px 0 0; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dsh-lanm-divider { height: 1px; margin: 16px 0 12px; background: var(--dsw-alias-border-l1); }
.dsh-lanm-subhead { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 0 0 8px; font-size: 12.5px; font-weight: 650; }
.dsh-lanm-discovery-list { display: flex; flex-direction: column; gap: 7px; margin-top: 10px; }
.dsh-lanm-discovery { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; padding: 9px 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 9px; background: var(--dsw-alias-bg-base); }
.dsh-lanm-discovery-main { min-width: 0; flex: 1 1 170px; }
.dsh-lanm-discovery-name { font-weight: 600; overflow-wrap: anywhere; }
.dsh-lanm-pair-item { padding: 11px 0; border-top: 1px solid var(--dsw-alias-border-l1); }
.dsh-lanm-pair-item:first-of-type { border-top: 0; padding-top: 2px; }
.dsh-lanm-pair-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 10px; }
.dsh-lanm-pair-name { font-weight: 600; overflow-wrap: anywhere; }
.dsh-lanm-empty { padding: 18px; border: 1px dashed var(--dsw-alias-border-l2); border-radius: 12px; text-align: center; color: var(--dsw-alias-label-secondary); font-size: 12.5px; background: transparent; }
.dsh-lanm-stats { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
.dsh-lanm-stat { flex: 1 1 135px; min-width: 0; padding: 10px 12px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); }
.dsh-lanm-stat-label { font-size: 11.5px; color: var(--dsw-alias-label-secondary); }
.dsh-lanm-stat-value { margin-top: 2px; font-size: 17px; line-height: 1.35; font-weight: 650; letter-spacing: -0.01em; overflow-wrap: anywhere; }
.dsh-lanm-scan-meta { margin: 0 0 10px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dsh-lanm-workspaces { display: flex; flex-direction: column; gap: 9px; }
.dsh-lanm-workspace { border: 1px solid var(--dsw-alias-border-l1); border-radius: 11px; background: var(--dsw-alias-bg-layer-1); overflow: hidden; }
.dsh-lanm-workspace summary { cursor: pointer; list-style-position: inside; }
.dsh-lanm-workspace summary:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -2px; border-radius: 11px; }
.dsh-lanm-workspace-summary { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 16px; padding: 12px 14px; }
.dsh-lanm-workspace-main { min-width: 0; flex: 1 1 260px; }
.dsh-lanm-workspace-title { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; font-weight: 650; }
.dsh-lanm-workspace-name { overflow-wrap: anywhere; }
.dsh-lanm-workspace-path { margin-top: 3px; font-size: 12px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dsh-lanm-workspace-stats { display: flex; flex-wrap: wrap; gap: 4px 12px; font-size: 12px; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.dsh-lanm-workspace-stats strong { color: var(--dsw-alias-label-primary); font-weight: 600; }
.dsh-lanm-workspace-body { padding: 4px 14px 14px 30px; border-top: 1px solid var(--dsw-alias-border-l1); }
.dsh-lanm-dir { margin-top: 11px; min-width: 0; }
.dsh-lanm-dir-path { font-size: 12px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dsh-lanm-dir-row { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; margin-top: 6px; }
.dsh-lanm-dir-label { display: inline-flex; align-items: center; align-self: flex-start; padding: 1px 7px; border: 1px solid var(--lanm-accent-border); border-radius: 999px; background: var(--lanm-accent-soft); color: var(--lanm-accent); font-size: 11.5px; font-weight: 650; line-height: 1.5; }
.dsh-lanm-dir-note { color: var(--dsw-alias-label-secondary); font-size: 11.5px; }
.dsh-lanm-dir-value { color: var(--lanm-accent); font-weight: 600; overflow-wrap: anywhere; }
.dsh-lanm-dir-pending { color: var(--dsw-alias-label-secondary); font-style: italic; }
.dsh-lanm-dir-summary { margin-top: 10px; padding: 10px 11px; border: 1px solid var(--lanm-accent-border); border-radius: 10px; background: var(--dsw-alias-bg-base); }
.dsh-lanm-dir-item + .dsh-lanm-dir-item { margin-top: 8px; padding-top: 8px; border-top: 1px dashed var(--lanm-accent-border); }
.dsh-lanm-dir-workspace { font-weight: 650; color: var(--dsw-alias-label-primary); }
.dsh-lanm-storage-settings { margin-top: 10px; padding: 10px 11px; border: 1px solid var(--lanm-accent-border); border-radius: 10px; background: var(--dsw-alias-bg-base); display: flex; flex-direction: column; gap: 6px; }
.dsh-lanm-storage-settings .dsh-lanm-btn-row { margin-top: 2px; }
.dsh-lanm-table { margin-top: 6px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-base); overflow: hidden; }
.dsh-lanm-table-scroll { max-height: 250px; overflow: auto; }
.dsh-lanm-table-head, .dsh-lanm-table-row { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; align-items: center; gap: 4px 12px; padding: 6px 10px; font-size: 12px; }
.dsh-lanm-table-head { color: var(--dsw-alias-label-secondary); font-weight: 550; border-bottom: 1px solid var(--dsw-alias-border-l1); position: sticky; top: 0; background: var(--dsw-alias-bg-base); z-index: 1; }
.dsh-lanm-table-row { border-top: 1px solid var(--dsw-alias-border-l1); }
.dsh-lanm-table-row:first-child { border-top: 0; }
.dsh-lanm-table-name { min-width: 0; overflow-wrap: anywhere; display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; }
.dsh-lanm-table-row.is-optional .dsh-lanm-table-name { color: var(--dsw-alias-state-warn-primary); }
.dsh-lanm-table-num { text-align: right; white-space: nowrap; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
.dsh-lanm-tags { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.dsh-lanm-tag { display: inline-flex; flex-wrap: wrap; align-items: baseline; gap: 4px; max-width: 100%; padding: 2px 7px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 6px; background: var(--dsw-alias-bg-base); font-size: 11.5px; overflow-wrap: anywhere; }
.dsh-lanm-tag.is-warn { border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 45%, var(--dsw-alias-border-l1)); color: var(--dsw-alias-state-warn-primary); }
.dsh-lanm-tag.is-error { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, var(--dsw-alias-border-l1)); color: var(--dsw-alias-state-error-primary); }
.dsh-lanm-request { margin-top: 10px; }
.dsh-lanm-request-head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 8px 14px; }
.dsh-lanm-request-source { min-width: 0; }
.dsh-lanm-request-name { font-weight: 650; font-size: 14px; overflow-wrap: anywhere; }
.dsh-lanm-request-meta { margin-top: 2px; display: flex; flex-wrap: wrap; gap: 3px 12px; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.dsh-lanm-request-stats { display: flex; flex-wrap: wrap; gap: 6px 14px; margin: 10px 0 0; font-size: 12.5px; }
.dsh-lanm-choice { margin-top: 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-base); overflow: hidden; }
.dsh-lanm-choice.is-off { opacity: 0.72; }
.dsh-lanm-choice-main { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 9px; padding: 10px 11px; }
.dsh-lanm-checkbox { width: 16px; height: 16px; margin: 2px 0 0; flex: 0 0 auto; accent-color: var(--dsw-alias-brand-primary); cursor: pointer; }
.dsh-lanm-checkbox:disabled { cursor: not-allowed; }
.dsh-lanm-choice-content { min-width: 0; flex: 1 1 200px; }
.dsh-lanm-check-label { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 5px 7px; cursor: pointer; font-weight: 600; overflow-wrap: anywhere; }
.dsh-lanm-check-label.is-disabled { cursor: not-allowed; }
.dsh-lanm-choice-path { margin-top: 2px; color: var(--dsw-alias-label-secondary); font-size: 12px; overflow-wrap: anywhere; }
.dsh-lanm-choice-stats { display: flex; flex-wrap: wrap; gap: 3px 10px; margin-top: 4px; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.dsh-lanm-optionals { padding: 0 11px 10px 36px; display: flex; flex-direction: column; gap: 7px; }
.dsh-lanm-optional-row { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 8px; padding: 7px 9px; border: 1px dashed color-mix(in srgb, var(--dsw-alias-state-warn-primary) 50%, var(--dsw-alias-border-l1)); border-radius: 8px; }
.dsh-lanm-details { margin-top: 9px; border-top: 1px solid var(--dsw-alias-border-l1); padding-top: 8px; }
.dsh-lanm-details > summary { cursor: pointer; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dsh-lanm-details > summary:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; border-radius: 4px; }
.dsh-lanm-decision { margin-top: 11px; padding: 10px 11px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 9px; background: var(--dsw-alias-bg-base); }
.dsh-lanm-decision-title { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; font-weight: 600; }
.dsh-lanm-decision p { margin: 4px 0 0; }
.dsh-lanm-spinner { display: inline-block; width: 14px; height: 14px; border: 2px solid var(--dsw-alias-border-l2); border-top-color: var(--dsw-alias-brand-primary); border-radius: 50%; animation: dsh-lanm-spin 0.9s linear infinite; vertical-align: -2px; }
.dsh-lanm-loading { display: flex; align-items: center; justify-content: center; gap: 10px; padding: 42px 20px; color: var(--dsw-alias-label-secondary); }
.dsh-lanm-job { margin-top: 10px; }
.dsh-lanm-job-head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 8px 12px; }
.dsh-lanm-job-title { font-weight: 650; font-size: 14px; overflow-wrap: anywhere; }
.dsh-lanm-job-progress { display: flex; flex-direction: column; gap: 6px; margin-top: 12px; }
.dsh-lanm-progress-track { height: 8px; width: 100%; overflow: hidden; border-radius: 999px; background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l1); }
.dsh-lanm-progress-fill { height: 100%; min-width: 0; border-radius: inherit; background: var(--dsw-alias-brand-primary); transition: width 0.25s ease; }
.dsh-lanm-job-meta { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 4px 12px; font-size: 12px; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
.dsh-lanm-session-map { display: flex; flex-direction: column; gap: 5px; margin-top: 8px; font-size: 12px; overflow-wrap: anywhere; }
.dsh-lanm-job-result { margin-top: 10px; padding: 9px 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-base); overflow-wrap: anywhere; }
.dsh-lanm-job-result.is-success { border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 50%, var(--dsw-alias-border-l1)); }
.dsh-lanm-job-result.is-error { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 50%, var(--dsw-alias-border-l1)); color: var(--dsw-alias-state-error-primary); }
.dsh-lanm-target-field { display: flex; flex-direction: column; gap: 4px; margin-top: 9px; }
.dsh-lanm-topflow { padding: 0; margin-bottom: 14px; overflow: hidden; }
/* --dsw-alias-brand-primary is monochrome (the primary label color) in DSH themes; use a real blue accent so the Sender chain is visibly lit. */
.dsh-lanm-topflow.is-sender { --lanm-role: var(--dsw-alias-state-business-primary, var(--dsw-static-blue-500, #3b82f6)); --lanm-role-soft: color-mix(in srgb, var(--lanm-role) 16%, var(--dsw-alias-bg-layer-1)); border-color: color-mix(in srgb, var(--lanm-role) 48%, var(--dsw-alias-border-l1)); }
.dsh-lanm-topflow.is-receiver { --lanm-role: var(--dsw-alias-state-success-primary, #22c55e); --lanm-role-soft: color-mix(in srgb, var(--lanm-role) 14%, var(--dsw-alias-bg-layer-1)); border-color: color-mix(in srgb, var(--lanm-role) 46%, var(--dsw-alias-border-l1)); }
.dsh-lanm-topflow.is-standby { --lanm-role: var(--dsw-alias-label-secondary); --lanm-role-soft: color-mix(in srgb, var(--dsw-alias-label-secondary) 10%, var(--dsw-alias-bg-layer-1)); border-color: color-mix(in srgb, var(--dsw-alias-label-secondary) 30%, var(--dsw-alias-border-l1)); }
.dsh-lanm-role-banner { display: flex; align-items: center; gap: 14px; padding: 15px 18px; border-bottom: 1px solid color-mix(in srgb, var(--lanm-role) 35%, var(--dsw-alias-border-l1)); background: linear-gradient(90deg, var(--lanm-role-soft), transparent 88%); }
.dsh-lanm-role-arrow { flex: 0 0 auto; display: flex; align-items: center; justify-content: center; width: 46px; height: 46px; border-radius: 50%; background: var(--lanm-role); color: var(--dsw-alias-bg-base); font-size: 25px; line-height: 1; font-weight: 700; box-shadow: 0 0 0 5px color-mix(in srgb, var(--lanm-role) 18%, transparent); }
.dsh-lanm-role-copy { flex: 1 1 320px; min-width: 0; }
.dsh-lanm-role-title-row { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; }
.dsh-lanm-role-kicker { color: var(--lanm-role); font-size: 12px; font-weight: 700; letter-spacing: 0.06em; }
.dsh-lanm-role-name { color: var(--lanm-role); font-size: 21px; line-height: 1.2; font-weight: 750; }
.dsh-lanm-role-desc { margin-top: 4px; color: var(--dsw-alias-label-secondary); font-size: 12.5px; }
.dsh-lanm-role-peer { display: flex; flex-direction: column; gap: 2px; flex: 0 1 250px; min-width: 130px; max-width: 280px; padding-left: 14px; border-left: 1px solid color-mix(in srgb, var(--lanm-role) 32%, var(--dsw-alias-border-l1)); }
.dsh-lanm-role-peer-label { color: var(--lanm-role); font-size: 11.5px; font-weight: 650; }
.dsh-lanm-role-peer strong { font-size: 12.5px; overflow-wrap: anywhere; }
.dsh-lanm-topflow-body { padding: 15px 18px 17px; }
.dsh-lanm-guide-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 4px 12px; }
.dsh-lanm-guide-hint { margin: 0; padding: 3px 10px; border: 1px solid color-mix(in srgb, var(--lanm-role, var(--lanm-accent)) 55%, var(--dsw-alias-border-l1)); border-radius: 999px; background: color-mix(in srgb, var(--lanm-role, var(--lanm-accent)) 14%, var(--dsw-alias-bg-base)); color: var(--lanm-role, var(--lanm-accent)); font-weight: 650; }
.dsh-lanm-guide-list { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 6px 22px; margin: 9px 0 0; padding-left: 20px; color: var(--dsw-alias-label-secondary); font-size: 12.5px; }
.dsh-lanm-guide-list li { padding-left: 2px; }
.dsh-lanm-guide-list li::marker { color: var(--lanm-role); font-weight: 700; }
.dsh-lanm-flow-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 4px 12px; }
.dsh-lanm-flow-head-right { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; }
.dsh-lanm-flow-role-note { margin: 0; color: var(--lanm-role); font-weight: 650; }
.dsh-lanm-flow-chain { display: flex; align-items: flex-start; overflow-x: auto; padding: 8px 2px 4px; }
.dsh-lanm-flow-step { display: flex; flex: 1 0 92px; flex-direction: column; align-items: center; gap: 6px; min-width: 92px; max-width: 160px; text-align: center; }
.dsh-lanm-flow-node { display: flex; align-items: center; justify-content: center; flex: 0 0 auto; width: 30px; height: 30px; border: 2px solid var(--dsw-alias-border-l2); border-radius: 50%; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-secondary); font-size: 12px; font-weight: 700; transition: background 0.2s ease, color 0.2s ease, box-shadow 0.2s ease; }
.dsh-lanm-flow-label { color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.35; font-weight: 550; }
.dsh-lanm-flow-link { flex: 1 0 18px; min-width: 18px; height: 2px; margin-top: 14px; border-radius: 999px; background: var(--dsw-alias-border-l1); }
.dsh-lanm-flow-link.is-lit { background: var(--lanm-role); }
.dsh-lanm-flow-step.is-done .dsh-lanm-flow-node { border-color: var(--lanm-role); background: var(--lanm-role); color: var(--dsw-alias-bg-base); }
.dsh-lanm-flow-step.is-done .dsh-lanm-flow-label { color: var(--dsw-alias-label-primary); }
.dsh-lanm-flow-step.is-current .dsh-lanm-flow-node { border-color: var(--lanm-role); background: var(--lanm-role-soft); color: var(--lanm-role); box-shadow: 0 0 0 4px color-mix(in srgb, var(--lanm-role) 18%, transparent); }
.dsh-lanm-flow-step.is-current .dsh-lanm-flow-label { color: var(--lanm-role); font-weight: 700; }
.dsh-lanm-flow-step.is-error .dsh-lanm-flow-node { border-color: var(--dsw-alias-state-error-primary); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 14%, var(--dsw-alias-bg-base)); color: var(--dsw-alias-state-error-primary); }
.dsh-lanm-flow-step.is-error .dsh-lanm-flow-label { color: var(--dsw-alias-state-error-primary); font-weight: 650; }
.dsh-lanm-flow-alert { margin-top: 8px; padding: 8px 10px; border: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 50%, var(--dsw-alias-border-l1)); border-radius: 8px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-state-error-primary); font-size: 12px; overflow-wrap: anywhere; }
.dsh-lanm-flow-empty { margin-top: 8px; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.dsh-lanm-flow-reset { margin: 0 0 12px; }
.dsh-lanm-flow-lock { display: flex; align-items: flex-start; gap: 7px; margin-top: 10px; padding: 8px 11px; border: 1px solid color-mix(in srgb, var(--lanm-role) 50%, var(--dsw-alias-border-l1)); border-radius: 8px; background: var(--lanm-role-soft); color: var(--lanm-role); font-size: 12.5px; font-weight: 600; }
.dsh-lanm-flow-lock svg { flex: 0 0 auto; margin-top: 2px; }
.dsh-lanm-flow-unlocked { margin-top: 10px; padding: 8px 11px; border: 1px dashed var(--dsw-alias-border-l2); border-radius: 8px; color: var(--dsw-alias-label-secondary); font-size: 12.5px; }
@keyframes dsh-lanm-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .dsh-lanm-spinner { animation: none; border-color: var(--dsw-alias-border-l2); border-top-color: var(--dsw-alias-brand-primary); } .dsh-lanm-progress-fill, .dsh-lanm-flow-node { transition: none; } }
@media (max-width: 640px) {
  .dsh-lanm-root { padding: 16px 14px 40px; }
  .dsh-lanm-title { font-size: 20px; }
  .dsh-lanm-grid { grid-template-columns: minmax(0, 1fr); }
  .dsh-lanm-workspace-body { padding-left: 14px; }
  .dsh-lanm-optionals { padding-left: 18px; }
  .dsh-lanm-field { flex-basis: 100%; }
  .dsh-lanm-field.is-narrow { flex-basis: 96px; }
  .dsh-lanm-table-head, .dsh-lanm-table-row { gap: 3px 8px; padding: 6px 8px; }
  .dsh-lanm-role-banner { flex-wrap: wrap; padding: 13px 14px; }
  .dsh-lanm-role-peer { flex-basis: 100%; max-width: none; padding: 8px 0 0; border-top: 1px solid color-mix(in srgb, var(--lanm-role) 28%, var(--dsw-alias-border-l1)); border-left: 0; }
  .dsh-lanm-topflow-body { padding: 14px; }
  .dsh-lanm-guide-list { grid-template-columns: 1fr; }
}
`

    function createApi(ctx) {
      async function call(method, args) {
        let result
        try {
          result = await ctx.connection.rpc.call('/api', `lanMigration/${method}`, { args: args || {} }, undefined)
        } catch (error) {
          const failure = new Error(error && error.message ? error.message : 'transport failed')
          failure.code = 'transport'
          throw failure
        }
        if (!result || result.ok !== true) {
          const failure = new Error(result && result.error && result.error.message ? result.error.message : 'RPC failed')
          failure.code = result && result.error && result.error.code ? result.error.code : 'transport'
          throw failure
        }
        const value = result.value
        if (value && typeof value === 'object' && value.ok === true) return value.value
        if (value && typeof value === 'object' && value.ok === false) {
          const failure = new Error(value.error && value.error.message ? value.error.message : 'operation failed')
          failure.code = value.error && value.error.code ? value.error.code : 'operation_failed'
          throw failure
        }
        return value
      }
      return {
        state: () => call('state', {}),
        scan: () => call('scan', {}),
        startListening: input => call('startListening', { input }),
        stopListening: () => call('stopListening', {}),
        rotatePairingCode: () => call('rotatePairingCode', {}),
        scanLan: () => call('scanLan', {}),
        pairWithTarget: input => call('pairWithTarget', { input }),
        approvePairing: pairingId => call('approvePairing', { pairingId }),
        rejectPairing: pairingId => call('rejectPairing', { pairingId }),
        approveRequest: (requestId, selection, pathMappings) => call('approveRequest', { requestId, selection, pathMappings }),
        rejectRequest: requestId => call('rejectRequest', { requestId }),
        stopPlan: () => call('stopPlan', {}),
        sendRequest: pairingId => call('sendRequest', { pairingId }),
        startMigration: requestId => call('startMigration', { requestId }),
        retryMigration: migrationId => call('retryMigration', { migrationId }),
        cancelMigration: migrationId => call('cancelMigration', { migrationId }),
        refresh: () => call('refresh', {}),
        setStorageRoots: input => call('setStorageRoots', { input }),
      }
    }

    function Badge(props) {
      const tone = props.tone || 'neutral'
      const style = props.accent
        ? {
            color: props.accent,
            borderColor: props.accent,
            background: `color-mix(in srgb, ${props.accent} 15%, var(--dsw-alias-bg-layer-1))`,
          }
        : undefined
      return h('span', { className: `dsh-lanm-badge dsh-lanm-badge-${tone}`, style, title: props.title }, props.children)
    }

    function pairingAccent(pairingId) {
      let hash = 2166136261
      for (let index = 0; index < pairingId.length; index += 1) {
        hash ^= pairingId.charCodeAt(index)
        hash = Math.imul(hash, 16777619)
      }
      return `hsl(${Math.abs(hash) % 360} 74% 64%)`
    }

    function currentPairingIds(pairs, addressOf) {
      const latest = new Map()
      for (const pair of pairs) {
        if (pair.status !== 'approved') continue
        const key = `${pair.peer?.device?.name || ''}|${addressOf(pair) || ''}`
        const stamp = Date.parse(pair.approvedAt || pair.updatedAt || pair.createdAt || '') || 0
        const previous = latest.get(key)
        if (!previous || stamp > previous.stamp) latest.set(key, { id: pair.pairingId, stamp })
      }
      return new Set([...latest.values()].map(item => item.id))
    }

    const FLOW_ACTIVE_STATUSES = new Set(['queued', 'freezing', 'snapshotting', 'uploading', 'verifying', 'restoring', 'receiving', 'cancelling'])

    function flowTime(value) {
      const parsed = Date.parse(value || '')
      return Number.isFinite(parsed) ? parsed : 0
    }

    function deriveLocalFlow({ data, active, incomingPairings, outgoingPairings, trustedPairings, incomingRequests, outgoingRequests, transfers }) {
      const findTransfer = request => {
        if (!request) return null
        return transfers.find(job => !job.flowDetached && (job.requestId === request.requestId
          || (request.transferId && job.jobId === request.transferId)
          || (request.plan && job.jobId === request.plan.migrationId))) || null
      }
      const flows = []
      for (const request of outgoingRequests) {
        const transfer = findTransfer(request)
        flows.push({
          role: 'sender', request, transfer,
          peer: request.target?.device?.name || '',
          pairingId: request.pairingId,
          stamp: Math.max(flowTime(request.updatedAt || request.createdAt), flowTime(transfer?.updatedAt || transfer?.createdAt)),
        })
      }
      for (const request of incomingRequests) {
        const transfer = findTransfer(request)
        flows.push({
          role: 'receiver', request, transfer,
          peer: request.plan?.senderDevice?.name || '',
          pairingId: request.pairingId,
          stamp: Math.max(flowTime(request.updatedAt || request.receivedAt), flowTime(transfer?.updatedAt || transfer?.createdAt)),
        })
      }
      const knownJobs = new Set(flows.map(item => item.transfer?.jobId).filter(Boolean))
      for (const job of transfers) {
        if (job.flowDetached || knownJobs.has(job.jobId)) continue
        flows.push({
          role: job.direction === 'outgoing' ? 'sender' : 'receiver',
          request: null, transfer: job,
          peer: job.target?.device?.name || '',
          pairingId: job.pairingId || null,
          stamp: flowTime(job.updatedAt || job.createdAt),
        })
      }
      const byNewest = (a, b) => b.stamp - a.stamp
      const newestPairing = [...outgoingPairings, ...incomingPairings]
        .slice()
        .sort((a, b) => flowTime(b.updatedAt || b.createdAt) - flowTime(a.updatedAt || a.createdAt))[0] || null
      const activeTransferFlow = flows.filter(item => item.transfer && FLOW_ACTIVE_STATUSES.has(item.transfer.status)).sort(byNewest)[0]
      const activeRequestFlow = flows.filter(item => {
        if (!item.request || item.transfer || item.request.transferId) return false
        if (item.role === 'sender') return item.request.status === 'pending_target' || item.request.status === 'approved'
        return item.request.status === 'awaiting_user' || item.request.status === 'approved'
      }).sort(byNewest)[0]
      // Only a live transfer or request claims a role. Idle, listening-only and
      // paired-but-idle states stay on Standby so both sides can prepare; the
      // first side to send a read-only plan becomes the Sender.
      const activeFlow = activeTransferFlow || activeRequestFlow || null
      let flow = activeFlow
      const locked = Boolean(activeFlow)
      if (!flow) {
        // A finished flow keeps its lit chain until newer readiness activity
        // (starting to receive or a new pairing) begins the next flow. Its role
        // is only historical and the interlock is released.
        const latestFinished = flows.slice().sort(byNewest)[0] || null
        const listenerStamp = active ? (flowTime(data.listener?.startedAt) || Number.POSITIVE_INFINITY) : 0
        const pairingStamp = newestPairing ? flowTime(newestPairing.updatedAt || newestPairing.createdAt) : 0
        const readyStamp = Math.max(listenerStamp, pairingStamp)
        if (latestFinished && readyStamp <= latestFinished.stamp) flow = latestFinished
      }

      if (!flow) {
        // Standby still shows the chain as a role-neutral preparation path:
        // pairing is done once an approved pairing exists, and either side can
        // take the next step by sending the first read-only plan.
        const paired = outgoingPairings.some(pair => pair.status === 'approved')
          || incomingPairings.some(pair => pair.status === 'approved')
          || trustedPairings.length > 0
        return {
          role: 'standby',
          locked: false,
          finished: false,
          roleLabelKey: 'flow.standby',
          roleDescKey: 'flow.standbyDesc',
          peer: newestPairing?.peer?.device?.name || '',
          request: null,
          transfer: null,
          steps: [
            { labelKey: 'flow.step.pair', state: paired ? 'done' : 'current' },
            { labelKey: 'flow.step.firstPlan', state: paired ? 'current' : 'pending' },
            { labelKey: 'flow.step.approvePlan', state: 'pending' },
            { labelKey: 'flow.step.start', state: 'pending' },
            { labelKey: 'flow.step.complete', state: 'pending' },
          ],
        }
      }

      const pairs = flow.role === 'sender' ? outgoingPairings : incomingPairings
      const pairing = flow.pairing || pairs.find(pair => pair.pairingId === flow.pairingId) || null
      const peer = flow.peer || pairing?.peer?.device?.name || ''
      const request = flow.request || null
      const transfer = flow.transfer || null
      let steps

      if (flow.role === 'sender') {
        const paired = Boolean(request || transfer || pairing?.status === 'approved')
        const pairState = paired ? 'done' : 'current'
        const sentState = (request || transfer) ? 'done' : (paired ? 'current' : 'pending')
        let approvedState = 'pending'
        if (request || transfer) {
          approvedState = (transfer || request?.status === 'approved') ? 'done'
            : (request?.status === 'rejected' || request?.status === 'expired') ? 'error' : 'current'
        }
        let startState = 'pending'
        if (transfer) startState = 'done'
        else if (request?.status === 'approved') startState = 'current'
        let completeState = 'pending'
        if (transfer) {
          if (transfer.status === 'done') completeState = 'done'
          else if (transfer.status === 'failed' || transfer.status === 'cancelled') completeState = 'error'
          else completeState = 'current'
        }
        steps = [
          { labelKey: 'flow.step.pair', state: pairState },
          { labelKey: 'flow.step.sendPlan', state: sentState },
          { labelKey: 'flow.step.planApproved', state: approvedState },
          { labelKey: 'flow.step.start', state: startState },
          { labelKey: 'flow.step.complete', state: completeState },
        ]
      } else {
        const pairingDone = Boolean(request || transfer || trustedPairings.length > 0
          || incomingPairings.some(pair => pair.status === 'approved'))
        const receivedState = (request || transfer) ? 'done' : (pairingDone ? 'current' : 'pending')
        let approvedPlanState = 'pending'
        if (request || transfer) {
          approvedPlanState = (transfer || request?.status === 'approved') ? 'done'
            : (request?.status === 'rejected' || request?.status === 'expired') ? 'error' : 'current'
        }
        let waitStartState = 'pending'
        if (transfer) waitStartState = 'done'
        else if (request?.status === 'approved') waitStartState = 'current'
        let restoreState = 'pending'
        if (transfer) {
          if (transfer.status === 'done') restoreState = 'done'
          else if (transfer.status === 'failed' || transfer.status === 'cancelled') restoreState = 'error'
          else restoreState = 'current'
        }
        steps = [
          { labelKey: 'flow.step.listenPair', state: pairingDone ? 'done' : 'current' },
          { labelKey: 'flow.step.receivePlan', state: receivedState },
          { labelKey: 'flow.step.approvePlan', state: approvedPlanState },
          { labelKey: 'flow.step.waitStart', state: waitStartState },
          { labelKey: 'flow.step.restoreComplete', state: restoreState },
        ]
      }

      return {
        role: flow.role,
        locked,
        finished: !locked,
        roleLabelKey: flow.role === 'sender' ? 'flow.sender' : 'flow.receiver',
        roleDescKey: flow.role === 'sender' ? 'flow.senderDesc' : 'flow.receiverDesc',
        peer,
        request,
        transfer,
        steps,
      }
    }

    function Icon(props) {
      const paths = {
        lock: 'M5 8V6a3 3 0 0 1 6 0v2M4 8h8v6H4z',
        refresh: 'M13 5.5A5.5 5.5 0 1 0 14 10M13 2.5v3h-3',
      }
      return h('svg', {
        width: props.size || 16, height: props.size || 16, viewBox: '0 0 16 16',
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round',
        strokeLinejoin: 'round', 'aria-hidden': true,
      }, h('path', { d: paths[props.name] || paths.lock }))
    }

    return {
      inject: ['slots', 'connection', 'locale'],
      apply(ctx) {
        const localeRegister = ctx.locale.register(NS, { en: EN, zh: ZH })
        ctx.effect(() => () => {
          if (typeof localeRegister === 'function') localeRegister()
        }, 'dsh-lan-migration: locale')
        let bound = null
        try { bound = ctx.locale.bind(NS) } catch {}
        const api = createApi(ctx)

        function currentLocaleId() {
          try { return ctx.locale.getLocale().id || 'en' } catch { return 'en' }
        }
        function translate(key, params) {
          let text
          try {
            if (typeof bound === 'function') text = bound(key)
            else if (bound && typeof bound[key] === 'string') text = bound[key]
          } catch {}
          if (typeof text !== 'string' || !text || text === key) {
            const primary = currentLocaleId().split('-')[0]
            const dict = primary === 'zh' ? ZH : EN
            text = dict[key] || EN[key] || key
          }
          if (params) {
            text = text.replace(/\{(\w+)\}/g, (whole, name) =>
              params[name] === undefined ? whole : String(params[name]))
          }
          return text
        }
        function formatNumber(value, digits) {
          try {
            return new Intl.NumberFormat(currentLocaleId(), { maximumFractionDigits: digits === undefined ? 0 : digits }).format(value)
          } catch {
            return String(Math.round(value * 100) / 100)
          }
        }
        function formatBytes(bytes) {
          if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
          const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
          let value = bytes
          let unit = 0
          while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++ }
          return `${formatNumber(value, unit === 0 ? 0 : value < 10 ? 2 : 1)} ${units[unit]}`
        }
        function formatDuration(ms) {
          const value = Number(ms)
          if (ms === null || ms === undefined || !Number.isFinite(value) || value < 0) return '—'
          if (value < 1000) return `${formatNumber(value, value < 10 ? 1 : 0)} ms`
          const seconds = value / 1000
          if (seconds < 60) return `${formatNumber(seconds, seconds < 10 ? 2 : 1)} s`
          return `${Math.floor(seconds / 60)} min ${formatNumber(seconds % 60, 0)} s`
        }
        function formatRate(mibps) {
          const value = Number(mibps)
          if (mibps === null || mibps === undefined || !Number.isFinite(value) || value < 0) return '—'
          return `${formatNumber(value, value < 10 ? 2 : 1)} MiB/s`
        }
        function formatDateTime(isoValue) {
          const date = new Date(isoValue)
          if (Number.isNaN(date.getTime())) return ''
          try {
            return new Intl.DateTimeFormat(currentLocaleId(), {
              month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
            }).format(date)
          } catch { return date.toISOString() }
        }
        function formatClock(isoValue) {
          const date = new Date(isoValue)
          if (Number.isNaN(date.getTime())) return ''
          try {
            return new Intl.DateTimeFormat(currentLocaleId(), {
              hour: '2-digit', minute: '2-digit', second: '2-digit',
            }).format(date)
          } catch { return date.toISOString() }
        }
        function platformLabel(platform) {
          const key = `platform.${platform}`
          const label = translate(key)
          return label === key ? platform : label
        }
        function errorText(error) {
          if (!error) return ''
          const code = typeof error.code === 'string' ? error.code : 'operation_failed'
          if (ERROR_KEYS[code]) return translate(ERROR_KEYS[code])
          if (code === 'transport') return translate('err.transport')
          if (typeof error.message === 'string' && error.message && code !== 'operation_failed') return error.message
          return translate('err.operationFailed')
        }
        function pairTone(status) {
          if (status === 'approved') return 'success'
          if (status === 'awaiting_target_approval') return 'warn'
          if (status === 'rejected' || status === 'expired') return 'error'
          return 'neutral'
        }
        function requestTone(status) {
          if (status === 'approved') return 'success'
          if (status === 'pending_target' || status === 'awaiting_user') return 'warn'
          if (status === 'rejected' || status === 'expired' || status === 'failed') return 'error'
          return 'neutral'
        }
        function jobTone(status) {
          if (status === 'done') return 'success'
          if (status === 'failed') return 'error'
          if (status === 'cancelled') return 'neutral'
          return 'warn'
        }
        function progressPercent(progress, totals) {
          const bytesTotal = Number(progress?.bytesTotal) > 0 ? Number(progress.bytesTotal) : Number(totals?.bytes) > 0 ? Number(totals.bytes) : 0
          if (bytesTotal > 0) {
            const done = Math.max(0, Math.min(bytesTotal, Number(progress?.bytesDone) || 0))
            return Math.round(done * 100 / bytesTotal)
          }
          const filesTotal = Number(totals?.regularFiles) + Number(totals?.untrackedFiles) + Number(totals?.gitRepositories) || 0
          if (filesTotal > 0) return Math.min(100, Math.round((Number(progress?.filesDone) || 0) * 100 / filesTotal))
          return 0
        }
        function shortHash(hash) {
          return typeof hash === 'string' && hash.length > 18 ? `${hash.slice(0, 16)}…` : (hash || '')
        }
        function exclusionLabel(category) {
          const key = `exclusions.${category}`
          const label = translate(key)
          return label === key ? category : label
        }
        function errorFrom(caught) {
          return { code: caught && caught.code ? caught.code : 'operation_failed', message: caught && caught.message ? caught.message : '' }
        }
        function defaultSelectionFor(request) {
          const defaults = {}
          for (const workspace of request.plan.workspaces) {
            const optional = (workspace.optionalEntries || []).filter(entry => {
              const directory = workspace.directories[entry.directoryIndex]
              const top = directory && (directory.topLevel || []).find(item => item.relativePath === entry.relativePath)
              return top && top.defaultSelected === true
            }).map(entry => entry.key)
            defaults[workspace.workspaceId] = { included: true, optional, sessions: false }
          }
          return defaults
        }
        function selectionSummaryFor(plan, selection) {
          let workspaces = 0
          let bytes = 0
          let files = 0
          let sessions = 0
          for (const workspace of plan.workspaces) {
            const choice = selection[workspace.workspaceId]
            if (!choice || choice.included !== true) continue
            workspaces++
            bytes += workspace.includedBytes
            files += workspace.includedFiles
            for (const key of choice.optional || []) {
              const entry = workspace.optionalEntries.find(candidate => candidate.key === key)
              if (!entry) continue
              bytes += entry.sizeBytes
              files += entry.fileCount
            }
            if (choice.sessions === true && workspace.history && Array.isArray(workspace.history.rootSessionIds)) {
              sessions += workspace.history.rootSessionIds.length
            }
          }
          return { workspaces, bytes, files, sessions }
        }

        function Stat(props) {
          return h('div', { className: 'dsh-lanm-stat' },
            h('div', { className: 'dsh-lanm-stat-label' }, props.label),
            h('div', { className: 'dsh-lanm-stat-value' }, props.value))
        }

        function ExcludedTags(props) {
          const counts = props.counts || {}
          const entries = Object.entries(counts).filter(([, count]) => count > 0)
          if (entries.length === 0) return h('div', { className: 'dsh-lanm-hint' }, translate('inventory.excludedNone'))
          return h('div', { className: 'dsh-lanm-tags' },
            entries.map(([category, count]) => h('span', { key: category, className: 'dsh-lanm-tag' },
              h('span', null, exclusionLabel(category)),
              h('span', { className: 'dsh-lanm-muted' }, `× ${formatNumber(count)}`))))
        }

        function DirectoryDetails(props) {
          const directory = props.directory
          const t = translate
          return h('div', { className: 'dsh-lanm-dir' },
            h('div', { className: 'dsh-lanm-dir-path' },
              h('span', { className: 'dsh-lanm-muted' }, `${directory.role === 'primary' ? t('inventory.primary') : t('inventory.additional')} · `),
              h('span', { className: 'dsh-lanm-mono' }, directory.path)),
            !directory.exists ? h('div', { className: 'dsh-lanm-alert dsh-lanm-alert-warn' }, h('div', null, t('inventory.missing'))) : null,
            directory.exists && directory.topLevel.length > 0 ? h('div', { className: 'dsh-lanm-table' },
              h('div', { className: 'dsh-lanm-table-scroll' },
                h('div', { className: 'dsh-lanm-table-head' },
                  h('span', null, t('inventory.colEntry')),
                  h('span', { className: 'dsh-lanm-table-num' }, t('inventory.colSize')),
                  h('span', { className: 'dsh-lanm-table-num' }, t('inventory.colFiles'))),
                directory.topLevel.map(entry => h('div', {
                  key: entry.relativePath,
                  className: `dsh-lanm-table-row${entry.optional ? ' is-optional' : ''}`,
                },
                  h('span', { className: 'dsh-lanm-table-name' },
                    h('span', { className: 'dsh-lanm-mono' }, entry.relativePath),
                    entry.optional ? h(Badge, { tone: 'warn' }, t('inventory.optional')) : null),
                  h('span', { className: 'dsh-lanm-table-num' }, formatBytes(entry.sizeBytes)),
                  h('span', { className: 'dsh-lanm-table-num' }, formatNumber(entry.fileCount)))))) : null,
            directory.excludedTopLevel && directory.excludedTopLevel.length > 0 ? h('div', { className: 'dsh-lanm-hint' }, t('inventory.excludedTitle')) : null,
            directory.excludedTopLevel && directory.excludedTopLevel.length > 0 ? h('div', { className: 'dsh-lanm-tags' },
              directory.excludedTopLevel.map(entry => h('span', { key: entry.relativePath, className: 'dsh-lanm-tag' },
                h('span', { className: 'dsh-lanm-mono' }, entry.relativePath),
                h('span', { className: 'dsh-lanm-muted' }, exclusionLabel(entry.category))))) : null,
            Object.keys(directory.excludedCounts || {}).length > 0 ? h('div', { className: 'dsh-lanm-hint' }, t('inventory.moreExclusions')) : null,
            Object.keys(directory.excludedCounts || {}).length > 0 ? h(ExcludedTags, { counts: directory.excludedCounts }) : null,
            directory.errors && directory.errors.length > 0 ? h('div', { className: 'dsh-lanm-tags' },
              directory.errors.map((error, index) => h('span', { key: `${error.code}-${index}`, className: 'dsh-lanm-tag is-error' },
                `${error.code} · ${error.relativePath}`))) : null,
            directory.truncated ? h('div', { className: 'dsh-lanm-hint' }, t('inventory.truncated')) : null)
        }

        function WorkspaceInventory(props) {
          const workspace = props.workspace
          const t = translate
          const primary = workspace.directories.find(directory => directory.role === 'primary') || workspace.directories[0]
          return h('details', { className: 'dsh-lanm-workspace' },
            h('summary', { className: 'dsh-lanm-workspace-summary' },
              h('div', { className: 'dsh-lanm-workspace-main' },
                h('div', { className: 'dsh-lanm-workspace-title' },
                  h('span', { className: 'dsh-lanm-workspace-name' }, workspace.title),
                  workspace.gitRepository ? h(Badge, { tone: 'neutral' }, t('inventory.git')) : null,
                  workspace.optionalEntries.length > 0 ? h(Badge, { tone: 'warn' }, t('inventory.hasOptional')) : null),
                h('div', { className: 'dsh-lanm-workspace-path dsh-lanm-mono' }, primary ? primary.path : workspace.workspaceId)),
              h('div', { className: 'dsh-lanm-workspace-stats' },
                h('span', null, h('strong', null, formatBytes(workspace.totalBytes))),
                h('span', null, t('inventory.files', { count: formatNumber(workspace.totalFiles) })),
                h('span', null, t('inventory.sessions', { count: formatNumber(workspace.sessionCount) })))),
            h('div', { className: 'dsh-lanm-workspace-body' },
              workspace.optionalEntries.length > 0 ? h('div', { className: 'dsh-lanm-hint' }, t('inventory.optionalHint')) : null,
              workspace.warnings > 0 ? h('div', { className: 'dsh-lanm-alert dsh-lanm-alert-warn' }, h('div', null, t('inventory.warnings', { count: formatNumber(workspace.warnings) }))) : null,
              workspace.directories.map((directory, index) => h(DirectoryDetails, { key: `${directory.path}-${index}`, directory }))))
        }

        function TopLevelTable(props) {
          const directories = props.directories || []
          if (directories.every(directory => !directory.exists || directory.topLevel.length === 0)) return null
          return h('div', null, directories.map((directory, index) => h(DirectoryDetails, { key: `${directory.path}-${index}`, directory })))
        }

        function WorkspaceChoice(props) {
          const { workspace, interactive, selected, targetChecks, disabled, showTargetPath, targetPath } = props
          const t = translate
          const included = interactive ? !!(selected && selected.included) : selected.included
          const optional = interactive ? (selected && Array.isArray(selected.optional) ? selected.optional : []) : (selected.optional || [])
          const sessions = interactive ? selected && selected.sessions === true : selected && selected.sessions === true
          const allOptional = workspace.optionalEntries || []
          const historyRootCount = workspace.history && Array.isArray(workspace.history.rootSessionIds)
            ? workspace.history.rootSessionIds.length
            : 0
          const primary = workspace.directories[0]
          return h('div', { className: `dsh-lanm-choice${included ? '' : ' is-off'}` },
            h('div', { className: 'dsh-lanm-choice-main' },
              interactive ? h('input', {
                type: 'checkbox', className: 'dsh-lanm-checkbox', checked: included, disabled,
                onChange: event => props.onToggleWorkspace(event.target.checked),
                'aria-label': `${t('incoming.includeWorkspace')} ${workspace.title}`,
              }) : h('span', { className: 'dsh-lanm-checkbox', 'aria-hidden': true, style: { visibility: 'hidden' } }),
              h('div', { className: 'dsh-lanm-choice-content' },
                h('label', {
                  className: `dsh-lanm-check-label${disabled ? ' is-disabled' : ''}`,
                  onClick: interactive && !disabled ? event => { if (event.target.tagName !== 'INPUT') props.onToggleWorkspace(!included) } : undefined,
                },
                  h('span', null, workspace.title),
                  workspace.gitRepository ? h(Badge, { tone: 'neutral' }, t('inventory.git')) : null,
                  !included ? h(Badge, { tone: 'neutral' }, t('incoming.willBeExcluded')) : null),
                h('div', { className: 'dsh-lanm-dir-row' },
                  h('span', { className: 'dsh-lanm-dir-label' }, t('dirs.snapshotSource')),
                  h('span', { className: 'dsh-lanm-dir-note' }, t('dirs.senderSide')),
                  h('span', { className: 'dsh-lanm-choice-path dsh-lanm-dir-value dsh-lanm-mono' },
                    workspace.directories.map(directory => directory.path).join(' · ') || (primary ? primary.path : ''))),
                workspace.returnSync && workspace.returnSync.version === 1
                  ? h('div', { className: 'dsh-lanm-hint' }, t('incoming.returnSource')) : null,
                h('div', { className: 'dsh-lanm-choice-stats' },
                  h('span', null, formatBytes(workspace.includedBytes)),
                  h('span', null, t('inventory.files', { count: formatNumber(workspace.includedFiles) })),
                  h('span', null, t('inventory.sessions', { count: formatNumber(workspace.sessionCount) })),
                  workspace.directories.map(directory => {
                    const check = targetChecks && targetChecks[directory.path]
                    if (!check) return null
                    const label = !check.exists ? t('incoming.targetMissing') : check.isDirectory ? t('incoming.targetExists') : t('incoming.targetNotDirectory')
                    return h('span', { key: directory.path, className: check.exists && check.isDirectory ? 'dsh-lanm-muted' : '' }, `· ${label}`)
                  })),
                interactive && showTargetPath && included ? h('label', { className: 'dsh-lanm-target-field' },
                  h('span', { className: 'dsh-lanm-field-label dsh-lanm-dir-label' }, `${t('dirs.snapshotReceive')} · ${t('incoming.targetPath')}`),
                  h('input', {
                    className: 'dsh-lanm-input dsh-lanm-mono dsh-lanm-input-highlight', type: 'text', value: targetPath || '',
                    placeholder: t('incoming.targetPathPlaceholder'), disabled: disabled || !!(workspace.returnSync && workspace.returnSync.version === 1), autoComplete: 'off', spellCheck: false,
                    'aria-label': `${t('incoming.targetPath')} ${workspace.title}`,
                    onChange: event => props.onChangeTargetPath(event.target.value),
                  })) : null,
                interactive && showTargetPath && included && historyRootCount > 0 ? h('label', { className: 'dsh-lanm-optional-row', style: { padding: '9px 0 0 0', alignItems: 'flex-start' } },
                  h('input', {
                    type: 'checkbox', className: 'dsh-lanm-checkbox', checked: sessions, disabled: disabled || !included,
                    onChange: event => props.onToggleSessions(event.target.checked),
                    'aria-label': `${t('incoming.includeSessions', { count: formatNumber(historyRootCount) })} — ${workspace.title}`,
                  }),
                  h('span', { className: 'dsh-lanm-choice-content' },
                    h('span', null, t('incoming.includeSessions', { count: formatNumber(historyRootCount) })),
                    h('span', { className: 'dsh-lanm-small dsh-lanm-muted' }, t('incoming.sessionHint')))) : null,
                allOptional.length > 0 && included ? h('div', { className: 'dsh-lanm-optionals', style: { padding: '9px 0 0 0' } },
                  allOptional.map(entry => {
                    const checked = optional.includes(entry.key)
                    return h('label', { key: entry.key, className: 'dsh-lanm-optional-row' },
                      interactive ? h('input', {
                        type: 'checkbox', className: 'dsh-lanm-checkbox', checked, disabled: disabled || !included,
                        onChange: event => props.onToggleOptional(entry.key, event.target.checked),
                      }) : h('span', { className: 'dsh-lanm-dot', style: { marginTop: 6, color: checked ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-label-secondary)' }, 'aria-hidden': true }),
                      h('span', { className: 'dsh-lanm-choice-content' },
                        h('span', { className: 'dsh-lanm-mono' }, entry.relativePath),
                        h('span', { className: 'dsh-lanm-choice-stats' },
                          h(Badge, { tone: 'warn' }, t('incoming.optionalDefaultOff')),
                          h('span', null, formatBytes(entry.sizeBytes)),
                          h('span', null, t('inventory.files', { count: formatNumber(entry.fileCount) })))))
                  })) : null)),
            h('details', { className: 'dsh-lanm-details', style: { margin: '0 11px 10px 36px' } },
              h('summary', null, t('incoming.moreDetails')),
              h(TopLevelTable, { directories: workspace.directories }),
              Object.keys(workspace.excludedCounts || {}).length > 0 ? h('div', { className: 'dsh-lanm-hint' }, t('inventory.excludedTitle')) : null,
              Object.keys(workspace.excludedCounts || {}).length > 0 ? h(ExcludedTags, { counts: workspace.excludedCounts }) : null))
        }

        function PanelIcon(props) {
          const size = props && typeof props.size === 'number' ? props.size : 18
          return h('svg', {
            width: size, height: size, viewBox: '0 0 36 36', fill: 'none',
            'aria-hidden': true, style: { display: 'block' },
          },
            h('rect', { x: 4, y: 12, width: 10, height: 12, rx: 2.5, fill: 'currentColor' }),
            h('rect', { x: 22, y: 12, width: 10, height: 12, rx: 2.5, fill: 'currentColor', opacity: 0.58 }),
            h('path', {
              d: 'M14.6 15.6h6.8m-2.1-2.1 2.1 2.1-2.1 2.1', stroke: 'currentColor',
              strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round',
            }),
            h('path', {
              d: 'M21.4 21.4h-6.8m2.1 2.1-2.1-2.1 2.1-2.1', stroke: 'currentColor', opacity: 0.72,
              strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round',
            }))
        }

        function MigrationPanel() {
          return h('div', { className: 'dsh-lanm-panel' }, h(App))
        }

        function App() {
          const t = translate
          const [data, setData] = useState(null)
          const [loadError, setLoadError] = useState(null)
          const [actionError, setActionError] = useState(null)
          const [notice, setNotice] = useState('')
          const [busy, setBusy] = useState('')
          const [selectedInterface, setSelectedInterface] = useState('')
          const [listenPort, setListenPort] = useState('42819')
          const [address, setAddress] = useState('')
          const [port, setPort] = useState('42819')
          const [code, setCode] = useState('')
          const [selections, setSelections] = useState({})
          const [targetPaths, setTargetPaths] = useState({})
          const [snapshotsRootDraft, setSnapshotsRootDraft] = useState('')
          const [transfersRootDraft, setTransfersRootDraft] = useState('')
          const [localeTick, setLocaleTick] = useState(0)
          const alive = useRef(true)

          useEffect(() => {
            alive.current = true
            if (ctx.locale && typeof ctx.locale.subscribe === 'function') {
              let unsubscribe = null
              try { unsubscribe = ctx.locale.subscribe(() => setLocaleTick(value => value + 1)) } catch {}
              return () => {
                alive.current = false
                if (typeof unsubscribe === 'function') unsubscribe()
              }
            }
            return () => { alive.current = false }
          }, [])

          useEffect(() => {
            let cancelled = false
            let timer = null
            let inFlight = false
            async function poll() {
              if (cancelled || inFlight) return
              inFlight = true
              try {
                const next = await api.state()
                if (cancelled) return
                setData(next)
                setLoadError(previous => previous === null ? previous : null)
              } catch (caught) {
                if (cancelled) return
                const nextError = errorFrom(caught)
                setLoadError(previous =>
                  previous && previous.code === nextError.code && previous.message === nextError.message ? previous : nextError)
              } finally {
                inFlight = false
                if (!cancelled) timer = setTimeout(poll, 1000)
              }
            }
            poll()
            return () => { cancelled = true; if (timer !== null) clearTimeout(timer) }
          }, [])

          useEffect(() => {
            if (!notice) return undefined
            const timer = setTimeout(() => setNotice(''), 5000)
            return () => clearTimeout(timer)
          }, [notice])

          useEffect(() => {
            if (!data) return
            const interfaces = data.interfaces || []
            setSelectedInterface(previous =>
              interfaces.some(item => item.address === previous) ? previous : (interfaces[0] ? interfaces[0].address : ''))
            setListenPort(previous => previous || String(data.defaults.port))
          }, [data && data.interfaces])

          useEffect(() => {
            if (!data) return
            setSelections(previous => {
              let changed = false
              const next = { ...previous }
              for (const request of data.incomingRequests || []) {
                if (request.status !== 'awaiting_user' || next[request.requestId]) continue
                next[request.requestId] = defaultSelectionFor(request)
                changed = true
              }
              return changed ? next : previous
            })
          }, [data && data.incomingRequests])

          useEffect(() => {
            if (!data) return
            setTargetPaths(previous => {
              let changed = false
              const next = { ...previous }
              for (const request of data.incomingRequests || []) {
                if (request.status !== 'awaiting_user') continue
                const current = next[request.requestId] ? { ...next[request.requestId] } : {}
                let requestChanged = false
                for (const workspace of request.plan.workspaces) {
                  if (current[workspace.workspaceId] !== undefined) continue
                  current[workspace.workspaceId] = workspace.returnSync && workspace.returnSync.version === 1
                    ? workspace.returnSync.originalRootPath
                    : (workspace.directories[0] ? workspace.directories[0].path : '')
                  requestChanged = true
                }
                if (requestChanged) {
                  next[request.requestId] = current
                  changed = true
                }
              }
              return changed ? next : previous
            })
          }, [data && data.incomingRequests])

          useEffect(() => {
            if (!data || !data.lastReset) return
            resetDraftState()
            if (data.lastReset.reason !== 'local_stop') {
              setNotice('')
              setActionError(null)
            }
          }, [data && data.lastReset ? `${data.lastReset.at}|${data.lastReset.reason}` : ''])

          useEffect(() => {
            if (!data || !data.paths) return
            setSnapshotsRootDraft(previous => previous || data.paths.snapshotsDir || '')
            setTransfersRootDraft(previous => previous || data.paths.transfersDir || '')
          }, [data && data.paths ? `${data.paths.snapshotsDir}|${data.paths.transfersDir}` : ''])

          async function runAction(id, operation, successNotice, onSuccess) {
            if (busy) return
            setBusy(id)
            setActionError(null)
            setNotice('')
            try {
              const next = await operation()
              if (!alive.current) return
              if (next) setData(next)
              if (successNotice) setNotice(successNotice)
              if (onSuccess) onSuccess(next)
            } catch (caught) {
              if (alive.current) setActionError(errorFrom(caught))
            } finally {
              if (alive.current) setBusy('')
            }
          }

          function resetDraftState() {
            setSelectedInterface('')
            setListenPort(String((data && data.defaults && data.defaults.port) || '42819'))
            setAddress('')
            setPort(String((data && data.defaults && data.defaults.port) || '42819'))
            setCode('')
            setSelections({})
            setTargetPaths({})
          }

          function stopPlanAction() {
            runAction('stopPlan', () => api.stopPlan(), 'notice.planStopped', () => resetDraftState())
          }

          function saveStorageRoots() {
            runAction('storageRoots', () => api.setStorageRoots({
              snapshotsRoot: snapshotsRootDraft.trim(),
              transfersRoot: transfersRootDraft.trim(),
            }), 'notice.storageRootsSaved', next => {
              if (next && next.paths) {
                setSnapshotsRootDraft(next.paths.snapshotsDir || '')
                setTransfersRootDraft(next.paths.transfersDir || '')
              }
            })
          }

          function copyCode() {
            const value = data && data.listener ? data.listener.pairingCode : ''
            if (!value) return
            const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : null
            if (!clipboard || typeof clipboard.writeText !== 'function') {
              setActionError({ code: 'copy_failed', message: '' })
              return
            }
            clipboard.writeText(value).then(() => {
              if (alive.current) { setActionError(null); setNotice('notice.codeCopied') }
            }).catch(() => {
              if (alive.current) setActionError({ code: 'copy_failed', message: '' })
            })
          }

          function toggleWorkspace(requestId, workspaceId, checked) {
            setSelections(previous => {
              const current = previous[requestId] || {}
              const workspace = current[workspaceId] || { included: true, optional: [], sessions: false }
              return {
                ...previous,
                [requestId]: {
                  ...current,
                  [workspaceId]: {
                    included: checked,
                    optional: checked ? workspace.optional : [],
                    sessions: checked ? workspace.sessions === true : false,
                  },
                },
              }
            })
          }

          function toggleSessions(requestId, workspaceId, checked) {
            setSelections(previous => {
              const current = previous[requestId] || {}
              const workspace = current[workspaceId] || { included: true, optional: [], sessions: false }
              return {
                ...previous,
                [requestId]: {
                  ...current,
                  [workspaceId]: {
                    included: workspace.included !== false,
                    optional: workspace.optional || [],
                    sessions: checked === true && workspace.included !== false,
                  },
                },
              }
            })
          }

          function toggleOptional(requestId, workspaceId, key, checked) {
            setSelections(previous => {
              const current = previous[requestId] || {}
              const workspace = current[workspaceId] || { included: true, optional: [], sessions: false }
              const set = new Set(workspace.optional || [])
              if (checked) set.add(key)
              else set.delete(key)
              return {
                ...previous,
                [requestId]: {
                  ...current,
                  [workspaceId]: { included: workspace.included !== false, optional: [...set], sessions: workspace.sessions === true },
                },
              }
            })
          }

          function updateTargetPath(requestId, workspaceId, value) {
            setTargetPaths(previous => ({
              ...previous,
              [requestId]: { ...(previous[requestId] || {}), [workspaceId]: value },
            }))
          }

          function targetMappingsFor(request, selection) {
            const paths = {}
            for (const workspace of request.plan.workspaces) {
              if (!selection[workspace.workspaceId] || selection[workspace.workspaceId].included !== true) continue
              const fallback = workspace.returnSync && workspace.returnSync.version === 1
                ? workspace.returnSync.originalRootPath
                : (workspace.directories[0] ? workspace.directories[0].path : '')
              paths[workspace.workspaceId] = String(targetPaths[request.requestId]?.[workspace.workspaceId] ?? fallback).trim()
            }
            return paths
          }

          function isAbsoluteTargetPath(value) {
            return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('/')
          }

          function renderAlert(kind, icon, title, body, role) {
            return h('div', { className: `dsh-lanm-alert dsh-lanm-alert-${kind}`, role }, 
              h('span', { className: 'dsh-lanm-alert-icon' }, h(Icon, { name: icon, size: 17 })),
              h('div', { className: 'dsh-lanm-alert-body' },
                title ? h('strong', null, title) : null,
                h('div', null, body)))
          }

          const style = h('style', null, CSS)
          if (!data) {
            return h('div', { className: 'dsh-lanm-root' }, style,
              h('div', { className: 'dsh-lanm-header' },
                h('div', { className: 'dsh-lanm-title-block' },
                  h('div', { className: 'dsh-lanm-title-row' },
                    h('h1', { className: 'dsh-lanm-title' }, t('title')),
                    h(Badge, { tone: 'brand' }, t('phaseBadge'))),
                  h('p', { className: 'dsh-lanm-subtitle' }, t('subtitle')))),
              loadError ? renderAlert('error', 'lock', t('errorTitle'), errorText(loadError), 'alert') : null,
              h('div', { className: 'dsh-lanm-loading' }, h('span', { className: 'dsh-lanm-spinner' }), h('span', null, t('loading'))))
          }

          const listener = data.listener || {}
          const active = listener.active === true
          const interfaces = data.interfaces || []
          const incomingPairings = [...(data.incomingPairings || [])]
          const pendingPairings = incomingPairings.filter(pair => pair.status === 'awaiting_target_approval')
            .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
          const trustedPairings = incomingPairings.filter(pair => pair.status === 'approved')
            .sort((a, b) => String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)))
          const outgoingPairings = [...(data.outgoingPairings || [])]
            .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
          const activeOutgoingIds = currentPairingIds(outgoingPairings, pair => pair.endpoint?.address || pair.peer?.address)
          const activeTrustedIds = currentPairingIds(trustedPairings, pair => pair.peer?.address)
          const incomingRequests = [...(data.incomingRequests || [])]
            .sort((a, b) => {
              if (a.status === 'awaiting_user' && b.status !== 'awaiting_user') return -1
              if (a.status !== 'awaiting_user' && b.status === 'awaiting_user') return 1
              return String(b.receivedAt).localeCompare(String(a.receivedAt))
            })
          const outgoingRequests = [...(data.outgoingRequests || [])]
            .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
          const transfers = [...(data.transfers || [])]
            .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
          const quiesce = data.quiesce || null
          const inventory = data.inventory
          const localFlow = deriveLocalFlow({
            data, active, incomingPairings, outgoingPairings, trustedPairings,
            incomingRequests, outgoingRequests, transfers,
          })
          const localFlowRoleLabel = t(localFlow.roleLabelKey)
          const localFlowRoleDesc = t(localFlow.roleDescKey)
          const senderLocked = localFlow.locked && localFlow.role === 'sender'
          const receiverLocked = localFlow.locked && localFlow.role === 'receiver'
          const roleLockNote = senderLocked ? t('flow.lockSender') : receiverLocked ? t('flow.lockReceiver') : ''
          const roleUnlockedNote = localFlow.finished ? t('flow.unlocked') : ''
          const oppositeRoleTitle = receiverLocked ? t('flow.lockReceiver') : senderLocked ? t('flow.lockSender') : undefined
          const lastReset = data.lastReset || null
          const lastResetDevice = lastReset?.deviceName || t('flow.unknownPeer')
          const lastResetText = !lastReset
            ? ''
            : lastReset.reason === 'peer_offline'
              ? t('flow.peerOffline', { device: lastResetDevice })
              : lastReset.reason === 'peer_stopped'
                ? t('flow.peerStopped', { device: lastResetDevice })
                : ''
          const hasActiveTransfer = transfers.some(job => FLOW_ACTIVE_STATUSES.has(job.status))
          const hasPanelState = Boolean(active || outgoingPairings.length > 0 || incomingPairings.length > 0 || outgoingRequests.length > 0 || incomingRequests.length > 0)
          const stopPlanDisabled = !!busy || hasActiveTransfer
          const stopPlanTitle = hasActiveTransfer ? t('flow.stopPlanBusy') : t('flow.stopPlanHint')
          let flowError = ''
          if (localFlow.transfer && (localFlow.transfer.status === 'failed' || localFlow.transfer.status === 'cancelled')) {
            flowError = localFlow.transfer.status === 'cancelled'
              ? t('flow.cancelled')
              : t('flow.failed', { message: errorText(localFlow.transfer.error) })
          } else if (localFlow.request && (localFlow.request.status === 'rejected' || localFlow.request.status === 'expired')) {
            flowError = localFlow.request.status === 'rejected' ? t('flow.planRejected') : t('flow.planExpired')
          }
          const topFlowSection = h('section', {
            className: `dsh-lanm-card dsh-lanm-topflow is-${localFlow.role}`,
            'aria-label': t('guide.title'),
          },
          h('div', { className: `dsh-lanm-role-banner is-${localFlow.role}`, 'aria-label': `${t('flow.roleLabel')}: ${localFlowRoleLabel}` },
            h('span', { className: 'dsh-lanm-role-arrow', 'aria-hidden': 'true' }, localFlow.role === 'sender' ? '→' : localFlow.role === 'receiver' ? '←' : '↔'),
            h('div', { className: 'dsh-lanm-role-copy' },
              h('div', { className: 'dsh-lanm-role-title-row' },
                h('span', { className: 'dsh-lanm-role-kicker' }, t('flow.roleLabel')),
                h('strong', { className: 'dsh-lanm-role-name' }, localFlowRoleLabel)),
              h('div', { className: 'dsh-lanm-role-desc' }, localFlowRoleDesc)),
            h('div', { className: 'dsh-lanm-role-peer' },
              h('span', { className: 'dsh-lanm-role-peer-label' }, t('flow.peer')),
              h('strong', null, localFlow.peer || t('flow.noPeer')))),
          h('div', { className: 'dsh-lanm-topflow-body' },
            lastResetText
              ? h('div', { className: `dsh-lanm-alert ${lastReset && lastReset.reason === 'peer_stopped' ? 'dsh-lanm-alert-info' : 'dsh-lanm-alert-warn'} dsh-lanm-flow-reset`, role: 'status' },
                  h('div', null, lastResetText))
              : null,
            h('div', { className: 'dsh-lanm-guide-head' },
              h('h2', { className: 'dsh-lanm-card-title' }, t('guide.title')),
              h('span', { className: 'dsh-lanm-hint dsh-lanm-guide-hint' }, t('flow.roleHint'))),
            h('ol', { className: 'dsh-lanm-guide-list' },
              [1, 2, 3, 4].map(index => h('li', { key: `guide-${index}` }, t(`guide.step${index}`)))),
            h('div', { className: 'dsh-lanm-divider' }),
            h('div', { className: 'dsh-lanm-flow-head' },
              h('h2', { className: 'dsh-lanm-card-title' }, t('flow.current')),
              h('div', { className: 'dsh-lanm-flow-head-right' },
                h('span', { className: 'dsh-lanm-hint dsh-lanm-flow-role-note' }, `${t('flow.roleLabel')}: ${localFlowRoleLabel}`),
                hasPanelState
                  ? h('button', {
                      type: 'button', className: 'dsh-lanm-btn dsh-lanm-btn-danger',
                      disabled: stopPlanDisabled, title: stopPlanTitle,
                      onClick: stopPlanAction,
                    }, busy === 'stopPlan' ? t('actions.working') : t('actions.stopPlan'))
                  : null)),
            h('div', { className: 'dsh-lanm-flow-chain', role: 'list', 'aria-label': `${t('flow.current')}: ${localFlowRoleLabel}` },
              localFlow.steps.flatMap((step, index) => {
                const stateLabel = t(`flow.state.${step.state}`)
                const stepNode = h('div', {
                  key: `flow-step-${index}`,
                  className: `dsh-lanm-flow-step is-${step.state}`,
                  role: 'listitem',
                  'aria-current': step.state === 'current' ? 'step' : undefined,
                  'aria-label': `${index + 1}. ${t(step.labelKey)} — ${stateLabel}`,
                },
                  h('span', { className: 'dsh-lanm-flow-node', 'aria-hidden': 'true' }, step.state === 'done' ? '✓' : step.state === 'error' ? '!' : String(index + 1)),
                  h('span', { className: 'dsh-lanm-flow-label' }, t(step.labelKey)))
                if (index === localFlow.steps.length - 1) return [stepNode]
                return [stepNode, h('div', { key: `flow-link-${index}`, className: `dsh-lanm-flow-link${step.state === 'done' ? ' is-lit' : ''}`, 'aria-hidden': 'true' })]
              })),
            localFlow.role === 'standby'
              ? h('div', { className: 'dsh-lanm-flow-empty', role: 'status' }, t('flow.standbyHint'))
              : null,
            roleLockNote
              ? h('div', { className: 'dsh-lanm-flow-lock', role: 'status' },
                  h(Icon, { name: 'lock', size: 14 }),
                  h('span', null, roleLockNote))
              : roleUnlockedNote ? h('div', { className: 'dsh-lanm-flow-unlocked' }, roleUnlockedNote) : null,
            flowError ? h('div', { className: 'dsh-lanm-flow-alert', role: 'status' }, flowError) : null))

          const localCard = h('div', { className: 'dsh-lanm-card' },
            h('div', { className: 'dsh-lanm-card-head' },
              h('div', null,
                h('h2', { className: 'dsh-lanm-card-title' }, t('local.title')),
                h('div', { className: 'dsh-lanm-muted dsh-lanm-small' }, data.device.name)),
              h(Badge, { tone: active ? 'success' : 'neutral' }, active ? t('local.listening') : t('local.stopped'))),
            h('div', { className: 'dsh-lanm-kv' },
              h('div', { className: 'dsh-lanm-kv-row' },
                h('span', { className: 'dsh-lanm-kv-label' }, t('local.fingerprint')),
                h('span', { className: 'dsh-lanm-kv-value dsh-lanm-mono' }, data.device.fingerprint)),
              h('div', { className: 'dsh-lanm-kv-row' },
                h('span', { className: 'dsh-lanm-kv-label' }, t('local.platform')),
                h('span', { className: 'dsh-lanm-kv-value' }, platformLabel(data.device.platform)))),
            data.paths ? h('div', { className: 'dsh-lanm-storage-settings' },
              h('div', { className: 'dsh-lanm-subhead' }, t('local.storageRootsTitle')),
              h('div', { className: 'dsh-lanm-dir-row' },
                h('span', { className: 'dsh-lanm-dir-label' }, t('dirs.storageSource')),
                h('span', { className: 'dsh-lanm-dir-note' }, t('dirs.senderSide'))),
              h('input', {
                className: 'dsh-lanm-input dsh-lanm-mono dsh-lanm-input-highlight', type: 'text',
                value: snapshotsRootDraft, placeholder: data.paths.defaultSnapshotsDir || '',
                disabled: !!busy, autoComplete: 'off', spellCheck: false,
                'aria-label': t('dirs.storageSource'),
                onChange: event => setSnapshotsRootDraft(event.target.value),
              }),
              h('div', { className: 'dsh-lanm-dir-row' },
                h('span', { className: 'dsh-lanm-dir-label' }, t('dirs.storageReceive')),
                h('span', { className: 'dsh-lanm-dir-note' }, t('dirs.receiverSide'))),
              h('input', {
                className: 'dsh-lanm-input dsh-lanm-mono dsh-lanm-input-highlight', type: 'text',
                value: transfersRootDraft, placeholder: data.paths.defaultTransfersDir || '',
                disabled: !!busy, autoComplete: 'off', spellCheck: false,
                'aria-label': t('dirs.storageReceive'),
                onChange: event => setTransfersRootDraft(event.target.value),
              }),
              h('div', { className: 'dsh-lanm-btn-row' },
                h('button', {
                  type: 'button', className: 'dsh-lanm-btn dsh-lanm-btn-primary', disabled: !!busy,
                  onClick: saveStorageRoots,
                }, busy === 'storageRoots' ? t('actions.working') : t('actions.saveStorageRoots'))),
              h('div', { className: 'dsh-lanm-hint' }, t('local.storageRootsHint'))) : null,
            active
              ? h('div', null,
                  h('div', { className: 'dsh-lanm-status-line is-success' },
                    h('span', { className: 'dsh-lanm-dot' }),
                    h('span', null, t('local.listeningAt', { address: `${listener.host}:${listener.port}` }))),
                  h('div', { className: 'dsh-lanm-hint' }, listener.discoveryActive ? t('local.discoveryOn') : t('local.discoveryHint')),
                  listener.discoveryError ? h('div', { className: 'dsh-lanm-hint' }, listener.discoveryError) : null,
                  h('div', { className: 'dsh-lanm-code-box' },
                    h('div', { className: 'dsh-lanm-field-label' }, t('local.pairingCode')),
                    h('div', { className: 'dsh-lanm-code' }, listener.pairingCode || '—'),
                    h('div', { className: 'dsh-lanm-hint' }, t('local.pairingCodeHint')),
                    listener.pairingCodeExpiresAt ? h('div', { className: 'dsh-lanm-hint' }, t('local.codeExpires', { time: formatClock(listener.pairingCodeExpiresAt) })) : null,
                    h('div', { className: 'dsh-lanm-btn-row' },
                      h('button', { type: 'button', className: 'dsh-lanm-btn', onClick: copyCode, disabled: !listener.pairingCode }, t('actions.copyCode')),
                      h('button', { type: 'button', className: 'dsh-lanm-btn', onClick: () => runAction('rotate', () => api.rotatePairingCode(), 'notice.codeRotated'), disabled: !!busy }, busy === 'rotate' ? t('actions.working') : t('actions.rotateCode')))),
                  h('div', { className: 'dsh-lanm-btn-row' },
                    h('button', { type: 'button', className: 'dsh-lanm-btn', onClick: () => runAction('stop', () => api.stopListening(), 'notice.stopped'), disabled: !!busy || receiverLocked, title: receiverLocked ? t('flow.lockReceiver') : undefined }, busy === 'stop' ? t('actions.working') : t('actions.stopListening'))))
              : h('div', null,
                  h('p', { className: 'dsh-lanm-hint' }, t('local.listenHint')),
                  h('div', { className: 'dsh-lanm-row' },
                    h('label', { className: 'dsh-lanm-field' },
                      h('span', { className: 'dsh-lanm-field-label' }, t('local.interface')),
                      interfaces.length > 0 ? h('select', {
                        className: 'dsh-lanm-select', value: selectedInterface, disabled: !!busy,
                        onChange: event => setSelectedInterface(event.target.value),
                      },
                        interfaces.map(item => h('option', { key: `${item.name}-${item.address}`, value: item.address },
                          `${item.name} — ${item.address}`))) : h('div', { className: 'dsh-lanm-hint' }, t('local.noInterfaces'))),
                    h('label', { className: 'dsh-lanm-field is-narrow' },
                      h('span', { className: 'dsh-lanm-field-label' }, t('local.port')),
                      h('input', {
                        className: 'dsh-lanm-input', type: 'number', min: 1024, max: 65535, inputMode: 'numeric',
                        value: listenPort, disabled: !!busy, onChange: event => setListenPort(event.target.value),
                      })),
                    h('button', {
                      type: 'button', className: 'dsh-lanm-btn dsh-lanm-btn-primary dsh-lanm-btn-highlight',
                      disabled: !!busy || interfaces.length === 0 || senderLocked,
                      title: senderLocked ? t('flow.lockSender') : undefined,
                      onClick: () => runAction('listen', () => api.startListening({ host: selectedInterface, port: Number(listenPort) }), 'notice.listening'),
                    }, busy === 'listen' ? t('actions.working') : t('actions.startListening')))))

          const discoveryCard = h('div', { className: 'dsh-lanm-card' },
            h('div', { className: 'dsh-lanm-card-head' },
              h('div', null,
                h('h2', { className: 'dsh-lanm-card-title' }, t('discover.title')),
                h('div', { className: 'dsh-lanm-hint', style: { marginTop: 3 } }, t('discover.subtitle')))),
            h('div', { className: 'dsh-lanm-btn-row', style: { marginTop: 0 } },
              h('button', {
                type: 'button', className: 'dsh-lanm-btn dsh-lanm-btn-highlight',
                onClick: () => runAction('lan', () => api.scanLan(), 'notice.discoveryDone'),
                disabled: !!busy,
              }, busy === 'lan' ? h('span', { className: 'dsh-lanm-spinner' }) : null, busy === 'lan' ? t('discover.scanning') : t('actions.scanLan'))),
            h('div', { className: 'dsh-lanm-discovery-list' },
              (data.discovered || []).length === 0
                ? h('div', { className: 'dsh-lanm-hint' }, t('discover.noDevices'))
                : (data.discovered || []).map(item => h('div', { key: `${item.device.instanceId}-${item.address}-${item.port}`, className: 'dsh-lanm-discovery' },
                    h('div', { className: 'dsh-lanm-discovery-main' },
                      h('div', { className: 'dsh-lanm-discovery-name' }, item.device.name),
                      h('div', { className: 'dsh-lanm-small dsh-lanm-muted dsh-lanm-mono' }, `${item.address}:${item.port}`),
                      h('div', { className: 'dsh-lanm-small dsh-lanm-muted' }, t('discover.foundAt', { address: item.address }))),
                    h('button', {
                      type: 'button', className: 'dsh-lanm-btn',
                      onClick: () => { setAddress(item.address); setPort(String(item.port)) },
                    }, t('actions.useAddress'))))),
            h('div', { className: 'dsh-lanm-divider' }),
            h('div', { className: 'dsh-lanm-subhead' }, t('discover.manualTitle')),
            h('div', { className: 'dsh-lanm-row', style: { marginTop: 0 } },
              h('label', { className: 'dsh-lanm-field' },
                h('span', { className: 'dsh-lanm-field-label' }, t('discover.address')),
                h('input', {
                  className: 'dsh-lanm-input dsh-lanm-mono', type: 'text', inputMode: 'decimal',
                  placeholder: t('discover.addressPlaceholder'), value: address, autoComplete: 'off', spellCheck: false,
                  disabled: !!busy, onChange: event => setAddress(event.target.value),
                })),
              h('label', { className: 'dsh-lanm-field is-narrow' },
                h('span', { className: 'dsh-lanm-field-label' }, t('discover.port')),
                h('input', {
                  className: 'dsh-lanm-input', type: 'number', min: 1, max: 65535, inputMode: 'numeric',
                  value: port, disabled: !!busy, onChange: event => setPort(event.target.value),
                }))),
            h('label', { className: 'dsh-lanm-field', style: { marginTop: 10 } },
              h('span', { className: 'dsh-lanm-field-label' }, t('discover.code')),
              h('input', {
                className: 'dsh-lanm-input dsh-lanm-mono', type: 'text', inputMode: 'text',
                placeholder: t('discover.codePlaceholder'), value: code, autoComplete: 'off', spellCheck: false,
                disabled: !!busy, maxLength: 48,
                onChange: event => setCode(event.target.value.toUpperCase()),
              })),
            h('div', { className: 'dsh-lanm-btn-row' },
              h('button', {
                type: 'button', className: 'dsh-lanm-btn dsh-lanm-btn-primary', disabled: !!busy || receiverLocked,
                title: receiverLocked ? t('flow.lockReceiver') : undefined,
                onClick: () => runAction('pair', () => api.pairWithTarget({ address: address.trim(), port: Number(port), code: code.trim() }), 'notice.pairSent', () => setCode('')),
              }, busy === 'pair' ? t('actions.working') : t('actions.pair'))),
            h('p', { className: 'dsh-lanm-hint' }, t('discover.pairingHint')),
            h('div', { className: 'dsh-lanm-divider' }),
            h('div', { className: 'dsh-lanm-subhead' }, t('pairs.title')),
            outgoingPairings.length === 0
              ? h('div', { className: 'dsh-lanm-hint', style: { marginTop: 0 } }, t('pairs.empty'))
              : h('div', null, outgoingPairings.map(pair => {
                  const isActive = activeOutgoingIds.has(pair.pairingId)
                  const badgeTone = isActive ? 'success' : (pair.status === 'approved' ? 'neutral' : pairTone(pair.status))
                  const badgeLabel = t(`pairStatus.${pair.status}`)
                  return h('div', { key: pair.pairingId, className: 'dsh-lanm-pair-item' },
                  h('div', { className: 'dsh-lanm-pair-head' },
                    h('span', { className: 'dsh-lanm-pair-name' }, pair.peer.device.name),
                    h(Badge, {
                      tone: badgeTone,
                      ...(isActive ? { accent: pairingAccent(pair.pairingId), title: pair.pairingId } : {}),
                    }, isActive ? `${t('pairs.current')} · ${badgeLabel}` : badgeLabel)),
                  h('div', { className: 'dsh-lanm-kv' },
                    h('div', { className: 'dsh-lanm-kv-row' },
                      h('span', { className: 'dsh-lanm-kv-label' }, t('local.fingerprint')),
                      h('span', { className: 'dsh-lanm-kv-value dsh-lanm-mono' }, pair.peer.device.fingerprint || '—')),
                    h('div', { className: 'dsh-lanm-kv-row' },
                      h('span', { className: 'dsh-lanm-kv-label' }, t('discover.address')),
                      h('span', { className: 'dsh-lanm-kv-value dsh-lanm-mono' }, `${pair.endpoint.address}:${pair.endpoint.port}`))),
                  pair.lastPollError ? h('div', { className: 'dsh-lanm-hint' }, pair.lastPollError) : null,
                  pair.status === 'awaiting_target_approval' && pair.expiresAt
                    ? h('div', { className: 'dsh-lanm-hint' }, t('incoming.expiresAt', { time: formatDateTime(pair.expiresAt) }))
                    : null,
                  pair.status === 'approved' ? h('div', { className: 'dsh-lanm-btn-row' },
                    h('button', {
                      type: 'button', className: 'dsh-lanm-btn dsh-lanm-btn-highlight', disabled: !!busy || receiverLocked,
                      title: receiverLocked ? t('flow.lockReceiver') : undefined,
                      onClick: () => runAction(`send:${pair.pairingId}`, () => api.sendRequest(pair.pairingId), 'notice.requestSent'),
                    }, busy === `send:${pair.pairingId}` ? t('pairs.sendPending') : t('actions.sendPlan'))) : null)
                })))

          const pendingPairCards = pendingPairings.map(pair => h('div', { key: pair.pairingId, className: 'dsh-lanm-card dsh-lanm-request' },
            h('div', { className: 'dsh-lanm-request-head' },
              h('div', { className: 'dsh-lanm-request-source' },
                h('div', { className: 'dsh-lanm-request-name' }, pair.peer.device.name),
                h('div', { className: 'dsh-lanm-request-meta' },
                  h('span', null, `${t('pendingPairs.from')}: ${pair.peer.device.platform}`),
                  h('span', null, `${t('pendingPairs.address')}: ${pair.peer.address}`),
                  h('span', null, `${t('pendingPairs.requestedAt')}: ${formatDateTime(pair.createdAt)}`),
                  pair.expiresAt ? h('span', null, t('incoming.expiresAt', { time: formatDateTime(pair.expiresAt) })) : null)),
              h(Badge, { tone: 'warn' }, t('pairStatus.awaiting_target_approval'))),
            h('div', { className: 'dsh-lanm-kv', style: { marginTop: 8 } },
              h('div', { className: 'dsh-lanm-kv-row' },
                h('span', { className: 'dsh-lanm-kv-label' }, t('local.fingerprint')),
                h('span', { className: 'dsh-lanm-kv-value dsh-lanm-mono' }, pair.peer.device.fingerprint || '—'))),
            h('div', { className: 'dsh-lanm-btn-row' },
              h('button', {
                type: 'button', className: 'dsh-lanm-btn dsh-lanm-btn-primary', disabled: !!busy,
                onClick: () => runAction(`approvePair:${pair.pairingId}`, () => api.approvePairing(pair.pairingId), 'notice.pairingApproved'),
              }, busy === `approvePair:${pair.pairingId}` ? t('actions.working') : t('actions.approvePair')),
              h('button', {
                type: 'button', className: 'dsh-lanm-btn dsh-lanm-btn-danger', disabled: !!busy,
                onClick: () => runAction(`rejectPair:${pair.pairingId}`, () => api.rejectPairing(pair.pairingId), 'notice.pairingRejected'),
              }, busy === `rejectPair:${pair.pairingId}` ? t('actions.working') : t('actions.rejectPair')))))
          const trustedPairCards = trustedPairings.length > 0
            ? h('div', { className: 'dsh-lanm-card', style: { marginTop: 10 } },
                h('div', { className: 'dsh-lanm-subhead' }, t('pendingPairs.trustedTitle')),
                trustedPairings.map(pair => {
                  const isActive = activeTrustedIds.has(pair.pairingId)
                  const badgeLabel = t(`pairStatus.${pair.status}`)
                  return h('div', { key: pair.pairingId, className: 'dsh-lanm-pair-item' },
                  h('div', { className: 'dsh-lanm-pair-head' },
                    h('span', { className: 'dsh-lanm-pair-name' }, pair.peer.device.name),
                    h(Badge, {
                      tone: isActive ? 'success' : 'neutral',
                      ...(isActive ? { accent: pairingAccent(pair.pairingId), title: pair.pairingId } : {}),
                    }, isActive ? `${t('pairs.current')} · ${badgeLabel}` : badgeLabel)),
                  h('div', { className: 'dsh-lanm-request-meta' },
                    h('span', null, pair.peer.address || ''),
                    pair.approvedAt ? h('span', null, formatDateTime(pair.approvedAt)) : null))
                }))
            : null
          const pairRequestsSection = (pendingPairings.length > 0 || trustedPairings.length > 0)
            ? h('section', { className: 'dsh-lanm-section' },
                h('div', { className: 'dsh-lanm-section-head' },
                  h('div', null,
                    h('div', { className: 'dsh-lanm-section-title-row' },
                      h('h2', null, t('pendingPairs.title')),
                      pendingPairings.length > 0 ? h(Badge, { tone: 'warn' }, String(pendingPairings.length)) : null),
                    h('p', { className: 'dsh-lanm-section-desc' }, t('pendingPairs.subtitle')))),
                pendingPairings.length === 0 ? h('div', { className: 'dsh-lanm-empty' }, t('pendingPairs.nonePending')) : null,
                pendingPairCards,
                trustedPairCards)
            : null

          const inventorySection = h('section', { className: 'dsh-lanm-section' },
            h('div', { className: 'dsh-lanm-section-head' },
              h('div', null,
                h('h2', null, t('inventory.title')),
                h('p', { className: 'dsh-lanm-section-desc' }, t('inventory.subtitle'))),
              h('button', {
                type: 'button', className: 'dsh-lanm-btn dsh-lanm-btn-highlight', disabled: !!busy,
                onClick: () => runAction('scan', () => api.scan(), 'notice.scanDone'),
              }, busy === 'scan' ? h('span', { className: 'dsh-lanm-spinner' }) : h(Icon, { name: 'refresh', size: 14 }),
                busy === 'scan' ? t('actions.working') : (inventory ? t('actions.rescan') : t('actions.scan')))),
            busy === 'scan' && !inventory
              ? h('div', { className: 'dsh-lanm-empty' }, h('span', { className: 'dsh-lanm-spinner' }), ' ', t('inventory.scanning'))
              : !inventory
                ? h('div', { className: 'dsh-lanm-empty' }, t('inventory.empty'))
                : h('div', null,
                    h('div', { className: 'dsh-lanm-stats' },
                      h(Stat, { label: t('inventory.workspaceCount'), value: formatNumber(inventory.totals.workspaces) }),
                      h(Stat, { label: t('inventory.scannedSize'), value: formatBytes(inventory.totals.scannedBytes) }),
                      h(Stat, { label: t('inventory.scannedFiles'), value: formatNumber(inventory.totals.scannedFiles) }),
                      h(Stat, { label: t('inventory.planSize'), value: formatBytes(inventory.totals.proposedBytes) }),
                      h(Stat, { label: t('inventory.planFiles'), value: formatNumber(inventory.totals.proposedFiles) })),
                    h('p', { className: 'dsh-lanm-scan-meta' }, t('inventory.scannedAt', { time: formatDateTime(inventory.finishedAt), policy: inventory.exclusionPolicy })),
                    h('div', { className: 'dsh-lanm-workspaces' },
                      inventory.workspaces.map(workspace => h(WorkspaceInventory, { key: workspace.workspaceId, workspace })))))

          const incomingSection = h('section', { className: 'dsh-lanm-section' },
            h('div', { className: 'dsh-lanm-section-head' },
              h('div', null,
                h('div', { className: 'dsh-lanm-section-title-row' },
                  h('h2', null, t('incoming.title')),
                  incomingRequests.filter(request => request.status === 'awaiting_user').length > 0
                    ? h(Badge, { tone: 'warn' }, String(incomingRequests.filter(request => request.status === 'awaiting_user').length))
                    : null),
                h('p', { className: 'dsh-lanm-section-desc' }, t('incoming.subtitle')))),
            incomingRequests.length === 0
              ? h('div', { className: 'dsh-lanm-empty' }, t('incoming.empty'))
              : incomingRequests.map(request => {
                  const plan = request.plan
                  const awaiting = request.status === 'awaiting_user'
                  const requestSelection = selections[request.requestId] || defaultSelectionFor(request)
                  const decision = request.decision || {}
                  const selectedWorkspaces = awaiting ? null : Object.entries(decision.selection || {}).filter(([, value]) => value.included)
                  const selectionSummary = awaiting ? selectionSummaryFor(plan, requestSelection) : null
                  const pathMappings = awaiting ? targetMappingsFor(request, requestSelection) : null
                  const pathsReady = awaiting ? Object.values(pathMappings).every(value => value && isAbsoluteTargetPath(value)) : true
                  return h('div', { key: request.requestId, className: 'dsh-lanm-card dsh-lanm-request' },
                    h('div', { className: 'dsh-lanm-request-head' },
                      h('div', { className: 'dsh-lanm-request-source' },
                        h('div', { className: 'dsh-lanm-request-name' }, plan.senderDevice.name),
                        h('div', { className: 'dsh-lanm-request-meta' },
                          h('span', null, `${t('incoming.source')}: ${platformLabel(plan.senderDevice.platform)}`),
                          h('span', { className: 'dsh-lanm-mono' }, plan.senderDevice.fingerprint || ''),
                          h('span', null, t('incoming.receivedAt', { time: formatDateTime(request.receivedAt) })),
                          awaiting && request.expiresAt ? h('span', null, t('incoming.expiresAt', { time: formatDateTime(request.expiresAt) })) : null)),
                      h(Badge, { tone: requestTone(request.status) }, t(`reqStatus.${request.status}`))),
                    h('div', { className: 'dsh-lanm-request-meta', style: { marginTop: 7 } },
                      h('span', null, `${t('incoming.planHash')}: `,
                        h('span', { className: 'dsh-lanm-mono', title: request.planHash }, shortHash(request.planHash)))),
                    h('div', { className: 'dsh-lanm-request-stats' },
                      h('span', null, t('incoming.expected', {
                        workspaces: formatNumber(plan.totals.workspaces),
                        size: formatBytes(plan.totals.proposedBytes),
                        files: formatNumber(plan.totals.proposedFiles),
                      }))),
                    awaiting ? h('div', { className: 'dsh-lanm-hint' }, t('incoming.phase1Note')) : null,
                    awaiting ? h('div', { className: 'dsh-lanm-request-stats' },
                      h('span', null, t('incoming.selectionPreview', {
                        workspaces: formatNumber(selectionSummary.workspaces),
                        size: formatBytes(selectionSummary.bytes),
                        files: formatNumber(selectionSummary.files),
                        sessions: formatNumber(selectionSummary.sessions),
                      }))) : null,
                    awaiting && selectionSummary.workspaces === 0
                      ? h('div', { className: 'dsh-lanm-alert dsh-lanm-alert-warn', role: 'status' }, h('div', null, t('incoming.noWorkspaceSelected')))
                      : null,
                    awaiting && selectionSummary.workspaces > 0 && !pathsReady
                      ? h('div', { className: 'dsh-lanm-alert dsh-lanm-alert-warn', role: 'status' }, h('div', null, t('incoming.targetPathRequired')))
                      : null,
                    awaiting && !active
                      ? h('div', { className: 'dsh-lanm-alert dsh-lanm-alert-warn', role: 'status' }, h('div', null, t('incoming.listeningRequired')))
                      : null,
                    plan.workspaces.map(workspace => h(WorkspaceChoice, {
                      key: workspace.workspaceId,
                      workspace,
                      interactive: awaiting,
                      disabled: !!busy || (awaiting && !active),
                      selected: awaiting ? requestSelection[workspace.workspaceId] : (decision.selection ? decision.selection[workspace.workspaceId] : { included: false, optional: [], sessions: false }),
                      targetChecks: request.targetChecks,
                      showTargetPath: awaiting,
                      targetPath: awaiting ? (targetPaths[request.requestId]?.[workspace.workspaceId] ?? (workspace.directories[0] ? workspace.directories[0].path : '')) : '',
                      onChangeTargetPath: value => updateTargetPath(request.requestId, workspace.workspaceId, value),
                      onToggleWorkspace: checked => toggleWorkspace(request.requestId, workspace.workspaceId, checked),
                      onToggleSessions: checked => toggleSessions(request.requestId, workspace.workspaceId, checked),
                      onToggleOptional: (key, checked) => toggleOptional(request.requestId, workspace.workspaceId, key, checked),
                    })),
                    awaiting ? h('div', { className: 'dsh-lanm-hint' }, t('incoming.targetPathHint')) : null,
                    awaiting ? h('div', { className: 'dsh-lanm-btn-row' },
                      h('button', {
                        type: 'button', className: 'dsh-lanm-btn dsh-lanm-btn-primary', disabled: !!busy || !active || selectionSummary.workspaces === 0 || !pathsReady,
                        onClick: () => runAction(`approveRequest:${request.requestId}`, () => api.approveRequest(request.requestId, requestSelection, pathMappings), 'notice.requestApproved'),
                      }, busy === `approveRequest:${request.requestId}` ? t('actions.working') : t('actions.approvePlan')),
                      h('button', {
                        type: 'button', className: 'dsh-lanm-btn dsh-lanm-btn-danger', disabled: !!busy || !active,
                        onClick: () => runAction(`rejectRequest:${request.requestId}`, () => api.rejectRequest(request.requestId), 'notice.requestRejected'),
                      }, busy === `rejectRequest:${request.requestId}` ? t('actions.working') : t('actions.rejectPlan'))) : null,
                    !awaiting ? h('div', { className: 'dsh-lanm-decision' },
                      h('div', { className: 'dsh-lanm-decision-title' },
                        h(Icon, { name: request.status === 'approved' ? 'lock' : 'refresh', size: 14 }),
                        h('span', null, t('incoming.decisionTitle')),
                        h(Badge, { tone: requestTone(request.status) }, t(`reqStatus.${request.status}`))),
                      request.status === 'approved'
                        ? h('div', null,
                            h('p', null, t('incoming.decisionApproved')),
                            decision.selected ? h('p', null, t('incoming.decisionSelected', {
                              workspaces: formatNumber(decision.selected.workspaces),
                              size: formatBytes(decision.selected.bytes),
                              files: formatNumber(decision.selected.files),
                              sessions: formatNumber(decision.selected.sessions || 0),
                            })) : null,
                            decision.approvedPlanHash ? h('p', { className: 'dsh-lanm-small dsh-lanm-muted' }, `${t('incoming.decisionApprovedHash')}: `,
                              h('span', { className: 'dsh-lanm-mono', title: decision.approvedPlanHash }, shortHash(decision.approvedPlanHash))) : null)
                        : request.status === 'rejected'
                          ? h('p', null, t('incoming.decisionRejected'))
                          : h('p', null, t('incoming.expired'))
                    ) : null)
              }))

          const outgoingSection = outgoingRequests.length > 0
            ? h('section', { className: 'dsh-lanm-section' },
                h('div', { className: 'dsh-lanm-section-head' },
                  h('div', null,
                    h('h2', null, t('outgoing.title')),
                    h('p', { className: 'dsh-lanm-section-desc' }, t('outgoing.subtitle')))),
                outgoingRequests.map(request => {
                  const decision = request.decision || {}
                  const status = request.status === 'pending_target' ? 'awaiting_user' : request.status
                  const selected = decision.selected
                  const directoryWorkspaces = request.plan.workspaces.filter(workspace => {
                    const choice = decision.selection ? decision.selection[workspace.workspaceId] : null
                    return !choice || choice.included
                  })
                  return h('div', { key: request.requestId, className: 'dsh-lanm-card dsh-lanm-request' },
                    h('div', { className: 'dsh-lanm-request-head' },
                      h('div', { className: 'dsh-lanm-request-source' },
                        h('div', { className: 'dsh-lanm-request-name' }, request.target.device.name),
                        h('div', { className: 'dsh-lanm-request-meta' },
                          h('span', null, `${t('outgoing.target')}: ${request.target.address}:${request.target.port}`),
                          h('span', null, t('outgoing.sentAt', { time: formatDateTime(request.createdAt) })),
                          h('span', { className: 'dsh-lanm-mono', title: request.planHash }, shortHash(request.planHash)))),
                      h(Badge, { tone: requestTone(request.status) }, t(`reqStatus.${request.status}`))),
                    h('div', { className: 'dsh-lanm-request-stats' },
                      h('span', null, t('incoming.expected', {
                        workspaces: formatNumber(request.plan.totals.workspaces),
                        size: formatBytes(request.plan.totals.proposedBytes),
                        files: formatNumber(request.plan.totals.proposedFiles),
                      }))),
                    directoryWorkspaces.length > 0
                      ? h('div', { className: 'dsh-lanm-dir-summary' },
                          directoryWorkspaces.map(workspace => {
                            const sourceDirs = workspace.directories.map(directory => directory.path).join(' · ')
                            const targetPath = decision.pathMappings?.[workspace.workspaceId] || ''
                            return h('div', { key: workspace.workspaceId, className: 'dsh-lanm-dir-item' },
                              h('div', { className: 'dsh-lanm-dir-workspace' }, workspace.title),
                              h('div', { className: 'dsh-lanm-dir-row' },
                                h('span', { className: 'dsh-lanm-dir-label' }, t('dirs.snapshotSource')),
                                h('span', { className: 'dsh-lanm-dir-note' }, t('dirs.senderSide')),
                                h('span', { className: 'dsh-lanm-dir-value dsh-lanm-mono' }, sourceDirs)),
                              h('div', { className: 'dsh-lanm-dir-row' },
                                h('span', { className: 'dsh-lanm-dir-label' }, t('dirs.snapshotReceive')),
                                h('span', { className: 'dsh-lanm-dir-note' }, t('dirs.receiverSide')),
                                targetPath
                                  ? h('span', { className: 'dsh-lanm-dir-value dsh-lanm-mono' }, targetPath)
                                  : h('span', { className: 'dsh-lanm-dir-pending' }, t('dirs.notChosen'))))
                          }))
                      : null,
                    request.status === 'approved' && selected
                      ? h('div', { className: 'dsh-lanm-decision' },
                          h('div', { className: 'dsh-lanm-decision-title' }, t('incoming.decisionTitle'), h(Badge, { tone: 'success' }, t('reqStatus.approved'))),
                          h('p', null, t('outgoing.decisionApproved', {
                            workspaces: formatNumber(decision.selected.workspaces),
                            size: formatBytes(decision.selected.bytes),
                            files: formatNumber(decision.selected.files),
                            sessions: formatNumber(decision.selected.sessions || 0),
                          })),
                          h('p', { className: 'dsh-lanm-small dsh-lanm-muted' }, request.transferId ? t('outgoing.startedNote') : t('outgoing.awaitingStart')),
                          h('p', { className: 'dsh-lanm-small dsh-lanm-muted' }, t('outgoing.noTransfer')),
                          !request.transferId ? h('div', { className: 'dsh-lanm-btn-row' },
                            h('button', {
                              type: 'button', className: 'dsh-lanm-btn dsh-lanm-btn-primary', disabled: !!busy || !(request.decision?.pathMappings) || receiverLocked,
                              title: receiverLocked ? t('flow.lockReceiver') : undefined,
                              onClick: () => runAction(`start:${request.requestId}`, () => api.startMigration(request.requestId), 'notice.migrationStarted'),
                            }, busy === `start:${request.requestId}` ? t('outgoing.starting') : t('outgoing.startMigration'))) : null)
                      : request.status === 'rejected'
                        ? h('div', { className: 'dsh-lanm-decision' }, h('p', null, t('outgoing.decisionRejected')))
                        : request.status === 'expired'
                          ? h('div', { className: 'dsh-lanm-decision' }, h('p', null, t('outgoing.expired')))
                          : null,
                    request.error ? h('div', { className: 'dsh-lanm-hint' }, t('outgoing.error', { message: request.error })) : null,
                    h('details', { className: 'dsh-lanm-details' },
                      h('summary', null, t('incoming.moreDetails')),
                      request.plan.workspaces.map(workspace => {
                        const reviewed = request.status === 'approved' && decision.selection ? decision.selection[workspace.workspaceId] : null
                        const optionalNames = ((reviewed && reviewed.optional) || []).map(key => {
                          const entry = workspace.optionalEntries.find(candidate => candidate.key === key)
                          return entry ? entry.relativePath : null
                        }).filter(Boolean)
                        return h('div', { key: workspace.workspaceId, className: 'dsh-lanm-dir' },
                          h('div', { className: 'dsh-lanm-workspace-title' },
                            h('span', { className: 'dsh-lanm-discovery-name' }, workspace.title),
                            reviewed ? h(Badge, { tone: reviewed.included ? 'success' : 'neutral' }, reviewed.included ? t('outgoing.included') : t('incoming.willBeExcluded')) : null),
                          h('div', { className: 'dsh-lanm-choice-stats' },
                            h('span', { className: 'dsh-lanm-dir-value dsh-lanm-mono' }, workspace.directories.map(directory => directory.path).join(' · ')),
                            h('span', null, formatBytes(workspace.totalBytes)),
                            h('span', null, t('inventory.files', { count: formatNumber(workspace.totalFiles) })),
                            reviewed && decision.pathMappings?.[workspace.workspaceId]
                              ? h('span', null, `${t('incoming.targetPath')}: `, h('span', { className: 'dsh-lanm-dir-value dsh-lanm-mono' }, decision.pathMappings[workspace.workspaceId]))
                              : null),
                          optionalNames.length > 0
                            ? h('div', { className: 'dsh-lanm-hint' }, t('outgoing.selectedOptionals', { names: optionalNames.join(', ') }))
                            : null)
                      })))
                }))
            : null

          const jobsSection = transfers.length > 0
            ? h('section', { className: 'dsh-lanm-section' },
                h('div', { className: 'dsh-lanm-section-head' },
                  h('div', null,
                    h('h2', null, t('jobs.title')),
                    h('p', { className: 'dsh-lanm-section-desc' }, t('jobs.subtitle')))),
                transfers.map(job => {
                  const progress = job.progress || {}
                  const totals = job.totals || {}
                  const percent = progressPercent(progress, totals)
                  const result = job.result || null
                  const metrics = job.metrics || null
                  const statusLabelKey = `jobStatus.${job.status}`
                  const statusLabelRaw = t(statusLabelKey)
                  const statusLabel = statusLabelRaw === statusLabelKey ? job.status : statusLabelRaw
                  const directionKey = `jobs.direction.${job.direction}`
                  const directionLabel = t(directionKey) === directionKey ? job.direction : t(directionKey)
                  const deviceName = job.target?.device?.name || ''
                  const endpoint = job.target?.address && job.target?.port
                    ? `${job.target.address}:${job.target.port}`
                    : (job.target?.address || '')
                  const storageDir = job.direction === 'outgoing' ? job.snapshotDir : job.receiveDir
                  let progressText
                  if (job.status === 'freezing' || job.status === 'queued') progressText = t('jobs.waitingBytes')
                  else if (job.status === 'snapshotting') progressText = t('jobs.files', { done: formatNumber(progress.filesDone || 0) })
                  else if (job.status === 'restoring' && progress.filesTotal)
                    progressText = t('jobs.filesRestored', { done: formatNumber(progress.filesDone || 0), total: formatNumber(progress.filesTotal) })
                  else if (Number(progress.bytesTotal) > 0)
                    progressText = t('jobs.progress', { done: formatBytes(progress.bytesDone || 0), total: formatBytes(progress.bytesTotal), percent: formatNumber(percent) })
                  else progressText = t('jobs.waitingBytes')
                  const canCancel = job.direction === 'outgoing' && ['queued', 'freezing', 'snapshotting', 'uploading'].includes(job.status)
                  const canRetry = job.direction === 'outgoing' && job.resumable === true && ['failed', 'cancelled'].includes(job.status)
                  const metricRows = []
                  if (metrics && typeof metrics === 'object') {
                    const phases = metrics.phases || {}
                    const numeric = value => (typeof value === 'number' && Number.isFinite(value) ? value : null)
                    if (job.direction === 'outgoing') {
                      const upload = metrics.upload || {}
                      const targetMetrics = metrics.target || result?.metrics || null
                      const targetPhases = targetMetrics?.phases || {}
                      const targetParts = ['verifyMs', 'materializeMs', 'applyMs']
                        .map(key => numeric(targetPhases[key]))
                        .filter(value => value !== null)
                      const targetMs = targetParts.length > 0 ? targetParts.reduce((sum, value) => sum + value, 0) : null
                      metricRows.push(h('div', { key: 'timing', className: 'dsh-lanm-hint dsh-lanm-mono dsh-lanm-metric' },
                        t('jobs.metrics.outgoing', {
                          snapshot: formatDuration(phases.snapshotMs),
                          upload: formatDuration(phases.uploadMs),
                          target: formatDuration(targetMs),
                        })))
                      metricRows.push(h('div', { key: 'stats', className: 'dsh-lanm-hint dsh-lanm-mono dsh-lanm-metric' },
                        t('jobs.metrics.uploadStats', {
                          speed: formatRate(upload.throughputMiBps),
                          chunks: formatNumber(upload.chunks || 0),
                          avg: formatDuration(upload.avgChunkMs),
                          failed: formatNumber(upload.failedChunks || 0),
                        })))
                      if (targetMetrics) {
                        metricRows.push(h('div', { key: 'target', className: 'dsh-lanm-hint dsh-lanm-mono dsh-lanm-metric' },
                          t('jobs.metrics.target', {
                            verify: formatDuration(targetPhases.verifyMs),
                            materialize: formatDuration(targetPhases.materializeMs),
                            apply: formatDuration(targetPhases.applyMs),
                          })))
                      }
                    } else {
                      const receive = metrics.receive || {}
                      metricRows.push(h('div', { key: 'timing', className: 'dsh-lanm-hint dsh-lanm-mono dsh-lanm-metric' },
                        t('jobs.metrics.incoming', {
                          receive: formatDuration(phases.receivingMs),
                          verify: formatDuration(phases.verifyMs),
                          materialize: formatDuration(phases.materializeMs),
                          apply: formatDuration(phases.applyMs),
                        })))
                      metricRows.push(h('div', { key: 'stats', className: 'dsh-lanm-hint dsh-lanm-mono dsh-lanm-metric' },
                        t('jobs.metrics.receiveStats', {
                          speed: formatRate(receive.throughputMiBps),
                          chunks: formatNumber(receive.chunks || 0),
                          avg: formatDuration(receive.avgChunkMs),
                        })))
                    }
                  }
                  return h('div', { key: job.jobId, className: 'dsh-lanm-card dsh-lanm-job' },
                    h('div', { className: 'dsh-lanm-job-head' },
                      h('div', { className: 'dsh-lanm-request-source' },
                        h('div', { className: 'dsh-lanm-job-title' }, `${directionLabel} · ${deviceName || job.jobId}`),
                        h('div', { className: 'dsh-lanm-request-meta' },
                          h('span', { className: 'dsh-lanm-mono', title: job.jobId }, shortHash(job.jobId)),
                          endpoint ? h('span', { className: 'dsh-lanm-mono' }, endpoint) : null,
                          h('span', null, formatDateTime(job.updatedAt || job.createdAt)))),
                      h(Badge, { tone: jobTone(job.status) }, statusLabel)),
                    storageDir ? h('div', { className: 'dsh-lanm-dir-row' },
                      h('span', { className: 'dsh-lanm-dir-label' }, t(job.direction === 'outgoing' ? 'dirs.storageSource' : 'dirs.storageReceive')),
                      h('span', { className: 'dsh-lanm-dir-note' }, t(job.direction === 'outgoing' ? 'dirs.senderSide' : 'dirs.receiverSide')),
                      h('span', { className: 'dsh-lanm-dir-value dsh-lanm-mono' }, storageDir)) : null,
                    h('div', { className: 'dsh-lanm-job-progress' },
                      h('div', {
                        className: 'dsh-lanm-progress-track', role: 'progressbar',
                        'aria-label': `${t('jobs.title')} ${directionLabel}`, 'aria-valuemin': 0, 'aria-valuemax': 100,
                        'aria-valuenow': percent,
                      }, h('div', { className: 'dsh-lanm-progress-fill', style: { width: `${percent}%` } })),
                      h('div', { className: 'dsh-lanm-job-meta' },
                        h('span', null, progressText),
                        Number(progress.blobsTotal) > 0
                          ? h('span', null, t('jobs.blobs', { done: formatNumber(progress.blobsDone || 0), total: formatNumber(progress.blobsTotal) }))
                          : null)),
                    progress.current ? h('div', { className: 'dsh-lanm-hint dsh-lanm-mono' }, progress.current) : null,
                    metricRows.length > 0 ? h('div', { className: 'dsh-lanm-metrics' }, metricRows) : null,
                    job.direction === 'outgoing' && job.status === 'verifying'
                      ? h('div', { className: 'dsh-lanm-hint' }, t('jobs.cancelDuringVerify')) : null,
                    result ? h('div', {
                      className: `dsh-lanm-job-result ${result.status === 'done' ? 'is-success' : 'is-error'}`,
                    },
                      result.status === 'done'
                        ? t('jobs.resultDone', {
                            workspaces: formatNumber(result.applied?.workspaces || 0),
                            files: formatNumber(result.applied?.files || 0),
                            repos: formatNumber(result.applied?.gitRepositories || 0),
                            sessions: formatNumber(result.applied?.sessions || 0),
                            backup: result.backupDir || '—',
                          })
                        : result.rollback && result.rollback !== 'not_started'
                          ? t('jobs.resultFailed', { code: result.code || job.error?.code || 'failed', rollback: result.rollback, backup: result.backupDir || '—' })
                          : t('jobs.resultFailedNoBackup', { code: result.code || job.error?.code || 'failed' })) : null,
                    job.error && result?.status !== 'failed'
                      ? h('div', { className: 'dsh-lanm-hint' }, t('jobs.error', { code: job.error.code || 'error', message: job.error.message || '' })) : null,
                    job.error && result?.status === 'failed' && result.message
                      ? h('div', { className: 'dsh-lanm-hint' }, t('jobs.error', { code: job.error.code || result.code || 'error', message: result.message })) : null,
                    result?.sessionMigration && Array.isArray(result.sessionMigration.sessions) && result.sessionMigration.sessions.length > 0
                      ? h('details', { className: 'dsh-lanm-details' },
                          h('summary', null, t('jobs.sessionMapping', { count: formatNumber(result.sessionMigration.sessions.length) })),
                          h('div', { className: 'dsh-lanm-session-map' },
                            result.sessionMigration.sessions.slice(0, 200).map(mapping => h('div', { key: mapping.targetSessionId },
                              h('span', { className: 'dsh-lanm-mono' }, mapping.sourceSessionId),
                              h('span', { className: 'dsh-lanm-muted' }, ' → '),
                              h('span', { className: 'dsh-lanm-mono' }, mapping.targetSessionId),
                              mapping.root ? null : h(Badge, { tone: 'neutral' }, t('incoming.sessionChild'))))),
                          result.sessionMigration.sessions.length > 200
                            ? h('div', { className: 'dsh-lanm-hint' }, t('jobs.sessionMappingMore', { count: formatNumber(result.sessionMigration.sessions.length - 200) })) : null)
                      : null,
                    job.status === 'done' ? h('div', { className: 'dsh-lanm-hint' }, t('jobs.doneNote')) : null,
                    canCancel || canRetry ? h('div', { className: 'dsh-lanm-btn-row' },
                      canRetry ? h('button', {
                        type: 'button', className: 'dsh-lanm-btn dsh-lanm-btn-primary', disabled: !!busy || receiverLocked,
                        title: receiverLocked ? t('flow.lockReceiver') : undefined,
                        onClick: () => runAction(`retryJob:${job.jobId}`, () => api.retryMigration(job.jobId), 'notice.migrationRetried'),
                      }, busy === `retryJob:${job.jobId}` ? t('actions.working') : t('outgoing.retryMigration')) : null,
                      canCancel ? h('button', {
                        type: 'button', className: 'dsh-lanm-btn dsh-lanm-btn-danger', disabled: !!busy,
                        onClick: () => runAction(`cancelJob:${job.jobId}`, () => api.cancelMigration(job.jobId), 'notice.migrationCancelled'),
                      }, busy === `cancelJob:${job.jobId}` ? t('actions.working') : t('outgoing.cancelMigration')) : null) : null)
                }))
            : null

          return h('div', { className: 'dsh-lanm-root' }, style,
            h('div', { className: 'dsh-lanm-header' },
              h('div', { className: 'dsh-lanm-title-block' },
                h('div', { className: 'dsh-lanm-title-row' },
                  h('h1', { className: 'dsh-lanm-title' }, t('title')),
                  h(Badge, { tone: 'brand' }, t('phaseBadge')),
                  h(Badge, { tone: localFlow.role === 'sender' ? 'brand' : 'success' }, `${t('flow.roleLabel')} · ${localFlowRoleLabel}`)),
                h('p', { className: 'dsh-lanm-subtitle' }, t('subtitle')))),
            h('div', { className: 'dsh-lanm-alert dsh-lanm-alert-info dsh-lanm-session-notice', role: 'note' },
              h('span', { className: 'dsh-lanm-alert-icon' }, h(Icon, { name: 'refresh', size: 17 })),
              h('div', { className: 'dsh-lanm-alert-body' },
                h('strong', null, t('sessionNotice.title')),
                h('span', null, t('sessionNotice.body')))),
            topFlowSection,
            h('div', { className: 'dsh-lanm-alert dsh-lanm-alert-info dsh-lanm-readonly', role: 'note' },
              h('span', { className: 'dsh-lanm-alert-icon' }, h(Icon, { name: 'lock', size: 17 })),
              h('div', { className: 'dsh-lanm-alert-body' },
                h('strong', null, t('readOnlyTitle')),
                h('span', null, t('readOnlyBody')))),
            actionError || loadError ? h('div', { className: 'dsh-lanm-alert dsh-lanm-alert-error', role: 'alert' },
              h('span', { className: 'dsh-lanm-alert-icon' }, h(Icon, { name: 'lock', size: 17 })),
              h('div', { className: 'dsh-lanm-alert-body' },
                h('strong', null, t('errorTitle')),
                h('div', null, errorText(actionError || loadError)))) : null,
            notice ? h('div', { className: 'dsh-lanm-alert dsh-lanm-alert-success', role: 'status' },
              h('span', { className: 'dsh-lanm-alert-icon' }, h(Icon, { name: 'lock', size: 17 })),
              h('div', { className: 'dsh-lanm-alert-body' }, t(notice))) : null,
            quiesce && quiesce.active ? h('div', { className: 'dsh-lanm-alert dsh-lanm-alert-warn', role: 'status' },
              h('span', { className: 'dsh-lanm-alert-icon' }, h(Icon, { name: 'lock', size: 17 })),
              h('div', { className: 'dsh-lanm-alert-body' },
                h('strong', null, t('jobs.quiesceTitle')),
                h('div', null, t('jobs.quiesceNote')))) : null,
            h('div', { className: 'dsh-lanm-grid' }, localCard, discoveryCard),
            pairRequestsSection,
            inventorySection,
            incomingSection,
            outgoingSection,
            jobsSection)
        }

        ctx.slots.inject('plugins.tab', () => ctx.slots.register({
          name: 'plugins.tab',
          id: 'lan-migration',
          order: 30,
          label: function () { return translate('title') },
        }, App))
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: 'lan-migration',
        }, MigrationPanel))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: 'lan-migration',
          order: 30,
          label: function () { return translate('title') },
        }, PanelIcon))
      },
    }
  },
})
