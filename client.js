/* Client half of the DSH LAN migration bundle. Plain lazy CJS factory, no JSX. */
window.__ModuleLoader__.load({
  id: 'dsh-lan-migration',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useState, useRef } = React
    const NS = 'lanMigration'
    // Inventory scans can be large; keep the last copy for light polls and
    // for remounting the panel without retransmitting unchanged data.
    let cachedInventory = null

    const EN = {
      title: 'LAN migration',
      phaseBadge: 'Phase 1 · Experimental',
      subtitle: 'Dedicated migration operation panel. Open it from the sidebar LAN migration icon or Plugins → LAN migration. Inventory stays read-only; a transfer writes only to target paths you approve and only after the source user explicitly starts it.',
      readOnlyTitle: 'Phase 1 writes to the target only after explicit user approval and start',
      readOnlyBody: 'The target user chooses each target path, approves the plan, and opts in per workspace to conversation history. The source user then starts the migration. Source snapshots are frozen and hashed; target data is verified, backed up, restored, and rolled back on apply failure. Profiles, credentials, settings, and toolchains are not migrated; only explicitly selected conversation history and referenced attachments are included.',
      'sessionNotice.title': 'Migrations change the session environment',
      'sessionNotice.body': 'Conversation sessions are migrated and restored from the original machine into a new environment: the target assigns new session IDs and remaps working directories and structured paths. DSH prompt/model caches are not copied with the session, so cache hit rates can change in the new environment and the first continued turn may be slower than on the original machine.',
      'sessionNotice.feature': 'Migration and warm standby: one-shot migration sends approved workspace files and selected history sessions from this machine to the peer. Continuous warm standby keeps mirroring file changes and session suffixes to a read-only standby while work continues. Cutover drains the source, takes a final verified delta, then lets the standby become the new source while the old source is fenced as standby. Rollback is another approved cutover.',
      errorTitle: 'Something needs attention',
      loading: 'Loading LAN migration…',
      'guide.title': 'How to run a transfer',
      'guide.step1': 'Prepare the receiver: click Start receiving and share the one-time pairing code.',
      'guide.step2': 'Initiator: enter the address and code to pair; the other side approves the pairing.',
      'guide.step3': 'Initiator: scan and send the read-only plan. The first side to send a plan becomes the Sender; the other side is the Receiver and approves it.',
      'guide.step4': 'Sender: click Start migration; both sides watch the job. For return sync, the other side sends a new plan and the roles swap.',
      'guide.syncTitle': 'Continuous warm standby and cutover',
      'guide.syncSourceStep1': 'Pair the two machines and keep this machine as the only writer. The other side must remain a read-only standby target.',
      'guide.syncSourceStep2': 'File changes commit under barrier batches; inactive sessions append while other turns run. The chain below shows the current standby stage.',
      'guide.syncSourceStep3': 'For a short-downtime switch, click Request cutover. The target user approves before this side drains turns, takes the final delta and verifies it.',
      'guide.syncSourceStep4': 'The target verifies actual bytes and sessions, increments ownership generation and flips direction. This machine becomes the fenced read-only standby; switching back is another cutover.',
      'guide.syncTargetStep1': 'Keep this machine read-only: do not run Agents, continue its sessions or edit files while it is a standby target.',
      'guide.syncTargetStep2': 'The source keeps files and session suffixes updated. The target receives; it never becomes the source automatically.',
      'guide.syncTargetStep3': 'When a cutover request arrives, review the source, paths and generation, then approve or reject takeover.',
      'guide.syncTargetStep4': 'After the source drains and sends the final verified delta, this machine becomes the new source; the old source is fenced as standby.',
      'guide.cutoverTitle': 'Short-downtime cutover and rollback',
      'guide.cutoverSourceStep1': 'Request cutover, or cancel while it is pending or approved. Ownership cannot change before the target approves.',
      'guide.cutoverSourceStep2': 'The source pauses tools, waits for running turns to become idle and generates one final barrier batch.',
      'guide.cutoverSourceStep3': 'The target checks actual file bytes, directories and session event hashes. A mismatch refuses takeover and releases the source fence.',
      'guide.cutoverSourceStep4': 'After ownership and direction flip, the old source stays fenced. Roll back by having the new source request another cutover; every switch increments the generation.',
      'guide.cutoverTargetStep1': 'Review the cutover request and the ownership generation. Rejecting changes nothing.',
      'guide.cutoverTargetStep2': 'Approval agrees to take over after the source finalizes; keep this machine idle and do not edit target files.',
      'guide.cutoverTargetStep3': 'The source drains turns, fences its tools and sends the final delta. Never use target sessions during this window.',
      'guide.cutoverTargetStep4': 'On verification success this machine becomes the new source and the old source becomes a fenced standby target.',
      'guide.reverseTitle': 'Flipped direction and switching back',
      'guide.reverseSourceStep1': 'Direction is flipped: this machine is the only writer and the former source is now the fenced read-only standby.',
      'guide.reverseSourceStep2': 'Reverse batches continue updating the old source over swapped direction keys with the same encrypted channel.',
      'guide.reverseSourceStep3': 'To roll back, request another cutover. The old source user must approve, and the old source then finalizes and flips ownership back.',
      'guide.reverseSourceStep4': 'Never write on both machines. Each flip increments ownership generation and swaps which key seals each direction.',
      'guide.reverseTargetStep1': 'This machine is a fenced standby: DSH tools are blocked and it must not be used as a writer.',
      'guide.reverseTargetStep2': 'The current source updates this machine over the reversed key direction.',
      'guide.reverseTargetStep3': 'To roll back, the current source requests cutover and the local user approves takeover here.',
      'guide.reverseTargetStep4': 'After a successful rollback this machine becomes the source again and the other machine is fenced.',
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
      'flow.step.sendSyncProposal': 'Send sync proposal',
      'flow.step.syncApproved': 'Sync approved',
      'flow.step.startStandby': 'Start warm standby',
      'flow.step.standbyEstablished': 'Standby established',
      'flow.step.receiveSyncProposal': 'Receive sync proposal',
      'flow.step.approveSync': 'Approve continuous sync',
      'flow.step.awaitSyncStart': 'Await source start',
      'flow.step.establishStandby': 'Establish standby',
      'flow.step.continuousStandby': 'Continuous standby',
      'flow.step.requestCutover': 'Request cutover',
      'flow.step.targetTakeover': 'Target takeover',
      'flow.step.finalSyncFlip': 'Final delta & flip',
      'flow.step.receiveContinuous': 'Receive continuously',
      'flow.step.keepStandby': 'Stay read-only standby',
      'flow.step.awaitCutover': 'Await cutover request',
      'flow.step.receiveCutover': 'Receive cutover request',
      'flow.step.approveTakeover': 'Approve takeover',
      'flow.step.awaitFinalSync': 'Await final delta',
      'flow.step.directionFlipped': 'Direction flipped',
      'flow.step.reverseSync': 'Reverse sync',
      'flow.step.rollbackReady': 'Ready to roll back',
      'flow.step.oldSourceFenced': 'Old source fenced',
      'flow.step.reverseStandby': 'Reverse standby',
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
      'actions.saveStorageRoots': 'Save directory settings',
      'actions.openDir': 'Open',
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
      'notice.storageRootsSaved': 'Directory and retention settings saved. New jobs will use the new staging roots.',
      'notice.directoryOpened': 'Opened the directory in the system file manager.',
      'local.title': 'This machine',
      'local.listening': 'Receiving',
      'local.stopped': 'Not listening',
      'local.fingerprint': 'Runtime fingerprint',
      'local.hardware': 'Hardware binding (SHA-256)',
      'local.hardwareNone': 'Not available on this system',
      'local.hardwareChanged': 'The hardware UUID differs from the first recorded binding; the peer will reject sync until both sides confirm and re-pair.',
      'pendingPairs.hardware': 'Hardware binding',
      'local.platform': 'Platform',
      'local.listeningAt': 'Listening only on {address}',
      'local.discoveryOn': 'UDP discovery hint is on',
      'local.discoveryHint': 'UDP discovery hint is off',
      'local.pairingCode': 'One-time pairing code',
      'local.pairingCodeHint': 'Give this code to the source user. It works once, expires automatically, and never grants approval by itself.',
      'local.codeExpires': 'Valid until {time}',
      'local.listenHint': 'Receiving is off by default. Starting it binds only the LAN interface you choose. The source user must enter your code, and you must approve the pairing here.',
      'local.storageRootsTitle': 'Directories and warm-standby backup retention',
      'local.storageRootsHint': 'Staging roots apply to new jobs; running or resumable jobs keep their current directory. Leave a root field empty and save to restore its default. Retention counts only sync-* batch backups; one-shot migration and return backups are never cleaned automatically.',
      'local.syncBackupRetention': 'Warm-standby backups to keep',
      'local.syncBackupRetentionNote': 'Newest N sync-* batch backups',
      'local.syncBackupRetentionHint': 'Whole number from 1 to 100; default 10. Saving, each completed warm-standby target batch, and plugin startup clean up older sync-* batch backups. A batch being applied is skipped.',
      'local.browseDirsTitle': 'Plugin directories',
      'local.browseDirsHint': 'Opens the local folder in the system file manager. This is a local action and is not sent to the peer.',
      'local.dataDirLabel': 'Plugin data directory',
      'local.backupsDirLabel': 'Backups',
      'local.snapshotsDirLabel': 'Snapshot staging',
      'local.transfersDirLabel': 'Receive staging',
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
      'sync.title': 'Continuous warm standby & cutover (M1–M3)',
      'sync.subtitle': 'One-way source → fenced standby target. Files commit at barriers, inactive sessions append hot, and an approved cutover drains turns, verifies actual bytes and sessions, increments ownership generation and flips direction safely.',
      'sync.standbyTitle': 'Keep the target read-only',
      'sync.standbyBody': 'While this machine is a standby target, do not run Agents, continue its sessions or edit target files. After a cutover the old source is additionally fenced by the local DSH tool guard. This is not active/active merging.',
      'sync.roleSource': 'Source · primary',
      'sync.roleTarget': 'Standby target · read-only',
      'sync.roleSourceAfterFlip': 'Source · after flip',
      'sync.roleTargetFenced': 'Fenced standby · old source',
      'sync.roleSourceDesc': 'This machine is the only writer. The target user must approve a cutover before turns are drained and ownership flips.',
      'sync.roleTargetDesc': 'This machine is a read-only standby. It never becomes primary automatically; approve a cutover request to take over.',
      'sync.roleSourceAfterFlipDesc': 'Ownership and key direction are flipped. This machine now writes; the former source is fenced as standby and receives reverse batches.',
      'sync.roleTargetFencedDesc': 'Direction is flipped. DSH tools on this machine are fenced; it can approve a later cutover to become primary again.',
      'sync.lockSource': 'Source role locked: keep this machine as the only writer. Switching is done only through cutover; finish or cancel it before another flow.',
      'sync.lockTarget': 'Target role locked: keep this machine read-only. Do not start another migration until the relationship is removed.',
      'sync.roleHint': 'The guide and five-step chain follow the feature currently entered: one-shot migration, continuous standby, cutover, or reversed standby.',
      'sync.proposeButton': 'Propose continuous sync',
      'sync.lockActive': 'Continuous sync is active. Pause or remove it before starting another flow.',
      'sync.proposalHint': 'Continuous sync proposal: select one or more workspaces and include history sessions for every selected workspace. Same-titled workspaces are mutually exclusive; differently titled workspaces can be selected together. The source can then keep this standby updated without asking again; the target stays standby.',
      'sync.approveButton': 'Approve continuous sync',
      'sync.missingSessions': 'Every selected continuous-sync workspace needs at least one history session. Clear workspaces without history before approving.',
      'sync.counts': '{batches} batches · {files} files · {sessions} sessions',
      'sync.lastSuccess': 'Last successful batch: {time}',
      'sync.neverSynced': 'No successful batch yet',
      'sync.lag': 'Time since last success: {age}',
      'sync.lastBatchDuration': 'Last batch: {duration}',
      'sync.pending': 'Pending batch #{seq}',
      'sync.progress': 'Batch in progress: {phase} · {bytesDone} / {bytesTotal}',
      'sync.progress.working': 'Synchronizing',
      'sync.progress.freezing': 'Freezing the source snapshot',
      'sync.progress.freezingDetail': 'Waiting for running Agents to finish their current turn. Files and sessions will be frozen as one consistent snapshot.',
      'sync.progress.snapshotting': 'Generating the snapshot',
      'sync.progress.snapshotFiles': '{done} files read',
      'sync.progress.uploading': 'Transferring content',
      'sync.progress.receiving': 'Receiving content',
      'sync.progress.verifying': 'Verifying the transferred content',
      'sync.progress.materializing': 'Preparing target files',
      'sync.progress.backup': 'Backing up target content that will be replaced',
      'sync.progress.files': 'Writing target files',
      'sync.progress.attachments': 'Writing session attachments',
      'sync.progress.sessions': 'Applying to sessions',
      'sync.progress.commit': 'Saving the sync result',
      'sync.progress.applying': 'Applying to the target',
      'sync.progress.waiting': 'Waiting for the target to start applying…',
      'sync.progress.filesDetail': '{done} / {total} files',
      'sync.progress.attachmentsDetail': '{done} / {total} attachments',
      'sync.progress.sessionsDetail': '{done} / {total} sessions',
      'sync.progress.bytesDetail': '{done} / {total}',
      'sync.progress.elapsed': '{seconds} s elapsed',
      'sync.lastError': 'Sync error {code} · {time}: {message}',
      'sync.pause': 'Pause',
      'sync.resume': 'Resume',
      'sync.remove': 'Remove relationship',
      'sync.removeHint': 'Removing here does not remove the peer’s saved relationship. Remove it on both sides or pair again to create a new one.',
      'sync.removeZone.title': 'Review the matched relationship before removing',
      'sync.removeZone.meta': 'Relationship {syncId} · Batch {batch} · {ownership}',
      'sync.removeZone.source': 'Sync source',
      'sync.removeZone.target': 'Sync target',
      'sync.removeZone.sessions': 'Session mappings: {count}',
      'sync.removeZone.unmapped': 'target workspace not created yet',
      'sync.removeZone.noteScope': 'Removing only deletes this machine’s relationship, keys, and cursors. It does not delete files, workspaces, or sessions on either side.',
      'sync.removeZone.notePeer': 'The peer keeps its own saved relationship. Remove it on both sides separately, and do not start another migration flow until both are removed.',
      'sync.removeZone.noteNoRetry': 'Do not use “remove → pair again → re-sync” as a retry. Rebuilding for the same peer device and target root reuses the previously mapped target sessions (no new copies), but a changed old copy or a different device/target root still needs manual cleanup. Prefer Pause / Resume.',
      'sync.removeZone.noteRetry': 'If sync is paused or failed, use Pause / Resume or wait for retry first. Remove only when giving up this relationship for good.',
      'sync.removeZone.confirmTitle': 'Remove this relationship?',
      'sync.removeZone.confirmBody': 'Only this machine’s sync state and keys are deleted; files, workspaces, and sessions already on either side stay. This cannot be undone. Click “Confirm remove” to continue.',
      'sync.removeZone.confirm': 'Confirm remove',
      'sync.removeZone.cancel': 'Cancel',
      'sync.targetPathLabel': 'Target device and path',
      'sync.sourcePathLabel': 'Source device and path',
      'sync.multiWorkspaceTitle': '{count} workspaces',
      'sync.multiWorkspaceMeta': 'One continuous relationship · {count} workspaces',
      'sync.workspacesTitle': 'Workspaces and paths in this relationship',
      'sync.cutover.multiUnsupported': 'Cutover and rollback are not supported by the current relationship or peer version. Update both ends to the latest version and retry.',
      'sync.cutover.multiTogether': 'All workspaces in this relationship switch together: every workspace must pass file, directory and session verification before ownership flips; no workspace is switched alone.',
      'sync.sourceDevice': 'Source device',
      'sync.peerEndpoint': 'Peer endpoint',
      'sync.ownership': 'Ownership generation',
      'sync.ownershipValue': 'Generation {generation} · {direction}',
      'sync.direction.forward': 'forward key channel',
      'sync.direction.reverse': 'reversed key channel',
      'sync.fencedTitle': 'This machine is fenced as a standby',
      'sync.fencedBody': 'The old source is no longer a writer. DSH tools here are blocked by the standby fence; do not bypass the plugin to edit files or start Agents. The local user can approve a later cutover to take ownership back.',
      'sync.fencedError': 'Standby fence is not active yet: {message}',
      'sync.fencedWaiting': 'Old source fenced; waiting for the new source to confirm and resume reverse sync.',
      'sync.flipPending': 'Waiting for the old source to confirm the flip…',
      'sync.listener': 'Standby listener',
      'sync.cutover.title': 'Cutover and rollback',
      'sync.cutover.request': 'Request cutover',
      'sync.cutover.requestRollback': 'Request rollback cutover',
      'sync.cutover.requesting': 'Requesting cutover…',
      'sync.cutover.pendingBatchHint': 'A sync batch is still waiting for target confirmation; cutover can be requested after it completes.',
      'sync.cutover.cancel': 'Cancel cutover',
      'sync.cutover.clear': 'Clear cutover record',
  'sync.cutover.approve': 'Approve takeover',
  'sync.cutover.reject': 'Reject takeover',
  'sync.cutover.withdraw': 'Withdraw approval',
      'sync.cutover.noRequest': 'No cutover in progress. Keep this machine as the only writer; the standby target receives every batch.',
      'sync.cutover.targetIdle': 'No cutover request is pending. Keep this machine read-only; the source can request takeover when ready.',
      'sync.cutover.pendingSource': 'Cutover request sent. The target user must approve it. Nothing is drained or changed yet; you can still cancel.',
      'sync.cutover.approvedSource': 'Target approved. Waiting for active turns to drain and DSH tools to pause before the final delta and verification.',
      'sync.cutover.drainingSource': 'Draining active turns and pausing DSH tools before the final barrier.',
      'sync.cutover.finalizingSource': 'Final barrier batch and verification in progress; target takeover is not complete yet.',
      'sync.cutover.committingSource': 'Final delta verified; committing ownership flip. A lost response is retried idempotently without resuming source batches.',
      'sync.cutover.failedSource': 'Cutover failed: {message}. Ownership did not change; clear the request and retry.',
      'sync.cutover.rejectedSource': 'The target rejected takeover. This machine remains the source; clear the request to continue standby.',
      'sync.cutover.pendingTarget': 'The source requests a cutover to this machine. Approving makes this machine take over after the source drains and sends one final verified delta. Rejecting changes nothing.',
      'sync.cutover.approvedTarget': 'Takeover approved. Keep this machine on standby and do not edit files or run Agents while the source finalizes.',
      'sync.cutover.rejectedTarget': 'Takeover rejected. This machine remains the standby target.',
      'sync.cutover.receiptSource': 'Direction flipped: this machine is the new source; the old source is a fenced read-only standby.',
      'sync.cutover.receiptTarget': 'Direction flipped: this machine is now a fenced read-only standby. The local DSH tool guard stays active until a later takeover or removal.',
      'sync.status.waiting': 'Waiting for first batch',
      'sync.status.syncing': 'Syncing',
      'sync.status.synced': 'Synced',
      'sync.status.dirty': 'Changes pending',
      'sync.status.retrying': 'Retrying',
      'sync.status.blocked': 'Needs attention',
      'sync.status.paused': 'Paused',
      'sync.status.ready': 'Standby ready',
      'sync.status.receiving': 'Receiving batch',
      'sync.status.flipping': 'Flipping direction',
      'sync.status.offline': 'Peer offline',
      'sync.peerStatusTarget': 'Target availability',
      'sync.peerStatusSource': 'Source availability',
      'sync.peerOnline': 'Online',
      'sync.peerOffline': 'Offline',
      'sync.peerUnknown': 'Not seen yet',
      'sync.peerLastSeen': 'Last contact: {time}',
      'sync.peerNeverSeen': 'No authenticated heartbeat yet',
      'sync.peerPaused': 'Peer is online; continuous sync is paused on its side.',
      'sync.peerUnknownBody': 'No authenticated heartbeat has been received from the peer yet. This is expected briefly after upgrading; both sides need 0.11.1+.',
      'sync.peerOfflineTitle': 'Peer DSH is offline: {device}',
      'sync.peerOfflineSourceBody': 'Local changes stay pending on this machine and are not counted as synced. Start DSH on the target and keep its listener active; the next heartbeat reconnects automatically.',
      'sync.peerOfflineTargetBody': 'The source DSH is unreachable. This machine stays a read-only standby and does not become primary automatically. Wait for the source to return, then approve a cutover if needed.',
      'sync.flowDirection': 'Warm-standby direction:',
      'sync.direction.localToPeer': 'this machine → peer',
      'sync.direction.peerToLocal': 'peer → this machine',
      'sync.sourceKeepTargetTitle': 'Keep the standby target idle and read-only',
      'sync.sourceKeepTargetBody': 'The target is only the standby copy: do not run its Agents, continue its sessions or edit its files. This machine is the only writer; keep it online so the target can receive batches and verify a cutover. If the target is offline, changes remain pending here and are not counted as synced.',
      'sync.targetKeepStandbyTitle': 'Keep this machine read-only as the standby target',
      'sync.targetKeepStandbyBody': 'This machine is the standby target: do not run Agents here, continue its sessions or edit target files. Only the source writes. When a cutover request arrives, review and approve takeover; never start writing here before the flip completes. If the source is offline, this machine stays read-only and waits.',
      'sync.concepts.title': 'Feature meanings',
      'sync.concepts.ownership': 'Ownership generation: increases by 1 after every successful cutover or rollback. Both sides must agree on it; it rejects stale cutover requests and helps crash recovery.',
      'sync.concepts.cutover': 'Cutover and rollback: the source drains running turns and pauses its tools, then takes one final delta; the target verifies actual file bytes and session hashes before taking ownership. Rollback is not automatic — the current source requests another cutover and the standby user approves it.',
      'sync.concepts.direction': 'Direction flipped: after cutover the former target is the only source and the old source is a fenced, read-only standby. Sync keeps the same channel but swaps which direction key seals requests and responses. Rolling back flips the direction again and increments the ownership generation.',
      'sync.hint.proposalSource': 'Current feature: continuous sync proposal · this machine waits for the target to approve exactly one workspace',
      'sync.hint.proposalTarget': 'Current feature: review continuous sync proposal · select exactly one workspace and require its history sessions',
      'sync.hint.syncSource': 'Current feature: continuous warm-standby source · this machine is the only writer; keep the target idle and read-only',
      'sync.hint.syncTarget': 'Current feature: read-only standby target · this machine only receives and never becomes primary automatically',
      'sync.hint.cutoverSource': 'Current feature: short-downtime cutover (source) · the target approves first, then this machine drains, finalizes and flips',
      'sync.hint.cutoverTarget': 'Current feature: review takeover · approval agrees to take over only after the source finalizes and verification passes',
      'sync.hint.reverseSource': 'Current feature: new source after direction flip · the old source is fenced as standby; request another cutover to roll back',
      'sync.hint.reverseTarget': 'Current feature: fenced standby after direction flip · DSH tools here are blocked; approve a later cutover to take ownership back',
      'notice.syncPlanSent': 'Continuous sync proposal sent.',
      'notice.syncStarted': 'Continuous sync established; the first batch will start automatically.',
      'notice.syncPaused': 'Continuous sync paused.',
      'notice.syncResumed': 'Continuous sync resumed.',
      'notice.syncRemoved': 'Continuous sync removed on this side.',
      'notice.cutoverRequested': 'Cutover request sent; waiting for the target user to approve.',
      'notice.cutoverCancelled': 'Cutover request cancelled; the relationship is unchanged.',
  'notice.cutoverApproved': 'Takeover approved; waiting for the source to drain and finalize.',
  'notice.cutoverRejected': 'Takeover rejected; the relationship is unchanged.',
  'notice.cutoverWithdrawn': 'Takeover approval withdrawn; the source cannot flip ownership unless you approve again.',
      'outgoing.syncNote': 'This approved request is a continuous sync proposal. Starting it creates a persistent standby relationship; later deltas run without new approvals.',
      'outgoing.startContinuousSync': 'Start continuous sync',
      'outgoing.startingSync': 'Starting continuous sync…',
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
      'incoming.syncTitle': 'Continuous sync requests for you',
      'incoming.syncSubtitle': 'Choose exactly one source workspace and enter its target path on this machine. Approving only records your decision; the source user must still click Start continuous sync.',
      'incoming.returnTitle': 'Return sync requests for you',
      'incoming.returnSubtitle': 'These requests write back to the original workspace. Their target path is locked; only you can approve or reject them here.',
      'incoming.empty': 'No request needs your confirmation yet. After pairing is approved, the source user can send a read-only plan or a continuous sync proposal.',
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
      'incoming.duplicateTitleBadge': 'Duplicate title',
      'incoming.duplicateTitles': 'Duplicate workspace titles: {titles}. These are different source directories, not duplicates, and they are not merged. Same-titled workspaces are mutually exclusive (choose only one); differently titled workspaces can be selected together. Use the snapshot source path to choose the right one.',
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
      'err.invalidSyncBackupRetention': 'Choose a whole number from 1 to 100 for the warm-standby backup retention.',
      'err.invalidDirectoryKind': 'Only the plugin data, backups, snapshot staging, or receive staging directory can be opened.',
      'err.directoryUnavailable': 'The directory could not be created for browsing. Check that the configured location is accessible.',
      'err.directoryOpenFailed': 'The system file manager could not open the directory.',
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
      'sessionNotice.feature': '迁移与热备功能：一次性迁移把已批准的工作区文件与所选历史会话从本机发送到对端；持续热备在工作继续时持续把文件变化与历史会话后缀镜像到只读待命目标端。切换会排空源端、完成最终补差与校验，由待命目标端接管为新源端，旧源被隔离为只读待命备机；回退就是由当前源端再次发起并经待命端批准的下一次切换。',
      errorTitle: '需要注意',
      loading: '正在加载局域网迁移…',
      'guide.title': '使用流程',
      'guide.step1': '准备接收的一端：点击“开始接收”，把一次性配对码交给对端。',
      'guide.step2': '发起配对的一端：填写地址与配对码发起配对；对端批准配对。',
      'guide.step3': '发起端：扫描并发送只读计划。先发送只读计划的一方成为发送端，对端成为接收端并批准计划。',
      'guide.step4': '发送端：点击“开始迁移”，双方查看任务进度。回传时由另一方发送新计划，发送端与接收端互换。',
      'guide.syncTitle': '持续热备、短停机切换与回退',
      'guide.syncSourceStep1': '完成配对，并保持本机为唯一写入方。对端必须保持只读待命，不要在目标端运行 Agent、继续会话或编辑文件。',
      'guide.syncSourceStep2': '文件变化在屏障批次中提交；非活动会话可在其他轮次运行时热备追加。下方链式流程会显示当前热备阶段。',
      'guide.syncSourceStep3': '需要短停机切换时点击“请求切换”。目标端用户批准后，本机才会排空轮次、生成最终补差并校验。',
      'guide.syncSourceStep4': '目标端核对实际文件字节与会话哈希、递增所有权代次并翻转方向。本机成为被隔离的只读待命备机；回退是下一次切换。',
      'guide.syncTargetStep1': '本机作为待命目标端时必须保持只读：不要运行 Agent、继续目标端会话或编辑目标文件。',
      'guide.syncTargetStep2': '源端会持续更新文件与会话后缀；目标端只接收，不会自动变为主端。',
      'guide.syncTargetStep3': '收到切换请求后，核对源端、路径与所有权代次，再由本机用户批准或拒绝接管。',
      'guide.syncTargetStep4': '源端排空并发送最终补差后，本机校验通过才成为新的源端；旧源会被隔离为只读待命备机。',
      'guide.cutoverTitle': '短停机切换、校验与回退',
      'guide.cutoverSourceStep1': '点击“请求切换”；在待批准或已批准阶段可取消，目标端批准前不会改变所有权。',
      'guide.cutoverSourceStep2': '源端暂停工具、等待正在运行的轮次空闲，然后生成唯一一个最终补差批次。',
      'guide.cutoverSourceStep3': '目标端校验实际文件字节、目录与会话事件哈希；不一致会拒绝接管并释放源端隔离。',
      'guide.cutoverSourceStep4': '所有权与方向翻转后旧源保持隔离。回退由当前源端再次发起切换；每次切换都会递增所有权代次。',
      'guide.cutoverTargetStep1': '核对切换请求与所有权代次；拒绝不会改变任何状态。',
      'guide.cutoverTargetStep2': '批准表示同意在源端最终补差后接管；本机必须保持空闲，不要编辑目标文件。',
      'guide.cutoverTargetStep3': '源端会排空轮次、隔离本机工具并发送最终增量；此窗口内绝不能使用目标端会话。',
      'guide.cutoverTargetStep4': '校验通过后本机成为新的源端，旧源成为被隔离的只读待命目标端。',
      'guide.reverseTitle': '方向翻转后继续同步与回退',
      'guide.reverseSourceStep1': '方向已翻转：本机是唯一写入方，旧源现在是受隔离守卫保护的只读待命备机。',
      'guide.reverseSourceStep2': '反向批次使用互换后的方向密钥和同一个加密通道继续更新旧源。',
      'guide.reverseSourceStep3': '需要回退时，由当前源端再次请求切换；旧源本机用户批准后，旧源会最终补差并把所有权切回。',
      'guide.reverseSourceStep4': '不要两端同时写入。每次翻转都会递增所有权代次，并交换每个方向使用的密钥。',
      'guide.reverseTargetStep1': '本机是被隔离的待命备机：DSH 工具已被拦截，不应再作为写入方使用。',
      'guide.reverseTargetStep2': '当前源端通过互换后的方向密钥继续更新本机。',
      'guide.reverseTargetStep3': '需要回退时，当前源端发起切换，由本机用户在本地面板批准接管。',
      'guide.reverseTargetStep4': '回退成功后本机重新成为源端，对端成为被隔离的待命备机。',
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
      'flow.step.sendSyncProposal': '发送同步提议',
      'flow.step.syncApproved': '对端批准同步',
      'flow.step.startStandby': '开始热备',
      'flow.step.standbyEstablished': '热备已建立',
      'flow.step.receiveSyncProposal': '收到同步提议',
      'flow.step.approveSync': '批准持续同步',
      'flow.step.awaitSyncStart': '等待源端开始',
      'flow.step.establishStandby': '建立热备',
      'flow.step.continuousStandby': '持续热备',
      'flow.step.requestCutover': '请求切换',
      'flow.step.targetTakeover': '目标批准接管',
      'flow.step.finalSyncFlip': '最终补差与翻转',
      'flow.step.receiveContinuous': '持续接收',
      'flow.step.keepStandby': '保持只读待命',
      'flow.step.awaitCutover': '等待切换请求',
      'flow.step.receiveCutover': '收到切换请求',
      'flow.step.approveTakeover': '批准接管',
      'flow.step.awaitFinalSync': '等待最终补差',
      'flow.step.directionFlipped': '方向已翻转',
      'flow.step.reverseSync': '反向同步',
      'flow.step.rollbackReady': '可再次切换回退',
      'flow.step.oldSourceFenced': '旧源隔离待命',
      'flow.step.reverseStandby': '反向待命',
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
      'actions.saveStorageRoots': '保存目录与保留设置',
      'actions.openDir': '打开',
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
      'notice.storageRootsSaved': '目录与保留设置已保存；新任务将使用新的暂存根目录。',
      'notice.directoryOpened': '已在系统文件管理器中打开目录。',
      'local.title': '本机',
      'local.listening': '接收中',
      'local.stopped': '未监听',
      'local.fingerprint': '运行时指纹',
      'local.hardware': '硬件序列绑定（SHA-256）',
      'local.hardwareNone': '本系统未取得',
      'local.hardwareChanged': '硬件序列 UUID 与首次记录不一致；对端会拒绝同步，需两端确认后重新配对。',
      'pendingPairs.hardware': '硬件绑定',
      'local.platform': '平台',
      'local.listeningAt': '仅在 {address} 上监听',
      'local.discoveryOn': 'UDP 发现提示已开启',
      'local.discoveryHint': 'UDP 发现提示已关闭',
      'local.pairingCode': '一次性配对码',
      'local.pairingCodeHint': '把此码交给发起端用户。仅可使用一次、会自动过期，本身并不代表批准。',
      'local.codeExpires': '有效至 {time}',
      'local.listenHint': '接收默认关闭。开启后只绑定你选择的局域网网卡。发起端用户输入配对码后，仍需你在这里亲自批准配对。',
      'local.storageRootsTitle': '目录设置与热备备份保留',
      'local.storageRootsHint': '暂存根目录修改对新任务生效；正在进行或可续传的任务继续使用原目录。根目录留空保存即恢复默认值。保留数量只统计 sync-* 批次备份；一次性迁移和回传备份不会自动清理。',
      'local.syncBackupRetention': '热备备份保留数量',
      'local.syncBackupRetentionNote': '只保留最近 N 个 sync-* 批次备份',
      'local.syncBackupRetentionHint': '范围 1–100，默认 10。保存设置、每个热备目标批次结束以及插件启动时会自动清理更旧的 sync-* 批次备份；正在应用的批次不会被清理。',
      'local.browseDirsTitle': '浏览插件目录',
      'local.browseDirsHint': '在系统文件管理器中打开本机目录。此操作只影响本机，不会发送给对端。',
      'local.dataDirLabel': '插件数据目录',
      'local.backupsDirLabel': '备份目录',
      'local.snapshotsDirLabel': '快照暂存',
      'local.transfersDirLabel': '接收暂存',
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
      'sync.title': '持续热备与切换（M1–M3）',
      'sync.subtitle': '源端单向复制到受隔离的待命目标端。文件在屏障提交，非活动会话可热备追加；经批准的切换会排空轮次、校验实际文件与会话、递增所有权代次并安全翻转方向。',
      'sync.standbyTitle': '目标端应保持待命，不要继续使用',
      'sync.standbyBody': '本机作为待命目标端时，不要运行 Agent、继续本机会话或编辑目标文件。切换后旧源还会被本机 DSH 工具隔离守卫拦截。这不是双向同时写入的合并。',
      'sync.roleSource': '源端 · 主端',
      'sync.roleTarget': '待命目标端 · 只读',
      'sync.roleSourceAfterFlip': '源端 · 方向翻转后',
      'sync.roleTargetFenced': '已隔离的待命备机 · 旧源',
      'sync.roleSourceDesc': '本机是唯一写入方。目标端用户必须批准切换，随后才会排空轮次并翻转所有权。',
      'sync.roleTargetDesc': '本机是只读待命目标端，不会自动成为主端；收到切换请求时由本机用户批准接管。',
      'sync.roleSourceAfterFlipDesc': '所有权与方向密钥已经翻转。本机现在负责写入；旧源被隔离为待命备机并接收反向批次。',
      'sync.roleTargetFencedDesc': '方向已经翻转，本机 DSH 工具已被隔离；本机用户可批准下一次切换重新取得所有权。',
      'sync.lockSource': '源端角色已锁定：本机只能作为唯一写入方；切换只能走“请求切换”，完成或取消后才能进行其他流程。',
      'sync.lockTarget': '待命目标端角色已锁定：本机必须保持只读；移除关系前不能开始其他迁移。',
      'sync.roleHint': '使用说明与五步链会随当前进入的功能更新：一次性迁移、持续热备、切换或翻转后的待命备机。',
      'sync.proposeButton': '发送持续同步提议',
      'sync.lockActive': '持续同步正在运行；请先暂停或移除它，再开始其他流程。',
      'sync.proposalHint': '持续同步提议：可批准一个或多个工作区，每个所选工作区都必须包含历史会话。同名工作区只能选择一个，不同名工作区可以同时选择。之后源端可以自动保持这些待命副本更新，无需每次再批准；目标端应保持待命。',
      'sync.approveButton': '批准持续同步',
      'sync.missingSessions': '每个选中的持续同步工作区都需要至少一个历史会话。请先取消没有历史会话的工作区再批准。',
      'sync.counts': '已同步 {batches} 批 · {files} 个文件 · {sessions} 个会话',
      'sync.lastSuccess': '最近成功批次：{time}',
      'sync.neverSynced': '尚未成功同步',
      'sync.lag': '距上次成功：{age}',
      'sync.lastBatchDuration': '上一批次耗时：{duration}',
      'sync.pending': '待重试批次 #{seq}',
      'sync.progress': '当前批次：{phase} · {bytesDone} / {bytesTotal}',
      'sync.progress.working': '正在同步',
      'sync.progress.freezing': '正在冻结快照',
      'sync.progress.freezingDetail': '等待正在运行的 Agent 结束当前回合，随后把文件和会话冻结为同一份快照。',
      'sync.progress.snapshotting': '正在生成快照',
      'sync.progress.snapshotFiles': '已读取 {done} 个文件',
      'sync.progress.uploading': '正在传输内容',
      'sync.progress.receiving': '正在接收内容',
      'sync.progress.verifying': '正在校验传输内容',
      'sync.progress.materializing': '正在准备目标端文件',
      'sync.progress.backup': '正在备份目标端将被覆盖的内容',
      'sync.progress.files': '正在写入目标端文件',
      'sync.progress.attachments': '正在写入会话附件',
      'sync.progress.sessions': '正在应用到会话',
      'sync.progress.commit': '正在保存同步结果',
      'sync.progress.applying': '正在应用到目标端',
      'sync.progress.waiting': '等待目标端开始应用…',
      'sync.progress.filesDetail': '{done} / {total} 个文件',
      'sync.progress.attachmentsDetail': '{done} / {total} 个附件',
      'sync.progress.sessionsDetail': '{done} / {total} 个会话',
      'sync.progress.bytesDetail': '{done} / {total}',
      'sync.progress.elapsed': '已用 {seconds} 秒',
      'sync.lastError': '同步错误 {code}（{time}）：{message}',
      'sync.pause': '暂停',
      'sync.resume': '继续',
      'sync.remove': '移除关系',
      'sync.removeHint': '只移除本机保存的持续同步关系，不会自动移除对端关系。请在两端分别移除，或移除后重新配对创建新关系。',
      'sync.removeZone.title': '移除前核对当前已匹配的同步关系',
      'sync.removeZone.meta': '关系 {syncId} · 批次 {batch} · {ownership}',
      'sync.removeZone.source': '同步源',
      'sync.removeZone.target': '同步目标',
      'sync.removeZone.sessions': '会话映射：{count} 个',
      'sync.removeZone.unmapped': '目标工作区尚未建立',
      'sync.removeZone.noteScope': '移除只删除本机的关系、密钥与游标，不会删除源端或目标端的文件、工作区或会话。',
      'sync.removeZone.notePeer': '对端仍保留自己的同步关系，请在两端分别移除；两端都移除前不要开始其他迁移流程。',
      'sync.removeZone.noteNoRetry': '不要用“移除 → 重新配对 → 重新热备”来重试：同一设备对、同一目标根重建时会复用上次映射的目标会话（不再新建副本），但旧副本已变化或更换设备/目标根时仍需人工清理。优先使用“暂停 / 继续”。',
      'sync.removeZone.noteRetry': '同步暂停或出错时，请优先使用“暂停 / 继续”或等待自动重试；只有确实要彻底放弃这条关系时才移除。',
      'sync.removeZone.confirmTitle': '确认移除这条关系？',
      'sync.removeZone.confirmBody': '只会删除本机的同步状态与密钥；两端已经存在的文件、工作区和会话不会被删除。此操作不可撤销，点击“确认移除”后立即执行。',
      'sync.removeZone.confirm': '确认移除',
      'sync.removeZone.cancel': '取消',
      'sync.targetPathLabel': '目标设备与路径',
      'sync.sourcePathLabel': '来源设备与路径',
      'sync.multiWorkspaceTitle': '{count} 个工作区',
      'sync.multiWorkspaceMeta': '一条持续同步关系 · {count} 个工作区',
      'sync.workspacesTitle': '此关系中的工作区与路径',
      'sync.cutover.multiUnsupported': '当前关系或对端版本不支持切换与回退，请确认两端均为最新版本后重试。',
      'sync.cutover.multiTogether': '多工作区关系会整体切换：上述工作区全部通过文件、目录与会话校验后才翻转所有权，不会只切其中一部分。',
      'sync.sourceDevice': '来源设备',
      'sync.peerEndpoint': '对端地址',
      'sync.ownership': '所有权代次',
      'sync.ownershipValue': '代次 {generation} · {direction}',
      'sync.direction.forward': '正向密钥通道',
      'sync.direction.reverse': '反向密钥通道',
      'sync.fencedTitle': '本机已隔离为待命备机',
      'sync.fencedBody': '旧源不再是写入方：本机 DSH 工具已被待命隔离守卫拦截，请不要绕过插件直接编辑文件或启动 Agent。本机用户仍可批准后续切换重新取得所有权。',
      'sync.fencedError': '待命隔离尚未生效：{message}',
      'sync.fencedWaiting': '旧源已隔离，正在等待新源确认翻转并恢复反向同步。',
      'sync.flipPending': '正在等待旧源确认方向翻转…',
      'sync.listener': '待命监听地址',
      'sync.cutover.title': '切换与回退',
      'sync.cutover.request': '请求切换',
      'sync.cutover.requestRollback': '请求切换回退',
      'sync.cutover.requesting': '正在请求切换…',
      'sync.cutover.pendingBatchHint': '持续同步还有一批仍在等待目标端确认，确认完成后才能请求切换。',
      'sync.cutover.cancel': '取消切换',
      'sync.cutover.clear': '清除切换记录',
  'sync.cutover.approve': '批准接管',
  'sync.cutover.reject': '拒绝接管',
  'sync.cutover.withdraw': '撤回批准',
      'sync.cutover.noRequest': '当前没有进行中的切换。请保持本机为唯一写入方，待命目标端会持续接收批次。',
      'sync.cutover.targetIdle': '当前没有待处理的切换请求。请保持本机只读待命；源端准备好后可以请求接管。',
      'sync.cutover.pendingSource': '切换请求已发送，等待目标端用户批准。目前尚未排空或改变任何状态，仍可取消。',
      'sync.cutover.approvedSource': '目标端已批准。正在等待活动轮次空闲并暂停本机 DSH 工具，然后执行最终补差与校验。',
      'sync.cutover.drainingSource': '正在等待活动轮次空闲并暂停 DSH 工具，随后进入最终屏障。',
      'sync.cutover.finalizingSource': '正在生成最终补差批次并校验；目标端接管尚未完成。',
      'sync.cutover.committingSource': '最终补差已确认，正在提交所有权翻转。若响应丢失会幂等重试，不会恢复源端普通批次。',
      'sync.cutover.failedSource': '切换失败：{message}。所有权没有改变；请清除本次请求后重试。',
      'sync.cutover.rejectedSource': '目标端拒绝了接管。本机仍是源端；清除请求后可继续热备。',
      'sync.cutover.pendingTarget': '源端请求切换到本机。批准后，源端会排空轮次并发送最终增量，校验通过后由本机接管。拒绝不会改变任何状态。',
      'sync.cutover.approvedTarget': '已批准接管。源端最终补差期间请保持本机待命，不要编辑文件或运行 Agent。',
      'sync.cutover.rejectedTarget': '已拒绝接管。本机仍为待命目标端。',
      'sync.cutover.receiptSource': '方向已翻转：本机现在是新源端，旧源已成为受隔离的只读待命备机。',
      'sync.cutover.receiptTarget': '方向已翻转：本机现在是受隔离的只读待命备机。本机 DSH 工具守卫会持续生效，直到下次接管或移除关系。',
      'sync.status.waiting': '等待首批同步',
      'sync.status.syncing': '同步中',
      'sync.status.synced': '已同步',
      'sync.status.dirty': '有变更待同步',
      'sync.status.retrying': '正在重试',
      'sync.status.blocked': '需要处理',
      'sync.status.paused': '已暂停',
      'sync.status.ready': '待命就绪',
      'sync.status.receiving': '正在接收批次',
      'sync.status.flipping': '正在翻转方向',
      'sync.status.offline': '对端已离线',
      'sync.peerStatusTarget': '目标端状态',
      'sync.peerStatusSource': '来源端状态',
      'sync.peerOnline': '在线',
      'sync.peerOffline': '离线',
      'sync.peerUnknown': '尚未确认',
      'sync.peerLastSeen': '最近联系：{time}',
      'sync.peerNeverSeen': '尚未收到认证心跳',
      'sync.peerPaused': '对端在线，但对端的持续同步已暂停。',
      'sync.peerUnknownBody': '尚未收到对端的认证心跳。刚升级后可能短暂如此；两端都需要 0.11.1+。',
      'sync.peerOfflineTitle': '对端 DSH 已关闭或不可达：{device}',
      'sync.peerOfflineSourceBody': '本机变更仍留在本地等待，不会显示为已同步。请启动目标端 DSH 并保持监听；下一次心跳会自动恢复连接。',
      'sync.peerOfflineTargetBody': '无法联系源端 DSH。本机继续保持只读待命，不会自动成为主端；请等待源端恢复，需要时再批准切换。',
      'sync.flowDirection': '热备方向：',
      'sync.direction.localToPeer': '本机 → 对端',
      'sync.direction.peerToLocal': '对端 → 本机',
      'sync.sourceKeepTargetTitle': '请保持待命目标端空闲且只读',
      'sync.sourceKeepTargetBody': '目标端只是待命副本：不要在其上运行 Agent、继续会话或编辑文件。本机是唯一写入方；请保持本机运行和在线，让目标端持续接收批次并在切换时参与校验。目标端离线时，本机变更会留在本地等待，不会显示为已同步。',
      'sync.targetKeepStandbyTitle': '本机是待命目标端，请保持只读',
      'sync.targetKeepStandbyBody': '本机是待命目标端：不要在本机运行 Agent、继续会话或编辑目标文件。只有源端负责写入。收到切换请求后请核对并批准接管；所有权翻转完成前，本机绝不能开始写入。源端离线时，本机只保持待命和只读。',
      'sync.concepts.title': '功能与含义说明',
      'sync.concepts.ownership': '所有权代次：每次成功切换或回退都会加 1。两端必须一致；它用于拒绝陈旧的切换请求，并支持重启后的恢复判断。',
      'sync.concepts.cutover': '切换与回退：源端先排空当前轮次并暂停工具，再生成唯一一次最终补差；目标端核对实际文件字节与会话哈希后才会接管。回退不是自动回滚，而是由当前源端再次发起切换，并由待命端用户批准。',
      'sync.concepts.direction': '方向已翻转：切换后旧目标成为唯一源端，旧源被隔离为只读待命备机；同步仍使用同一通道，但请求与响应改用互换后的方向密钥。再次回退会再次翻转方向，并递增所有权代次。',
      'sync.hint.proposalSource': '当前功能：持续同步提议 · 本机等待目标端批准，目标端只能选择一个工作区',
      'sync.hint.proposalTarget': '当前功能：审核持续同步提议 · 本机只批准一个工作区，并必须包含其历史会话',
      'sync.hint.syncSource': '当前功能：持续热备源端 · 本机是唯一写入方，请保持目标端空闲且只读',
      'sync.hint.syncTarget': '当前功能：持续热备待命目标端 · 本机只接收，不会自动成为主端',
      'sync.hint.cutoverSource': '当前功能：短停机切换（源端） · 目标端批准后，本机才排空、最终补差并翻转方向',
      'sync.hint.cutoverTarget': '当前功能：审核是否接管 · 批准表示同意在源端最终补差并通过校验后接管',
      'sync.hint.reverseSource': '当前功能：方向翻转后的新源端 · 旧源已隔离为只读待命，需要回退时再次请求切换',
      'sync.hint.reverseTarget': '当前功能：方向翻转后的待命备机 · 本机 DSH 工具已被隔离，批准下一次切换可重新取得所有权',
      'notice.syncPlanSent': '已发送持续同步提议。',
      'notice.syncStarted': '持续同步已建立，首批将在后台自动开始。',
      'notice.syncPaused': '持续同步已暂停。',
      'notice.syncResumed': '持续同步已继续。',
      'notice.syncRemoved': '已移除本机持续同步关系。',
      'notice.cutoverRequested': '切换请求已发送，等待目标端用户批准。',
      'notice.cutoverCancelled': '切换请求已取消，持续同步关系保持不变。',
  'notice.cutoverApproved': '已批准接管，等待源端排空并最终补差。',
  'notice.cutoverRejected': '已拒绝接管，持续同步关系保持不变。',
  'notice.cutoverWithdrawn': '已撤回接管批准；在你再次批准前，源端无法翻转所有权。',
      'outgoing.syncNote': '这是已批准的持续同步提议。开始后会建立持久的待命关系，后续增量自动执行，无需重新批准。',
      'outgoing.startContinuousSync': '开始持续同步',
      'outgoing.startingSync': '正在建立持续同步…',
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
      'incoming.syncTitle': '需要你确认的持续同步请求',
      'incoming.syncSubtitle': '请只选择一个源工作区，并填写本机目标路径。批准只记录你的选择，仍需发起端用户点击“开始持续同步”。',
      'incoming.returnTitle': '需要你确认的回传请求',
      'incoming.returnSubtitle': '这些请求将写回原始工作区，目标路径已锁定；只有你能在这里批准或拒绝。',
      'incoming.empty': '尚无待确认的请求。配对获批后，发起端可以发送只读计划或持续同步提议。',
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
      'incoming.duplicateTitleBadge': '同名工作区',
      'incoming.duplicateTitles': '检测到同名工作区：{titles}。它们是不同的源目录，不是重复项，也不会合并；同名工作区只能选择一个，不同名工作区可以同时选择。请按“快照生成目录”选择正确的那一个。',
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
      'err.invalidSyncBackupRetention': '热备备份保留数量必须是 1 到 100 的整数。',
      'err.invalidDirectoryKind': '只能打开插件数据、备份、快照暂存或接收暂存目录。',
      'err.directoryUnavailable': '无法创建要浏览的目录，请检查所配置的目录是否可访问。',
      'err.directoryOpenFailed': '系统文件管理器无法打开该目录。',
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
      // invalid_plan carries a specific server-side validation label; keep
      // that message visible instead of claiming the response was tampered.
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
      invalid_sync_backup_retention: 'err.invalidSyncBackupRetention',
      invalid_directory_kind: 'err.invalidDirectoryKind',
      directory_unavailable: 'err.directoryUnavailable',
      directory_open_failed: 'err.directoryOpenFailed',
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
.dsh-lanm-plugin-version { align-self: center; padding: 1px 6px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 6px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); font-size: 12px; font-weight: 650; line-height: 1.35; }
.dsh-lanm-subtitle { margin: 8px 0 0; color: var(--dsw-alias-label-secondary); font-size: 13px; }
.dsh-lanm-badge { display: inline-flex; align-items: center; gap: 5px; flex: 0 0 auto; max-width: 100%; padding: 2px 8px; border: 1px solid currentColor; border-radius: 999px; font-size: 11px; line-height: 1.45; font-weight: 550; white-space: nowrap; background: var(--dsw-alias-bg-layer-1); }
.dsh-lanm-badge-neutral { color: var(--dsw-alias-label-secondary); }
.dsh-lanm-badge-brand { color: var(--dsw-alias-brand-primary); }
.dsh-lanm-badge-success { color: var(--dsw-alias-state-success-primary); }
.dsh-lanm-badge-warn { color: var(--dsw-alias-state-warn-primary); }
.dsh-lanm-badge-error { color: var(--dsw-alias-state-error-primary); }
/* Two persistent right-hand sync badges share one fixed grid so status text
   changes never shift the card header indentation. */
.dsh-lanm-sync-badges { display: grid; grid-template-columns: repeat(2, 124px); gap: 6px; align-items: center; flex: 0 0 auto; }
.dsh-lanm-sync-badges > .dsh-lanm-badge { width: 100%; justify-content: center; box-sizing: border-box; }
.dsh-lanm-alert { display: flex; align-items: flex-start; gap: 10px; padding: 11px 13px; margin-top: 12px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); }
.dsh-lanm-alert strong { display: block; font-weight: 600; margin-bottom: 2px; }
.dsh-lanm-alert-info { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 45%, var(--dsw-alias-border-l1)); }
.dsh-lanm-alert-info .dsh-lanm-alert-icon { color: var(--dsw-alias-brand-primary); }
.dsh-lanm-alert-success { border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 55%, var(--dsw-alias-border-l1)); color: var(--dsw-alias-state-success-primary); }
.dsh-lanm-alert-warn { border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 55%, var(--dsw-alias-border-l1)); color: var(--dsw-alias-state-warn-primary); }
.dsh-lanm-alert-error { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 55%, var(--dsw-alias-border-l1)); color: var(--dsw-alias-state-error-primary); }
.dsh-lanm-alert-icon { flex: 0 0 auto; margin-top: 2px; display: inline-flex; }
.dsh-lanm-alert-body { min-width: 0; }
.dsh-lanm-sync-warning-row { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; margin-top: 12px; align-items: stretch; }
.dsh-lanm-sync-warning-row.is-paired { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.dsh-lanm-sync-warning-row > .dsh-lanm-alert { margin-top: 0; }
.dsh-lanm-sync-warning-row .dsh-lanm-alert-body { display: flex; flex-direction: column; gap: 2px; }
.dsh-lanm-sync-summary { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 12px; padding: 10px 12px; border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 35%, var(--dsw-alias-border-l1)); border-radius: 10px; background: color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, var(--dsw-alias-bg-layer-1)); }
.dsh-lanm-sync-summary-item { display: inline-flex; align-items: center; gap: 6px; padding: 5px 10px; border: 1px solid transparent; border-radius: 999px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font-size: 12px; font-weight: 650; line-height: 1.25; }
.dsh-lanm-sync-summary-item.is-counts { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 40%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, var(--dsw-alias-bg-layer-1)); color: var(--dsw-alias-brand-primary); }
.dsh-lanm-sync-summary-item.is-never { border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 45%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, var(--dsw-alias-bg-layer-1)); color: var(--dsw-alias-state-warn-primary); }
.dsh-lanm-sync-summary-item.is-success { border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 45%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, var(--dsw-alias-bg-layer-1)); color: var(--dsw-alias-state-success-primary); }
.dsh-lanm-sync-summary-item.is-progress { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 45%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, var(--dsw-alias-bg-layer-1)); color: var(--dsw-alias-brand-primary); }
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
.dsh-lanm-hardware-warn { margin: 6px 0 0; color: var(--dsw-alias-state-warn-primary); font-size: 12px; }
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
.dsh-lanm-retention-input { max-width: 150px; }
.dsh-lanm-open-dir-list { display: flex; flex-direction: column; gap: 6px; margin-top: 2px; }
.dsh-lanm-open-dir-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; min-width: 0; }
.dsh-lanm-open-dir-path { flex: 1 1 170px; min-width: 0; font-size: 12px; overflow-wrap: anywhere; }
.dsh-lanm-sync-workspaces { display: flex; flex-direction: column; gap: 4px; margin-top: 6px; }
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
.dsh-lanm-remove-zone { margin-top: 12px; padding: 11px 12px; border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 45%, var(--dsw-alias-border-l1)); border-radius: 10px; background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 6%, var(--dsw-alias-bg-layer-1)); }
.dsh-lanm-remove-zone-title { display: flex; align-items: center; gap: 6px; font-weight: 650; }
.dsh-lanm-remove-zone-title svg { flex: 0 0 auto; color: var(--dsw-alias-state-warn-primary); }
.dsh-lanm-remove-zone-meta { margin-top: 4px; font-size: 11.5px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dsh-lanm-remove-pairs { display: flex; flex-direction: column; gap: 8px; margin-top: 9px; }
.dsh-lanm-remove-pair { display: grid; grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr); gap: 6px 10px; padding: 8px 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-base); }
.dsh-lanm-remove-node { display: flex; flex-direction: column; gap: 2px; min-width: 0; font-size: 12px; }
.dsh-lanm-remove-node-role { color: var(--dsw-alias-label-secondary); font-size: 11px; font-weight: 650; letter-spacing: 0.02em; }
.dsh-lanm-remove-node strong { font-size: 13px; font-weight: 650; overflow-wrap: anywhere; }
.dsh-lanm-remove-node .dsh-lanm-mono { overflow-wrap: anywhere; color: var(--dsw-alias-label-primary); }
.dsh-lanm-remove-arrow { align-self: center; color: var(--dsw-alias-state-warn-primary); font-weight: 700; }
.dsh-lanm-remove-pair-meta { grid-column: 1 / -1; display: flex; flex-wrap: wrap; gap: 3px 12px; padding-top: 4px; border-top: 1px dashed var(--dsw-alias-border-l1); font-size: 11.5px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dsh-lanm-remove-notes { margin: 9px 0 0; padding-left: 18px; display: flex; flex-direction: column; gap: 3px; font-size: 12px; color: var(--dsw-alias-label-secondary); line-height: 1.55; }
.dsh-lanm-remove-confirm { display: flex; flex-direction: column; gap: 4px; margin-top: 10px; padding: 10px 11px; border: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 55%, var(--dsw-alias-border-l1)); border-radius: 9px; background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 7%, var(--dsw-alias-bg-layer-1)); font-size: 12.5px; }
.dsh-lanm-remove-confirm strong { font-weight: 650; color: var(--dsw-alias-state-error-primary); }
.dsh-lanm-spinner { display: inline-block; width: 14px; height: 14px; border: 2px solid var(--dsw-alias-border-l2); border-top-color: var(--dsw-alias-brand-primary); border-radius: 50%; animation: dsh-lanm-spin 0.9s linear infinite; vertical-align: -2px; }
.dsh-lanm-loading { display: flex; align-items: center; justify-content: center; gap: 10px; padding: 42px 20px; color: var(--dsw-alias-label-secondary); }
.dsh-lanm-job { margin-top: 10px; }
.dsh-lanm-job-head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 8px 12px; }
.dsh-lanm-job-title { font-weight: 650; font-size: 14px; overflow-wrap: anywhere; }
.dsh-lanm-job-progress { display: flex; flex-direction: column; gap: 6px; margin-top: 12px; }
.dsh-lanm-progress-track { height: 8px; width: 100%; overflow: hidden; border-radius: 999px; background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l1); }
.dsh-lanm-progress-fill { height: 100%; min-width: 0; border-radius: inherit; background: var(--dsw-alias-brand-primary); transition: width 0.25s ease; }
.dsh-lanm-sync-progress { margin-top: 10px; padding: 11px 12px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); }
.dsh-lanm-sync-progress-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 8px; }
.dsh-lanm-sync-progress-title { font-weight: 600; overflow-wrap: anywhere; }
.dsh-lanm-sync-progress-percent { flex: none; color: var(--dsw-alias-brand-primary); font-variant-numeric: tabular-nums; }
.dsh-lanm-sync-progress-detail { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 5px 12px; margin-top: 7px; font-size: 12px; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
.dsh-lanm-sync-progress-elapsed { flex: none; color: var(--dsw-alias-label-secondary); }
.dsh-lanm-progress-track.is-indeterminate .dsh-lanm-progress-fill { animation: dsh-lanm-indeterminate 1.4s ease-in-out infinite; }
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
.dsh-lanm-flow-direction { display: flex; flex-wrap: wrap; align-items: center; gap: 5px 8px; margin-top: 10px; padding: 8px 11px; border: 1px solid var(--lanm-accent-border); border-radius: 8px; background: var(--lanm-accent-soft); color: var(--lanm-accent); font-size: 12.5px; font-weight: 600; }
.dsh-lanm-flow-direction svg { flex: 0 0 auto; }
.dsh-lanm-flow-direction strong { font-weight: 700; }
.dsh-lanm-session-feature { margin: 9px 0 0; padding-top: 9px; border-top: 1px solid var(--dsw-alias-border-l1); color: var(--dsw-alias-label-secondary); font-size: 12.5px; line-height: 1.65; }
.dsh-lanm-peer-paused { display: flex; align-items: flex-start; gap: 7px; margin-top: 9px; padding: 8px 11px; border: 1px solid var(--lanm-accent-border); border-radius: 8px; background: var(--lanm-accent-soft); color: var(--lanm-accent); font-size: 12.5px; font-weight: 650; line-height: 1.55; }
.dsh-lanm-peer-paused svg { flex: 0 0 auto; margin-top: 2px; }
@keyframes dsh-lanm-spin { to { transform: rotate(360deg); } }
@keyframes dsh-lanm-indeterminate { 0% { transform: translateX(-120%); } 100% { transform: translateX(320%); } }
@media (prefers-reduced-motion: reduce) { .dsh-lanm-spinner { animation: none; border-color: var(--dsw-alias-border-l2); border-top-color: var(--dsw-alias-brand-primary); } .dsh-lanm-progress-track.is-indeterminate .dsh-lanm-progress-fill { animation: none; width: 100% !important; opacity: 0.55; } .dsh-lanm-progress-fill, .dsh-lanm-flow-node { transition: none; } }
@media (max-width: 640px) {
  .dsh-lanm-root { padding: 16px 14px 40px; }
  .dsh-lanm-title { font-size: 20px; }
  .dsh-lanm-grid { grid-template-columns: minmax(0, 1fr); }
  .dsh-lanm-sync-warning-row.is-paired { grid-template-columns: minmax(0, 1fr); }
  .dsh-lanm-workspace-body { padding-left: 14px; }
  .dsh-lanm-optionals { padding-left: 18px; }
  .dsh-lanm-field { flex-basis: 100%; }
  .dsh-lanm-field.is-narrow { flex-basis: 96px; }
  .dsh-lanm-table-head, .dsh-lanm-table-row { gap: 3px 8px; padding: 6px 8px; }
  .dsh-lanm-role-banner { flex-wrap: wrap; padding: 13px 14px; }
  .dsh-lanm-role-peer { flex-basis: 100%; max-width: none; padding: 8px 0 0; border-top: 1px solid color-mix(in srgb, var(--lanm-role) 28%, var(--dsw-alias-border-l1)); border-left: 0; }
  .dsh-lanm-topflow-body { padding: 14px; }
  .dsh-lanm-guide-list { grid-template-columns: 1fr; }
  .dsh-lanm-remove-pair { grid-template-columns: minmax(0, 1fr); }
  .dsh-lanm-remove-arrow { justify-self: center; transform: rotate(90deg); }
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
        state: options => call('state', { options: options || {} }),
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
        sendRequest: (pairingId, options) => call('sendRequest', { pairingId, ...(options ? { options } : {}) }),
        startMigration: requestId => call('startMigration', { requestId }),
        retryMigration: migrationId => call('retryMigration', { migrationId }),
        cancelMigration: migrationId => call('cancelMigration', { migrationId }),
        refresh: () => call('refresh', {}),
        setStorageRoots: input => call('setStorageRoots', { input }),
        openDirectory: kind => call('openDirectory', { kind }),
        startContinuousSync: requestId => call('startContinuousSync', { requestId }),
        setSyncPaused: (syncId, paused) => call('setSyncPaused', { syncId, paused }),
        removeSync: syncId => call('removeSync', { syncId }),
        syncTickNow: () => call('syncTickNow', {}),
        requestCutover: syncId => call('requestCutover', { syncId }),
        setCutoverDecision: (syncId, approve) => call('setCutoverDecision', { syncId, approve }),
        cancelCutover: syncId => call('cancelCutover', { syncId }),
      }
    }

    /**
     * Load the complete history of an opened synced target session. DSH's
     * built-in deliverables are derived per Turn, and a cold tail page only
     * builds cards for the turns whose events are currently loaded. Page
     * backwards with the browser's own loadOlder() instead of one giant
     * loadThrough jump: each page publishes and renders before the next request,
     * so the conversation and migration panel stay responsive on a long
     * session. Only the client's in-memory history window changes.
     */
    function startSyncTargetHistoryCompletion(ctx, sessions) {
      if (!ctx || !sessions || typeof sessions.binding !== 'function') return () => {}
      const api = createApi(ctx)
      const targets = new Set()
      const tracked = new Map()
      const pendingChecks = new Map()
      let disposed = false
      let pollTimer = null
      let inFlight = false
      const errorRetryDelaysMs = [2000, 5000, 10000, 20000, 30000]
      const loadWatchdogMs = 60_000
      // DSH's conversation view is not virtualized. Auto-loading every older
      // page of a multi-ten-thousand-event session retains the whole history
      // and can starve the renderer/host (making the plugins panel unable to
      // load). Only small/medium histories are auto-completed; larger ones use
      // DSH's normal manual scrolling, and even eligible histories are bounded.
      const autoPageMaxInitialSeq = 6_000
      const autoPageMaxPages = 8

      function resetErrorRetry(entry) {
        entry.errorFirstSeq = null
        entry.errorAttempts = 0
        entry.retryAt = 0
      }

      function readEndedTurns(entries) {
        const ended = new Set()
        for (const item of entries || []) {
          if (!item || item.type !== 'event' || !item.event) continue
          const event = item.event
          if (event.type === 'turn/end' && Number.isSafeInteger(event.data && event.data.turn)) {
            ended.add(event.data.turn)
          }
        }
        return ended
      }

      /**
       * Watch one synced target Session for declarations appended after its Turn already ended.
       * DSH 0.4.1-alpha.1's TurnTailNodeView and AssistantNodeView do not subscribe to the
       * deliverables turn data. A declaration appended after turn/end therefore updates the
       * data without rerendering the built-in card or closing-prose file mentions. Recording
       * the ended turns lets the helper force one per-Session Conversation rebuild only for
       * that late ordering; normal presented events before turn/end do nothing extra.
       */
      function observeTargetDeliverables(entry, window) {
        if (!window) return
        if (entry.deliverableRevision === null) {
          entry.deliverableEndedTurns = readEndedTurns(window.entries)
          entry.deliverableRevision = window.revision
          return
        }
        if (entry.deliverableRevision === window.revision) return
        const change = window.change
        if (!change || entry.deliverableRevision !== window.revision - 1) {
          // The subscription normally sees every synchronous publication. If a
          // revision was coalesced or missed, inspect the loaded window once
          // instead of losing a late declaration.
          const ended = new Set()
          let late = false
          for (const item of window.entries || []) {
            if (!item || item.type !== 'event' || !item.event) continue
            const event = item.event
            if (event.type === 'turn/end' && Number.isSafeInteger(event.data && event.data.turn)) {
              ended.add(event.data.turn)
            } else if (event.type === 'deliverables/presented') {
              const turn = event.data && event.data.turn
              if (Number.isSafeInteger(turn) && ended.has(turn)) late = true
            }
          }
          entry.deliverableEndedTurns = ended
          entry.deliverableRevision = window.revision
          if (late) entry.deliverableRefreshPending = true
          return
        }
        if (change.kind === 'replace') {
          // DSH rebuilt the loaded nodes from this window; no late refresh is
          // required for the elements it just replaced.
          entry.deliverableEndedTurns = readEndedTurns(change.entries)
          entry.deliverableRefreshPending = false
          entry.deliverableRevision = window.revision
          return
        }
        if (change.kind === 'append' || change.kind === 'prepend') {
          for (const item of change.entries || []) {
            if (!item || item.type !== 'event' || !item.event) continue
            const event = item.event
            if (event.type === 'turn/end' && Number.isSafeInteger(event.data && event.data.turn)) {
              entry.deliverableEndedTurns.add(event.data.turn)
              continue
            }
            if (change.kind === 'append' && event.type === 'deliverables/presented') {
              const turn = event.data && event.data.turn
              if (Number.isSafeInteger(turn) && entry.deliverableEndedTurns.has(turn)) {
                entry.deliverableRefreshPending = true
              }
            }
          }
        }
        entry.deliverableRevision = window.revision
      }

      function refreshTargetConversation(id) {
        try {
          const uiConversation = ctx && (ctx.uiConversation || (typeof ctx.get === 'function' ? ctx.get('uiConversation') : undefined))
          if (!uiConversation || typeof uiConversation.binding !== 'function') return false
          const binding = uiConversation.binding(id)
          // ConversationBinding does not declare rebuild(), but DSH's
          // BoundConversation implements it for registry rebuilds. Feature-check
          // it so a future DSH may remove the compatibility path harmlessly.
          if (!binding || typeof binding.rebuild !== 'function') return false
          binding.rebuild()
          return true
        } catch {
          return false
        }
      }

      function conversationRetained(id) {
        if (typeof sessions.retainInfo !== 'function') return true
        try {
          const info = sessions.retainInfo(id)?.getSnapshot?.()
          if (!info) return true
          return (info.retainedFacets?.conversation ?? 0) > 0
        } catch {
          return true
        }
      }

      function check(id) {
        if (disposed) return
        const entry = tracked.get(id)
        if (!entry) return
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
        // DSH keeps recent session bindings alive after their conversation view
        // is released, but bufferOlder() discards the loaded history. Do not
        // keep paging a binding that no conversation facet is displaying.
        if (!conversationRetained(id)) {
          entry.lastFirstSeq = null
          entry.autoPages = 0
          resetErrorRetry(entry)
          return
        }
        let window
        try { window = entry.binding.eventSource.getSnapshot() } catch { return }
        if (entry.deliverableRefreshPending) {
          entry.deliverableRefreshPending = false
          refreshTargetConversation(id)
        }
        if (!window || window.hasMore !== true) {
          entry.lastFirstSeq = null
          entry.autoPages = 0
          resetErrorRetry(entry)
          return
        }
        const session = entry.binding.session
        if (!session || typeof session.loadOlder !== 'function') {
          resetErrorRetry(entry)
          return
        }
        let snapshot
        try { snapshot = session.getSnapshot() } catch { return }
        if (!snapshot || snapshot.openState !== 'open' || snapshot.hasMore !== true) return
        const now = Date.now()
        const staleLoad = entry.loading === true
          && entry.loadingSince > 0
          && now - entry.loadingSince > loadWatchdogMs
        if (staleLoad) {
          // A lost page promise must not freeze this binding forever. Clearing
          // our local latch lets the poll retry; DSH still deduplicates its own
          // in-flight older request.
          entry.loading = false
          entry.loadingSince = 0
        }
        if (snapshot.loadingOlder || snapshot.historyLoadStatus === 'loading') {
          if (!staleLoad) return
        }
        if (entry.loading) return
        let firstSeq = null
        for (const item of window.entries || []) {
          if (Number.isSafeInteger(item && item.event && item.event.seq)) {
            firstSeq = item.event.seq
            break
          }
        }
        if (firstSeq === null) return
        if (firstSeq > autoPageMaxInitialSeq || (entry.autoPages || 0) >= autoPageMaxPages) return
        if (snapshot.historyLoadStatus === 'error') {
          // DSH keeps historyLoadStatus='error' until another loadOlder()
          // succeeds. Its own retry control calls loadOlder() again, so do the
          // same here with bounded backoff. Without this, one transient page
          // failure strands automatic paging until the user manually scrolls.
          if (entry.errorFirstSeq !== firstSeq) resetErrorRetry(entry)
          if (entry.errorFirstSeq === null) entry.errorFirstSeq = firstSeq
          if (entry.errorAttempts >= errorRetryDelaysMs.length) return
          if (entry.retryAt > 0 && now < entry.retryAt) return
          const delay = errorRetryDelaysMs[Math.min(entry.errorAttempts, errorRetryDelaysMs.length - 1)]
          entry.retryAt = now + delay
          entry.errorAttempts += 1
          entry.lastFirstSeq = null
        } else {
          if (entry.errorFirstSeq !== null && entry.errorFirstSeq !== firstSeq) resetErrorRetry(entry)
          // Remember the cursor before loading. If the promise settles without
          // moving it while hasMore is still true, stop instead of polling in a
          // loop; a later manual scroll or a fresh binding can resume progress.
          if (entry.lastFirstSeq === firstSeq) return
          entry.lastFirstSeq = firstSeq
        }
        entry.loading = true
        entry.loadingSince = now
        entry.autoPages = (entry.autoPages || 0) + 1
        const requestSeq = (entry.requestSeq || 0) + 1
        entry.requestSeq = requestSeq
        let request
        try {
          request = session.loadOlder()
        } catch {
          entry.loading = false
          entry.loadingSince = 0
          entry.lastFirstSeq = null
          return
        }
        try {
          void Promise.resolve(request).catch(() => {}).finally(() => {
            if (entry.requestSeq === requestSeq) {
              entry.loading = false
              entry.loadingSince = 0
            }
            if (disposed || tracked.get(id) !== entry) return
            schedule(id)
          })
        } catch {
          entry.loading = false
          entry.loadingSince = 0
        }
      }

      function schedule(id) {
        if (disposed || pendingChecks.has(id)) return
        const timer = setTimeout(() => {
          pendingChecks.delete(id)
          check(id)
        }, 0)
        pendingChecks.set(id, timer)
      }

      function syncBindings() {
        for (const [id, entry] of tracked) {
          if (!targets.has(id)) {
            try { entry.unsubscribe() } catch {}
            tracked.delete(id)
            continue
          }
          let current
          try { current = sessions.binding(id) } catch {}
          if (current !== entry.binding) {
            try { entry.unsubscribe() } catch {}
            tracked.delete(id)
          }
        }
        for (const id of targets) {
          if (tracked.has(id)) continue
          let binding
          try { binding = sessions.binding(id) } catch {}
          if (!binding || !binding.eventSource || typeof binding.eventSource.subscribe !== 'function') continue
          const entry = {
            binding,
            lastFirstSeq: null,
            loading: false,
            loadingSince: 0,
            requestSeq: 0,
            autoPages: 0,
            errorFirstSeq: null,
            errorAttempts: 0,
            retryAt: 0,
            deliverableRevision: null,
            deliverableEndedTurns: new Set(),
            deliverableRefreshPending: false,
            unsubscribe: () => {},
          }
          try {
            observeTargetDeliverables(entry, binding.eventSource.getSnapshot())
          } catch {}
          try {
            entry.unsubscribe = binding.eventSource.subscribe(() => {
              try { observeTargetDeliverables(entry, binding.eventSource.getSnapshot()) } catch {}
              schedule(id)
            })
          } catch {
            continue
          }
          tracked.set(id, entry)
          schedule(id)
        }
      }

      function schedulePoll() {
        if (!disposed && pollTimer === null) pollTimer = setTimeout(() => { void poll() }, 5000)
      }

      async function poll() {
        pollTimer = null
        if (disposed) return
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          // Keep the lightweight timer alive so a missed visibilitychange
          // event cannot strand automatic paging after the window returns.
          schedulePoll()
          return
        }
        if (inFlight) { schedulePoll(); return }
        inFlight = true
        let timeoutId = null
        try {
          const next = await Promise.race([
            api.state({ includeInventory: false }),
            new Promise(resolve => { timeoutId = setTimeout(() => resolve(null), 8000) }),
          ])
          if (timeoutId !== null) { clearTimeout(timeoutId); timeoutId = null }
          if (disposed) return
          const incoming = next && next.sync ? next.sync.incoming : null
          const nextTargets = new Set()
          for (const workspace of (incoming && incoming.workspaces) || []) {
            for (const id of workspace.targetSessionIds || []) {
              if (typeof id === 'string' && id) nextTargets.add(id)
            }
          }
          targets.clear()
          for (const id of nextTargets) targets.add(id)
          syncBindings()
          // A hidden window pauses pagination; on the next visible poll resume
          // every retained target binding, not only newly discovered ones.
          for (const id of tracked.keys()) schedule(id)
        } catch {
          // A disconnected panel or an older peer simply leaves this helper idle.
        } finally {
          if (timeoutId !== null) clearTimeout(timeoutId)
          inFlight = false
        }
        schedulePoll()
      }

      const onVisibility = () => {
        if (disposed || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) return
        if (pollTimer !== null) { clearTimeout(pollTimer); pollTimer = null }
        if (!inFlight) void poll()
      }
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', onVisibility)
      }
      void poll()
      return () => {
        disposed = true
        if (pollTimer !== null) { clearTimeout(pollTimer); pollTimer = null }
        for (const timer of pendingChecks.values()) clearTimeout(timer)
        pendingChecks.clear()
        for (const entry of tracked.values()) {
          try { entry.unsubscribe() } catch {}
        }
        tracked.clear()
        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
          document.removeEventListener('visibilitychange', onVisibility)
        }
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

    function deriveLocalFlow({ data, active, incomingPairings, outgoingPairings, trustedPairings, incomingRequests, outgoingRequests, transfers, sync }) {
      const findTransfer = request => {
        if (!request) return null
        return transfers.find(job => !job.flowDetached && (job.requestId === request.requestId
          || (request.transferId && job.jobId === request.transferId)
          || (request.plan && job.jobId === request.plan.migrationId))) || null
      }
      // Continuous standby, cutover and flipped standby are separate
      // top-level workflows. When one is entered (or a sync proposal exists),
      // the guide and chain switch to that feature instead of showing the
      // one-shot Sender/Receiver chain.
      const syncOut = sync?.outgoing || null
      const syncIn = sync?.incoming || null
      const newestSyncRequest = list => list.slice().sort((a, b) =>
        flowTime(b.updatedAt || b.createdAt || b.receivedAt) - flowTime(a.updatedAt || a.createdAt || a.receivedAt))[0] || null
      const syncSourceRequest = newestSyncRequest(outgoingRequests.filter(request => request.plan?.syncProposal))
      const syncTargetRequest = newestSyncRequest(incomingRequests.filter(request => request.plan?.syncProposal && !request.transferId))
      if (syncOut || syncIn || syncSourceRequest || syncTargetRequest) {
        const liveCutover = new Set(['pending', 'approved', 'draining', 'finalizing', 'committing'])
        const syncGuideSource = ['guide.syncSourceStep1', 'guide.syncSourceStep2', 'guide.syncSourceStep3', 'guide.syncSourceStep4']
        const syncGuideTarget = ['guide.syncTargetStep1', 'guide.syncTargetStep2', 'guide.syncTargetStep3', 'guide.syncTargetStep4']
        const cutoverGuideSource = ['guide.cutoverSourceStep1', 'guide.cutoverSourceStep2', 'guide.cutoverSourceStep3', 'guide.cutoverSourceStep4']
        const cutoverGuideTarget = ['guide.cutoverTargetStep1', 'guide.cutoverTargetStep2', 'guide.cutoverTargetStep3', 'guide.cutoverTargetStep4']
        const reverseGuideSource = ['guide.reverseSourceStep1', 'guide.reverseSourceStep2', 'guide.reverseSourceStep3', 'guide.reverseSourceStep4']
        const reverseGuideTarget = ['guide.reverseTargetStep1', 'guide.reverseTargetStep2', 'guide.reverseTargetStep3', 'guide.reverseTargetStep4']
        const modeHint = {
          'sync-proposal-source': 'sync.hint.proposalSource',
          'sync-proposal-target': 'sync.hint.proposalTarget',
          'sync-source': 'sync.hint.syncSource',
          'sync-target': 'sync.hint.syncTarget',
          'cutover-source': 'sync.hint.cutoverSource',
          'cutover-target': 'sync.hint.cutoverTarget',
          'reverse-source': 'sync.hint.reverseSource',
          'reverse-target': 'sync.hint.reverseTarget',
        }
        const step = (labelKey, state) => ({ labelKey, state })
        const syncFlow = ({ role, roleLabelKey, roleDescKey, peer, request, steps, guideTitleKey, guideKeys, lockNoteKey, error, locked, mode }) => ({
          role,
          locked: locked !== false,
          finished: false,
          roleLabelKey,
          roleDescKey,
          peer: peer || '',
          request: request || null,
          transfer: null,
          steps,
          syncMode: true,
          // A real relationship (outgoing or incoming) is managed through the
          // sync pause/remove controls; the one-shot Stop plan button cannot
          // stop it and the server rejects that action with sync_active.
          hasSyncRelationship: Boolean(syncOut || syncIn),
          mode,
          guideTitleKey,
          guideKeys,
          guideHintKey: modeHint[mode] || 'sync.roleHint',
          lockNoteKey,
          ...(error ? { error } : {}),
        })
        if (syncOut) {
          const peer = syncOut.target?.name || syncOut.targetDevice || ''
          const cut = syncOut.cutover
          const receipt = syncOut.cutoverReceipt
          if (receipt && !cut) {
            const reversed = flowTime(syncOut.lastSuccessAt) > flowTime(receipt.completedAt)
            const reverseState = syncOut.flipPending === true ? 'pending' : (reversed ? 'done' : 'current')
            return syncFlow({
              role: 'sender', roleLabelKey: 'sync.roleSourceAfterFlip', roleDescKey: 'sync.roleSourceAfterFlipDesc',
              peer, steps: [
                step('flow.step.pair', 'done'),
                step('flow.step.establishStandby', 'done'),
                step('flow.step.directionFlipped', 'done'),
                step('flow.step.reverseSync', reverseState),
                step('flow.step.rollbackReady', reverseState === 'done' ? 'current' : 'pending'),
              ],
              guideTitleKey: 'guide.reverseTitle', guideKeys: reverseGuideSource, lockNoteKey: 'sync.lockSource',
              locked: true, mode: 'reverse-source',
            })
          }
          if (cut) {
            let approveState = 'pending'
            let finalState = 'pending'
            if (cut.state === 'pending') approveState = 'current'
            else if (['approved', 'draining', 'finalizing', 'committing'].includes(cut.state)) {
              approveState = 'done'
              finalState = 'current'
            } else if (cut.state === 'rejected') approveState = 'error'
            else if (cut.state === 'failed') {
              approveState = cut.decidedAt || cut.drainStartedAt ? 'done' : 'pending'
              finalState = 'error'
            }
            const error = cut.state === 'rejected'
              ? { key: 'sync.cutover.rejectedSource', params: {} }
              : cut.state === 'failed'
                ? { key: 'sync.cutover.failedSource', params: { message: cut.lastError?.message || '' } }
                : null
            return syncFlow({
              role: 'sender', roleLabelKey: 'sync.roleSource', roleDescKey: 'sync.roleSourceDesc', peer, error,
              steps: [
                step('flow.step.pair', 'done'),
                step('flow.step.continuousStandby', 'done'),
                step('flow.step.requestCutover', 'done'),
                step('flow.step.targetTakeover', approveState),
                step('flow.step.finalSyncFlip', finalState),
              ],
              guideTitleKey: 'guide.cutoverTitle', guideKeys: cutoverGuideSource, lockNoteKey: 'sync.lockSource',
              locked: liveCutover.has(cut.state), mode: 'cutover-source',
            })
          }
          const synced = syncOut.status === 'synced'
          return syncFlow({
            role: 'sender', roleLabelKey: 'sync.roleSource', roleDescKey: 'sync.roleSourceDesc', peer,
            steps: [
              step('flow.step.pair', 'done'),
              step('flow.step.establishStandby', 'done'),
              step('flow.step.continuousStandby', syncOut.lastError ? 'error' : (synced ? 'done' : 'current')),
              step('flow.step.requestCutover', !syncOut.lastError && synced ? 'current' : 'pending'),
              step('flow.step.targetTakeover', 'pending'),
            ],
            guideTitleKey: 'guide.syncTitle', guideKeys: syncGuideSource, lockNoteKey: 'sync.lockSource',
            locked: true, mode: 'sync-source',
          })
        }
        if (syncIn) {
          const peer = typeof syncIn.sourceDevice === 'string' ? syncIn.sourceDevice : (syncIn.sourceDevice?.name || '')
          const cut = syncIn.cutover
          const receipt = syncIn.cutoverReceipt
          if (receipt && !cut) {
            const fenceState = syncIn.fenceActive === true ? 'done' : (syncIn.fenced ? 'current' : 'error')
            return syncFlow({
              role: 'receiver', roleLabelKey: 'sync.roleTargetFenced', roleDescKey: 'sync.roleTargetFencedDesc', peer,
              steps: [
                step('flow.step.pair', 'done'),
                step('flow.step.establishStandby', 'done'),
                step('flow.step.directionFlipped', 'done'),
                step('flow.step.oldSourceFenced', fenceState),
                step('flow.step.reverseStandby', fenceState === 'done' ? 'current' : 'pending'),
              ],
              guideTitleKey: 'guide.reverseTitle', guideKeys: reverseGuideTarget, lockNoteKey: 'sync.lockTarget',
              error: syncIn.fenceError ? { key: 'sync.fencedError', params: { message: syncIn.fenceError } } : null,
              locked: true, mode: 'reverse-target',
            })
          }
          if (cut && ['pending', 'approved', 'rejected'].includes(cut.state)) {
            const approveState = cut.state === 'pending' ? 'current' : (cut.state === 'approved' ? 'done' : 'error')
            const finalState = cut.state === 'approved' ? 'current' : 'pending'
            return syncFlow({
              role: 'receiver', roleLabelKey: 'sync.roleTarget', roleDescKey: 'sync.roleTargetDesc', peer,
              steps: [
                step('flow.step.pair', 'done'),
                step('flow.step.establishStandby', 'done'),
                step('flow.step.receiveCutover', 'done'),
                step('flow.step.approveTakeover', approveState),
                step('flow.step.awaitFinalSync', finalState),
              ],
              guideTitleKey: 'guide.cutoverTitle', guideKeys: cutoverGuideTarget, lockNoteKey: 'sync.lockTarget',
              error: cut.state === 'rejected' ? { key: 'sync.cutover.rejectedTarget', params: {} } : null,
              locked: liveCutover.has(cut.state), mode: 'cutover-target',
            })
          }
          const receiving = syncIn.status === 'receiving'
          return syncFlow({
            role: 'receiver', roleLabelKey: 'sync.roleTarget', roleDescKey: 'sync.roleTargetDesc', peer,
            steps: [
              step('flow.step.pair', 'done'),
              step('flow.step.establishStandby', 'done'),
              step('flow.step.receiveContinuous', receiving ? 'current' : 'done'),
              step('flow.step.keepStandby', receiving ? 'pending' : 'current'),
              step('flow.step.awaitCutover', 'pending'),
            ],
            guideTitleKey: 'guide.syncTitle', guideKeys: syncGuideTarget, lockNoteKey: 'sync.lockTarget',
            locked: true, mode: 'sync-target',
          })
        }
        if (syncSourceRequest) {
          const status = syncSourceRequest.status
          const approvedState = status === 'pending_target' ? 'current'
            : status === 'approved' ? 'done'
              : (status === 'rejected' || status === 'expired') ? 'error' : 'pending'
          const active = status === 'pending_target' || status === 'approved'
          return syncFlow({
            role: 'sender', roleLabelKey: 'sync.roleSource', roleDescKey: 'sync.roleSourceDesc',
            peer: syncSourceRequest.target?.device?.name || '', request: syncSourceRequest,
            steps: [
              step('flow.step.pair', 'done'),
              step('flow.step.sendSyncProposal', 'done'),
              step('flow.step.syncApproved', approvedState),
              step('flow.step.startStandby', status === 'approved' ? 'current' : 'pending'),
              step('flow.step.standbyEstablished', 'pending'),
            ],
            guideTitleKey: 'guide.syncTitle', guideKeys: syncGuideSource, lockNoteKey: 'sync.lockSource',
            locked: active, mode: 'sync-proposal-source',
          })
        }
        const status = syncTargetRequest.status
        const approveState = status === 'awaiting_user' ? 'current'
          : status === 'approved' ? 'done'
            : (status === 'rejected' || status === 'expired') ? 'error' : 'pending'
        return syncFlow({
          role: 'receiver', roleLabelKey: 'sync.roleTarget', roleDescKey: 'sync.roleTargetDesc',
          peer: syncTargetRequest.plan?.senderDevice?.name || '', request: syncTargetRequest,
          steps: [
            step('flow.step.listenPair', 'done'),
            step('flow.step.receiveSyncProposal', 'done'),
            step('flow.step.approveSync', approveState),
            step('flow.step.awaitSyncStart', status === 'approved' ? 'current' : 'pending'),
            step('flow.step.standbyEstablished', 'pending'),
          ],
          guideTitleKey: 'guide.syncTitle', guideKeys: syncGuideTarget, lockNoteKey: 'sync.lockTarget',
          locked: status === 'awaiting_user' || status === 'approved', mode: 'sync-proposal-target',
        })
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
      inject: ['slots', 'connection', 'locale', 'sessions'],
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
        function syncTone(status) {
          if (status === 'synced' || status === 'ready') return 'success'
          if (status === 'blocked' || status === 'offline') return 'error'
          if (status === 'syncing' || status === 'retrying' || status === 'dirty' || status === 'receiving') return 'warn'
          if (status === 'paused' || status === 'waiting') return 'neutral'
          return 'neutral'
        }
        function progressPercent(progress, totals) {
          const bytesTotal = Number(progress?.bytesTotal) > 0 ? Number(progress.bytesTotal) : Number(totals?.bytes) > 0 ? Number(totals.bytes) : 0
          if (bytesTotal > 0) {
            const done = Math.max(0, Math.min(bytesTotal, Number(progress?.bytesDone) || 0))
            return Math.round(done * 100 / bytesTotal)
          }
          const filesTotal = Number(totals?.regularFiles) + Number(totals?.untrackedFiles) + Number(totals?.ignoredFiles) + Number(totals?.gitRepositories) || 0
          if (filesTotal > 0) return Math.min(100, Math.round((Number(progress?.filesDone) || 0) * 100 / filesTotal))
          return 0
        }
        function clampPercent(done, total) {
          if (!(Number(total) > 0)) return null
          return Math.max(0, Math.min(100, Math.round((Number(done) || 0) * 100 / Number(total))))
        }
        function syncProgressView(progress) {
          if (!progress || typeof progress !== 'object') return null
          const phase = String(progress.phase || '')
          const stage = String(progress.stage || '')
          const filesDone = Number(progress.filesDone) || 0
          const filesTotal = Number(progress.filesTotal) || 0
          const sessionsDone = Number(progress.sessionsDone) || 0
          const sessionsTotal = Number(progress.sessionsTotal) || 0
          const attachmentsDone = Number(progress.attachmentsDone) || 0
          const attachmentsTotal = Number(progress.attachmentsTotal) || 0
          const bytesDone = Number(progress.bytesDone) || 0
          const bytesTotal = Number(progress.bytesTotal) || 0
          let titleKey = 'sync.progress.working'
          let detail = null
          let percent = null
          if (phase === 'freezing') {
            titleKey = 'sync.progress.freezing'
            detail = translate('sync.progress.freezingDetail')
          } else if (phase === 'snapshotting' || phase === 'snapshot_ready') {
            titleKey = 'sync.progress.snapshotting'
            detail = translate('sync.progress.snapshotFiles', { done: formatNumber(filesDone) })
          } else if (phase === 'uploading' || phase === 'receiving') {
            titleKey = phase === 'receiving' ? 'sync.progress.receiving' : 'sync.progress.uploading'
            percent = clampPercent(bytesDone, bytesTotal)
            if (bytesTotal > 0) detail = translate('sync.progress.bytesDetail', { done: formatBytes(bytesDone), total: formatBytes(bytesTotal) })
          } else if (phase === 'applying') {
            if (stage === 'files') {
              titleKey = 'sync.progress.files'
              percent = clampPercent(filesDone, filesTotal)
              detail = translate('sync.progress.filesDetail', { done: formatNumber(filesDone), total: formatNumber(filesTotal) })
            } else if (stage === 'sessions') {
              titleKey = 'sync.progress.sessions'
              percent = clampPercent(sessionsDone, sessionsTotal)
              detail = translate('sync.progress.sessionsDetail', { done: formatNumber(sessionsDone), total: formatNumber(sessionsTotal) })
            } else if (stage === 'attachments') {
              titleKey = 'sync.progress.attachments'
              percent = clampPercent(attachmentsDone, attachmentsTotal)
              detail = translate('sync.progress.attachmentsDetail', { done: formatNumber(attachmentsDone), total: formatNumber(attachmentsTotal) })
            } else if (stage === 'verifying') {
              titleKey = 'sync.progress.verifying'
            } else if (stage === 'materializing') {
              titleKey = 'sync.progress.materializing'
            } else if (stage === 'backup') {
              titleKey = 'sync.progress.backup'
            } else if (stage === 'commit') {
              titleKey = 'sync.progress.commit'
            } else if (stage === 'waiting') {
              titleKey = 'sync.progress.applying'
              detail = translate('sync.progress.waiting')
            } else {
              titleKey = 'sync.progress.applying'
            }
          }
          let elapsed = null
          const startedMs = typeof progress.startedAt === 'number'
            ? progress.startedAt
            : Date.parse(typeof progress.startedAt === 'string' ? progress.startedAt : '')
          if (Number.isFinite(startedMs)) {
            const seconds = Math.max(0, Math.floor((Date.now() - startedMs) / 1000))
            elapsed = translate('sync.progress.elapsed', { seconds: formatNumber(seconds) })
          }
          return { title: translate(titleKey), detail, percent, elapsed }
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
        function duplicateWorkspaceTitles(plan) {
          const counts = new Map()
          for (const workspace of plan.workspaces || []) {
            const title = String(workspace.title || '')
            counts.set(title, (counts.get(title) || 0) + 1)
          }
          return [...counts].filter(([, count]) => count > 1).map(([title]) => title)
        }
        function incomingRequestKind(request) {
          if (request && request.plan && request.plan.syncProposal) return 'sync'
          if (request && request.plan && (request.plan.workspaces || []).some(workspace => workspace.returnSync && workspace.returnSync.version === 1)) return 'return'
          return 'migration'
        }
        function defaultSelectionFor(request) {
          const defaults = {}
          const continuous = Boolean(request.plan.syncProposal)
          const firstWorkspaceId = continuous && request.plan.workspaces[0] ? request.plan.workspaces[0].workspaceId : null
          // Never pre-select a continuous-sync source when the proposal has
          // duplicate titles: the default could silently pick the wrong root.
          const ambiguousDefaults = continuous && duplicateWorkspaceTitles(request.plan).length > 0
          for (const workspace of request.plan.workspaces) {
            const optional = (workspace.optionalEntries || []).filter(entry => {
              const directory = workspace.directories[entry.directoryIndex]
              const top = directory && (directory.topLevel || []).find(item => item.relativePath === entry.relativePath)
              return top && top.defaultSelected === true
            }).map(entry => entry.key)
            const selected = !continuous || (!ambiguousDefaults && workspace.workspaceId === firstWorkspaceId)
            defaults[workspace.workspaceId] = { included: selected, optional: selected ? optional : [], sessions: selected && continuous }
          }
          return defaults
        }
        function selectionSummaryFor(plan, selection) {
          let workspaces = 0
          let bytes = 0
          let files = 0
          let sessions = 0
          let workspacesWithSessions = 0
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
              if (workspace.history.rootSessionIds.length > 0) workspacesWithSessions += 1
            }
          }
          return { workspaces, bytes, files, sessions, workspacesWithSessions, missingSessions: workspaces - workspacesWithSessions }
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
          const { workspace, interactive, selected, targetChecks, disabled, showTargetPath, targetPath, lockSessions, sourceDeviceName, localDeviceName, duplicateTitle } = props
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
                  duplicateTitle ? h(Badge, { tone: 'warn' }, t('incoming.duplicateTitleBadge')) : null,
                  workspace.gitRepository ? h(Badge, { tone: 'neutral' }, t('inventory.git')) : null,
                  !included ? h(Badge, { tone: 'neutral' }, t('incoming.willBeExcluded')) : null),
                h('div', { className: 'dsh-lanm-dir-row' },
                  h('span', { className: 'dsh-lanm-dir-label' }, t('dirs.snapshotSource')),
                  h('span', { className: 'dsh-lanm-dir-note' }, t('dirs.senderSide')),
                  h('span', { className: 'dsh-lanm-choice-path dsh-lanm-dir-value dsh-lanm-mono' },
                    `${sourceDeviceName ? `${sourceDeviceName} · ` : ''}${workspace.directories.map(directory => directory.path).join(' · ') || (primary ? primary.path : '')}`)),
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
                  h('span', { className: 'dsh-lanm-field-label dsh-lanm-dir-label' }, `${localDeviceName ? `${localDeviceName} · ` : ''}${t('dirs.snapshotReceive')} · ${t('incoming.targetPath')}`),
                  h('input', {
                    className: 'dsh-lanm-input dsh-lanm-mono dsh-lanm-input-highlight', type: 'text', value: targetPath || '',
                    placeholder: t('incoming.targetPathPlaceholder'), disabled: disabled || !!(workspace.returnSync && workspace.returnSync.version === 1), autoComplete: 'off', spellCheck: false,
                    'aria-label': `${t('incoming.targetPath')} ${workspace.title}`,
                    onChange: event => props.onChangeTargetPath(event.target.value),
                  })) : null,
                interactive && showTargetPath && included && historyRootCount > 0 ? h('label', { className: 'dsh-lanm-optional-row', style: { padding: '9px 0 0 0', alignItems: 'flex-start' } },
                  h('input', {
                    type: 'checkbox', className: 'dsh-lanm-checkbox', checked: sessions, disabled: disabled || !included || lockSessions === true,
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
  const [syncBackupRetentionDraft, setSyncBackupRetentionDraft] = useState('')
  const [localeTick, setLocaleTick] = useState(0)
  const [removeConfirmSyncId, setRemoveConfirmSyncId] = useState('')
          const alive = useRef(true)
          const rootRef = useRef(null)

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
            let visible = true
            let observer = null
            async function poll() {
              if (cancelled || inFlight) return
              if (!visible) return
              inFlight = true
              let timeoutId = null
              try {
                // A long target-side session apply can block DSH's event loop
                // for a while. Never let one unanswered state poll wedge the
                // loop forever; retry so the panel catches up automatically.
                const next = await Promise.race([
                  api.state({
                    includeInventory: false,
                    inventoryFinishedAt: cachedInventory?.finishedAt ?? null,
                  }),
                  new Promise(resolve => {
                    timeoutId = setTimeout(() => resolve(null), 8000)
                  }),
                ])
                if (timeoutId !== null) { clearTimeout(timeoutId); timeoutId = null }
                if (cancelled) return
                if (next === null) return
                if (next.inventory === undefined) next.inventory = cachedInventory
                else cachedInventory = next.inventory ?? null
                setData(next)
                setLoadError(previous => previous === null ? previous : null)
              } catch (caught) {
                if (cancelled) return
                const nextError = errorFrom(caught)
                setLoadError(previous =>
                  previous && previous.code === nextError.code && previous.message === nextError.message ? previous : nextError)
              } finally {
                if (timeoutId !== null) { clearTimeout(timeoutId); timeoutId = null }
                inFlight = false
                if (!cancelled && visible) timer = setTimeout(poll, 1000)
                else timer = null
              }
            }
            poll()
            const node = rootRef.current
            if (node && typeof IntersectionObserver === 'function') {
              observer = new IntersectionObserver(entries => {
                const nextVisible = entries.some(entry => entry.isIntersecting)
                if (nextVisible === visible) return
                visible = nextVisible
                if (visible && !cancelled) {
                  if (timer !== null) { clearTimeout(timer); timer = null }
                  if (!inFlight) poll()
                } else if (timer !== null) {
                  clearTimeout(timer)
                  timer = null
                }
              }, { threshold: 0.01 })
              observer.observe(node)
            }
            return () => {
              cancelled = true
              if (timer !== null) clearTimeout(timer)
              if (observer) observer.disconnect()
            }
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
            setSyncBackupRetentionDraft(previous => previous || String(data.paths.syncBackupRetention ?? data.paths.defaultSyncBackupRetention ?? 10))
          }, [data && data.paths
            ? `${data.paths.snapshotsDir}|${data.paths.transfersDir}|${data.paths.syncBackupRetention}`
            : ''])

          async function runAction(id, operation, successNotice, onSuccess) {
            if (busy) return
            setBusy(id)
            setActionError(null)
            setNotice('')
            try {
              const next = await operation()
              if (!alive.current) return
              if (next) {
                if (next.inventory === undefined) next.inventory = cachedInventory
                else cachedInventory = next.inventory ?? null
                setData(next)
              }
              if (successNotice) setNotice(successNotice)
              if (onSuccess) onSuccess(next)
            } catch (caught) {
              if (alive.current) setActionError({ ...errorFrom(caught), action: id })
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
              syncBackupRetention: Number(syncBackupRetentionDraft),
            }), 'notice.storageRootsSaved', next => {
              if (next && next.paths) {
                setSnapshotsRootDraft(next.paths.snapshotsDir || '')
                setTransfersRootDraft(next.paths.transfersDir || '')
                setSyncBackupRetentionDraft(String(next.paths.syncBackupRetention ?? 10))
              }
            })
          }

          function openDirectoryEntry(kind) {
            runAction(`directory:${kind}`, () => api.openDirectory(kind), 'notice.directoryOpened')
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
              const request = (data && data.incomingRequests ? data.incomingRequests : []).find(item => item.requestId === requestId)
              if (request && request.plan && request.plan.syncProposal) {
                const clicked = request.plan.workspaces.find(candidate => candidate.workspaceId === workspaceId)
                const clickedTitle = String(clicked?.title || '')
                const next = { ...current }
                for (const candidate of request.plan.workspaces) {
                  const id = candidate.workspaceId
                  const existing = next[id] || { included: false, optional: [], sessions: false }
                  const sameTitle = String(candidate.title || '') === clickedTitle
                  const selected = id === workspaceId
                    ? checked === true
                    : (checked === true && sameTitle ? false : existing.included === true)
                  next[id] = {
                    included: selected,
                    optional: selected ? (existing.optional || []) : [],
                    sessions: selected,
                  }
                }
                return { ...previous, [requestId]: next }
              }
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
              const request = (data && data.incomingRequests ? data.incomingRequests : []).find(item => item.requestId === requestId)
              if (request && request.plan && request.plan.syncProposal) return previous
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
            return h('div', { className: 'dsh-lanm-root', ref: rootRef }, style,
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
          const syncState = data.sync || {}
          const syncOutgoing = syncState.outgoing || null
          const syncIncoming = syncState.incoming || null
          const syncActive = Boolean(syncOutgoing || syncIncoming)
          const transfers = [...(data.transfers || [])]
            .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
          const quiesce = data.quiesce || null
          const inventory = data.inventory
          const localFlow = deriveLocalFlow({
            data, active, incomingPairings, outgoingPairings, trustedPairings,
            incomingRequests, outgoingRequests, transfers, sync: syncState,
          })
          const localFlowRoleLabel = t(localFlow.roleLabelKey)
          const localFlowRoleDesc = t(localFlow.roleDescKey)
          const senderLocked = localFlow.locked && localFlow.role === 'sender'
          const receiverLocked = localFlow.locked && localFlow.role === 'receiver'
          const roleLockNote = localFlow.lockNoteKey
            ? t(localFlow.lockNoteKey)
            : (senderLocked ? t('flow.lockSender') : receiverLocked ? t('flow.lockReceiver') : '')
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
          if (localFlow.error) flowError = t(localFlow.error.key, localFlow.error.params || {})
          const guideTitleKey = localFlow.guideTitleKey || 'guide.title'
          const guideKeys = localFlow.guideKeys || [1, 2, 3, 4].map(index => `guide.step${index}`)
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
              h('h2', { className: 'dsh-lanm-card-title' }, t(guideTitleKey)),
              h('span', { className: 'dsh-lanm-hint dsh-lanm-guide-hint' }, t(localFlow.guideHintKey || 'flow.roleHint'))),
            h('ol', { className: 'dsh-lanm-guide-list' },
              guideKeys.map((key, index) => h('li', { key: `guide-${index}` }, t(key)))),
            localFlow.syncMode
              ? h('div', { className: 'dsh-lanm-flow-direction', role: 'note' },
                  h(Icon, { name: 'refresh', size: 14 }),
                  h('span', null, t('sync.flowDirection')),
                  h('strong', null, t(localFlow.role === 'sender' ? 'sync.direction.localToPeer' : 'sync.direction.peerToLocal')))
              : null,
            h('div', { className: 'dsh-lanm-divider' }),
            h('div', { className: 'dsh-lanm-flow-head' },
              h('h2', { className: 'dsh-lanm-card-title' }, t('flow.current')),
              h('div', { className: 'dsh-lanm-flow-head-right' },
                h('span', { className: 'dsh-lanm-hint dsh-lanm-flow-role-note' }, `${t('flow.roleLabel')}: ${localFlowRoleLabel}`),
                hasPanelState && !localFlow.hasSyncRelationship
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

          const directoryRows = data && data.paths ? [
            { kind: 'data', labelKey: 'local.dataDirLabel', directory: data.paths.dataDir },
            { kind: 'backups', labelKey: 'local.backupsDirLabel', directory: data.paths.backupsDir },
            { kind: 'snapshots', labelKey: 'local.snapshotsDirLabel', directory: data.paths.snapshotsDir },
            { kind: 'transfers', labelKey: 'local.transfersDirLabel', directory: data.paths.transfersDir },
          ].filter(item => typeof item.directory === 'string' && item.directory).map(item =>
            h('div', { className: 'dsh-lanm-open-dir-row', key: item.kind },
              h('span', { className: 'dsh-lanm-dir-label' }, t(item.labelKey)),
              h('span', { className: 'dsh-lanm-dir-value dsh-lanm-mono dsh-lanm-open-dir-path', title: item.directory }, item.directory),
              h('button', {
                type: 'button', className: 'dsh-lanm-btn', disabled: !!busy,
                'aria-label': `${t('actions.openDir')} ${t(item.labelKey)}`,
                onClick: () => openDirectoryEntry(item.kind),
              }, busy === `directory:${item.kind}` ? t('actions.working') : t('actions.openDir')))) : []

          // Keep the idle layout unchanged. Once a receiving/pairing flow is
          // active, both pairing directions are presented next to each other.
          const pairLayoutIntegrated = active || localFlow.locked || pendingPairings.length > 0
          const listenActionButton = active
            ? h('button', {
                type: 'button', className: 'dsh-lanm-btn',
                onClick: () => runAction('stop', () => api.stopListening(), 'notice.stopped'),
                disabled: !!busy || receiverLocked,
                title: receiverLocked ? t('flow.lockReceiver') : undefined,
              }, busy === 'stop' ? t('actions.working') : t('actions.stopListening'))
            : h('button', {
                type: 'button', className: 'dsh-lanm-btn dsh-lanm-btn-primary dsh-lanm-btn-highlight',
                disabled: !!busy || interfaces.length === 0 || senderLocked,
                title: senderLocked ? t('flow.lockSender') : undefined,
                onClick: () => runAction('listen', () => api.startListening({ host: selectedInterface, port: Number(listenPort) }), 'notice.listening'),
              }, busy === 'listen' ? t('actions.working') : t('actions.startListening'))

          const localListening = active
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
                  pairLayoutIntegrated ? null : h('div', { className: 'dsh-lanm-btn-row' }, listenActionButton))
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
                    pairLayoutIntegrated ? null : listenActionButton))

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
                h('span', { className: 'dsh-lanm-kv-value' }, platformLabel(data.device.platform))),
              h('div', { className: 'dsh-lanm-kv-row' },
                h('span', { className: 'dsh-lanm-kv-label' }, t('local.hardware')),
                h('span', { className: 'dsh-lanm-kv-value dsh-lanm-mono', title: data.device.hardwareId || '' },
                  data.device.hardwareId ? `${String(data.device.hardwareId).slice(0, 16)}…` : t('local.hardwareNone')))),
            data.device.hardwareChanged ? h('p', { className: 'dsh-lanm-hardware-warn' }, t('local.hardwareChanged')) : null,
            localListening,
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
              h('div', { className: 'dsh-lanm-dir-row' },
                h('span', { className: 'dsh-lanm-dir-label' }, t('local.syncBackupRetention')),
                h('span', { className: 'dsh-lanm-dir-note' }, t('local.syncBackupRetentionNote'))),
              h('input', {
                className: 'dsh-lanm-input dsh-lanm-input-highlight dsh-lanm-retention-input', type: 'number',
                min: 1, max: 100, step: 1, value: syncBackupRetentionDraft, placeholder: '10',
                disabled: !!busy, 'aria-label': t('local.syncBackupRetention'),
                onChange: event => setSyncBackupRetentionDraft(event.target.value),
              }),
              h('div', { className: 'dsh-lanm-hint' }, t('local.syncBackupRetentionHint')),
              h('div', { className: 'dsh-lanm-btn-row' },
                h('button', {
                  type: 'button', className: 'dsh-lanm-btn dsh-lanm-btn-primary', disabled: !!busy,
                  onClick: saveStorageRoots,
                }, busy === 'storageRoots' ? t('actions.working') : t('actions.saveStorageRoots'))),
              h('div', { className: 'dsh-lanm-hint' }, t('local.storageRootsHint')),
              h('div', { className: 'dsh-lanm-subhead' }, t('local.browseDirsTitle')),
              h('div', { className: 'dsh-lanm-hint' }, t('local.browseDirsHint')),
              directoryRows.length > 0 ? h('div', { className: 'dsh-lanm-open-dir-list' }, directoryRows) : null) : null)

          const pendingPairActionButtons = pairLayoutIntegrated
            ? pendingPairings.flatMap(pair => [
                h('button', {
                  key: `approvePairInline:${pair.pairingId}`,
                  type: 'button', className: 'dsh-lanm-btn dsh-lanm-btn-primary', disabled: !!busy,
                  title: pair.peer.device.name,
                  'aria-label': `${t('actions.approvePair')} ${pair.peer.device.name}`,
                  onClick: () => runAction(`approvePair:${pair.pairingId}`, () => api.approvePairing(pair.pairingId), 'notice.pairingApproved'),
                }, busy === `approvePair:${pair.pairingId}` ? t('actions.working') : t('actions.approvePair')),
                h('button', {
                  key: `rejectPairInline:${pair.pairingId}`,
                  type: 'button', className: 'dsh-lanm-btn dsh-lanm-btn-danger', disabled: !!busy,
                  title: pair.peer.device.name,
                  'aria-label': `${t('actions.rejectPair')} ${pair.peer.device.name}`,
                  onClick: () => runAction(`rejectPair:${pair.pairingId}`, () => api.rejectPairing(pair.pairingId), 'notice.pairingRejected'),
                }, busy === `rejectPair:${pair.pairingId}` ? t('actions.working') : t('actions.rejectPair')),
              ])
            : []

          const integratedPairInfo = pairLayoutIntegrated && (pendingPairings.length > 0 || trustedPairings.length > 0)
            ? h('div', { className: 'dsh-lanm-card', style: { marginTop: 10 } },
                pendingPairings.length > 0
                  ? [
                      h('div', { key: 'pending-inline-title', className: 'dsh-lanm-subhead' }, t('pendingPairs.title')),
                      ...pendingPairings.map(pair => h('div', { key: pair.pairingId, className: 'dsh-lanm-pair-item' },
                        h('div', { className: 'dsh-lanm-pair-head' },
                          h('span', { className: 'dsh-lanm-pair-name' }, pair.peer.device.name),
                          h(Badge, { tone: 'warn' }, t('pairStatus.awaiting_target_approval'))),
                        h('div', { className: 'dsh-lanm-request-meta' },
                          h('span', null, `${t('pendingPairs.address')}: ${pair.peer.address}`),
                          h('span', { className: 'dsh-lanm-mono' }, pair.peer.device.fingerprint || ''),
                          pair.expiresAt ? h('span', null, t('incoming.expiresAt', { time: formatDateTime(pair.expiresAt) })) : null))),
                    ]
                  : null,
                trustedPairings.length > 0
                  ? [
                      h('div', { key: 'trusted-inline-title', className: 'dsh-lanm-subhead' }, t('pendingPairs.trustedTitle')),
                      ...trustedPairings.map(pair => h('div', { key: pair.pairingId, className: 'dsh-lanm-pair-item' },
                        h('div', { className: 'dsh-lanm-pair-head' },
                          h('span', { className: 'dsh-lanm-pair-name' }, pair.peer.device.name),
                          h(Badge, { tone: activeTrustedIds.has(pair.pairingId) ? 'success' : 'neutral' },
                            activeTrustedIds.has(pair.pairingId)
                              ? `${t('pairs.current')} · ${t(`pairStatus.${pair.status}`)}`
                              : t(`pairStatus.${pair.status}`))),
                        h('div', { className: 'dsh-lanm-request-meta' },
                          h('span', null, pair.peer.address || ''),
                          pair.approvedAt ? h('span', null, formatDateTime(pair.approvedAt)) : null))),
                    ]
                  : null)
            : null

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
              pairLayoutIntegrated ? listenActionButton : null,
              h('button', {
                type: 'button', className: 'dsh-lanm-btn dsh-lanm-btn-primary', disabled: !!busy || receiverLocked,
                title: receiverLocked ? t('flow.lockReceiver') : undefined,
                onClick: () => runAction('pair', () => api.pairWithTarget({ address: address.trim(), port: Number(port), code: code.trim() }), 'notice.pairSent', () => setCode('')),
              }, busy === 'pair' ? t('actions.working') : t('actions.pair')),
              pairLayoutIntegrated ? pendingPairActionButtons : null),
            integratedPairInfo,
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
                      h('span', { className: 'dsh-lanm-kv-label' }, t('pendingPairs.hardware')),
                      h('span', { className: 'dsh-lanm-kv-value dsh-lanm-mono', title: pair.peer.device.hardwareId || '' },
                        pair.peer.device.hardwareId ? `${String(pair.peer.device.hardwareId).slice(0, 16)}…` : '—')),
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
                    }, busy === `send:${pair.pairingId}` ? t('pairs.sendPending') : t('actions.sendPlan')),
                    h('button', {
                      type: 'button', className: 'dsh-lanm-btn dsh-lanm-btn-highlight', disabled: !!busy || receiverLocked || syncActive,
                      title: syncActive ? t('sync.lockActive') : (receiverLocked ? t('flow.lockReceiver') : undefined),
                      onClick: () => runAction(`sendSync:${pair.pairingId}`, () => api.sendRequest(pair.pairingId, { continuous: true }), 'notice.syncPlanSent'),
                    }, busy === `sendSync:${pair.pairingId}` ? t('pairs.sendPending') : t('sync.proposeButton'))) : null)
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
                  h('span', { className: 'dsh-lanm-kv-value dsh-lanm-mono' }, pair.peer.device.fingerprint || '—')),
                h('div', { className: 'dsh-lanm-kv-row' },
                  h('span', { className: 'dsh-lanm-kv-label' }, t('pendingPairs.hardware')),
                  h('span', { className: 'dsh-lanm-kv-value dsh-lanm-mono', title: pair.peer.device.hardwareId || '' },
                    pair.peer.device.hardwareId ? `${String(pair.peer.device.hardwareId).slice(0, 16)}…` : '—'))),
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
          const pairRequestsSection = !pairLayoutIntegrated && (pendingPairings.length > 0 || trustedPairings.length > 0)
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

          const focusedIncoming = incomingRequests.find(request => request.status === 'awaiting_user') || incomingRequests[0] || null
          const incomingKind = focusedIncoming ? incomingRequestKind(focusedIncoming) : 'migration'
          const incomingHeading = incomingKind === 'sync'
            ? t('incoming.syncTitle')
            : incomingKind === 'return' ? t('incoming.returnTitle') : t('incoming.title')
          const incomingDescription = incomingKind === 'sync'
            ? t('incoming.syncSubtitle')
            : incomingKind === 'return' ? t('incoming.returnSubtitle') : t('incoming.subtitle')

          const incomingSection = h('section', { className: 'dsh-lanm-section' },
            h('div', { className: 'dsh-lanm-section-head' },
              h('div', null,
                h('div', { className: 'dsh-lanm-section-title-row' },
                  h('h2', null, incomingHeading),
                  incomingRequests.filter(request => request.status === 'awaiting_user').length > 0
                    ? h(Badge, { tone: 'warn' }, String(incomingRequests.filter(request => request.status === 'awaiting_user').length))
                    : null),
                h('p', { className: 'dsh-lanm-section-desc' }, incomingDescription))),
            incomingRequests.length === 0
              ? h('div', { className: 'dsh-lanm-empty' }, t('incoming.empty'))
              : incomingRequests.map(request => {
                  const plan = request.plan
                  const awaiting = request.status === 'awaiting_user'
                  const duplicateTitles = duplicateWorkspaceTitles(plan)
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
                    awaiting && !plan.syncProposal ? h('div', { className: 'dsh-lanm-hint' }, t('incoming.phase1Note')) : null,
                    awaiting && plan.syncProposal
                      ? h('div', { className: 'dsh-lanm-alert dsh-lanm-alert-info', role: 'note' },
                          h('div', { className: 'dsh-lanm-alert-body' }, t('sync.proposalHint')))
                      : null,
                    awaiting && duplicateTitles.length > 0
                      ? h('div', { className: 'dsh-lanm-alert dsh-lanm-alert-warn', role: 'status' },
                          h('div', null, t('incoming.duplicateTitles', { titles: duplicateTitles.join(', ') })))
                      : null,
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
                    awaiting && plan.syncProposal && selectionSummary.workspaces > 0 && selectionSummary.missingSessions > 0
                      ? h('div', { className: 'dsh-lanm-alert dsh-lanm-alert-warn', role: 'status' }, h('div', null, t('sync.missingSessions')))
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
                      lockSessions: Boolean(plan.syncProposal),
                      sourceDeviceName: plan.senderDevice?.name || '',
                      localDeviceName: data.device.name || '',
                      duplicateTitle: duplicateTitles.includes(workspace.title),
                      targetPath: awaiting ? (targetPaths[request.requestId]?.[workspace.workspaceId] ?? (workspace.directories[0] ? workspace.directories[0].path : '')) : '',
                      onChangeTargetPath: value => updateTargetPath(request.requestId, workspace.workspaceId, value),
                      onToggleWorkspace: checked => toggleWorkspace(request.requestId, workspace.workspaceId, checked),
                      onToggleSessions: checked => toggleSessions(request.requestId, workspace.workspaceId, checked),
                      onToggleOptional: (key, checked) => toggleOptional(request.requestId, workspace.workspaceId, key, checked),
                    })),
                    awaiting ? h('div', { className: 'dsh-lanm-hint' }, t('incoming.targetPathHint')) : null,
                    awaiting ? h('div', { className: 'dsh-lanm-btn-row' },
                      h('button', {
                        type: 'button', className: 'dsh-lanm-btn dsh-lanm-btn-primary', disabled: !!busy || !active || selectionSummary.workspaces === 0 || !pathsReady || (Boolean(plan.syncProposal) && selectionSummary.missingSessions > 0),
                        onClick: () => runAction(`approveRequest:${request.requestId}`, () => api.approveRequest(request.requestId, requestSelection, pathMappings), 'notice.requestApproved'),
                      }, busy === `approveRequest:${request.requestId}` ? t('actions.working') : (plan.syncProposal ? t('sync.approveButton') : t('actions.approvePlan'))),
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
                            const sourceDirs = `${data.device.name || ''}${data.device.name ? ' · ' : ''}${workspace.directories.map(directory => directory.path).join(' · ')}`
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
                                  ? h('span', { className: 'dsh-lanm-dir-value dsh-lanm-mono' }, `${request.target?.device?.name ? `${request.target.device.name} · ` : ''}${targetPath}`)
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
                          request.plan.syncProposal
                            ? null
                            : h('p', { className: 'dsh-lanm-small dsh-lanm-muted' }, request.transferId ? t('outgoing.startedNote') : t('outgoing.awaitingStart')),
                          request.plan.syncProposal
                            ? null
                            : h('p', { className: 'dsh-lanm-small dsh-lanm-muted' }, t('outgoing.noTransfer')),
                          request.plan.syncProposal
                            ? h('div', { className: 'dsh-lanm-btn-row' },
                                h('button', {
                                  type: 'button', className: 'dsh-lanm-btn dsh-lanm-btn-primary', disabled: !!busy || !(request.decision?.pathMappings) || receiverLocked || syncActive,
                                  title: syncActive ? t('sync.lockActive') : (receiverLocked ? t('flow.lockReceiver') : undefined),
                                  onClick: () => runAction(`startSync:${request.requestId}`, () => api.startContinuousSync(request.requestId), 'notice.syncStarted'),
                                }, busy === `startSync:${request.requestId}` ? t('outgoing.startingSync') : t('outgoing.startContinuousSync')),
                                h('p', { className: 'dsh-lanm-small dsh-lanm-muted' }, t('outgoing.syncNote')))
                            : (!request.transferId ? h('div', { className: 'dsh-lanm-btn-row' },
                                h('button', {
                                  type: 'button', className: 'dsh-lanm-btn dsh-lanm-btn-primary', disabled: !!busy || !(request.decision?.pathMappings) || receiverLocked,
                                  title: receiverLocked ? t('flow.lockReceiver') : undefined,
                                  onClick: () => runAction(`start:${request.requestId}`, () => api.startMigration(request.requestId), 'notice.migrationStarted'),
                                }, busy === `start:${request.requestId}` ? t('outgoing.starting') : t('outgoing.startMigration'))) : null))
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
                            h('span', { className: 'dsh-lanm-dir-value dsh-lanm-mono' }, `${data.device.name || ''}${data.device.name ? ' · ' : ''}${workspace.directories.map(directory => directory.path).join(' · ')}`),
                            h('span', null, formatBytes(workspace.totalBytes)),
                            h('span', null, t('inventory.files', { count: formatNumber(workspace.totalFiles) })),
                            reviewed && decision.pathMappings?.[workspace.workspaceId]
                              ? h('span', null, `${t('incoming.targetPath')}: `, h('span', { className: 'dsh-lanm-dir-value dsh-lanm-mono' }, `${request.target?.device?.name ? `${request.target.device.name} · ` : ''}${decision.pathMappings[workspace.workspaceId]}`))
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

          const syncSection = !syncActive ? null : (() => {
            const rel = syncOutgoing || syncIncoming
            const isSource = Boolean(syncOutgoing)
            const cut = rel.cutover || null
            const receipt = rel.cutoverReceipt || null
            const cutoverActionError = actionError && String(actionError.action || '').startsWith('cutover')
              ? actionError
              : null
            const syncWorkspaces = Array.isArray(rel.workspaces) && rel.workspaces.length > 0
              ? rel.workspaces
              : [{
                  workspaceId: rel.sourceWorkspaceId || 'workspace',
                  sourceTitle: rel.sourceTitle || '',
                  sourceRoot: rel.sourceRoot || '',
                  targetTitle: rel.targetTitle || '',
                  targetRoot: rel.targetRoot || '',
                }]
            const multiWorkspace = syncWorkspaces.length > 1
            const cutoverSupported = rel.cutoverSupported !== false
            const cutLive = ['pending', 'approved', 'draining', 'finalizing', 'committing']
            const cutActive = Boolean(cut && cutLive.includes(cut.state))
            const flipPending = rel.flipPending === true || rel.flipFinalizePending === true
            const isFencedTarget = !isSource && rel.fenced === true
            const statusLabel = flipPending ? t('sync.status.flipping') : t(`sync.status.${rel.status}`)
            const progress = rel.progress
            const progressView = syncProgressView(progress)
            const progressText = progressView ? progressView.title : null
            const sourceDeviceName = isSource
              ? (data.device.name || '')
              : (typeof rel.sourceDevice === 'string' && rel.sourceDevice ? rel.sourceDevice : (rel.sourceDevice?.name || ''))
            const targetDeviceName = isSource ? (rel.target?.name || rel.targetDevice || '') : (data.device.name || '')
            const peerDeviceName = isSource ? (rel.target?.name || rel.targetDevice || '') : sourceDeviceName
            const peerOnline = rel.peerOnline === true
            const peerOffline = rel.peerOnline === false
            const peerUnknown = rel.peerOnline === null || rel.peerOnline === undefined
            const peerStatusKey = peerOffline ? 'sync.peerOffline' : (peerOnline ? 'sync.peerOnline' : 'sync.peerUnknown')
            const peerTone = peerOffline ? 'error' : (peerOnline ? 'success' : 'neutral')
            const peerLastSeen = rel.peerLastContactAt
              ? t('sync.peerLastSeen', { time: formatDateTime(rel.peerLastContactAt) })
              : t('sync.peerNeverSeen')
            const peerPaused = isSource ? rel.peerPaused === true : rel.sourcePaused === true
            const generation = Number(rel.ownershipGeneration) || 1
            const directionLabel = t(`sync.direction.${rel.keyDirection === 'reverse' ? 'reverse' : 'forward'}`)
            const roleLabel = isSource
              ? (receipt ? t('sync.roleSourceAfterFlip') : t('sync.roleSource'))
              : (receipt ? t('sync.roleTargetFenced') : t('sync.roleTarget'))
            const warningTitle = isFencedTarget
              ? t('sync.fencedTitle')
              : isSource ? t('sync.sourceKeepTargetTitle') : t('sync.targetKeepStandbyTitle')
            const warningBody = isFencedTarget
              ? t('sync.fencedBody')
              : isSource ? t('sync.sourceKeepTargetBody') : t('sync.targetKeepStandbyBody')
            const syncQuiesceNotice = quiesce && quiesce.active
              ? h('div', { className: 'dsh-lanm-alert dsh-lanm-alert-warn dsh-lanm-quiesce-notice', role: 'status' },
                  h('span', { className: 'dsh-lanm-alert-icon' }, h(Icon, { name: 'lock', size: 17 })),
                  h('div', { className: 'dsh-lanm-alert-body' },
                    h('strong', null, t('jobs.quiesceTitle')),
                    h('span', null, t('jobs.quiesceNote'))))
              : null
            let cutoverText = null
            if (cut) {
              if (isSource) {
                if (cut.state === 'pending') cutoverText = t('sync.cutover.pendingSource')
                else if (cut.state === 'approved') cutoverText = t('sync.cutover.approvedSource')
                else if (cut.state === 'draining') cutoverText = t('sync.cutover.drainingSource')
                else if (cut.state === 'finalizing') cutoverText = t('sync.cutover.finalizingSource')
                else if (cut.state === 'committing') cutoverText = t('sync.cutover.committingSource')
                else if (cut.state === 'rejected') cutoverText = t('sync.cutover.rejectedSource')
                else if (cut.state === 'failed') cutoverText = t('sync.cutover.failedSource', { message: cut.lastError ? errorText(cut.lastError) : '' })
              } else {
                if (cut.state === 'pending') cutoverText = t('sync.cutover.pendingTarget')
                else if (cut.state === 'approved') cutoverText = t('sync.cutover.approvedTarget')
                else if (cut.state === 'rejected') cutoverText = t('sync.cutover.rejectedTarget')
              }
            }
            const receiptText = !cut && receipt
              ? t(isSource ? 'sync.cutover.receiptSource' : 'sync.cutover.receiptTarget')
              : null
            if (!cutoverSupported) cutoverText = t('sync.cutover.multiUnsupported')
            else if (!cut && multiWorkspace) cutoverText = t('sync.cutover.multiTogether')
            const cutoverButtons = []
            if (!cutoverSupported) {
              // Multiple workspaces are not yet supported by the ownership
              // flip protocol; keep the section explanatory and read-only.
            } else if (isSource) {
              if (cut && ['pending', 'approved'].includes(cut.state)) {
                cutoverButtons.push(h('button', {
                  type: 'button', className: 'dsh-lanm-btn dsh-lanm-btn-highlight', disabled: !!busy || flipPending,
                  onClick: () => runAction(`cutoverCancel:${rel.syncId}`, () => api.cancelCutover(rel.syncId), 'notice.cutoverCancelled'),
                }, busy === `cutoverCancel:${rel.syncId}` ? t('actions.working') : t('sync.cutover.cancel')))
              } else if (cut && ['failed', 'rejected'].includes(cut.state)) {
                cutoverButtons.push(h('button', {
                  type: 'button', className: 'dsh-lanm-btn dsh-lanm-btn-highlight', disabled: !!busy || flipPending,
                  onClick: () => runAction(`cutoverClear:${rel.syncId}`, () => api.cancelCutover(rel.syncId), 'notice.cutoverCancelled'),
                }, busy === `cutoverClear:${rel.syncId}` ? t('actions.working') : t('sync.cutover.clear')))
              } else if (!cut) {
                cutoverButtons.push(h('button', {
                  type: 'button', className: 'dsh-lanm-btn dsh-lanm-btn-primary dsh-lanm-btn-highlight',
                  disabled: !!busy || rel.paused === true || !!rel.lastError || flipPending || !!rel.pendingBatch || (Number(rel.batchSeq) || 0) < 1,
                  title: rel.pendingBatch ? t('sync.cutover.pendingBatchHint') : undefined,
                  onClick: () => runAction(`cutoverRequest:${rel.syncId}`, () => api.requestCutover(rel.syncId), 'notice.cutoverRequested'),
                }, busy === `cutoverRequest:${rel.syncId}` ? t('sync.cutover.requesting') : t(receipt ? 'sync.cutover.requestRollback' : 'sync.cutover.request')))
              }
            } else if (cut && cut.state === 'pending') {
              cutoverButtons.push(h('button', {
                type: 'button', className: 'dsh-lanm-btn dsh-lanm-btn-primary dsh-lanm-btn-highlight', disabled: !!busy,
                onClick: () => runAction(`cutoverApprove:${rel.syncId}`, () => api.setCutoverDecision(rel.syncId, true), 'notice.cutoverApproved'),
              }, busy === `cutoverApprove:${rel.syncId}` ? t('actions.working') : t('sync.cutover.approve')))
              cutoverButtons.push(h('button', {
                type: 'button', className: 'dsh-lanm-btn dsh-lanm-btn-danger', disabled: !!busy,
                onClick: () => runAction(`cutoverReject:${rel.syncId}`, () => api.setCutoverDecision(rel.syncId, false), 'notice.cutoverRejected'),
              }, busy === `cutoverReject:${rel.syncId}` ? t('actions.working') : t('sync.cutover.reject')))
            } else if (cut && cut.state === 'approved') {
              cutoverButtons.push(h('button', {
                type: 'button', className: 'dsh-lanm-btn dsh-lanm-btn-danger', disabled: !!busy,
                onClick: () => runAction(`cutoverWithdraw:${rel.syncId}`, () => api.setCutoverDecision(rel.syncId, false), 'notice.cutoverWithdrawn'),
              }, busy === `cutoverWithdraw:${rel.syncId}` ? t('actions.working') : t('sync.cutover.withdraw')))
            }
            const pauseDisabled = !!busy || cutActive || flipPending
            const removeDisabled = !!busy || cutActive || flipPending
            return h('section', { className: 'dsh-lanm-section' },
              h('div', { className: 'dsh-lanm-section-head' },
                h('div', null,
                  h('div', { className: 'dsh-lanm-section-title-row' },
                    h('h2', null, t('sync.title'))),
                  h('p', { className: 'dsh-lanm-section-desc' }, t('sync.subtitle')))),
              h('div', { className: 'dsh-lanm-card dsh-lanm-request' },
                h('div', { className: 'dsh-lanm-request-head' },
                  h('div', { className: 'dsh-lanm-request-source' },
                    h('div', { className: 'dsh-lanm-workspace-title' },
                      h('span', { className: 'dsh-lanm-discovery-name' }, multiWorkspace
                        ? t('sync.multiWorkspaceTitle', { count: formatNumber(syncWorkspaces.length) })
                        : (rel.sourceTitle || rel.sourceWorkspaceId || '—')),
                      h(Badge, { tone: isSource ? 'brand' : 'success' }, roleLabel)),
                    h('div', { className: 'dsh-lanm-request-meta' },
                      h('span', { className: 'dsh-lanm-mono', title: rel.syncId }, shortHash(rel.syncId)),
                      h('span', null, multiWorkspace
                        ? t('sync.multiWorkspaceMeta', { count: formatNumber(syncWorkspaces.length) })
                        : `${rel.sourceTitle || ''} → ${rel.targetTitle || ''}`))),
                  h('div', { className: 'dsh-lanm-sync-badges' },
                    h(Badge, { tone: peerTone }, t(peerStatusKey)),
                    h(Badge, { tone: syncTone(flipPending ? 'syncing' : rel.status) }, statusLabel))),
                h('div', { className: `dsh-lanm-sync-warning-row${syncQuiesceNotice ? ' is-paired' : ''}` },
                  h('div', { className: 'dsh-lanm-alert dsh-lanm-alert-warn dsh-lanm-sync-warning', role: 'note' },
                    h('span', { className: 'dsh-lanm-alert-icon' }, h(Icon, { name: 'lock', size: 17 })),
                    h('div', { className: 'dsh-lanm-alert-body' },
                      h('strong', null, warningTitle),
                      h('span', null, warningBody))),
                  syncQuiesceNotice),
                h('div', { className: 'dsh-lanm-sync-summary', role: 'status' },
                  h('span', { className: 'dsh-lanm-sync-summary-item is-counts' }, t('sync.counts', {
                    batches: formatNumber(rel.batchSeq), files: formatNumber(rel.fileCount), sessions: formatNumber(rel.sessionCount),
                  })),
                  h('span', { className: `dsh-lanm-sync-summary-item ${rel.lastSuccessAt ? 'is-success' : 'is-never'}` },
                    rel.lastSuccessAt ? t('sync.lastSuccess', { time: formatDateTime(rel.lastSuccessAt) }) : t('sync.neverSynced')),
                  progressText ? h('span', { className: 'dsh-lanm-sync-summary-item is-progress' }, progressText) : null),
                progressView ? h('div', { className: 'dsh-lanm-sync-progress', role: 'group', 'aria-label': progressView.title },
                  h('div', { className: 'dsh-lanm-sync-progress-head' },
                    h('span', { className: 'dsh-lanm-sync-progress-title' }, progressView.title),
                    progressView.percent !== null ? h('span', { className: 'dsh-lanm-sync-progress-percent' }, `${progressView.percent}%`) : null),
                  h('div', {
                    className: `dsh-lanm-progress-track${progressView.percent === null ? ' is-indeterminate' : ''}`,
                    role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100,
                    ...(progressView.percent !== null ? { 'aria-valuenow': progressView.percent } : {}),
                  }, h('div', {
                    className: 'dsh-lanm-progress-fill',
                    style: progressView.percent !== null ? { width: `${progressView.percent}%` } : { width: '35%' },
                  })),
                  (progressView.detail || progressView.elapsed)
                    ? h('div', { className: 'dsh-lanm-sync-progress-detail' },
                        h('span', null, progressView.detail || ''),
                        progressView.elapsed ? h('span', { className: 'dsh-lanm-sync-progress-elapsed' }, progressView.elapsed) : null)
                    : null) : null,
                isFencedTarget && !rel.fenceActive && rel.fenceError
                  ? h('div', { className: 'dsh-lanm-alert dsh-lanm-alert-error', role: 'alert' },
                      h('div', { className: 'dsh-lanm-alert-body' }, t('sync.fencedError', { message: rel.fenceError })))
                  : null,
                isFencedTarget && rel.flipFinalizePending
                  ? h('p', { className: 'dsh-lanm-small dsh-lanm-muted' }, t('sync.fencedWaiting'))
                  : null,
                peerOffline
                  ? h('div', { className: 'dsh-lanm-alert dsh-lanm-alert-warn', role: 'status' },
                      h('div', { className: 'dsh-lanm-alert-body' },
                        h('strong', null, t('sync.peerOfflineTitle', { device: peerDeviceName || '—' })),
                        h('span', null, t(isSource ? 'sync.peerOfflineSourceBody' : 'sync.peerOfflineTargetBody'))))
                  : null,
                multiWorkspace
                  ? h('div', { className: 'dsh-lanm-sync-workspaces' },
                      h('div', { className: 'dsh-lanm-subhead' }, t('sync.workspacesTitle')),
                      syncWorkspaces.map(workspace => h('div', { key: workspace.workspaceId, className: 'dsh-lanm-dir' },
                        h('div', { className: 'dsh-lanm-workspace-title' },
                          h('span', { className: 'dsh-lanm-discovery-name' }, workspace.sourceTitle || workspace.workspaceId)),
                        h('div', { className: 'dsh-lanm-kv' },
                          h('span', { className: 'dsh-lanm-kv-label' }, t('sync.sourcePathLabel')),
                          h('span', { className: 'dsh-lanm-kv-value dsh-lanm-mono' }, `${sourceDeviceName || '—'} · ${workspace.sourceRoot || '—'}`)),
                        h('div', { className: 'dsh-lanm-kv' },
                          h('span', { className: 'dsh-lanm-kv-label' }, t('sync.targetPathLabel')),
                          h('span', { className: 'dsh-lanm-kv-value dsh-lanm-mono' }, `${targetDeviceName || '—'} · ${workspace.targetRoot || '—'}`)))))
                  : h('div', null,
                      h('div', { className: 'dsh-lanm-kv' },
                        h('span', { className: 'dsh-lanm-kv-label' }, t('sync.sourcePathLabel')),
                        h('span', { className: 'dsh-lanm-kv-value dsh-lanm-mono' }, `${sourceDeviceName || '—'} · ${rel.sourceRoot || '—'}`)),
                      h('div', { className: 'dsh-lanm-kv' },
                        h('span', { className: 'dsh-lanm-kv-label' }, t('sync.targetPathLabel')),
                        h('span', { className: 'dsh-lanm-kv-value dsh-lanm-mono' }, `${targetDeviceName || '—'} · ${rel.targetRoot || '—'}`))),
                h('div', { className: 'dsh-lanm-kv' },
                  h('span', { className: 'dsh-lanm-kv-label' }, isSource ? t('sync.roleTarget') : t('sync.sourceDevice')),
                  h('span', { className: 'dsh-lanm-kv-value' }, isSource
                    ? `${rel.targetTitle || ''}${rel.target?.address ? ` · ${rel.target.address}:${rel.target.port}` : ''}`
                    : (sourceDeviceName || '—'))),
                h('div', { className: 'dsh-lanm-kv' },
                  h('span', { className: 'dsh-lanm-kv-label' }, t('sync.ownership')),
                  h('span', { className: 'dsh-lanm-kv-value' }, t('sync.ownershipValue', { generation: formatNumber(generation), direction: directionLabel }))),
                h('div', { className: 'dsh-lanm-kv' },
                  h('span', { className: 'dsh-lanm-kv-label' }, t(isSource ? 'sync.peerStatusTarget' : 'sync.peerStatusSource')),
                  h('span', { className: 'dsh-lanm-kv-value' }, `${t(peerStatusKey)} · ${peerLastSeen}`)),
                peerPaused && peerOnline
                  ? h('div', { className: 'dsh-lanm-peer-paused', role: 'status' },
                      h(Icon, { name: 'lock', size: 14 }),
                      h('span', null, t('sync.peerPaused')))
                  : null,
                peerUnknown
                  ? h('p', { className: 'dsh-lanm-small dsh-lanm-muted' }, t('sync.peerUnknownBody'))
                  : null,
                rel.listener?.host
                  ? h('div', { className: 'dsh-lanm-kv' },
                      h('span', { className: 'dsh-lanm-kv-label' }, t('sync.listener')),
                      h('span', { className: 'dsh-lanm-kv-value dsh-lanm-mono' }, `${rel.listener.host}:${rel.listener.port}`))
                  : null,
                h('div', { className: 'dsh-lanm-decision dsh-lanm-sync-concepts' },
                  h('div', { className: 'dsh-lanm-decision-title' },
                    h(Icon, { name: 'refresh', size: 14 }),
                    h('span', null, t('sync.concepts.title'))),
                  h('p', { className: 'dsh-lanm-small' }, t('sync.concepts.ownership')),
                  h('p', { className: 'dsh-lanm-small' }, t('sync.concepts.cutover')),
                  h('p', { className: 'dsh-lanm-small' }, t('sync.concepts.direction'))),
                rel.lastSuccessAt && rel.lagMs !== null && rel.lagMs !== undefined
                  ? h('p', { className: 'dsh-lanm-small dsh-lanm-muted' }, t('sync.lag', { age: formatDuration(rel.lagMs) }))
                  : null,
                rel.lastBatchDurationMs !== null && rel.lastBatchDurationMs !== undefined
                  ? h('p', { className: 'dsh-lanm-small dsh-lanm-muted' }, t('sync.lastBatchDuration', { duration: formatDuration(rel.lastBatchDurationMs) }))
                  : null,
                rel.pendingBatch ? h('p', { className: 'dsh-lanm-small dsh-lanm-muted' }, t('sync.pending', { seq: rel.pendingBatch.batchSeq })) : null,
                rel.lastError ? h('div', { className: 'dsh-lanm-alert dsh-lanm-alert-error', role: 'alert' },
                  h('div', { className: 'dsh-lanm-alert-body' }, t('sync.lastError', {
                    code: rel.lastError.code || '',
                    time: rel.lastError.at ? formatDateTime(rel.lastError.at) : '',
                    message: errorText(rel.lastError),
                  }))) : null,
                h('div', { className: 'dsh-lanm-decision' },
                  h('div', { className: 'dsh-lanm-decision-title' },
                    h(Icon, { name: 'refresh', size: 14 }),
                    h('span', null, t('sync.cutover.title')),
                    cut && cut.generation
                      ? h(Badge, { tone: cut.state === 'failed' || cut.state === 'rejected' ? 'warn' : 'neutral' }, `#${formatNumber(cut.generation)}`)
                      : null),
                  cutoverText
                    ? h('p', null, cutoverText)
                    : receiptText
                      ? h('p', null, receiptText)
                      : h('p', { className: 'dsh-lanm-small dsh-lanm-muted' }, t(isSource ? 'sync.cutover.noRequest' : 'sync.cutover.targetIdle')),
                  cutoverButtons.length > 0 ? h('div', { className: 'dsh-lanm-btn-row' }, cutoverButtons) : null,
                  cutoverActionError ? h('div', { className: 'dsh-lanm-alert dsh-lanm-alert-error', role: 'alert' },
                    h('span', { className: 'dsh-lanm-alert-icon' }, h(Icon, { name: 'lock', size: 17 })),
                    h('div', { className: 'dsh-lanm-alert-body' },
                      h('strong', null, t('errorTitle')),
                      h('div', null, errorText(cutoverActionError)))) : null),
                h('div', { className: 'dsh-lanm-remove-zone', role: 'note' },
                  h('div', { className: 'dsh-lanm-remove-zone-title' },
                    h(Icon, { name: 'lock', size: 14 }),
                    h('span', null, t('sync.removeZone.title'))),
                  h('div', { className: 'dsh-lanm-remove-zone-meta dsh-lanm-mono' },
                    t('sync.removeZone.meta', {
                      syncId: shortHash(rel.syncId),
                      batch: formatNumber(rel.batchSeq),
                      ownership: t('sync.ownershipValue', { generation: formatNumber(generation), direction: directionLabel }),
                    })),
                  h('div', { className: 'dsh-lanm-remove-pairs' },
                    syncWorkspaces.map(workspace => h('div', { key: workspace.workspaceId, className: 'dsh-lanm-remove-pair' },
                      h('div', { className: 'dsh-lanm-remove-node is-source' },
                        h('span', { className: 'dsh-lanm-remove-node-role' }, t('sync.removeZone.source')),
                        h('strong', null, workspace.sourceTitle || '—'),
                        h('span', { className: 'dsh-lanm-mono' }, `${sourceDeviceName || '—'} · ${workspace.sourceRoot || '—'}`)),
                      h('div', { className: 'dsh-lanm-remove-arrow', 'aria-hidden': 'true' }, '→'),
                      h('div', { className: 'dsh-lanm-remove-node is-target' },
                        h('span', { className: 'dsh-lanm-remove-node-role' }, t('sync.removeZone.target')),
                        h('strong', null, workspace.targetTitle || '—'),
                        h('span', { className: 'dsh-lanm-mono' }, `${targetDeviceName || '—'} · ${workspace.targetRoot || '—'}`)),
                      h('div', { className: 'dsh-lanm-remove-pair-meta' },
                        h('span', { className: 'dsh-lanm-mono' }, workspace.targetWorkspaceId
                          ? `${shortHash(workspace.workspaceId)} → ${shortHash(workspace.targetWorkspaceId)}`
                          : `${shortHash(workspace.workspaceId)} → ${t('sync.removeZone.unmapped')}`),
                        h('span', null, t('sync.removeZone.sessions', { count: formatNumber(Number(workspace.sessionCount) || 0) })))))),
                  h('ul', { className: 'dsh-lanm-remove-notes' },
                    h('li', null, t('sync.removeZone.noteScope')),
                    h('li', null, t('sync.removeZone.notePeer')),
                    h('li', null, t('sync.removeZone.noteNoRetry')),
                    h('li', null, t('sync.removeZone.noteRetry'))),
                  removeConfirmSyncId === rel.syncId
                    ? h('div', { className: 'dsh-lanm-remove-confirm', role: 'alert' },
                        h('strong', null, t('sync.removeZone.confirmTitle')),
                        h('span', null, t('sync.removeZone.confirmBody')),
                        h('div', { className: 'dsh-lanm-btn-row' },
                          h('button', {
                            type: 'button', className: 'dsh-lanm-btn dsh-lanm-btn-danger', disabled: removeDisabled,
                            onClick: () => runAction(`syncRemove:${rel.syncId}`, () => api.removeSync(rel.syncId), 'notice.syncRemoved', () => setRemoveConfirmSyncId('')),
                          }, busy === `syncRemove:${rel.syncId}` ? t('actions.working') : t('sync.removeZone.confirm')),
                          h('button', {
                            type: 'button', className: 'dsh-lanm-btn', disabled: !!busy,
                            onClick: () => setRemoveConfirmSyncId(''),
                          }, t('sync.removeZone.cancel'))))
                    : null),
                h('div', { className: 'dsh-lanm-btn-row' },
                  h('button', {
                    type: 'button', className: 'dsh-lanm-btn dsh-lanm-btn-highlight', disabled: pauseDisabled,
                    onClick: () => runAction(`syncPause:${rel.syncId}`, () => api.setSyncPaused(rel.syncId, !rel.paused), rel.paused ? 'notice.syncResumed' : 'notice.syncPaused'),
                  }, busy === `syncPause:${rel.syncId}` ? t('actions.working') : (rel.paused ? t('sync.resume') : t('sync.pause'))),
                  removeConfirmSyncId === rel.syncId
                    ? null
                    : h('button', {
                        type: 'button', className: 'dsh-lanm-btn dsh-lanm-btn-danger', disabled: removeDisabled,
                        onClick: () => setRemoveConfirmSyncId(rel.syncId),
                      }, t('sync.remove')))))
          })()

          const generalActionError = actionError && !String(actionError.action || '').startsWith('cutover')
            ? actionError
            : null
          return h('div', { className: 'dsh-lanm-root', ref: rootRef }, style,
            h('div', { className: 'dsh-lanm-header' },
              h('div', { className: 'dsh-lanm-title-block' },
                h('div', { className: 'dsh-lanm-title-row' },
                  h('h1', { className: 'dsh-lanm-title' }, t('title')),
                  data.pluginVersion ? h('span', { className: 'dsh-lanm-plugin-version' }, `v${data.pluginVersion}`) : null,
                  h(Badge, { tone: 'brand' }, t('phaseBadge')),
                  h(Badge, { tone: localFlow.role === 'sender' ? 'brand' : 'success' }, `${t('flow.roleLabel')} · ${localFlowRoleLabel}`)),
                h('p', { className: 'dsh-lanm-subtitle' }, t('subtitle')))),
            quiesce && quiesce.active && !syncActive ? h('div', { className: 'dsh-lanm-alert dsh-lanm-alert-warn dsh-lanm-quiesce-notice', role: 'status' },
              h('span', { className: 'dsh-lanm-alert-icon' }, h(Icon, { name: 'lock', size: 17 })),
              h('div', { className: 'dsh-lanm-alert-body' },
                h('strong', null, t('jobs.quiesceTitle')),
                h('div', null, t('jobs.quiesceNote')))) : null,
            h('div', { className: 'dsh-lanm-alert dsh-lanm-alert-info dsh-lanm-session-notice', role: 'note' },
              h('span', { className: 'dsh-lanm-alert-icon' }, h(Icon, { name: 'refresh', size: 17 })),
              h('div', { className: 'dsh-lanm-alert-body' },
                h('strong', null, t('sessionNotice.title')),
                h('span', null, t('sessionNotice.body')),
                h('p', { className: 'dsh-lanm-session-feature' }, t('sessionNotice.feature')))),
            topFlowSection,
            syncSection,
            h('div', { className: 'dsh-lanm-alert dsh-lanm-alert-info dsh-lanm-readonly', role: 'note' },
              h('span', { className: 'dsh-lanm-alert-icon' }, h(Icon, { name: 'lock', size: 17 })),
              h('div', { className: 'dsh-lanm-alert-body' },
                h('strong', null, t('readOnlyTitle')),
                h('span', null, t('readOnlyBody')))),
            generalActionError || loadError ? h('div', { className: 'dsh-lanm-alert dsh-lanm-alert-error', role: 'alert' },
              h('span', { className: 'dsh-lanm-alert-icon' }, h(Icon, { name: 'lock', size: 17 })),
              h('div', { className: 'dsh-lanm-alert-body' },
                h('strong', null, t('errorTitle')),
                h('div', null, errorText(generalActionError || loadError)))) : null,
            notice ? h('div', { className: 'dsh-lanm-alert dsh-lanm-alert-success', role: 'status' },
              h('span', { className: 'dsh-lanm-alert-icon' }, h(Icon, { name: 'lock', size: 17 })),
              h('div', { className: 'dsh-lanm-alert-body' }, t(notice))) : null,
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
        if (typeof document !== 'undefined' && ctx.sessions) {
          ctx.effect(() => startSyncTargetHistoryCompletion(ctx, ctx.sessions),
            'dsh-lan-migration: preload synced target history')
        }
      },
    }
  },
})
