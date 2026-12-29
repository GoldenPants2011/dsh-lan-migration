import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFile, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)))

async function loadClientFactory() {
  const source = await readFile(join(packageRoot, 'client.js'), 'utf8')
  let loaded = null
  const sandbox = { window: { __ModuleLoader__: { load(entry) { loaded = entry } } }, console }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  assert.ok(loaded, 'factory registers with the module loader')
  assert.equal(loaded.id, 'dsh-lan-migration')
  return { loaded, source }
}

test('Client plugin registers the localized Plugins tab, dedicated main panel, sidebar launcher, and complete EN/ZH dictionaries', async () => {
  const { loaded, source } = await loadClientFactory()
  let capturedLocale = null
  let capturedSlot = null
  const registrations = {}
  const plugin = loaded.factory(name => {
    assert.equal(name, 'react')
    return {}
  })
  assert.deepEqual([...plugin.inject], ['slots', 'connection', 'locale'])
  plugin.apply({
    locale: {
      register(ns, dicts) { capturedLocale = { ns, dicts }; return () => {} },
      bind() { return key => key },
      getLocale() { return { id: 'zh' } },
      subscribe() { return () => {} },
    },
    effect(fn) { fn() },
    slots: {
      inject(name, callback) { assert.ok(['plugins.tab', 'main', 'sidebar.panellist'].includes(name), name); callback() },
      register(options, Component) { registrations[options.name] = { options, Component }; return () => {} },
    },
    connection: { rpc: { call() { throw new Error('not called while registering') } } },
  })
  assert.ok(capturedLocale)
  assert.equal(capturedLocale.ns, 'lanMigration')
  assert.deepEqual(Object.keys(capturedLocale.dicts).sort(), ['en', 'zh'])
  const { en, zh } = capturedLocale.dicts
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort(), 'both locales must carry every key')
  for (const [key, value] of Object.entries(en)) {
    assert.equal(typeof value, 'string', `EN ${key}`)
    assert.ok(value.length > 0, `EN ${key} is not empty`)
    assert.equal(typeof zh[key], 'string', `ZH ${key}`)
    assert.ok(zh[key].length > 0, `ZH ${key} is not empty`)
    const enNames = [...value.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort()
    const zhNames = [...zh[key].matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort()
    assert.deepEqual(enNames, zhNames, `placeholders for ${key}`)
    assert.equal(/<\/?[a-z][^>]*>/i.test(value), false, `plain text EN ${key}`)
    assert.equal(/<\/?[a-z][^>]*>/i.test(zh[key]), false, `plain text ZH ${key}`)
  }
  // Every literal lookup key in the client must exist in both dictionaries.
  const lookupKeys = new Set()
  for (const match of source.matchAll(/\b(?:t|translate)\(\s*'([^']+)'/g)) lookupKeys.add(match[1])
  for (const match of source.matchAll(/(?:setNotice|runAction\([^]*?,\s*)'((?:notice|err|actions|inventory|incoming|outgoing|local|discover|pairs|pendingPairs)\.[A-Za-z0-9_]+)'/g)) lookupKeys.add(match[1])
  for (const match of source.matchAll(/'(?:notice|err|actions|inventory|incoming|outgoing|local|discover|pairs|pendingPairs|reqStatus|pairStatus|exclusions|platform|jobs|jobStatus)\.[A-Za-z0-9_]+'/g)) {
    lookupKeys.add(match[0].slice(1, -1))
  }
  for (const key of lookupKeys) {
    assert.ok(Object.hasOwn(en, key), `missing EN translation key: ${key}`)
    assert.ok(Object.hasOwn(zh, key), `missing ZH translation key: ${key}`)
  }
  for (const status of ['pending_target', 'awaiting_user', 'approved', 'rejected', 'expired', 'failed']) {
    assert.ok(Object.hasOwn(en, `reqStatus.${status}`))
  }
  for (const status of ['awaiting_target_approval', 'approved', 'rejected', 'expired']) {
    assert.ok(Object.hasOwn(en, `pairStatus.${status}`))
  }
  for (const status of ['queued', 'freezing', 'snapshotting', 'uploading', 'verifying', 'restoring', 'receiving', 'done', 'failed', 'cancelled', 'cancelling']) {
    assert.ok(Object.hasOwn(en, `jobStatus.${status}`), `job status ${status}`)
  }
  assert.match(source, /function pairingAccent\(/)
  assert.match(source, /function currentPairingIds\(/)
  assert.match(source, /function deriveLocalFlow\(/)
  assert.match(source, /pairs\.current/)
  assert.match(source, /color-mix\(in srgb, \$\{props\.accent\} 15%/)
  assert.match(source, /dsh-lanm-topflow/)
  assert.match(source, /\.dsh-lanm-topflow\.is-sender \{ --lanm-role: var\(--dsw-alias-state-business-primary, var\(--dsw-static-blue-500, #3b82f6\)\)/, 'Sender chain uses a real blue accent, not monochrome brand-primary')
  assert.equal(/\.dsh-lanm-topflow\.is-sender \{[^}]*--dsw-alias-brand-primary/.test(source), false, 'Sender accent must not use the monochrome brand-primary token')
  assert.match(source, /dsh-lanm-role-banner/)
  assert.match(source, /dsh-lanm-flow-chain/)
  assert.match(source, /dsh-lanm-flow-empty/)
  assert.match(source, /dsh-lanm-flow-lock/)
  assert.match(source, /dsh-lanm-flow-unlocked/)
  assert.match(source, /is-standby/)
  assert.match(source, /'aria-current': step\.state === 'current' \? 'step' : undefined/)
  assert.match(source, /flow-link-\$\{index\}/)
  assert.equal(zh['flow.roleLabel'], '本机', 'the local role label is just "本机"')
  assert.equal(en['flow.roleLabel'], 'Local')
  assert.equal(zh['flow.standby'], '待命')
  assert.equal(source.includes('本机机位'), false, 'the old "本机机位" wording is gone from the client')
  for (const key of ['err.roleLockedReceiver', 'err.roleLockedSender', 'err.sendInProgress']) {
    assert.ok(Object.hasOwn(en, key), `missing EN role-guard key: ${key}`)
    assert.ok(Object.hasOwn(zh, key), `missing ZH role-guard key: ${key}`)
  }
  for (const code of ['role_locked_receiver', 'role_locked_sender', 'send_in_progress']) {
    assert.match(source, new RegExp(`${code}: 'err\\.`), `missing client mapping for ${code}`)
  }
  for (const key of ['flow.standby', 'flow.standbyDesc', 'flow.standbyHint', 'flow.lockSender', 'flow.lockReceiver', 'flow.unlocked']) {
    assert.ok(Object.hasOwn(en, key), `missing EN standby key: ${key}`)
    assert.ok(Object.hasOwn(zh, key), `missing ZH standby key: ${key}`)
  }
  assert.match(source, /disabled: !!busy \|\| interfaces\.length === 0 \|\| senderLocked/, 'sender lock disables Start receiving')
  assert.match(source, /disabled: !!busy \|\| receiverLocked,[\s\S]{0,220}api\.pairWithTarget/, 'receiver lock disables pairing')
  assert.match(source, /disabled: !!busy \|\| receiverLocked,[\s\S]{0,220}api\.sendRequest\(pair\.pairingId\)/, 'receiver lock disables sending a return plan')
  assert.match(source, /disabled: !!busy \|\| !\(request\.decision\?\.pathMappings\) \|\| receiverLocked,[\s\S]{0,220}api\.startMigration\(request\.requestId\)/, 'receiver lock disables starting an older outbound request')
  assert.match(source, /disabled: !!busy \|\| receiverLocked,[\s\S]{0,220}api\.retryMigration\(job\.jobId\)/, 'receiver lock disables retrying an outbound job')
  assert.match(source, /runAction\('stop', \(\) => api\.stopListening\(\), 'notice\.stopped'\), disabled: !!busy \|\| receiverLocked/, 'receiver lock keeps the listener running')
  assert.match(source, /stopPlan: \(\) => call\('stopPlan', \{\}\)/, 'client API exposes stopPlan')
  assert.match(source, /onClick: stopPlanAction/, 'top flow card offers the Stop plan button')
  assert.match(source, /dsh-lanm-flow-head-right/, 'Stop plan button sits beside the flow role note')
  assert.match(source, /dsh-lanm-flow-reset/, 'peer offline/stop notices render in the top flow card')
  assert.match(source, /lastReset\.reason === 'peer_offline'/, 'client distinguishes offline resets from local stops')
  // 0.7.4: corrected role hint wording, kept visibly highlighted.
  assert.equal(zh['flow.roleHint'], '先发送只读计划的终端为发送端；流程结束后才可互换收发角色。')
  assert.equal(zh['flow.roleHint'].includes('谁先发送'), false, 'old role hint wording is gone')
  assert.match(en['flow.roleHint'], /terminal that sends the read-only plan first is the Sender/i)
  assert.match(source, /--lanm-accent: var\(--dsw-alias-state-business-primary, var\(--dsw-static-blue-500, #3b82f6\)\)/, 'shared blue accent token')
  assert.match(source, /\.dsh-lanm-guide-hint \{[^}]*background: color-mix\(in srgb, var\(--lanm-role, var\(--lanm-accent\)\) 14%/, 'role hint keeps a highlighted pill background')
  assert.match(source, /\.dsh-lanm-guide-hint \{[^}]*color: var\(--lanm-role, var\(--lanm-accent\)\)/, 'role hint keeps an emphasized text color')
  assert.match(source, /\.dsh-lanm-guide-hint \{[^}]*font-weight: 650/, 'role hint stays bold')
  // The four entry-action buttons keep a persistent highlight class.
  assert.match(source, /className: 'dsh-lanm-btn dsh-lanm-btn-primary dsh-lanm-btn-highlight',[\s\S]{0,260}api\.startListening/, 'Start receiving stays highlighted')
  assert.match(source, /className: 'dsh-lanm-btn dsh-lanm-btn-highlight',[\s\S]{0,200}api\.scanLan\(\)/, 'Scan LAN stays highlighted')
  assert.match(source, /className: 'dsh-lanm-btn dsh-lanm-btn-highlight', disabled: !!busy \|\| receiverLocked,[\s\S]{0,240}api\.sendRequest\(pair\.pairingId\)/, 'Send read-only plan stays highlighted')
  assert.match(source, /className: 'dsh-lanm-btn dsh-lanm-btn-highlight', disabled: !!busy,[\s\S]{0,220}api\.scan\(\)/, 'Scan workspaces stays highlighted')
  assert.match(source, /\.dsh-lanm-btn-highlight \{[^}]*background: var\(--lanm-accent-soft\)[^}]*color: var\(--lanm-accent\)/, 'highlight is a persistent accent, not hover-only')
  // The target path input inside an incoming plan request stays highlighted.
  assert.match(source, /className: 'dsh-lanm-input dsh-lanm-mono dsh-lanm-input-highlight', type: 'text', value: targetPath \|\| ''/, 'target path input keeps its highlight class')
  assert.match(source, /\.dsh-lanm-input-highlight \{[^}]*border-color: var\(--lanm-accent-border\)[^}]*background: var\(--lanm-accent-soft\)/, 'target path highlight is visible when not focused')
  assert.match(source, /\.dsh-lanm-input-highlight:disabled \{[^}]*border-color: var\(--dsw-alias-border-l1\)/, 'disabled target path is not painted as editable')
  // 0.7.6: directory indications on both sides and the highlighted local path text.
  assert.match(source, /className: 'dsh-lanm-field-label dsh-lanm-dir-label' \}, `\$\{t\('dirs\.snapshotReceive'\)\} · \$\{t\('incoming\.targetPath'\)\}`/, 'the local target-path label text is highlighted and names the snapshot receive directory')
  assert.match(source, /className: 'dsh-lanm-dir-label' \}, t\('dirs\.snapshotSource'\)\),[\s\S]{0,260}workspace\.directories\.map\(directory => directory\.path\)\.join\(' · '\)/, 'incoming workspace shows every snapshot source directory')
  assert.match(source, /className: 'dsh-lanm-dir-summary'/, 'sender request card shows a dedicated directory summary')
  assert.match(source, /dirs\.snapshotSource'\)\),\s*h\('span', \{ className: 'dsh-lanm-dir-note' \}, t\('dirs\.senderSide'\)\),/, 'sender summary labels snapshot source directories')
  assert.match(source, /dirs\.snapshotReceive'\)\),\s*h\('span', \{ className: 'dsh-lanm-dir-note' \}, t\('dirs\.receiverSide'\)\),/, 'sender summary labels the receive directories')
  assert.match(source, /data\.paths \? h\('div', \{ className: 'dsh-lanm-storage-settings' \}/, 'local card shows editable staging root settings')
  assert.match(source, /value: snapshotsRootDraft, placeholder: data\.paths\.defaultSnapshotsDir/, 'snapshot root input shows the current value and default placeholder')
  assert.match(source, /value: transfersRootDraft, placeholder: data\.paths\.defaultTransfersDir/, 'receive root input shows the current value and default placeholder')
  assert.match(source, /onClick: saveStorageRoots/, 'staging root settings expose a save action')
  assert.match(source, /setStorageRoots: input => call\('setStorageRoots', \{ input \}\)/, 'client API exposes setStorageRoots')
  assert.match(source, /const storageDir = job\.direction === 'outgoing' \? job\.snapshotDir : job\.receiveDir/, 'job card shows the concrete snapshot/staging directory')
  assert.match(source, /dirs\.storageSource' : 'dirs\.storageReceive'/, 'job card distinguishes snapshot storage from receive staging')
  assert.match(source, /\.dsh-lanm-dir-label \{[^}]*color: var\(--lanm-accent\)/, 'directory labels use the persistent accent highlight')
  assert.match(source, /\.dsh-lanm-dir-value \{[^}]*color: var\(--lanm-accent\)/, 'directory path text uses the persistent accent highlight')
  assert.match(source, /invalid_transfer_manifest: 'err\.manifestRejected'/, 'manifest rejection has its own error message instead of the chunk error')
  assert.match(source, /transfer_mismatch: 'err\.transferMismatch'/)
  assert.match(source, /invalid_storage_root: 'err\.invalidStorageRoot'/)
  assert.match(source, /snapshot_root_inside_source: 'err\.snapshotRootInsideSource'/)
  assert.match(source, /transfer_root_inside_target: 'err\.transferRootInsideTarget'/)
  assert.equal(zh['actions.saveStorageRoots'], '保存暂存目录')
  assert.equal(zh['dirs.snapshotSource'], '快照生成目录')
  assert.equal(zh['dirs.snapshotReceive'], '快照接收目录')
  // 0.8.0: the top-of-panel explanation about session environment and cache changes.
  assert.match(source, /dsh-lanm-session-notice/)
  assert.match(source, /h\('strong', null, t\('sessionNotice\.title'\)\)/)
  assert.match(source, /h\('span', null, t\('sessionNotice\.body'\)\)/)
  assert.match(zh['sessionNotice.title'], /会话.*环境/)
  assert.match(zh['sessionNotice.body'], /从原终端迁移并恢复到新环境/)
  assert.match(zh['sessionNotice.body'], /缓存命中率会发生变化/)
  assert.match(en['sessionNotice.body'], /cache hit rates can change/i)
  // 0.9.0: per-job timing and throughput metrics are rendered in job cards.
  assert.match(source, /function formatDuration\(/)
  assert.match(source, /function formatRate\(/)
  assert.match(source, /dsh-lanm-metrics/)
  assert.match(source, /t\('jobs\.metrics\.outgoing'/)
  assert.match(source, /t\('jobs\.metrics\.uploadStats'/)
  assert.match(source, /t\('jobs\.metrics\.incoming'/)
  assert.match(source, /t\('jobs\.metrics\.target'/)
  assert.match(zh['jobs.metrics.outgoing'], /快照/)
  assert.match(zh['jobs.metrics.uploadStats'], /上传速度/)
  assert.match(en['jobs.metrics.uploadStats'], /Upload/)
  const flowKeys = [
    'guide.title', 'guide.step1', 'guide.step2', 'guide.step3', 'guide.step4',
    'flow.roleLabel', 'flow.sender', 'flow.receiver', 'flow.senderDesc', 'flow.receiverDesc',
    'flow.peer', 'flow.noPeer', 'flow.roleHint', 'flow.current',
    'flow.step.pair', 'flow.step.firstPlan', 'flow.step.sendPlan', 'flow.step.planApproved', 'flow.step.start', 'flow.step.complete',
    'flow.step.listenPair', 'flow.step.receivePlan', 'flow.step.approvePlan', 'flow.step.waitStart', 'flow.step.restoreComplete',
    'flow.state.done', 'flow.state.current', 'flow.state.pending', 'flow.state.error',
    'flow.planRejected', 'flow.planExpired', 'flow.failed', 'flow.cancelled',
    'flow.peerOffline', 'flow.peerStopped', 'flow.unknownPeer', 'flow.stopPlanHint', 'flow.stopPlanBusy',
    'actions.stopPlan', 'notice.planStopped',
  ]
  for (const key of flowKeys) {
    assert.ok(Object.hasOwn(en, key), `missing EN flow key: ${key}`)
    assert.ok(Object.hasOwn(zh, key), `missing ZH flow key: ${key}`)
  }
  capturedSlot = registrations['plugins.tab']?.options
  const registeredComponent = registrations['plugins.tab']?.Component
  assert.equal(capturedSlot.name, 'plugins.tab')
  assert.equal(capturedSlot.id, 'lan-migration')
  assert.equal(capturedSlot.order, 30)
  assert.equal(typeof capturedSlot.label, 'function')
  assert.equal(typeof registeredComponent, 'function')
  // Calling the label thunk returns a non-empty display label in the current locale.
  assert.equal(capturedSlot.label(), zh.title)
  const mainRegistration = registrations.main
  assert.ok(mainRegistration, 'dedicated main panel registered')
  assert.equal(mainRegistration.options.name, 'main')
  assert.equal(mainRegistration.options.key, 'lan-migration')
  assert.equal(typeof mainRegistration.Component, 'function')
  const sidebarRegistration = registrations['sidebar.panellist']
  assert.ok(sidebarRegistration, 'sidebar panel launcher registered')
  assert.equal(sidebarRegistration.options.name, 'sidebar.panellist')
  assert.equal(sidebarRegistration.options.id, 'lan-migration')
  assert.equal(typeof sidebarRegistration.options.label, 'function')
  assert.equal(sidebarRegistration.options.label(), zh.title)
  assert.equal(typeof sidebarRegistration.Component, 'function')
})

test('metadata locales, icon, manifest, and docs meet the bundle display checklist', async () => {
  const manifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'))
  assert.equal(manifest.name, 'dsh-lan-migration')
  assert.equal(manifest.type, 'module')
  assert.equal(manifest.private, true)
  assert.equal(manifest.engines.dsh, '^0.4.1-alpha.1')
  assert.equal(manifest.exports['.'], './index.js')
  assert.equal(manifest.exports['./client'], './client.js')
  assert.equal(manifest.exports['./locale/*.json'], './locale/*.json')
  assert.equal(manifest.exports['./icon'], './icon.svg')
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(manifest.dsh.client.platform, 'web')
  for (const pattern of ['index.js', 'client.js', 'lib', 'cordis.patch.yml', 'locale/*.json', 'docs', 'icon.svg', 'README.md']) {
    assert.ok(manifest.files.includes(pattern), `files includes ${pattern}`)
  }
  const enMeta = JSON.parse(await readFile(join(packageRoot, 'locale', 'en.json'), 'utf8'))
  const zhMeta = JSON.parse(await readFile(join(packageRoot, 'locale', 'zh.json'), 'utf8'))
  assert.equal(enMeta.meta.title, 'LAN migration')
  assert.equal(zhMeta.meta.title, '局域网迁移')
  for (const meta of [enMeta.meta, zhMeta.meta]) {
    assert.ok(meta.description.length > 80)
    assert.equal(meta.detail, undefined, 'plain README fallback is intentional without a feature illustration')
    assert.equal(/https?:\/\//.test(meta.description), false)
  }
  assert.match(zhMeta.meta.description, /历史会话/)
  assert.match(zhMeta.meta.description, /回滚/)
  assert.match(enMeta.meta.description, /roll back/i)
  assert.match(enMeta.meta.description, /opt-in sessions/i)
  assert.match(enMeta.meta.description, /cannot approve, start, or cancel/i)
  const iconText = await readFile(join(packageRoot, 'icon.svg'), 'utf8')
  const iconStat = await stat(join(packageRoot, 'icon.svg'))
  assert.ok(iconStat.size <= 256 * 1024)
  assert.match(iconText, /<svg[^>]+width="36"[^>]+height="36"[^>]+viewBox="0 0 36 36"/)
  for (const forbidden of ['<script', '<style', '<image', '<foreignObject', '<text', 'onload=', 'http://www.w3.org/1999/xlink']) {
    assert.equal(iconText.includes(forbidden), false, `icon must not contain ${forbidden}`)
  }
  const readme = await readFile(join(packageRoot, 'README.md'), 'utf8')
  assert.match(readme, /Phase 1 实验版/)
  assert.match(readme, /开始迁移/)
  assert.match(readme, /应用阶段失败自动回滚/)
  const detail = await readFile(join(packageRoot, 'docs', 'PHASE0.md'), 'utf8')
  assert.match(detail, /X25519/)
  assert.match(detail, /AES-256-GCM/)
  assert.match(detail, /approvePairing/)
  const detailPhase1 = await readFile(join(packageRoot, 'docs', 'PHASE1.md'), 'utf8')
  assert.match(detailPhase1, /transfer-begin/)
  assert.match(detailPhase1, /quiesce/)
  assert.match(detailPhase1, /回滚/)
  const detailSessions = await readFile(join(packageRoot, 'docs', 'SESSIONS.md'), 'utf8')
  assert.match(detailSessions, /sessionPersistence/)
  assert.match(detailSessions, /session-mapping\.json/)
  assert.match(detailSessions, /256 MiB/)
})

test('Local flow claims a role only for an active flow, lights its chain, and locks it', async () => {
  const { source } = await loadClientFactory()
  const start = source.indexOf('const FLOW_ACTIVE_STATUSES')
  const end = source.indexOf('function Icon(', start)
  assert.ok(start > 0 && end > start, 'flow helper source is present')
  const sandbox = {}
  vm.runInNewContext(source.slice(start, end), sandbox, { filename: 'flow-helper.js' })
  const derive = overrides => sandbox.deriveLocalFlow({
    data: { listener: {} },
    active: false,
    incomingPairings: [],
    outgoingPairings: [],
    pendingPairings: [],
    trustedPairings: [],
    incomingRequests: [],
    outgoingRequests: [],
    transfers: [],
    ...overrides,
  })
  const states = flow => Array.from(flow.steps, step => step.state)
  const senderPair = { pairingId: 'pair-1', status: 'approved', createdAt: '2026-12-28T00:00:00.000Z', updatedAt: '2026-12-28T00:00:00.000Z', peer: { device: { name: 'Peer-PC' } } }
  const senderRequest = (status, extra = {}) => ({
    requestId: 'req-1', pairingId: 'pair-1', status,
    createdAt: '2026-12-28T00:01:00.000Z', updatedAt: '2026-12-28T00:01:00.000Z',
    plan: { migrationId: 'migration-1' }, target: { device: { name: 'Peer-PC' } }, ...extra,
  })

  const idle = derive({})
  assert.equal(idle.role, 'standby')
  assert.equal(idle.roleLabelKey, 'flow.standby')
  assert.equal(idle.roleDescKey, 'flow.standbyDesc')
  assert.equal(idle.locked, false)
  assert.equal(idle.finished, false)
  assert.deepEqual(states(idle), ['current', 'pending', 'pending', 'pending', 'pending'])
  assert.deepEqual(
    Array.from(idle.steps, step => step.labelKey),
    ['flow.step.pair', 'flow.step.firstPlan', 'flow.step.approvePlan', 'flow.step.start', 'flow.step.complete'],
    'standby still shows a role-neutral five-step chain',
  )

  const pairedOnly = derive({ outgoingPairings: [senderPair] })
  assert.equal(pairedOnly.role, 'standby', 'pairing alone claims no role')
  assert.equal(pairedOnly.locked, false)
  assert.equal(pairedOnly.peer, 'Peer-PC')
  assert.deepEqual(states(pairedOnly), ['done', 'current', 'pending', 'pending', 'pending'])

  const pendingPairing = derive({ outgoingPairings: [{ ...senderPair, status: 'awaiting_target_approval' }] })
  assert.equal(pendingPairing.role, 'standby')
  assert.deepEqual(states(pendingPairing), ['current', 'pending', 'pending', 'pending', 'pending'], 'an unapproved pairing keeps Pair in progress')

  const pending = derive({ outgoingPairings: [senderPair], outgoingRequests: [senderRequest('pending_target')] })
  assert.equal(pending.role, 'sender')
  assert.equal(pending.roleLabelKey, 'flow.sender')
  assert.equal(pending.locked, true, 'sending the first plan claims and locks the Sender role')
  assert.equal(pending.finished, false)
  assert.equal(pending.peer, 'Peer-PC')
  assert.deepEqual(states(pending), ['done', 'done', 'current', 'pending', 'pending'])

  const approved = derive({ outgoingPairings: [senderPair], outgoingRequests: [senderRequest('approved')] })
  assert.equal(approved.role, 'sender')
  assert.equal(approved.locked, true)
  assert.deepEqual(states(approved), ['done', 'done', 'done', 'current', 'pending'])

  const uploading = derive({
    outgoingPairings: [senderPair],
    outgoingRequests: [senderRequest('approved')],
    transfers: [{ jobId: 'migration-1', requestId: 'req-1', direction: 'outgoing', status: 'uploading', createdAt: '2026-12-28T00:02:00.000Z', updatedAt: '2026-12-28T00:02:00.000Z', target: { device: { name: 'Peer-PC' } } }],
  })
  assert.equal(uploading.role, 'sender')
  assert.equal(uploading.locked, true)
  assert.deepEqual(states(uploading), ['done', 'done', 'done', 'done', 'current'])

  const senderDoneTransfer = { jobId: 'migration-1', requestId: 'req-1', direction: 'outgoing', status: 'done', createdAt: '2026-12-28T00:02:00.000Z', updatedAt: '2026-12-28T00:03:00.000Z', target: { device: { name: 'Peer-PC' } } }
  const senderDone = derive({
    outgoingPairings: [senderPair],
    outgoingRequests: [senderRequest('approved')],
    transfers: [senderDoneTransfer],
  })
  assert.equal(senderDone.role, 'sender', 'a finished flow still shows its last role as history')
  assert.equal(senderDone.locked, false, 'a finished flow releases the interlock')
  assert.equal(senderDone.finished, true)
  assert.deepEqual(states(senderDone), ['done', 'done', 'done', 'done', 'done'])

  // After "Stop plan" / an offline reset, finished jobs remain as history but
  // no longer drive the top flow chain.
  const detachedHistory = derive({
    outgoingPairings: [senderPair],
    transfers: [{ ...senderDoneTransfer, flowDetached: true }],
  })
  assert.equal(detachedHistory.role, 'standby', 'detached job history does not claim a role')
  assert.equal(detachedHistory.finished, false)
  assert.deepEqual(states(detachedHistory), ['done', 'current', 'pending', 'pending', 'pending'])

  const listening = derive({ active: true, data: { listener: { startedAt: '2026-12-28T00:00:00.000Z' } } })
  assert.equal(listening.role, 'standby', 'listening alone is not the Receiver role')
  assert.equal(listening.locked, false)
  assert.deepEqual(states(listening), ['current', 'pending', 'pending', 'pending', 'pending'])

  const receiverPair = { pairingId: 'pair-2', status: 'approved', createdAt: '2026-12-28T00:00:00.000Z', updatedAt: '2026-12-28T00:00:00.000Z', peer: { device: { name: 'Sender-PC' } } }
  const receiverRequest = (status, extra = {}) => ({
    requestId: 'req-2', pairingId: 'pair-2', status,
    receivedAt: '2026-12-28T00:01:00.000Z', updatedAt: '2026-12-28T00:01:00.000Z',
    plan: { migrationId: 'migration-2', senderDevice: { name: 'Sender-PC' } }, ...extra,
  })
  const awaiting = derive({
    active: true, trustedPairings: [receiverPair], incomingPairings: [receiverPair],
    incomingRequests: [receiverRequest('awaiting_user')],
    data: { listener: { startedAt: '2026-12-28T00:00:00.000Z' } },
  })
  assert.equal(awaiting.role, 'receiver')
  assert.equal(awaiting.roleLabelKey, 'flow.receiver')
  assert.equal(awaiting.locked, true, 'receiving the first plan claims and locks the Receiver role')
  assert.equal(awaiting.peer, 'Sender-PC')
  assert.deepEqual(states(awaiting), ['done', 'done', 'current', 'pending', 'pending'])
  assert.deepEqual(
    states(awaiting), states(pending),
    'Sender and Receiver highlight the same stage while waiting for plan approval',
  )
  assert.deepEqual(
    Array.from(awaiting.steps, step => step.labelKey),
    ['flow.step.listenPair', 'flow.step.receivePlan', 'flow.step.approvePlan', 'flow.step.waitStart', 'flow.step.restoreComplete'],
  )

  const receiverApproved = derive({
    active: true, trustedPairings: [receiverPair], incomingPairings: [receiverPair],
    incomingRequests: [receiverRequest('approved')],
    data: { listener: { startedAt: '2026-12-28T00:00:00.000Z' } },
  })
  assert.deepEqual(states(receiverApproved), ['done', 'done', 'done', 'current', 'pending'])
  assert.deepEqual(
    states(receiverApproved), states(approved),
    'Sender and Receiver highlight the same stage while waiting for the Sender to start',
  )
  assert.equal(receiverApproved.role, 'receiver')
  assert.equal(receiverApproved.locked, true)

  const receiverUploading = derive({
    active: true, trustedPairings: [receiverPair], incomingPairings: [receiverPair],
    incomingRequests: [receiverRequest('approved')],
    transfers: [{ jobId: 'migration-2', requestId: 'req-2', direction: 'incoming', status: 'restoring', createdAt: '2026-12-28T00:02:00.000Z', updatedAt: '2026-12-28T00:02:30.000Z', target: { device: { name: 'Sender-PC' } } }],
    data: { listener: { startedAt: '2026-12-28T00:00:00.000Z' } },
  })
  assert.deepEqual(states(receiverUploading), ['done', 'done', 'done', 'done', 'current'])
  assert.deepEqual(states(receiverUploading), states(uploading), 'both sides highlight the transfer step while it runs')

  const receiverDone = derive({
    active: true, trustedPairings: [receiverPair], incomingPairings: [receiverPair],
    incomingRequests: [receiverRequest('approved')],
    transfers: [{ jobId: 'migration-2', requestId: 'req-2', direction: 'incoming', status: 'done', createdAt: '2026-12-28T00:02:00.000Z', updatedAt: '2026-12-28T00:03:00.000Z', target: { device: { name: 'Sender-PC' } } }],
    data: { listener: { startedAt: '2026-12-28T00:00:00.000Z' } },
  })
  assert.deepEqual(states(receiverDone), ['done', 'done', 'done', 'done', 'done'])
  assert.equal(receiverDone.role, 'receiver')
  assert.equal(receiverDone.locked, false)
  assert.equal(receiverDone.finished, true)

  const rejected = derive({
    active: true, trustedPairings: [receiverPair], incomingPairings: [receiverPair],
    incomingRequests: [receiverRequest('rejected')],
    data: { listener: { startedAt: '2026-12-28T00:00:00.000Z' } },
  })
  assert.deepEqual(states(rejected), ['done', 'done', 'error', 'pending', 'pending'])
  assert.equal(rejected.role, 'receiver')
  assert.equal(rejected.locked, false, 'a rejected plan releases the interlock')
  assert.equal(rejected.finished, true)

  // Starting to receive again after a finished flow is newer readiness
  // activity: the board returns to Standby and the next plan decides the role.
  const resumedListening = derive({
    active: true,
    outgoingPairings: [senderPair],
    outgoingRequests: [senderRequest('approved')],
    transfers: [senderDoneTransfer],
    data: { listener: { startedAt: '2026-12-28T00:04:00.000Z' } },
  })
  assert.equal(resumedListening.role, 'standby')
  assert.equal(resumedListening.locked, false)
  assert.deepEqual(states(resumedListening), ['done', 'current', 'pending', 'pending', 'pending'])

  // A pairing newer than the finished flow also returns the board to Standby,
  // showing the newest paired peer.
  const newPairing = derive({
    active: true,
    outgoingPairings: [senderPair],
    incomingPairings: [{ ...receiverPair, updatedAt: '2026-12-28T00:04:00.000Z' }],
    outgoingRequests: [senderRequest('approved')],
    transfers: [senderDoneTransfer],
    data: { listener: { startedAt: '2026-12-28T00:00:00.000Z' } },
  })
  assert.equal(newPairing.role, 'standby')
  assert.equal(newPairing.peer, 'Sender-PC', 'standby shows the newest paired peer')
  assert.deepEqual(states(newPairing), ['done', 'current', 'pending', 'pending', 'pending'])

  // An active flow keeps its lock even when listening starts afterwards.
  const senderStillLocked = derive({
    active: true,
    outgoingPairings: [senderPair],
    outgoingRequests: [senderRequest('pending_target')],
    data: { listener: { startedAt: '2026-12-28T00:05:00.000Z' } },
  })
  assert.equal(senderStillLocked.role, 'sender')
  assert.equal(senderStillLocked.locked, true, 'an active flow keeps its role over newer listening activity')
  assert.deepEqual(states(senderStillLocked), ['done', 'done', 'current', 'pending', 'pending'])

  // An approved request that already started a transfer must never re-lock as
  // "waiting for start" if the job summary is not in the current state list.
  const startedWithoutSummary = derive({
    outgoingPairings: [senderPair],
    outgoingRequests: [senderRequest('approved', { transferId: 'migration-1' })],
  })
  assert.equal(startedWithoutSummary.role, 'sender')
  assert.equal(startedWithoutSummary.locked, false, 'an already-started request does not keep the role locked')
})
