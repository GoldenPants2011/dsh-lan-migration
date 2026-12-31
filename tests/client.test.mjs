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
  assert.deepEqual([...plugin.inject], ['slots', 'connection', 'locale', 'sessions'])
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
  assert.match(source, /runAction\('stop',[\s\S]{0,120}receiverLocked/, 'receiver lock keeps the listener running')
  assert.match(source, /stopPlan: \(\) => call\('stopPlan', \{\}\)/, 'client API exposes stopPlan')
  assert.match(source, /onClick: stopPlanAction/, 'top flow card offers the Stop plan button')
  assert.match(source, /hasPanelState && !localFlow\.hasSyncRelationship/, 'an active continuous-sync relationship hides the one-shot Stop plan button')
  assert.match(source, /cut.state === 'approved'[\s\S]{0,700}cutoverWithdraw/, 'an approved target takeover can be withdrawn')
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
  assert.match(source, /className: 'dsh-lanm-field-label dsh-lanm-dir-label' \}, `\$\{localDeviceName[\s\S]{0,120}dirs\.snapshotReceive[\s\S]{0,80}incoming\.targetPath/, 'the local target-path label text is highlighted, prefixed by the local device, and names the snapshot receive directory')
  assert.match(source, /className: 'dsh-lanm-dir-label' \}, t\('dirs\.snapshotSource'\)\),[\s\S]{0,460}workspace\.directories\.map\(directory => directory\.path\)\.join\(' · '\)/, 'incoming workspace shows every snapshot source directory')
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
  assert.equal(zh['actions.saveStorageRoots'], '保存目录与保留设置')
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

test('Client exposes M1 continuous warm-standby controls and constrains sync proposals', async () => {
  const { loaded, source } = await loadClientFactory()
  assert.match(source, /sendRequest: \(pairingId, options\) => call\('sendRequest',/)
  assert.match(source, /startContinuousSync: requestId => call\('startContinuousSync', \{ requestId \}\)/)
  assert.match(source, /setSyncPaused: \(syncId, paused\) => call\('setSyncPaused', \{ syncId, paused \}\)/)
  assert.match(source, /removeSync: syncId => call\('removeSync', \{ syncId \}\)/)
  assert.match(source, /syncTickNow: \(\) => call\('syncTickNow', \{\}\)/)
  assert.match(source, /api\.sendRequest\(pair\.pairingId, \{ continuous: true \}\)/, 'paired sender can propose continuous sync')
  assert.match(source, /api\.startContinuousSync\(request\.requestId\)/, 'approved sync proposal starts the persistent relationship')
  assert.match(source, /api\.setSyncPaused\(rel\.syncId, !rel\.paused\)/, 'sync card pauses and resumes')
  assert.match(source, /api\.removeSync\(rel\.syncId\)/, 'sync card can remove the local relationship')
  assert.match(source, /lockSessions: Boolean\(plan\.syncProposal\)/, 'sync proposals lock history-session selection on')
  assert.match(source, /syncProposal\) && selectionSummary\.missingSessions > 0/, 'sync approval requires history sessions for every selected workspace')
  assert.match(source, /sync\.standbyTitle/, 'standby warning rendered')
  assert.match(source, /sync\.lastBatchDuration/, 'batch duration metric rendered')
  assert.match(source, /sync\.lag/, 'sync lag rendered')
  // Dictionary coverage for the new namespace is already asserted by the
  // first test's placeholder parity check; spot-check the user-facing text.
  const plugin = loaded.factory(() => ({}))
  let dicts = null
  plugin.apply({
    locale: {
      register(ns, value) { dicts = value; return () => {} },
      bind() { return key => key },
      getLocale() { return { id: 'zh' } },
      subscribe() { return () => {} },
    },
    effect(fn) { fn() },
    slots: { inject(name, callback) { callback() }, register() { return () => {} } },
    connection: { rpc: { call() { throw new Error('not called while registering') } } },
  })
  assert.match(dicts.en['sync.standbyBody'], /do not run Agents/i)
  assert.match(dicts.zh['sync.standbyBody'], /不要/)
})

test('Client exposes plugin directory browsing and warm-standby backup retention settings', async () => {
  const { source } = await loadClientFactory()
  assert.match(source, /openDirectory: kind => call\('openDirectory', \{ kind \}\)/, 'client API exposes openDirectory')
  assert.match(source, /api\.openDirectory\(kind\)/, 'directory buttons call the local Host opener')
  for (const kind of ['data', 'backups', 'snapshots', 'transfers']) {
    assert.match(source, new RegExp(`kind: '${kind}'`), `directory list includes ${kind}`)
  }
  assert.match(source, /className: 'dsh-lanm-open-dir-row'/, 'each browsable directory renders as a labeled path row')
  assert.match(source, /local\.browseDirsTitle/, 'directory browser has its own section')
  assert.match(source, /syncBackupRetentionDraft, setSyncBackupRetentionDraft/, 'client keeps a retention input draft')
  assert.match(source, /syncBackupRetention: Number\(syncBackupRetentionDraft\)/, 'saving sends the retention value with the roots')
  assert.match(source, /'local\.syncBackupRetention': '热备备份保留数量'/)
  assert.match(source, /'local\.syncBackupRetentionHint': '范围 1–100，默认 10。/, 'Chinese hint states the supported range and automatic triggers')
  assert.match(source, /type: 'number',[\s\S]{0,180}min: 1, max: 100, step: 1,[\s\S]{0,260}value: syncBackupRetentionDraft/)
  assert.match(source, /\.dsh-lanm-retention-input \{ max-width: 150px; \}/)
  assert.match(source, /invalid_sync_backup_retention: 'err\.invalidSyncBackupRetention'/)
  assert.match(source, /directory_open_failed: 'err\.directoryOpenFailed'/)
  assert.match(source, /'local\.browseDirsHint': '在系统文件管理器中打开本机目录。/)
})

test('Client distinguishes request types, warns about duplicate workspace titles, and places receiving controls before storage settings', async () => {
  const { source } = await loadClientFactory()
  assert.match(source, /'incoming\.syncTitle': '需要你确认的持续同步请求'/)
  assert.match(source, /'incoming\.returnTitle': '需要你确认的回传请求'/)
  assert.match(source, /function incomingRequestKind\(request\)[\s\S]{0,520}return 'sync'[\s\S]{0,300}return 'return'[\s\S]{0,120}return 'migration'/)
  assert.match(source, /const incomingHeading = incomingKind === 'sync'[\s\S]{0,260}incomingKind === 'return' \? t\('incoming\.returnTitle'\) : t\('incoming\.title'\)/)
  assert.match(source, /h\('h2', null, incomingHeading\)/)
  assert.match(source, /const focusedIncoming = incomingRequests\.find\(request => request\.status === 'awaiting_user'\)/)
  assert.match(source, /awaiting && !plan\.syncProposal \? h\('div', \{ className: 'dsh-lanm-hint' \}, t\('incoming\.phase1Note'\)\) : null/, 'continuous sync does not show the one-shot migration phase note')
  assert.match(source, /function duplicateWorkspaceTitles\(plan\)/)
  assert.match(source, /const ambiguousDefaults = continuous && duplicateWorkspaceTitles\(request\.plan\)\.length > 0/)
  assert.match(source, /const selected = !continuous \|\| \(!ambiguousDefaults && workspace\.workspaceId === firstWorkspaceId\)/, 'duplicate titles prevent an automatic continuous-sync selection')
  assert.match(source, /awaiting && duplicateTitles\.length > 0[\s\S]{0,180}incoming\.duplicateTitles/)
  assert.match(source, /duplicateTitle: duplicateTitles\.includes\(workspace\.title\)/)
  assert.match(source, /duplicateTitle \? h\(Badge, \{ tone: 'warn' \}, t\('incoming\.duplicateTitleBadge'\)\)/)
  assert.match(source, /plan\.syncProposal && selectionSummary\.workspaces > 0 && selectionSummary\.missingSessions > 0[\s\S]{0,180}sync\.missingSessions/)
  assert.equal((source.match(/const localListening = active/g) || []).length, 1, 'listening controls are defined once')
  assert.match(source, /const localListening = active[\s\S]{0,8000}const localCard = h\('div', \{ className: 'dsh-lanm-card' \}/)
  assert.match(source, /const localCard = h\('div', \{ className: 'dsh-lanm-card' \},[\s\S]{0,2000}localListening,\s*data\.paths \? h\('div', \{ className: 'dsh-lanm-storage-settings' \}/, 'receiving and pairing controls render above directory settings')
})

test('Client M2/M3 UI exposes cutover controls, device-prefixed paths, highlighted sync buttons and a feature-aware chain', async () => {
  const { loaded, source } = await loadClientFactory()
  assert.match(source, /requestCutover: syncId => call\('requestCutover', \{ syncId \}\)/)
  assert.match(source, /setCutoverDecision: \(syncId, approve\) => call\('setCutoverDecision', \{ syncId, approve \}\)/)
  assert.match(source, /cancelCutover: syncId => call\('cancelCutover', \{ syncId \}\)/)
  assert.match(source, /className: 'dsh-lanm-btn dsh-lanm-btn-highlight', disabled: !!busy \|\| receiverLocked \|\| syncActive,[\s\S]{0,220}sendRequest\(pair\.pairingId, \{ continuous: true \}\)/, 'sync proposal button stays highlighted')
  assert.match(source, /className: 'dsh-lanm-btn dsh-lanm-btn-highlight', disabled: pauseDisabled,[\s\S]{0,260}api\.setSyncPaused/, 'pause/resume button stays highlighted')
  assert.match(source, /api\.requestCutover\(rel\.syncId\)/, 'source card can request cutover')
  assert.match(source, /api\.setCutoverDecision\(rel\.syncId, true\)/, 'target card can approve takeover')
  assert.match(source, /api\.setCutoverDecision\(rel\.syncId, false\)/, 'target card can reject takeover')
  assert.match(source, /api\.cancelCutover\(rel\.syncId\)/, 'source card can cancel or clear a cutover')
  assert.match(source, /rel\.pendingBatch \|\| \(Number\(rel\.batchSeq\) \|\| 0\) < 1/, 'cutover request is disabled while a pending batch awaits confirmation')
  assert.match(source, /sync\.cutover\.pendingBatchHint/, 'the disabled request button explains the pending batch')
  assert.match(source, /setActionError\(\{ \.\.\.errorFrom\(caught\), action: id \}\)/, 'failed actions remember which control produced the error')
  assert.match(source, /const cutoverActionError = actionError && String\(actionError\.action \|\| ''\)\.startsWith\('cutover'\)/, 'cutover errors are resolved for inline display')
  assert.match(source, /cutoverActionError \? h\('div', \{ className: 'dsh-lanm-alert dsh-lanm-alert-error', role: 'alert' \},[\s\S]{0,500}errorText\(cutoverActionError\)/, 'cutover errors are shown beside the cutover buttons')
  assert.match(source, /generalActionError \|\| loadError \? h\('div', \{ className: 'dsh-lanm-alert dsh-lanm-alert-error', role: 'alert' \}/, 'general action errors still render globally')
  assert.match(source, /sync\.ownershipValue/, 'ownership generation and direction are rendered')
  assert.match(source, /sourceDeviceName \|\| '—'\} · \$\{rel\.sourceRoot \|\| '—'\}/, 'source path is prefixed with the source device')
  assert.match(source, /targetDeviceName \|\| '—'\} · \$\{rel\.targetRoot \|\| '—'\}/, 'target path is prefixed with the local or target device')
  assert.match(source, /sync\.sourcePathLabel/, 'device-prefixed path labels are rendered')
  assert.match(source, /sync\.cutover\.receiptTarget/, 'fenced old-source receipt is rendered')
  assert.match(source, /const peerOnline = rel\.peerOnline === true/, 'peer online state is read from the sync state')
  assert.match(source, /const peerOffline = rel\.peerOnline === false/, 'peer offline state is read from the sync state')
  assert.match(source, /sync\.peerOfflineTitle/, 'offline peer explanation is rendered')
  assert.match(source, /sync\.peerStatusTarget/, 'target availability row is rendered on the source card')
  assert.match(source, /sync\.peerStatusSource/, 'source availability row is rendered on the target card')
  assert.match(source, /sync\.peerLastSeen/, 'last authenticated contact time is rendered')
  assert.match(source, /sync\.peerPaused/, 'online-but-paused peer state is rendered')
  assert.match(source, /\.dsh-lanm-peer-paused \{[^}]*background: var\(--lanm-accent-soft\)[^}]*color: var\(--lanm-accent\)/, 'online-but-paused peer hint uses the persistent highlight style')
  assert.match(source, /className: 'dsh-lanm-peer-paused', role: 'status'[\s\S]{0,180}sync\.peerPaused/, 'online-but-paused peer text is rendered in the highlighted status box')
  assert.match(source, /sync\.peerUnknownBody/, 'unknown liveness state explains the upgrade/brief heartbeat gap')
  assert.match(source, /sessionNotice\.feature/, 'a second paragraph after the session notice summarizes migration and warm standby')
  assert.match(source, /sync\.flowDirection/, 'the flow card states the warm-standby direction')
  assert.match(source, /localFlow\.syncMode[\s\S]{0,420}sync\.direction\.localToPeer/, 'the flow direction switches with the local source/target role')
  assert.match(source, /sync\.sourceKeepTargetTitle/, 'source card uses a specific standby-target instruction')
  assert.match(source, /sync\.targetKeepStandbyTitle/, 'target card uses a specific read-only standby instruction')
  assert.match(source, /dsh-lanm-sync-badges/, 'the two right-hand badges share a fixed layout')
  assert.match(source, /grid-template-columns: repeat\(2, 124px\)/, 'online and sync badges have identical fixed widths')
  assert.match(source, /className: 'dsh-lanm-section-title-row' \},\s*h\('h2', null, t\('sync\.title'\)\)\)/, 'the sync section title no longer repeats the two status badges')
  assert.match(source, /sync\.concepts\.ownership/, 'ownership generation meaning is explained in the sync card')
  assert.match(source, /sync\.concepts\.cutover/, 'cutover and rollback meaning is explained in the sync card')
  assert.match(source, /sync\.concepts\.direction/, 'direction-flipped meaning is explained in the sync card')

  let dicts = null
  const plugin = loaded.factory(() => ({}))
  plugin.apply({
    locale: {
      register(ns, value) { dicts = value; return () => {} },
      bind() { return key => key },
      getLocale() { return { id: 'zh' } },
      subscribe() { return () => {} },
    },
    effect(fn) { fn() },
    slots: { inject(name, callback) { callback() }, register() { return () => {} } },
    connection: { rpc: { call() { throw new Error('not called while registering') } } },
  })
  assert.match(dicts.zh['sync.cutover.pendingTarget'], /批准/)
  assert.match(dicts.en['sync.cutover.approvedSource'], /final delta/i)
  assert.match(dicts.zh['sync.cutover.receiptTarget'], /隔离/)
  assert.match(dicts.en['sync.cutover.pendingBatchHint'], /waiting/i)
  assert.match(dicts.zh['sync.cutover.pendingBatchHint'], /等待目标端确认/)
  assert.match(dicts.en['sync.status.offline'], /offline/i)
  assert.match(dicts.zh['sync.status.offline'], /离线/)
  assert.match(dicts.en['sync.peerOfflineSourceBody'], /not counted as synced/i)
  assert.match(dicts.zh['sync.peerOfflineTargetBody'], /只读待命/)
  assert.match(dicts.zh['sessionNotice.feature'], /持续热备/)
  assert.match(dicts.en['sessionNotice.feature'], /Rollback is another approved cutover/i)
  assert.match(dicts.zh['sync.sourceKeepTargetBody'], /目标端离线时，本机变更会留在本地等待/)
  assert.match(dicts.zh['sync.targetKeepStandbyBody'], /所有权翻转完成前，本机绝不能开始写入/)
  assert.match(dicts.zh['sync.concepts.direction'], /方向已翻转/)
  assert.match(dicts.zh['sync.hint.syncSource'], /当前功能：持续热备源端/)
  assert.equal(dicts.zh['sync.direction.localToPeer'], '本机 → 对端')
  assert.equal(dicts.en['sync.direction.peerToLocal'], 'peer → this machine')

  const start = source.indexOf('const FLOW_ACTIVE_STATUSES')
  const end = source.indexOf('function Icon(', start)
  const sandbox = {}
  vm.runInNewContext(source.slice(start, end), sandbox, { filename: 'flow-helper.js' })
  const derive = overrides => sandbox.deriveLocalFlow({
    data: { listener: {} }, active: true,
    incomingPairings: [], outgoingPairings: [], trustedPairings: [],
    incomingRequests: [], outgoingRequests: [], transfers: [],
    ...overrides,
  })
  const states = flow => Array.from(flow.steps, step => step.state)
  const labels = flow => Array.from(flow.steps, step => step.labelKey)
  const syncProposal = { migrationId: 'sync-plan', syncProposal: { version: 1 }, senderDevice: { name: 'Peer-PC' } }
  const sourceProposal = derive({
    outgoingRequests: [{ requestId: 'sync-req', status: 'pending_target', plan: syncProposal, target: { device: { name: 'Peer-PC' } }, createdAt: '2026-12-30T00:00:00Z' }],
  })
  assert.equal(sourceProposal.syncMode, true)
  assert.equal(sourceProposal.mode, 'sync-proposal-source')
  assert.equal(sourceProposal.role, 'sender')
  assert.equal(sourceProposal.guideTitleKey, 'guide.syncTitle')
  assert.equal(sourceProposal.guideHintKey, 'sync.hint.proposalSource')
  assert.deepEqual(states(sourceProposal), ['done', 'done', 'current', 'pending', 'pending'])
  assert.deepEqual(labels(sourceProposal), ['flow.step.pair', 'flow.step.sendSyncProposal', 'flow.step.syncApproved', 'flow.step.startStandby', 'flow.step.standbyEstablished'])

  const targetProposal = derive({
    incomingRequests: [{ requestId: 'sync-req', status: 'awaiting_user', plan: syncProposal, receivedAt: '2026-12-30T00:00:00Z' }],
  })
  assert.equal(targetProposal.mode, 'sync-proposal-target')
  assert.equal(targetProposal.role, 'receiver')
  assert.equal(targetProposal.guideTitleKey, 'guide.syncTitle')
  assert.equal(targetProposal.guideHintKey, 'sync.hint.proposalTarget')
  assert.deepEqual(states(targetProposal), ['done', 'done', 'current', 'pending', 'pending'])

  const activeSource = derive({
    sync: { outgoing: { status: 'synced', target: { name: 'Peer-PC' }, targetDevice: 'Peer-PC', batchSeq: 3, ownershipGeneration: 1 } },
  })
  assert.equal(activeSource.mode, 'sync-source')
  assert.equal(activeSource.lockNoteKey, 'sync.lockSource')
  assert.equal(activeSource.guideHintKey, 'sync.hint.syncSource')
  assert.deepEqual(states(activeSource), ['done', 'done', 'done', 'current', 'pending'])

  const activeTarget = derive({
    sync: { incoming: { status: 'ready', sourceDevice: 'Peer-PC', ownershipGeneration: 1 } },
  })
  assert.equal(activeTarget.mode, 'sync-target')
  assert.equal(activeTarget.lockNoteKey, 'sync.lockTarget')
  assert.equal(activeTarget.guideHintKey, 'sync.hint.syncTarget')
  assert.deepEqual(states(activeTarget), ['done', 'done', 'done', 'current', 'pending'])

  const cutSource = derive({
    sync: { outgoing: { status: 'synced', cutover: { state: 'pending', requestId: 'cut-1', generation: 2 } } },
  })
  assert.equal(cutSource.mode, 'cutover-source')
  assert.equal(cutSource.guideTitleKey, 'guide.cutoverTitle')
  assert.equal(cutSource.guideHintKey, 'sync.hint.cutoverSource')
  assert.deepEqual(states(cutSource), ['done', 'done', 'done', 'current', 'pending'])

  const cutSourceFailed = derive({
    sync: { outgoing: { status: 'dirty', cutover: { state: 'failed', requestId: 'cut-1', generation: 2, lastError: { message: 'verify failed' } } } },
  })
  assert.equal(cutSourceFailed.error.key, 'sync.cutover.failedSource')
  assert.deepEqual(states(cutSourceFailed), ['done', 'done', 'done', 'pending', 'error'])

  const cutTarget = derive({
    sync: { incoming: { status: 'ready', cutover: { state: 'approved', requestId: 'cut-1', generation: 2 } } },
  })
  assert.equal(cutTarget.mode, 'cutover-target')
  assert.equal(cutTarget.guideHintKey, 'sync.hint.cutoverTarget')
  assert.deepEqual(states(cutTarget), ['done', 'done', 'done', 'done', 'current'])

  const reverseTarget = derive({
    sync: { incoming: { status: 'ready', sourceDevice: 'Peer-PC', fenced: true, fenceActive: true, cutoverReceipt: { requestId: 'cut-1', generation: 2, completedAt: '2026-12-30T00:00:00Z' } } },
  })
  assert.equal(reverseTarget.mode, 'reverse-target')
  assert.equal(reverseTarget.guideTitleKey, 'guide.reverseTitle')
  assert.equal(reverseTarget.roleLabelKey, 'sync.roleTargetFenced')
  assert.equal(reverseTarget.guideHintKey, 'sync.hint.reverseTarget')
  assert.deepEqual(states(reverseTarget), ['done', 'done', 'done', 'done', 'current'])
  assert.match(dicts.en[reverseTarget.roleDescKey], /fenced/i)

  const reverseSource = derive({
    sync: { outgoing: { status: 'synced', lastSuccessAt: '2026-12-30T00:02:00Z', cutoverReceipt: { requestId: 'cut-1', generation: 2, completedAt: '2026-12-30T00:00:00Z' } } },
  })
  assert.equal(reverseSource.mode, 'reverse-source')
  assert.equal(reverseSource.guideTitleKey, 'guide.reverseTitle')
  assert.equal(reverseSource.roleLabelKey, 'sync.roleSourceAfterFlip')
  assert.equal(reverseSource.guideHintKey, 'sync.hint.reverseSource')
  assert.deepEqual(states(reverseSource), ['done', 'done', 'done', 'done', 'current'])
  assert.equal(sourceProposal.lockNoteKey, 'sync.lockSource')
  assert.equal(targetProposal.lockNoteKey, 'sync.lockTarget')
})

test('Continuous sync allows multiple differently titled workspaces while active pairing controls are consolidated', async () => {
  const { source } = await loadClientFactory()
  assert.match(source, /'sync\.proposalHint': '持续同步提议：可批准一个或多个工作区/, 'sync hint explains multi-workspace selection and same-title exclusion')
  assert.match(source, /const clicked = request\.plan\.workspaces\.find\(candidate => candidate\.workspaceId === workspaceId\)/)
  assert.match(source, /const clickedTitle = String\(clicked\?\.title \|\| ''\)/)
  assert.match(source, /checked === true && sameTitle \? false : existing\.included === true/, 'clicking a same-titled workspace preserves other differently titled selections')
  assert.match(source, /missingSessions: workspaces - workspacesWithSessions/, 'client counts selected workspaces without history')
  assert.match(source, /sync\.missingSessions/)
  assert.match(source, /'sync\.workspacesTitle': '此关系中的工作区与路径'/)
  assert.match(source, /'sync\.multiWorkspaceTitle': '\{count\} 个工作区'/)
  assert.match(source, /const syncWorkspaces = Array\.isArray\(rel\.workspaces\)/)
  assert.match(source, /const cutoverSupported = rel\.cutoverSupported !== false/)
  assert.doesNotMatch(source, /cutoverSupported = rel\.cutoverSupported !== false && !multiWorkspace/, 'multi-workspace relationships can request and approve cutover')
  assert.match(source, /sync\.cutover\.multiTogether/)
  assert.match(source, /'sync\.cutover\.multiTogether': '多工作区关系会整体切换/)
  assert.match(source, /const pairLayoutIntegrated = active \|\| localFlow\.locked \|\| pendingPairings\.length > 0/)
  assert.match(source, /const listenActionButton = active/)
  assert.match(source, /pairLayoutIntegrated \? listenActionButton : null/)
  assert.match(source, /pairLayoutIntegrated \? pendingPairActionButtons : null/)
  assert.match(source, /integratedPairInfo,/)
  assert.match(source, /const pairRequestsSection = !pairLayoutIntegrated &&/)
  assert.match(source, /pairLayoutIntegrated \? null : h\('div', \{ className: 'dsh-lanm-btn-row' \}, listenActionButton\)/, 'idle layout keeps the listener button in the local card')
  assert.match(source, /pairLayoutIntegrated \? null : listenActionButton/, 'active layout removes the duplicate start button from the local card')
})

test('Client places the source-snapshot quiesce notice beside the active standby warning', async () => {
  const { source } = await loadClientFactory()
  const syncStart = source.indexOf('const syncSection = !syncActive ? null : (() => {')
  const renderStart = source.indexOf("return h('div', { className: 'dsh-lanm-root'", syncStart)
  assert.ok(syncStart > 0 && renderStart > syncStart)
  const sync = source.slice(syncStart, renderStart)
  assert.match(sync, /const syncQuiesceNotice = quiesce && quiesce\.active/)
  assert.match(sync, /dsh-lanm-sync-warning-row\$\{syncQuiesceNotice \? ' is-paired' : ''\}/)
  assert.match(sync, /dsh-lanm-sync-warning[\s\S]{0,900}syncQuiesceNotice\)/, 'the snapshot notice is the second alert in the paired warning row')
  assert.match(source, /\.dsh-lanm-sync-warning-row\.is-paired \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); \}/, 'the active standby warning and snapshot notice sit side by side')
  assert.match(source, /\.dsh-lanm-sync-warning-row > \.dsh-lanm-alert \{ margin-top: 0; \}/, 'both alerts align at the same indent inside the row')
  const render = source.slice(renderStart)
  assert.match(render, /quiesce && quiesce\.active && !syncActive \?/, 'one-shot snapshots keep the fallback notice at the top, without duplicating it during standby')
  assert.equal((render.match(/t\('jobs\.quiesceTitle'\)/g) || []).length, 1)
})

test('Client polls a light state, reuses cached inventory, and pauses polling while the panel is hidden', async () => {
  const { source } = await loadClientFactory()
  assert.match(source, /let cachedInventory = null/)
  assert.match(source, /state: options => call\('state', \{ options: options \|\| \{\} \}\)/, 'state options use the gateway parameter name')
  assert.match(source, /includeInventory: false,\s*inventoryFinishedAt: cachedInventory\?\.finishedAt \?\? null,/)
  assert.match(source, /if \(next\.inventory === undefined\) next\.inventory = cachedInventory\s*else cachedInventory = next\.inventory \?\? null/)
  assert.equal(/await api\.state\(\)/.test(source), false, 'routine polling no longer retransmits the full inventory')
  assert.match(source, /new IntersectionObserver\(entries =>/)
  assert.match(source, /if \(nextVisible === visible\) return/)
  assert.match(source, /if \(!cancelled && visible\) timer = setTimeout\(poll, 1000\)/)
})

test('Client highlights the sync summary, never-synced state and current batch, and shows the plugin version', async () => {
  const { source } = await loadClientFactory()
  assert.match(source, /className: 'dsh-lanm-sync-summary', role: 'status'/)
  assert.match(source, /dsh-lanm-sync-summary-item is-counts[\s\S]{0,180}sync\.counts/)
  assert.match(source, /dsh-lanm-sync-summary-item \$\{rel\.lastSuccessAt \? 'is-success' : 'is-never'\}/)
  assert.match(source, /dsh-lanm-sync-summary-item is-progress[\s\S]{0,80}progressText/)
  assert.match(source, /\.dsh-lanm-sync-summary-item\.is-never \{[^}]*state-warn-primary/)
  assert.match(source, /\.dsh-lanm-sync-summary-item\.is-progress \{[^}]*brand-primary/)
  assert.match(source, /\.dsh-lanm-plugin-version \{[^}]*font-size: 12px/)
  assert.match(source, /data\.pluginVersion \? h\('span', \{ className: 'dsh-lanm-plugin-version' \}, `v\$\{data\.pluginVersion\}`\) : null/)
})

test('Client lists matched source and target details beside the remove control and requires explicit confirmation', async () => {
  const { source } = await loadClientFactory()
  assert.match(source, /const \[removeConfirmSyncId, setRemoveConfirmSyncId\] = useState\(''\)/)
  assert.match(source, /className: 'dsh-lanm-remove-zone'/)
  assert.match(source, /sync\.removeZone\.title/)
  assert.match(source, /sync\.removeZone\.meta[\s\S]{0,260}sync\.ownershipValue/)
  assert.match(source, /dsh-lanm-remove-node is-source[\s\S]{0,320}workspace\.sourceTitle[\s\S]{0,160}sourceDeviceName[\s\S]{0,120}workspace\.sourceRoot/)
  assert.match(source, /dsh-lanm-remove-node is-target[\s\S]{0,320}workspace\.targetTitle[\s\S]{0,160}targetDeviceName[\s\S]{0,120}workspace\.targetRoot/)
  assert.match(source, /sync\.removeZone\.sessions[\s\S]{0,60}workspace\.sessionCount/)
  assert.match(source, /sync\.removeZone\.unmapped/)
  assert.match(source, /sync\.removeZone\.noteScope/)
  assert.match(source, /sync\.removeZone\.noteNoRetry/)
  assert.match(source, /onClick: \(\) => setRemoveConfirmSyncId\(rel\.syncId\)/)
  assert.equal(/onClick: \(\) => runAction\(`syncRemove:\$\{rel\.syncId\}`, \(\) => api\.removeSync\(rel\.syncId\)[\s\S]{0,80}t\('sync\.remove'\)/.test(source), false, 'the remove button no longer deletes on first click')
  assert.match(source, /removeConfirmSyncId === rel\.syncId\s*\?\s*h\('div', \{ className: 'dsh-lanm-remove-confirm', role: 'alert' \}/)
  assert.match(source, /setRemoveConfirmSyncId\(''\)[\s\S]{0,140}t\('sync\.removeZone\.cancel'\)/)
  assert.match(source, /runAction\(`syncRemove:\$\{rel\.syncId\}`, \(\) => api\.removeSync\(rel\.syncId\), 'notice\.syncRemoved', \(\) => setRemoveConfirmSyncId\(''\)\)/)
})

test('Client shows local and pairing hardware binding hashes and warns when the hardware UUID changes', async () => {
  const { source } = await loadClientFactory()
  assert.match(source, /'local\.hardware': 'Hardware binding \(SHA-256\)'/)
  assert.match(source, /'local\.hardware': '硬件序列绑定（SHA-256）'/)
  assert.match(source, /t\('local\.hardware'\)[\s\S]{0,220}data\.device\.hardwareId/)
  assert.match(source, /data\.device\.hardwareChanged \? h\('p', \{ className: 'dsh-lanm-hardware-warn' \}/)
  assert.match(source, /t\('pendingPairs\.hardware'\)[\s\S]{0,220}pair\.peer\.device\.hardwareId/)
  assert.match(source, /\.dsh-lanm-hardware-warn \{[^}]*state-warn-primary/)
  assert.match(source, /t\('local\.hardwareChanged'\)/)
})

test('Client labels sync errors with their time and never lets one stuck state poll stop refresh', async () => {
  const { source } = await loadClientFactory()
  assert.match(source, /'sync\.lastError': 'Sync error \{code\} · \{time\}: \{message\}'/)
  assert.match(source, /'sync\.lastError': '同步错误 \{code\}（\{time\}）：\{message\}'/)
  assert.match(source, /time: rel\.lastError\.at \? formatDateTime\(rel\.lastError\.at\) : ''/)
  assert.match(source, /Promise\.race\(\[\s*api\.state\(\{/)
  assert.match(source, /setTimeout\(\(\) => resolve\(null\), 8000\)/)
  assert.match(source, /if \(timeoutId !== null\) \{ clearTimeout\(timeoutId\); timeoutId = null \}/)
  assert.match(source, /if \(next === null\) return/)
})

test('Client sync panel exposes phase, stage, counts and elapsed progress with an animated indeterminate bar', async () => {
  const { source } = await loadClientFactory()
  for (const key of [
    'freezing', 'snapshotting', 'uploading', 'receiving', 'verifying', 'materializing',
    'backup', 'files', 'attachments', 'sessions', 'commit', 'waiting',
  ]) {
    assert.match(source, new RegExp(`'sync\\.progress\\.${key}'`), `missing progress title ${key}`)
  }
  assert.match(source, /phase === 'freezing'/)
  assert.match(source, /stage === 'sessions'/)
  assert.match(source, /progressView\.percent !== null/)
  assert.match(source, /dsh-lanm-sync-progress/)
  assert.match(source, /dsh-lanm-progress-track\$\{progressView\.percent === null \? ' is-indeterminate' : ''\}/)
  assert.match(source, /@keyframes dsh-lanm-indeterminate/)
  assert.match(source, /syncProgressView\(progress\)/)
})

test('Client automatically pages an opened synced target session through its complete history', async t => {
  const source = await readFile(join(packageRoot, 'client.js'), 'utf8')
  let loaded = null
  const sandbox = {
    window: { __ModuleLoader__: { load(entry) { loaded = entry } } },
    document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    console,
    setTimeout,
    clearTimeout,
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  const plugin = loaded.factory(() => ({}))
  const tail = [
    { type: 'event', event: { type: 'user/message', seq: 1000, data: { turn: 135 } } },
    { type: 'event', event: { type: 'deliverables/presented', seq: 1001, data: { turn: 135, files: [{ path: 'report.xlsx' }] } } },
  ]
  const historyPages = [
    [{ type: 'event', event: { type: 'turn/start', seq: 800, data: { turn: 120 } } }],
    [{ type: 'event', event: { type: 'turn/start', seq: 400, data: { turn: 100 } } }],
    [
      { type: 'event', event: { type: 'turn/start', seq: 0, data: { turn: 1 } } },
      {
        type: 'event',
        event: {
          type: 'deliverables/presented', seq: 1,
          data: { turn: 1, files: [{ path: 'README.md' }, { path: 'PROGRESS.md' }, { path: 'report.xlsx' }] },
        },
      },
    ],
  ]
  let entries = [...tail]
  let queue = historyPages.map(page => [...page])
  let hasMore = true
  let loadingOlder = false
  let loadOlderCalls = 0
  let loadThroughCalls = 0
  let notify = () => {}
  const eventSource = {
    getSnapshot() { return { entries, hasMore, revision: loadOlderCalls } },
    subscribe(listener) {
      notify = listener
      return () => { if (notify === listener) notify = () => {} }
    },
  }
  const session = {
    getSnapshot() {
      return { openState: 'open', hasMore, loadingOlder, historyLoadStatus: 'idle' }
    },
    async loadThrough() { loadThroughCalls += 1 },
    loadOlder() {
      loadOlderCalls += 1
      assert.equal(loadingOlder, false, 'the next older page is requested only after the previous page settles')
      if (queue.length === 0) {
        hasMore = false
        return Promise.resolve()
      }
      loadingOlder = true
      notify()
      return new Promise(resolve => {
        setTimeout(() => {
          entries = [...queue.shift(), ...entries]
          hasMore = queue.length > 0
          loadingOlder = false
          notify()
          resolve()
        }, 15)
      })
    },
  }
  const binding = { eventSource, session }
  const cleanups = []
  t.after(() => { for (const cleanup of cleanups) cleanup() })
  const state = {
    sync: { incoming: { workspaces: [{ targetSessionIds: ['session-synced-target'] }] } },
  }
  plugin.apply({
    locale: {
      register() { return () => {} },
      bind() { return key => key },
      getLocale() { return { id: 'zh' } },
      subscribe() { return () => {} },
    },
    effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup) },
    slots: { inject(name, callback) { callback() }, register() { return () => {} } },
    connection: { rpc: { async call() { return { ok: true, value: state } } } },
    sessions: { binding(id) { return id === 'session-synced-target' ? binding : undefined } },
  })
  for (let i = 0; i < 100 && !(loadOlderCalls === 3 && !hasMore); i += 1) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(loadOlderCalls, 3, 'automatic pagination loaded the three older pages in sequence')
  assert.equal(loadThroughCalls, 0, 'the giant one-shot jump loader is not used')
  assert.equal(entries[0].event.seq, 0)
  assert.ok(entries.some(entry => entry.event.type === 'deliverables/presented'
    && entry.event.data.files.length === 3), 'old multi-file deliveries are in the loaded window')

  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(loadOlderCalls, 3, 'exhausted history triggers no further pages')
  // DSH buffers older pages when the conversation facet is released and the
  // same retained binding later reopens. Auto-pagination must run again then.
  entries = entries.slice(-tail.length)
  queue = historyPages.map(page => [...page])
  hasMore = true
  notify()
  for (let i = 0; i < 100 && !(loadOlderCalls === 6 && !hasMore); i += 1) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(loadOlderCalls, 6, 'a buffered then reopened target session pages its history again')
  assert.equal(loadThroughCalls, 0)
  assert.equal(entries[0].event.seq, 0)
})

test('Client stops automatic history paging when an older page makes no progress', async t => {
  const source = await readFile(join(packageRoot, 'client.js'), 'utf8')
  let loaded = null
  const sandbox = {
    window: { __ModuleLoader__: { load(entry) { loaded = entry } } },
    document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    console,
    setTimeout,
    clearTimeout,
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  const plugin = loaded.factory(() => ({}))
  const entries = [
    { type: 'event', event: { type: 'user/message', seq: 100, data: { turn: 20 } } },
  ]
  let loadingOlder = false
  let loadOlderCalls = 0
  let notify = () => {}
  const eventSource = {
    getSnapshot() { return { entries, hasMore: true, revision: loadOlderCalls } },
    subscribe(listener) {
      notify = listener
      return () => { if (notify === listener) notify = () => {} }
    },
  }
  const session = {
    getSnapshot() {
      return { openState: 'open', hasMore: true, loadingOlder, historyLoadStatus: 'idle' }
    },
    loadOlder() {
      loadOlderCalls += 1
      loadingOlder = true
      notify()
      return new Promise(resolve => {
        setTimeout(() => {
          loadingOlder = false
          notify()
          resolve()
        }, 20)
      })
    },
  }
  const binding = { eventSource, session }
  const cleanups = []
  t.after(() => { for (const cleanup of cleanups) cleanup() })
  const state = {
    sync: { incoming: { workspaces: [{ targetSessionIds: ['session-synced-target'] }] } },
  }
  plugin.apply({
    locale: {
      register() { return () => {} },
      bind() { return key => key },
      getLocale() { return { id: 'zh' } },
      subscribe() { return () => {} },
    },
    effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup) },
    slots: { inject(name, callback) { callback() }, register() { return () => {} } },
    connection: { rpc: { async call() { return { ok: true, value: state } } } },
    sessions: { binding(id) { return id === 'session-synced-target' ? binding : undefined } },
  })
  for (let i = 0; i < 50 && loadOlderCalls === 0; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(loadOlderCalls, 1, 'one empty page was requested')
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(loadOlderCalls, 1, 'a page that does not move the first event stops automatic retries')
})

test('Client retries an errored older page with backoff and completes automatic history paging', async t => {
  const source = await readFile(join(packageRoot, 'client.js'), 'utf8')
  let loaded = null
  let now = Date.now()
  const RealDate = Date
  class FakeDate extends RealDate {
    constructor(...args) { super(...(args.length ? args : [now])) }
    static now() { return now }
  }
  const sandbox = {
    window: { __ModuleLoader__: { load(entry) { loaded = entry } } },
    document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    console,
    setTimeout,
    clearTimeout,
    Date: FakeDate,
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  const plugin = loaded.factory(() => ({}))
  const tail = [{ type: 'event', event: { type: 'user/message', seq: 100, data: { turn: 20 } } }]
  const older = [
    { type: 'event', event: { type: 'turn/start', seq: 0, data: { turn: 1 } } },
    { type: 'event', event: { type: 'deliverables/presented', seq: 1, data: { turn: 1, files: [{ path: 'a' }, { path: 'b' }, { path: 'c' }] } } },
  ]
  let entries = [...tail]
  let hasMore = true
  let loadingOlder = false
  let historyLoadStatus = 'idle'
  let loadOlderCalls = 0
  let notify = () => {}
  const eventSource = {
    getSnapshot() { return { entries, hasMore, revision: loadOlderCalls } },
    subscribe(listener) { notify = listener; return () => { if (notify === listener) notify = () => {} } },
  }
  const session = {
    getSnapshot() { return { openState: 'open', hasMore, loadingOlder, historyLoadStatus } },
    loadOlder() {
      loadOlderCalls += 1
      loadingOlder = true
      historyLoadStatus = 'loading'
      notify()
      return new Promise(resolve => setTimeout(() => {
        loadingOlder = false
        if (loadOlderCalls <= 2) {
          historyLoadStatus = 'error'
          notify()
          resolve()
          return
        }
        entries = [...older, ...entries]
        hasMore = false
        historyLoadStatus = 'idle'
        notify()
        resolve()
      }, 5))
    },
  }
  const binding = { eventSource, session }
  const cleanups = []
  t.after(() => { for (const cleanup of cleanups) cleanup() })
  const state = { sync: { incoming: { workspaces: [{ targetSessionIds: ['session-synced-target'] }] } } }
  plugin.apply({
    locale: {
      register() { return () => {} },
      bind() { return key => key },
      getLocale() { return { id: 'zh' } },
      subscribe() { return () => {} },
    },
    effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup) },
    slots: { inject(name, callback) { callback() }, register() { return () => {} } },
    connection: { rpc: { async call() { return { ok: true, value: state } } } },
    sessions: { binding(id) { return id === 'session-synced-target' ? binding : undefined } },
  })
  for (let i = 0; i < 100 && !(loadOlderCalls === 2 && historyLoadStatus === 'error'); i += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(loadOlderCalls, 2, 'one transient page error was retried once')
  assert.equal(historyLoadStatus, 'error')
  assert.deepEqual(entries, tail, 'the failed pages did not advance the loaded window')
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(loadOlderCalls, 2, 'the next retry waits for backoff instead of spinning')
  now += 60_000
  notify()
  for (let i = 0; i < 100 && !(loadOlderCalls === 3 && !hasMore); i += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(loadOlderCalls, 3, 'automatic paging resumed after the error backoff')
  assert.equal(historyLoadStatus, 'idle')
  assert.equal(entries[0].event.seq, 0)
  assert.equal(entries.some(entry => entry.event.type === 'deliverables/presented'), true,
    'older multi-file delivery events are loaded after recovery')
})

test('Client pauses automatic history paging without a retained conversation facet and resumes on return', async t => {
  const source = await readFile(join(packageRoot, 'client.js'), 'utf8')
  let loaded = null
  const visibilityListeners = []
  const sandbox = {
    window: { __ModuleLoader__: { load(entry) { loaded = entry } } },
    document: {
      visibilityState: 'visible',
      addEventListener(type, listener) { if (type === 'visibilitychange') visibilityListeners.push(listener) },
      removeEventListener() {},
    },
    console,
    setTimeout,
    clearTimeout,
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  const plugin = loaded.factory(() => ({}))
  const tail = [{ type: 'event', event: { type: 'user/message', seq: 100, data: { turn: 20 } } }]
  const page = [
    { type: 'event', event: { type: 'turn/start', seq: 0, data: { turn: 1 } } },
    { type: 'event', event: { type: 'deliverables/presented', seq: 1, data: { turn: 1, files: [{ path: 'a' }, { path: 'b' }] } } },
  ]
  let entries = [...tail]
  let hasMore = true
  let loadOlderCalls = 0
  let notify = () => {}
  let retainInfo = { retainedFacets: { conversation: 0 } }
  const eventSource = {
    getSnapshot() { return { entries, hasMore, revision: loadOlderCalls } },
    subscribe(listener) { notify = listener; return () => { if (notify === listener) notify = () => {} } },
  }
  const session = {
    getSnapshot() { return { openState: 'open', hasMore, loadingOlder: false, historyLoadStatus: 'idle' } },
    loadOlder() {
      loadOlderCalls += 1
      entries = [...page, ...entries]
      hasMore = false
      notify()
      return Promise.resolve()
    },
  }
  const binding = { eventSource, session }
  const cleanups = []
  t.after(() => { for (const cleanup of cleanups) cleanup() })
  const state = { sync: { incoming: { workspaces: [{ targetSessionIds: ['session-synced-target'] }] } } }
  plugin.apply({
    locale: {
      register() { return () => {} },
      bind() { return key => key },
      getLocale() { return { id: 'zh' } },
      subscribe() { return () => {} },
    },
    effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup) },
    slots: { inject(name, callback) { callback() }, register() { return () => {} } },
    connection: { rpc: { async call() { return { ok: true, value: state } } } },
    sessions: {
      binding(id) { return id === 'session-synced-target' ? binding : undefined },
      retainInfo() { return { getSnapshot() { return retainInfo } } },
    },
  })
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(loadOlderCalls, 0, 'a retained recent binding without a conversation view is not paged in the background')
  retainInfo = { retainedFacets: { conversation: 1 } }
  for (const listener of visibilityListeners) listener()
  for (let i = 0; i < 100 && loadOlderCalls === 0; i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(loadOlderCalls, 1, 'opening the conversation view resumes automatic paging')
  assert.equal(entries[0].event.seq, 0)

  // DSH releases the conversation facet when the user navigates away and
  // bufferOlder() replaces the loaded window with the tail page.
  retainInfo = { retainedFacets: { conversation: 0 } }
  entries = [...tail]
  hasMore = true
  notify()
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(loadOlderCalls, 1, 'no pages are requested while the conversation view is closed')
  retainInfo = { retainedFacets: { conversation: 1 } }
  for (const listener of visibilityListeners) listener()
  for (let i = 0; i < 100 && loadOlderCalls === 1; i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(loadOlderCalls, 2, 'returning to the conversation pages the buffered history again')
  assert.equal(entries[0].event.seq, 0)
})

test('Client leaves very large synced target histories to manual scrolling', async t => {
  const source = await readFile(join(packageRoot, 'client.js'), 'utf8')
  let loaded = null
  const sandbox = {
    window: { __ModuleLoader__: { load(entry) { loaded = entry } } },
    document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    console,
    setTimeout,
    clearTimeout,
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  const plugin = loaded.factory(() => ({}))
  const entries = [{ type: 'event', event: { type: 'user/message', seq: 60_000, data: { turn: 130 } } }]
  let loadOlderCalls = 0
  const eventSource = {
    getSnapshot() { return { entries, hasMore: true, revision: 0 } },
    subscribe() { return () => {} },
  }
  const session = {
    getSnapshot() { return { openState: 'open', hasMore: true, loadingOlder: false, historyLoadStatus: 'idle' } },
    loadOlder() {
      loadOlderCalls += 1
      return Promise.resolve()
    },
  }
  const binding = { eventSource, session }
  const cleanups = []
  t.after(() => { for (const cleanup of cleanups) cleanup() })
  const state = { sync: { incoming: { workspaces: [{ targetSessionIds: ['session-synced-target'] }] } } }
  plugin.apply({
    locale: {
      register() { return () => {} },
      bind() { return key => key },
      getLocale() { return { id: 'zh' } },
      subscribe() { return () => {} },
    },
    effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup) },
    slots: { inject(name, callback) { callback() }, register() { return () => {} } },
    connection: { rpc: { async call() { return { ok: true, value: state } } } },
    sessions: { binding(id) { return id === 'session-synced-target' ? binding : undefined } },
  })
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(loadOlderCalls, 0, 'a history whose tail page starts after 6,000 events is not auto-preloaded')
})

test('Client bounds automatic history paging to eight pages even when more history exists', async t => {
  const source = await readFile(join(packageRoot, 'client.js'), 'utf8')
  let loaded = null
  const sandbox = {
    window: { __ModuleLoader__: { load(entry) { loaded = entry } } },
    document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    console,
    setTimeout,
    clearTimeout,
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  const plugin = loaded.factory(() => ({}))
  let entries = [{ type: 'event', event: { type: 'user/message', seq: 100, data: { turn: 20 } } }]
  let hasMore = true
  let loadOlderCalls = 0
  let notify = () => {}
  const eventSource = {
    getSnapshot() { return { entries, hasMore, revision: loadOlderCalls } },
    subscribe(listener) { notify = listener; return () => { if (notify === listener) notify = () => {} } },
  }
  const session = {
    getSnapshot() { return { openState: 'open', hasMore, loadingOlder: false, historyLoadStatus: 'idle' } },
    loadOlder() {
      loadOlderCalls += 1
      entries = [{ type: 'event', event: { type: 'turn/start', seq: 100 - loadOlderCalls, data: { turn: 1 } } }, ...entries]
      hasMore = loadOlderCalls < 12
      notify()
      return Promise.resolve()
    },
  }
  const binding = { eventSource, session }
  const cleanups = []
  t.after(() => { for (const cleanup of cleanups) cleanup() })
  const state = { sync: { incoming: { workspaces: [{ targetSessionIds: ['session-synced-target'] }] } } }
  plugin.apply({
    locale: {
      register() { return () => {} },
      bind() { return key => key },
      getLocale() { return { id: 'zh' } },
      subscribe() { return () => {} },
    },
    effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup) },
    slots: { inject(name, callback) { callback() }, register() { return () => {} } },
    connection: { rpc: { async call() { return { ok: true, value: state } } } },
    sessions: { binding(id) { return id === 'session-synced-target' ? binding : undefined } },
  })
  for (let i = 0; i < 100 && loadOlderCalls < 8; i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(loadOlderCalls, 8, 'automatic pagination stops after eight pages and leaves the rest for manual scrolling')
  assert.equal(hasMore, true)
})

test('Client rebuilds a synced target conversation only for deliverables appended after its Turn ended', async t => {
  const source = await readFile(join(packageRoot, 'client.js'), 'utf8')
  let loaded = null
  const sandbox = {
    window: { __ModuleLoader__: { load(entry) { loaded = entry } } },
    document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    console,
    setTimeout,
    clearTimeout,
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  const plugin = loaded.factory(() => ({}))
  let entries = [
    { type: 'event', event: { type: 'turn/start', seq: 0, data: { turn: 1 } } },
    { type: 'event', event: { type: 'turn/end', seq: 1, data: { turn: 1 } } },
  ]
  let revision = 0
  let change = { kind: 'replace', entries: [...entries] }
  let notify = () => {}
  let subscribed = false
  const eventSource = {
    getSnapshot() { return { entries, hasMore: false, revision, change } },
    subscribe(listener) {
      notify = listener
      subscribed = true
      return () => {
        if (notify === listener) {
          notify = () => {}
          subscribed = false
        }
      }
    },
  }
  const append = (type, data) => {
    const event = { type, seq: entries.length, data }
    const entry = { type: 'event', event }
    entries = [...entries, entry]
    revision += 1
    change = { kind: 'append', entries: [entry] }
    notify()
  }
  let rebuilds = 0
  const binding = { eventSource }
  const cleanups = []
  t.after(() => { for (const cleanup of cleanups) cleanup() })
  const state = { sync: { incoming: { workspaces: [{ targetSessionIds: ['session-synced-target'] }] } } }
  plugin.apply({
    locale: {
      register() { return () => {} },
      bind() { return key => key },
      getLocale() { return { id: 'zh' } },
      subscribe() { return () => {} },
    },
    effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup) },
    slots: { inject(name, callback) { callback() }, register() { return () => {} } },
    connection: { rpc: { async call() { return { ok: true, value: state } } } },
    sessions: { binding(id) { return id === 'session-synced-target' ? binding : undefined } },
    uiConversation: {
      binding(id) {
        if (id !== 'session-synced-target') throw new Error(`unexpected session ${id}`)
        return { rebuild() { rebuilds += 1 } }
      },
    },
  })
  for (let i = 0; i < 100 && !subscribed; i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(subscribed, true, 'the synced target Session is watched')
  await new Promise(resolve => setTimeout(resolve, 30))

  // A normal declaration precedes turn/end and is part of the nodes DSH
  // materializes at the end of the Turn: no forced rebuild is needed.
  append('turn/start', { turn: 2 })
  append('deliverables/presented', { turn: 2, files: [] })
  append('turn/end', { turn: 2 })
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(rebuilds, 0, 'a declaration before turn/end does not rebuild the conversation')

  // A later declaration for the already-closed Turn cannot reach the built-in
  // TurnTailNodeView/AssistantNodeView subscriptions; rebuild this Session once
  // so its existing delivery card and closing-prose mentions read fresh data.
  append('deliverables/presented', { turn: 2, files: [] })
  for (let i = 0; i < 100 && rebuilds === 0; i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(rebuilds, 1, 'a post-turn declaration forces one conversation rebuild')

  notify()
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(rebuilds, 1, 'a repeated publication without a new declaration does not rebuild again')

  append('deliverables/presented', { turn: 2, files: [] })
  for (let i = 0; i < 100 && rebuilds < 2; i += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(rebuilds, 2, 'each new late declaration triggers a refresh')
})
