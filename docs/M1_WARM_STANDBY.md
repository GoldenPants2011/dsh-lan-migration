# M1 单向持续热备（warm standby）

最后更新：2026-12-31 · 插件版本：0.16.22 · 需要 DSH `^0.4.1-alpha.1` · 单工作区需两端 0.10.0+，多工作区持续同步需两端 0.12.0+

## 目标

在一次用户批准的迁移计划之上，把**一个或多个不同名称的源工作区**持续、单向地镜像到**待命目标端**：

- 源端是唯一写入方；目标端是用于将来切换的待命副本，**不会自动成为主端**。
- 普通文件的变更在正常 quiesce 屏障下捕获；非活动的历史会话在其他 Agent 运行时可以只追加事件后缀，不冻结 Host。
- 正在运行 Agent 的会话被热备批次跳过，等所有 Agent 空闲后的屏障批次追平。
- 每个 Host 同时只允许 **1 条持续同步关系**（只能 outgoing 或 incoming 之一）。0.12.0 起同一条关系可包含多个不同名工作区；同名工作区互斥，每个同名分组最多选择一个；每个所选工作区必须有历史会话且使用各自的目标路径。
- M1 不包含切换、负载均衡、双向合并或自动故障转移；这些属于 M2。

## 关系建立（enrollment）

1. 沿用既有配对：目标端开始接收并批准配对，源端扫描工作区并配对。
2. 源端点击“提议持续同步”：发送既有只读计划，额外带 `plan.syncProposal = { version: 1 }`。普通发送仍是不带该字段的只读计划。持续同步提议使用**全部已注册工作区**并剥离每个工作区上的 `returnSync` 历史回传收据；否则含收据的源端只会把回传工作区放进计划，且同步清单校验会以 `sync workspace with return metadata` 拒绝批次。普通一次性/回传计划仍按回传工作区过滤并保留收据。只读计划请求体与解密上限为 48 MiB（此前 2 MiB / 4 MiB 会让较大的工作区清单在发送阶段返回 HTTP 413）。
3. 目标端请求卡片可选择**一个或多个不同名**工作区，同名分组最多选择一个；每个所选工作区强制勾选“同时迁移历史会话”并分别填写目标路径；存在同名时客户端不自动预选任何工作区。`approveIncoming`、`startContinuousSync` 与目标端 `POST /v1/sync/enroll` 都会调用 `syncSelectedWorkspaces` 复核：至少一个工作区、每个有历史会话并勾选历史、同名分组最多一个（`sync_workspace_required`、`sync_duplicate_workspace_title`、`sync_sessions_required`）。
4. 源端点击“开始持续同步”：
   - 先把待建立意图（syncId、channelId、随机 pairKey、pairingId、requestId、planHash、target）原子写入 `<插件数据目录>/sync/enrollment.json`；
   - 用当前配对密钥加密 `pairKey`，`POST /v1/sync/enroll`（AAD 绑定 pairingId、requestId、syncId、channelId）；
   - 目标端解密后从 `pairKey` 派生持久方向密钥 `c2s`/`s2c`，保存 incoming 关系、独立 `keys.json` 与最初监听地址，标记配对已登记并删除该请求，返回加密 ack。
5. 源端保存 `outgoing.json` 与独立 `keys.json`，删除待建立文件、发送端请求和配对记录；后续批次不再依赖临时配对。

**响应丢失**：目标端已提交但源端未收到 ack 时，`enrollment.json` 保留相同 ID 与密钥；对同一请求重试“开始持续同步”会复用它们，目标端按 syncId/channelId/requestId/keyHash 幂等重发 ack。目标端拒绝或配对失效时需重新配对后重试。

关系建立后，`sendRequest`、`startMigration`、一次性传输接口、停止监听/停止计划等会以 `sync_active` 互锁，避免与一次性流程互相破坏；暂停/继续/移除关系在同步卡片上完成。

## 批次类型

源端每 1.2 秒调度一次（Windows 使用递归文件监视器去抖 120 ms），一次只执行一个批次；失败按 1、2、4…最多 30 秒退避。0.12.4 起文件监视器正常时每 **5 分钟**做一次保险对账（会触发一次屏障快照），监视器不可用时回退轮询间隔为 **30 秒**；正常文件变化仍由监视器约 120 ms 触发。此前 30 秒/5 秒的屏障对账会让空闲待机反复读取全部允许文件并重建 Git bundle，造成周期性主机与面板卡顿。

### 屏障批次（barrier）

当**没有运行中的 Agent**且存在文件变更（或首次同步）时：

1. 取得普通 `quiesce` 句柄（与一次性迁移同一机制：`tools.guard`、等待 live Agent `whenIdle`、flush 会话）；只有本次批次持有的句柄。
2. 以 `includeFiles = true` 生成增量快照：对比上次文件基线（`path/size/sha256/mtimeMs`）只打包新增/修改文件，记录删除文件与当前全量基线；捕获变化会话的后缀。
3. 释放屏障后上传并应用，然后更新游标。

文件从不脱离屏障捕获。文件被外部程序修改时仍受快照的源变化检测保护（检测到变化会使本次批次失败并重试），不会把一个撕裂的文件当作稳定版本。

### 会话热备批次（hot-sessions）

当存在运行中的 Agent，或没有待处理文件变更时：

- 不获取 quiesce、不读取文件树（`includeFiles = false`），只对**不在运行中 Agent 集合内**且事件日志发生变化的会话制作后缀批次。
- 如果运行中的 Agent 所在会话有变化，则跳过它；等全部 Agent 空闲后的屏障批次再追平。
- 如果没有变化（如仅有运行中会话在变化），本次不产生批次。

**为什么可以在其他会话运行时热备非活动会话**：非活动会话没有运行中的 Agent 写入；读取其已持久化的完整事件日志并计算与上次基线的后缀是只读操作，不改变源会话，也不触碰目标端的活动工作。目标端只接受“恰好等于上次确认基线”的本地日志并在末尾追加，因此不会把并发写入混入合并；目标端若被使用或出现分叉，追加会失败并停止而不是覆盖。

**剩余风险与结论**：M1 选择“非活动会话热备 + 文件屏障 + 活跃会话等空闲追平”，不退回“全会话冻结”。风险在于目标端不是硬只读——若用户在目标端继续运行同一个会话，源端下一次追加会检测到基线不一致（`sync_target_session_diverged`）并暂停，需要移除关系重新建立。界面在同步卡片和流程中明确警告保持目标端待命、不要使用目标端。

## 会话语义

- 初始种子为每个源会话分配**稳定目标会话 ID** 并保存映射；后续只使用映射，不覆盖已有目标会话。
- 每个映射保存：`sourceSessionId`、`targetSessionId`、源/目标已确认事件数（`sourceEvents`/`targetEvents`）与哈希、是否根会话。
- 源端已有基线的会话：前缀长度与哈希必须匹配（`sync_session_history_diverged`），只导出更长的后缀，带 `sequenceStart`。新会话导出完整日志（`mode: "create"`）；已有会话追加（`mode: "append"`）。
- 目标端追加前验证现有会话的事件数/哈希等于目标基线；不一致抛 `sync_target_session_diverged`，不可安全追加（如目标会话当前正在运行/加载）抛 `sync_target_session_not_writable`。目标端不合并本地新增事件，不截断日志。
- 父会话缺失时：增量批次允许目标端已存在父会话；若新子会话的父会话尚未同步则本批跳过，等下一批。增量批次允许只包含追加入口而没有根会话包。
- 批次只包含变化会话；附件仍随会话内容地址一起传输。

## 文件语义

- 只同步批准计划中已选工作区；排除规则、敏感文件、可选大目录沿用计划与快照实现。
- 文件基线：`path`、`size`、`sha256`、`mtimeMs`；新增/修改进入本批 blob，删除列表相对上次基线（目标端会校验删除项在上次基线内，否则 `sync_delete_not_in_baseline`）。
- 目标端沿用 staging → 校验 → 物化 → 备份 → 原子应用/回滚流程。
- **嵌套 Git 仓库（0.12.1+）**：包含文件的屏障批次按既有迁移 Git 语义捕获发生变化的嵌套 Git 仓库（0.16.17 起未变化仓库不再捕获；bundle、未提交补丁、未跟踪且未被忽略的文件、分支/标签/远端与行尾设置）。目标端 `applyToTargets` 在 `workspace.sync` 下允许替换已有 Git 仓库，但替换前必须把旧仓库整体复制到该批 `backups/sync-*/repos/ws-xxx/<repoPath>` 并写入 `backup-manifest.json` 的 `replacedRepositories`；目标路径不是 Git 仓库、缺少备份或应用失败时拒绝/回滚，回滚会恢复旧仓库。0.12.1 至 0.16.16 期间每个包含文件的屏障批次都会完整重发当前所有 Git 仓库；**0.16.17 起未变化的仓库不再进入批次**，只捕获并重发发生变化或新出现的仓库，被改动的仓库仍整仓传输、替换并备份；Git 不走仓库内部提交增量。仅会话热备批次不包含 Git。0.16.21 起，若仓库 Git 状态不变且没有暂存/未合并项或非普通文件，未提交的已跟踪修改、未跟踪文件与可迁移的 Git 忽略文件按文件级增量原位更新，不再重发整个仓库；HEAD、分支、标签、远端、行尾设置或暂存区变化仍走整仓替换。仓库删除/改名不会自动删除目标端旧仓库；一次性和回传仍拒绝覆盖已有目标 Git 仓库，根级 Git、子模块、空仓库仍不支持。
- **分块限流与重试（0.12.2+）**：目标端 `sync-chunk` 限额为每 IP 每 60 秒 12,000 个分块（按默认 1 MiB 分块约 200 MiB/s）；超限时返回 HTTP 429、`Retry-After` 响应头和错误体 `retryAfterMs`（旧目标端只返回 429 与 `rate_limited`）。源端收到该 429 后按等待窗口重发同一分块、同一 offset，目标端确认后才推进进度；不会重发整批或丢弃已确认 offset。单块连续限流等待最多 6 次，超过后按临时错误退避并显示 `rate_limited`；网络错误仍沿用原 `sync_upload_failed` 退避。其他端点限流不变。
- **只读目标文件（0.12.3+）**：Windows 上替换已有只读普通文件会临时清除目标只读位，替换失败时恢复；回滚写回备份前也清除只读位。源工作区中的只读 Git 对象副本因此可被覆盖，成功替换后目标文件保留源文件权限。只读属性之外的 ACL 拒绝或文件占用仍以 `apply_replace_failed` 失败并回滚。
- 只跟踪首次批准计划顶层白名单内已存在条目的变化；**新增顶层文件/目录不会自动纳入**（顶层白名单之外的文件被排除）。已选顶层目录内新增子路径可以同步。
- 目标端独有文件不被删除；源端删除的基线文件由目标端备份后移除。

## 备份保留与目录浏览（0.11.4）

- 每个目标端批次仍通过 `applyToTargets` 在 `<插件数据目录>/backups/<jobId>-<now>/` 创建备份；热备批次的 `jobId` 为 `sync-<随机批次 ID>`，因此目录名形如 `sync-<随机批次 ID>-<毫秒时间戳>`，其中 `<now>` 默认是 `Date.now()`。即使该批只追加会话、没有覆盖文件，也会创建备份目录及 `backup-manifest.json`，可能只含空 `files/`。移除关系不删除这些备份。
- 保留数量由 `syncBackupRetention` 控制：整数 1–100，默认 10。它与两个暂存根一起持久化在 `<插件数据目录>/storage-roots.json`，原先只含 `snapshotsRoot`/`transfersRoot` 的文件仍可读取，缺省 retention 为 10。`setStorageRoots({ syncBackupRetention })` 可只保存该值；`getUiState().paths` 暴露 `syncBackupRetention`、`defaultSyncBackupRetention`、`backupsDir`、`syncDir`。
- `ContinuousSyncManager.pruneBackups()` 只读取 `<dataDir>/backups` 的直接子项，要求 `isDirectory()` 且名称匹配 `^sync-[A-Za-z0-9]+-\d+$`；按末尾毫秒时间戳降序保留前 N 个，其余递归删除。一次性迁移/回传备份使用 UUID 命名的 `jobId`，不匹配该模式，永不清理；普通文件、符号链接及不匹配的目录也不会被删除。
- 触发点：`sync.start()`、`setStorageRoots` 成功保存后（会等待本次清理完成）、以及目标端 `_httpComplete` 批次结束后。`_httpComplete` 在提交/记录失败状态并清空 `_incomingBatch`、清理接收暂存目录后触发清理；清理失败只记录警告，不影响批次结果或已保存的设置。批次后的清理是后台任务，不阻塞完成确认。
- 如果 `_incomingBatch.status === 'applying'`，`pruneBackups()` 直接返回 `{ skipped: true, reason: 'sync_apply_in_progress', ... }`，不删除任何备份；该批次完成后会再次触发。其他时刻新备份是最新的，按保留策略会被保留。
- 目录浏览：Host 端 `MigrationService.openDirectory(kind)` 仅接受 `data`、`backups`、`snapshots`、`transfers`，分别对应插件数据目录、`<dataDir>/backups`、当前快照暂存根、当前接收暂存根。目录不存在时先递归创建，然后调用系统文件管理器（Windows `explorer.exe`，macOS `open`，Linux `xdg-open`）；`sync`、`..` 或任意路径不在白名单内。新增浏览器 RPC `openDirectory`；面板在本机卡片列出四个实际路径并提供“打开”按钮，仅在本机打开，不影响对端。
- 源端 `snapshots/<batchId>/` 在批次确认成功时由 `_clearPendingSnapshot` 清理，目标端 `transfers/sync/<channelId>/<batchId>/` 在 `_httpComplete` 结束（成功或失败）时清理；这两类不属于备份保留数量。目标端异常退出遗留的旧接收暂存目录当前不自动清理；`sync/` 下的关系、密钥、基线和 `enrollment.json` 是持久状态，不是临时文件。

## 持久化与恢复

`<插件数据目录>/sync/`：

- `outgoing.json`：源端关系、目标、授权计划/决定、批次序号、文件/目录基线、会话映射、暂停与错误、`pendingBatch`（批次 ID、快照目录、清单哈希、模式、启动时间、变更代际）。
- `incoming.json`：目标端关系、源信息、目标根、计划/决定、覆盖的基线、批次序号、启用/暂停、监听地址、enrollment 幂等信息。
- `keys.json`：独立通道 `channelId` 与派生后的 `c2s`/`s2c` 密钥（权限 0600，原子重命名写入）。
- `enrollment.json`：待确认的建立意图（确认后删除）。

恢复规则：

- **目标端重启**：`ContinuousSyncManager` 加载 incoming + keys；若监听未运行，用保存的监听 `host/port/discoveryPort` 自动 `startListening`，恢复接收。
- **源端重启**：加载 outgoing + keys；首次启动标记文件待对账并启动监视/定时器。若存在 `pendingBatch`，先向目标端查询状态：目标端已提交该序号则采用目标端基线并清理快照；否则加载磁盘快照继续上传，避免重复生成。
- **响应丢失**：完成响应丢失但目标端已应用时，源端保留 `pendingBatch` 并退避；下一次 tick 查询目标端状态，若 `target.batchSeq >= pending.batchSeq` 则采用目标端游标与基线。
- **目标端暂停**：begin/complete 以 `sync_paused` 拒绝，源端退避重试；暂停期间状态查询仍可用。恢复后源端继续原待处理批次。
- **不可恢复冲突**：目标端同步关系被删除（`sync_not_found`）、密钥缺失、源/目标会话历史分叉、目标批次基线冲突等会暂停源端并保留 `lastError`，需解决后重新建立关系。临时性错误（目标暂停、目标暂存批次忙碌、目标端会话当前不可追加、分块限流等待多次后仍 429）继续退避重试。分块遇到 429 时先在当前批次内等待并重发同一 offset（0.12.2+）。0.12.1 起嵌套 Git 仓库正常纳入批次；旧版本两端仍可能报告 `sync_git_unsupported`。
- 源端移除关系时删除本地状态文件/待处理快照；目标端移除时删除本地关系/密钥并恢复配对移除。**移除不会通知对端**，需两端分别移除。

## 协议与认证

同步业务使用独立持久方向密钥；AAD 前缀 `dsh-lan-migration/v1/`：

| 用途 | AAD 尾部（syncId、channelId 之后） |
|---|---|
| enroll / ack | 先在 `pairingId|requestId|syncId|channelId` 上认证 |
| status / ack | `sync-status` / `sync-status-ack` |
| begin / ack | `batchId|manifestHash` |
| chunk / ack | `batchId|blobId|offset|chunkSha256` |
| complete / ack | `batchId|manifestHash` |

HTTP 端点（都在既有认证 LAN 服务器上，按 `remote` 地址与关系校验）：

- `POST /v1/sync/enroll`：配对密钥加密的一次性授权，返回同步 ack。
- `POST /v1/sync/status`（支持目标暂停时读取）：返回目标端批次序号、每个工作区的文件/目录/会话基线与目标工作区 ID（同时保留首个工作区的兼容顶层字段）、最近成功/错误。
- `POST /v1/sync/begin`：清单加密上传（`x-dsh-sync-channel`、`x-dsh-sync-batch`、`x-dsh-manifest-hash` 头），校验同步 batchSeq/工作区/会话/删除基线/目标根，创建或恢复独立同步接收批次；幂等重发同一已接收批次返回进度。
- `POST /v1/sync/chunk`：二进制加密分块（独立于一次性迁移的 transfers 列表），按偏移续传。
- `POST /v1/sync/complete`：校验、物化、应用、更新目标基线并返回加密结果。

一次性迁移的 `transfers`/`jobs` 与持续同步的 `_incomingBatch` 相互独立；目标端暂停/移除时拒绝或清理活动同步批次。同步清单额外带 `manifest.sync = { version, syncId, batchId, batchSeq, includeFiles }`，一个批次可含多个工作区；工作区带 `sync.baselineFiles/deletedFiles/includeFiles`，会话带 `sync` 元数据。`_validateTransferManifest` 对同步 batches 做更严格的字段、序号与基线校验。源端与目标端关系都持久化 `workspaces[]`：每个工作区维护自己的源/目标根、目标工作区 ID、文件/目录基线与会话映射；旧单工作区 `outgoing.json`/`incoming.json` 在加载时归一化为一项数组。批次校验、提交与响应丢失后的状态采纳均按 `workspaceId` 对齐；`workspaces.length > 1` 时切换/回退端点与面板会以 `sync_cutover_multi_workspace_unsupported` 拒绝。

## API / 面板

Remote/RPC 方法（Host `REMOTE_METHODS` 与 client `createApi`）：`startContinuousSync(requestId)`、`setSyncPaused(syncId, paused)`、`removeSync(syncId)`、`syncTickNow()`；`sendRequest(pairingId, { continuous: true })` 发送持续同步提议。

- 源端 `getUiState().sync.outgoing`：`status`（waiting/syncing/synced/dirty/retrying/blocked/paused）、批次/文件/目录/会话数、`lastSuccessAt`、`lagMs`、`lastLatencyMs`、`lastBatchDurationMs`、`pendingBatch`、`progress`、`lastError`、目标信息、`standby: true`。
- 目标端 `getUiState().sync.incoming`：`status`（ready/receiving/paused）、批次/基线计数、`lastSuccessAt`、`lastError`、进度、`standby: true`。
- 面板“持续热备（M1）”卡片显示角色、源/目标工作区、批次数、文件名/会话数、最近成功、滞后、上批耗时、待重试批次、进度、错误；提供暂停/继续与移除。目标端持续显示“保持目标端只读”的常驻警告。
- 0.12.4 起“正在冻结源端生成快照”在持续热备卡片中与当前角色的待命警告同排并列显示（两列等宽，窄屏单列），不再显示在面板标题下方；非持续同步流程仍保留面板顶部提示。面板轮询使用轻量状态，未变化的盘点不重复传输，面板不可见时不轮询并在重新可见时立即刷新。网关参数名为 `options`，客户端必须以 `{ options: { includeInventory: false, inventoryFinishedAt } }` 调用 `lanMigration/state`；0.12.4 曾误把两个字段放在参数顶层而被网关拒绝，0.12.5 修复。0.12.6 起标题行插件名后显示版本号；持续同步卡片在警告行下方以高亮摘要条展示已同步计数、未成功/最近成功状态和当前批次，不再使用底部灰色小字；Workspace 服务未加载时错误文案提示重启 DSH 或检查工作区注册表。0.13.0 起暂停/移除按钮上方显示“移除前核对”面板：逐工作区列出同步源/目标设备、工作区、路径、目标工作区映射与会话映射数，并说明移除不删除两端文件/工作区/会话、对端需单独移除、不要用移除重建来重试；点击“移除关系”只展开确认区，点击“确认移除”才真正删除本机关系与密钥。0.14.0 起移除区说明按新行为更新：同一设备对、同一目标根重建时会复用上次映射的目标会话（不再新建同名副本），但旧副本已变化或更换设备/目标根时仍需人工清理，仍建议优先用暂停/继续。

## 持久设备身份、硬件序列绑定与会话谱系复用（0.14.0）

- **身份文件与密钥**：`<dataDir>/device-identity.json`（mode 0600）保存 X25519 握手密钥与 Ed25519 请求签名密钥；`instanceId`、`fingerprint` 由持久公钥派生。私钥只在本机存放；当前使用用户目录 ACL 保护，尚未接入 DPAPI/TPM/Keychain 包装，复制整个数据目录仍可能带走私钥。硬件 UUID 只保存 SHA-256 哈希（`hardwareId`），原文不写入文件、不发送。
- **配对握手**：`/v1/pair/begin` 使用持久 X25519 公钥；发起方校验响应设备指纹等于握手公钥指纹且响应带 `signPublicKey`，目标端在 begin 时校验来源设备指纹等于来源握手公钥指纹。旧版本（<0.14.0）指纹与握手密钥不一致，会被拒绝；两端需升级到 0.14.0+ 后重新配对。配对记录中的对端 `device` 快照因此带 `fingerprint`、`signPublicKey` 与可选 `hardwareId`。
- **持续同步请求认证**：Host 在 `_postTarget` 为每个 `/v1/sync/*` 请求附加 `x-dsh-device-fingerprint`、`x-dsh-device-hardware`（有绑定时）、`x-dsh-device-timestamp` 与 `x-dsh-device-proof`；签名消息为 `dsh-lan-migration/v1/device-proof\0<path>\0<context>\0<timestamp>`，`context` 在 enroll 时为 `pairingId`，其余为 `x-dsh-sync-channel`。目标端在 `_requireIncoming`、`_httpEnroll`、`_httpCutoverFinalize`、`_httpCutoverCommitRetry` 按已固定的对端设备快照校验。时间容差 5 分钟。错误码：`device_identity_mismatch`、`device_hardware_mismatch`、`device_proof_invalid`、`device_proof_expired`。签名只覆盖请求方向（源→目标）；响应仍由方向密钥 AEAD 保护。旧关系（对端设备快照缺 `fingerprint`/`signPublicKey`）跳过该检查以兼容升级；重新配对后启用。
- **硬件序列读取**：Windows 执行 `powershell.exe` 查询 `Win32_ComputerSystemProduct.UUID`；Linux 读 `/sys/class/dmi/id/product_uuid`；macOS 用 `ioreg` 解析 `IOPlatformUUID`。进程内缓存；读取失败返回 null，持久身份仍工作但不带硬件哈希。首次取得哈希时记录到身份文件；后续读到的哈希不同则 `device.hardwareChanged=true`，请求携带新哈希导致对端报 `device_hardware_mismatch`，面板显示警告。硬件读取由 `index.js` 注入（测试默认不读取）。
- **会话谱系**：`<dataDir>/sync/session-lineage.json` 记录 `targetFingerprint + targetRoot + sourceSessionId → targetSessionId`（以及可选的 targetWorkspaceId）。`removeSync` 不删除该文件，只删除 `outgoing.json`/`incoming.json`/`keys.json`/`enrollment.json`。源端 `_snapshotSyncSpec` 为 `sync.reuseTargetIds` 注入旧目标 ID；`snapshot.js` 在基线为空时优先用谱系里的目标 ID；目标端 `session-restore.js` 在 `mode === 'create'` 时若发现该目标会话已存在，则要求现有事件是本次完整导出事件的前缀，再把后续事件转为追加；否则报 `sync_target_session_diverged` / `sync_target_session_not_writable`，不会悄悄改用新 ID。升级加载时 `_ingestLegacyLineage` 从现有 outgoing 映射补建旧谱系（空指纹条目），提交后 `_rememberLineage` 补全真实指纹。历史遗留的其它同名副本、更换设备或目标根的情况不由谱系复用处理。0.14.1 起匹配目标根时使用 `lineageRootKey()`：统一 `\` 与 `/`、去除尾部斜杠并忽略大小写；原始 `targetRoot` 仍保留在关系中。目标端前缀校验发现旧副本不可安全复用时（`sync_target_session_diverged` / `sync_target_session_not_writable`），需要在远端 DSH 停止状态下清理该旧副本（或隔离）后再重试；不能把该错误当作可继续追加的信号。 0.14.2 起，create 模式复用前缀校验改用 `sessionEventsReuseDigest`：只在 `cwd`/`path` 字段内对 Windows 盘符/UNC 路径统一斜杠、去尾部斜杠并忽略大小写，其余值（含自由文本、时间戳、事件顺序、会话 ID）仍精确比较。0.14.1 现场报错 `session-<replica-2>` 的差异经对比仅为旧副本 `D:\default-workspace\…` 与新导出 `d:\default-workspace\…` 的盘符大小写（两者均为 4342 个事件，第 0–3240 个事件一致），属比较误判；修复后旧副本可被安全复用，无需清理。真实内容分叉仍会报错。 注意：待命目标端会话不要被打开/恢复。DSH 在恢复既有会话且存储事件末尾不是 `session/end-seed` 时会追加普通 `session/end-seed {}`；目标端于是比源端多出本地生命周期事件，之后增量无法按原 seq 追加（现场会话 `session-<replica-3>` 即因此多出 1 个事件，已隔离到 `cleanup-backup-20261230-154104-endseed`；其余 36 个目标会话经审计一致）。请只在源端面板查看同步状态。
- **面板展示**：本机卡片在“运行时指纹”下增加“硬件序列绑定（SHA-256）”行（显示前 16 位，悬停显示完整哈希；未取得时显示“本系统未取得”）；硬件变化时显示警告。配对卡片显示对端的“硬件绑定”哈希前缀。移除区两条说明同步更新。

### 互锁与兼容

- 存在持续同步关系时：`sendRequest`、`startMigration`、一次性传输开始/上传结束等以 `sync_active` 拒绝；`stopListening`、`stopPlan` 拒绝；后台 `refresh()` 提前返回，避免旧配对/心跳重置覆盖关系。
- 暂停关系不会解除互锁；必须移除关系后才能进行其他流程。
- Agent 工具仍只读，不提供建立/暂停/移除入口。

## 测试与验收

自动化（`tests/sync.test.mjs`，loopback 双服务 + 真实临时文件/会话桥）：

1. 初始种子（文件、排除项、两个会话、目标工作区与根会话挂接）。
2. 另一会话运行中时对非活动子会话做热备后缀追加，不调用 quiesce；空闲后屏障批次同步活跃会话后缀、修改/新增/删除文件。
3. 完成响应丢失后源端保留 pending，下一次查询目标状态并采用已提交批次。
4. 目标端暂停时源端退避、不写入；恢复后补齐。
5. 两端服务重建后关系、密钥与游标保留；目标监听自动恢复，源端继续增量。
6. 嵌套 Git 仓库正常捕获并在目标端先备份旧仓库再替换；仅会话热备批次不包含 Git。
7. 目标端会话被本地继续后，源端热备追加以 `sync_target_session_diverged` 停止，目标事件保留不被覆盖。
8. enrollment 响应丢失后复用持久 pending 密钥重试成功。
9. 含历史回传收据的源工作区：持续同步提议剥离 `returnSync`，仍包含完整工作区清单，后续同步批次通过清单校验。

回归结果：共 **64 项测试全部通过**（54 项既有回归 + 8 项 M1 同步 + 1 项客户端同步断言 + 1 项回传绑定过滤回归）。`tests/client.test.mjs` 校验新增字典键、API 与 syncProposal 限制；`tests/return.test.mjs` 校验过期回传会话映射被过滤、无历史元数据时保持旧行为。

## 实机验收记录（2026-12-30）

- **环境**：源端为对端 `DESKTOP-EXAMPLE`（DSH 0.4.1-alpha.1，插件 0.10.0），目标端为本端 `x:\dir` 所在机器（DSH 0.4.1-alpha.1，插件 0.10.0）。两机经配对码配对并经本地面板批准。
- **关系建立**：对端“示例工作区”（`对端 y:\dir`，9 个示例文件、45.6 KiB、4 个示例会话）→ 本端待命目标 `x:\dir`。目标端只选择该工作区并强制包含历史会话，源端启动持续同步。
- **嵌套 Git 历史实测**：0.10.0 首次选择“示例工作区B”（含嵌套 Git 夹具）时曾以 `sync_git_unsupported` 暂停，目标端未写入部分批次；该行为在 0.12.1 起改为支持（见“文件语义”）。
- **种子批次 1**：本机收到 9 个文件（46,724 字节）并在本机 DSH 注册目标工作区与 4 个会话；目标写入状态 `batchSeq=1`、`lastError=null`。
- **文件增量（正常 quiesce 屏障）**：对端对 `对端 y:\dir` 的示例文件追加测试标记（370→403 字节）→ 批次 2，目标文件 403 字节并含标记；恢复对端原文件（403→370 字节）→ 批次 3，目标恢复 370 字节、标记消失。目标备份目录中可见对应的 `sync-*` 备份。
- **非活动会话热备**：在对端另一无关会话运行 150 秒 `Start-Sleep` 长任务期间，向示例会话发送短任务并等待其完成；目标状态在长任务仍运行时从 `batchSeq=3` 升到 `4`，该会话事件数从 357 增至 377 并同步到目标，`lastError=null`。长任务随后正常回复 `finished`，说明热备批次没有冻结正在运行的 Host/Agent。
- **重启恢复**：对端切换到包含全部修复的最终 0.10.0 并重启 DSH；自动加载 `outgoing.json` 与独立密钥，`syncId=<sync-id>`、`batchSeq=4`、9 个示例文件、4 个示例会话、`lastError=null` 保持不变。重启后再次追加同一文件 → 批次 5（目标 397 字节、含测试标记），恢复原文件 → 批次 6（目标 370 字节、无标记）。目标端监听保持可接收，关系未重新配对。
- **验收结论**：单向种子、文件增量与恢复、非活动会话在其他 Agent 运行时热备追加、活跃 Agent 不被冻结、关系/游标/密钥跨重启恢复均通过。目标端保持待命，界面卡片正确显示来源设备、路径、批次/文件/会话数与最近成功时间。未覆盖：目标端暂停/恢复（自动化已覆盖）、目标端误用导致分叉（自动化已覆盖）、跨重启目标端监听地址变化。

## 已知限制（M1 明确不做）

- 不自动切换/故障转移、不回切、不双向、不 active/active 合并。
- 每 Host 仅 1 条关系；每关系支持多个不同名工作区，每个所选工作区必须包含历史会话；同名工作区互斥；两端必须同时启用同步。多工作区关系 0.16.0 起支持 M2/M3 切换与回退（全部工作区一起校验和翻转；需两端 0.16.0+）。
- 对端同一工作区的多个同名根会话通常是历次移除/重建关系留下的旧副本；关系映射只记录当前目标 ID，增量批次只向当前映射的目标会话追加事件。旧副本不会自动删除；如需清理，应先确认并只操作不在当前 `incoming.json`/`outgoing.json` 映射中的会话。
- 手工清理 DSH 工作区注册表时，必须同时把 `global.workspaceIds` 调整为现存记录并清理 `archivedSessionIds`/`pinnedSessionIds` 中的已删会话引用，同时在 DSH 停止时操作。只删 `tables.workspaces`/`environments` 会让 DSH 因顺序与记录不一致而无法加载 `workspaceRegistry`，插件随后报告 `workspace_service_unavailable`。该错误表示服务本身不可用，不能靠插件在同一服务缺失时自动创建；服务恢复后目标端缺失的工作区会由插件按目标根自动创建。
- 嵌套 Git 仓库支持持续同步（0.12.1+）。0.16.17 起每个包含文件的屏障批次只捕获并重发发生变化或新出现的仓库，目标端先备份将被替换的旧仓库再替换；未变化仓库不传输、不备份；0.16.21 起仓库内工作树文件按文件级增量原位更新，Git 状态、暂存区或不支持状态变化时仍整仓替换；仓库删除/改名不会自动删除目标端旧仓库；新增顶层条目不会自动纳管。
- 目标端非硬只读：不阻止用户运行目标端 Agent、继续目标会话或编辑目标文件；依靠界面警告与基线校验 fail-closed。
- 源端在批次进行中崩溃时可能遗留暂存快照，由下一次启动/移除清理；目标端未完成的接收批次只存在内存，目标端崩溃后需源端重新发送该批次（源端保留 pending 快照或按新批次重试）。0.16.16 起，用户在冻结或快照阶段暂停/移除关系会主动取消当前源快照并清理未完成目录，不再让工具守卫等待大快照结束。
- 自动清理只覆盖 `sync-*` 热备批次备份；一次性迁移/回传备份与异常遗留的旧接收暂存目录仍需人工清理。清理失败不会重试到队列之外，只会在下一次启动、批次结束或保存设置时再次尝试，并在日志记录警告。
- 目录浏览依赖本机可用的系统文件管理器；它只打开固定本机目录，不打开对端目录，也不提供删除/移动/一键恢复备份功能。需要保留某个旧热备版本时，请在自动清理前把该 `backups/sync-*` 目录复制到保留数量之外保存。
- 附件与历史会话仍受一次性会话迁移的导出大小上限与内容地址冲突规则约束。
- 同步分块限流是每目标端进程、每来源 IP 的滑动 60 秒窗口；目标端重启会清空内存中的限流计数。等待重试会占用源端当前批次上传时间，界面进度停在最后一次目标端确认的字节数；等待期间移除关系或关闭插件会中止等待并退出，不会回滚已确认的分块。暂停时若仍处于冻结/快照阶段，0.16.16 起会取消快照并释放守卫；若批次已经进入上传，则沿用现有在途批次语义，继续完成当前分块重试和批次。
- 同步错误码目前多数显示服务端中文消息；面板未提供自动诊断/重新建立关系的向导。

## 目标端本地 end-seed 的协议级序号偏移与界面修复（0.15.0）

- **目标本地 marker**：DSH 恢复/打开待命会话时，如果存储事件末尾不是 `session/end-seed`，会追加一个普通 `session/end-seed {}`。该事件只存在于目标端日志，不属于源会话内容，导致目标端事件序号与源端出现偏移。
- **协议字段**：源端 outgoing 与目标端 incoming 的每个会话基线新增 `markerPositions: number[]`，记录目标本地 marker 在源序号坐标中的插入位置（marker 位于源事件 p 之前则记录 p）。manifest 的 `session.sync.markerPositions` 由源端带出；目标端 append 前验证本地前 `targetBaselineEvents` 个事件与 `targetBaselineHash` 完全一致，之后只允许尾部 `session/end-seed {}` marker（新 marker 位置记当前 `sequenceStart`，即源端基线）。允许的偏移量必须满足 `targetBaselineEvents - sequenceStart === markerPositions.length`；`lib/service.js` 的 manifest 校验与 `lib/sync.js` 的 `_validateIncomingBatch` 都检查该关系。目标端 result 返回更新后的 `markerPositions`，由 `_commitOutgoing`/`_commitIncoming` 写入两端基线，`_targetState`/`_adoptTargetState` 也会随 status 同步。
- **Seq 重映射**：`remapSessionSeqOffset(events, markerPositions)` 先建立 `sourceSeq → r + count(markerPositions <= r)` 的映射，再对后缀事件信封 `seq` 与同日志引用映射：`sourceEventSeqs`、`surfaceOp.startSeq/endSeq`、`command/done.sourceEventSeq`、`session/title`/`session/title-llm-request` 的 `messageSeqs`、`compaction/summary|prune` 的 `shadowedRange.start/end`、`shadowedSeqs`、`omittedSeqs`、`image/offload.targets[].seq`、`developer/message.headerSeq`、`plugin:translator/result.requestSeq`、`plugin:timeline/request.contextSeq` 与 `plugin:timeline/report.report.contextSeq`。投递 `session-log-deepseek/delivery-accepted` 的 `throughSeq` 与外部坐标保留记录值；未知/插件 payload 只改信封序号。映射后校验目标后缀 seq 从本地长度连续编号，再交给 `appendSession`。
- **重建复用**：create 模式的旧目标副本对齐改用 `alignReusedSessionPrefix(localEvents, incomingEvents)`：快速路径仍用 `sessionEventsReuseDigest`（路径大小写/斜杠规范化）；有 marker/序号偏移时逐事件对齐（忽略信封 seq、序列引用字段与 Windows 路径大小写），收集 markerPositions，保留旧 marker 并用同一 `remapSessionSeqOffset` 追加源端后缀。真实内容差异仍返回 null 并按 `sync_target_session_diverged` 拒绝。已由集成测试覆盖：目标本地 marker 出现后继续多批增量、内部 `sourceEventSeqs`/`headerSeq`/`messageSeqs` 引用被偏移、以及重建关系复用带 marker 的旧副本。
- **错误时间标签**：`sync.lastError` 文案在中英文均加入 `lastError.at` 的本地格式化时间，源/目标面板错误框都能看出是哪一次批次/时间留下。
- **轮询看门狗**：`client.js` 的 `api.state` 轮询与 8 秒超时竞速；超时静默返回（不设 loadError）、释放 inFlight 并继续重试，避免目标端长时间 applying 阻塞事件循环时单个未返回请求让面板永久停止刷新。面板隐藏暂停/可见立即刷新的原有逻辑保持不变。
- **限制**：带 marker 偏移的单工作区 M2/M3 切换/回退未实现验证（多工作区关系本身不支持切换）；当前目标端仍不应打开待命会话（打开会追加 marker，虽已可偏移继续，但会多出目标端本地事件）。
## 多工作区切换/回退与待命端本地 end-seed（0.16.0）

- **关系与切换**：M1 单项持续热备的边界不变（单写者、短停机切换不是零停机、非双向/active-active、非自动故障转移），但“多工作区关系不支持切换/回退”的限制自 0.16.0 起解除。多工作区关系请求切换/回退时，全部工作区共用同一条关系、同一次批准、同一个所有权代次与密钥方向交换；全部工作区一起做最终补差和校验，全部通过才翻转，任一工作区失败整条关系不变。两端均需 0.16.0+。
- **待命端本地 end-seed**：待命端仅因打开会话而在上次基线之后追加的尾部 `session/end-seed {}` 现在会在切换/回退校验中被容忍，并作为新源端的本地标记（`sourceMarkerPositions`）带入翻转后的关系；旧源端的本地标记则成为新目标端的本地标记（`markerPositions`）。反向增量会跳过源端本地标记并重映射信封与内部序号引用。若待命端被继续写入、运行 Agent 或修改基线文件/目录，仍会以 `sync_cutover_verify_failed` 拒绝，不会悄然合并。
- **限制**：待命端仍不应被使用；隔离只覆盖经 DSH 执行的工具，不是操作系统级只读；打开待命端的会话虽不再卡住接管，但仍会多出目标端本地事件，并可能使后续重建关系受旧副本内容差异影响；切换仍受最长活动轮次与全基线哈希校验时间影响；两端切换/回退需同代协议（0.16.0+）。

## 自动预载目标会话历史与取消源快照守卫（0.16.16）

- **完整历史自动预载**：DSH 的产物交付区按 Turn 的 `deliverables/presented` 构建；冷加载只取尾部页，较旧轮次的卡片需要滚动加载。`client.js` 现在对当前已同步的目标会话绑定逐页调用浏览器自带的 `session.loadOlder()`，每页发布并渲染后才请求下一页，直到 DSH 的 `hasMore` 为 false。若某页没有推进已加载起点则停止空转；0.16.17 起对单页失败造成的 `historyLoadStatus='error'` 按 2/5/10/20/30 秒有界退避重试，并只在 DSH 保留 conversation facet（会话视图实际打开）时继续；切走后停止，返回时重新开始。浏览器不可见时暂停，0.16.17 起状态轮询保持定时器，恢复可见时能自动续跑。一次性 `loadThrough(0)` 会把全部旧页压在内存里一次发布，在本实机 6.5 万事件会话上造成数 GB 内存和长时间无响应，因此不用它做主路径。该功能只影响当前浏览器视图，不改写会话日志、清单或对端；完整预载仍会增加长会话的内存占用。
- **暂停/移除取消源快照守卫**：源端持续同步的冻结等待和文件快照阶段现在关联一个 `AbortController`。`setSyncPaused(..., true)` 或 `removeSync()` 会中止当前关系持有的控制器；该信号同时传给 `quiesce.acquire()` 和 `createSnapshot()`。因此即使还在等待活动 Agent 空闲，或正在复制/计算大目录，暂停和移除也能立即解开冻结、释放 DSH 工具守卫。快照取消时会清理未完成的 `snapshots/sync-*` 目录；主动取消不写 `lastError`、不进入错误退避。该取消只覆盖冻结和快照阶段，已经进入上传或目标应用的批次不回滚，目标端暂停仍只阻止后续批次。
- **回归**：新增“加载完整历史”“加载后缓冲可再次预载”的客户端用例；新增暂停取消快照、暂停取消 quiesce 等待、移除取消快照三条同步用例，验证守卫释放、不记错误、可继续下一批和未完成快照清理。全量测试见 PROGRESS；本机/远端的部署状态另记。

## 按需屏障、仅传变化项与自动分页容错（0.16.17）

- **根因**：五/三十秒对账无条件把文件标记为待同步；屏障快照每次都完整捕获全部嵌套 Git 仓库，目标端每批也都重新替换、备份并重新指纹所有仓库；空闲 tick 还会持续创建空的会话快照且没有清理。三者叠加，即使源端没有新内容也会周期性冻结、生成快照并产生大量目标备份。
- **按需屏障**：`probeSyncSourceChanges()` 只读取源端基线文件的大小/mtime/mode 和 Git 探针的引用/工作树元数据（不读文件内容），未见变化时清掉待同步标记，不获取 quiesce、不创建快照。空闲 tick 用会话事件数、归档状态和会话闭包判断是否存在会话变化；没有变化时也不创建空的会话快照。真正的屏障仍会冻结工具并对变化的文件重新计算 SHA-256。
- **文件与 Git 增量**：屏障快照依据基线 metadata 跳过未变化普通文件（基线新增 ctime；旧基线首次会补一次基线）；只有大小/mtime/ctime/mode 与基线不同的文件进入清单。每个嵌套 Git 仓库先用轻量探针比较 head/refs/remote/工作树路径 metadata，未变化的仓库不再捕获 bundle、也不会进入清单；目标端只对本批清单内的仓库重新计算目标指纹，保留其他仓库的既有基线。目标端只为有目标文件/仓库替换或删除的批次创建 `backups/sync-*`；仅会话批次不再创建空备份目录。**被改动的 Git 仓库仍整仓传输、替换并备份一次**，不是仓库内部按提交增量（0.16.21 起进一步支持仓库内工作树文件级增量，见下节）。
- **清理与兼容**：无变化的捕获、失败/取消的捕获都会删除自己的快照目录；插件启动时清理未被当前待处理批次引用的 `snapshots/sync-*`。升级后的第一次屏障会为旧基线补 ctime/Git 探测基线，可能做一次完整捕获，此后按变化增量。元数据探测不是内容校验的替代品：进入屏障的文件仍以 SHA-256 核对并按内容寻址传输。
- **自动分页容错**：`historyLoadStatus='error'` 时在 2/5/10/20/30 秒内完成有界退避重试（同一窗口首事件最多 5 次尝试），页面加载 Promise 超过 60 秒则放下本地等待锁并重试；只有 DSH 保留该会话的 conversation facet 时才自动加载，切走后不在后台继续，返回后重新开始；窗口隐藏时状态轮询保持定时器，避免漏掉 visibilitychange 后停摆；同步关系移除后的会话绑定不再继续自动分页。客户端注入列表补上 DSH 会话控制器，确保助手在实际客户端拿到会话服务。
- **测试**：全量 **151 passed / 0 failed**（`sync` 53 项、`client` 19 项、`sessions` 12 项、`reuse` 9 项）。新增覆盖：无变化对账不冻结/不创建快照/不生成备份；仅普通文件变化不带未变 Git 仓库；仅变化一个 Git 仓库不带未变兄弟仓库；仅会话批次不创建空备份目录；未引用快照清理；分页单页 error 退避恢复；无 conversation facet 暂停与返回恢复。
- **边界**：当前仍不做仓库内部提交级增量；0.16.21 做的是工作树文件级原位增量，Git 状态或暂存区变化仍回退整仓替换；目标端既有的旧备份不会因本修复自动删除，仍按备份保留设置清理。安全策略仍是“目标端保持只读待命”，切走目标会话后 DSH 会按自身设计丢弃已加载旧窗口，返回时需要重新预载。

## 升级时沿用目标端 Git 基线（0.16.18）

- **现场**：0.16.17 部署后恢复同步，源端批次 3 仍生成约 3,972 MB 快照，其中 Git 忽略工作文件约 3,817.9 MB，来自两个自上次成功同步后完全未修改的仓库；业务变化实际只有 1 个普通文件和 4 个会话。批次已完成并写入了 6 个仓库的 probe 基线，但这次升级首屏浪费了传输、目标应用和备份。
- **原因**：旧版 `outgoing.json` 只保存普通文件/目录/会话基线，没有每个 Git 仓库的源端轻量探针基线。0.16.17 的探测在缺少基线时把仓库视为待捕获；一次屏障虽然能建立基线，但第一个屏障已经把所有仓库（含忽略工作文件）完整捕获。
- **修复**：目标端 `_targetState()` 现在在状态响应中返回各工作区已校验的 Git 仓库指纹（`repoPath + digest`；`lib/sync.js`）。源端在 `start()` 或没有待处理批次的首次 tick 中调用 `_ensureGitProbeBaselines()`：若当前所有仓库都已有 `probeDigest`，只写入 `gitBaselineVersion=1`，不访问目标、不再读取仓库；若存在缺失，则先取目标状态并确认 `batchSeq` 相同，再对缺失仓库计算源端内容指纹，仅当与目标指纹一致时登记 `probeDigest` 并跳过，不把仓库放进快照。指纹不同或目标没有仓库基线时保留缺失，走正常屏障捕获真正变化的仓库。失败尝试有 30 秒节流；目标旧版本不返回 `gitRepositories` 时回退原逻辑。
- **边界**：首次升级比较可能完整读取一次仓库内容用于哈希，但不会生成同规模的待传快照或目标备份（例如本例两个大仓库各约 9 秒读取，相比重新捕获 3.8 GB 小得多）；被改动的仓库仍按整仓 bundle/patch/忽略文件捕获、替换并备份一次。该修复不能追溯撤销已完成的 0.16.17 批次；它防止后续升级/关系重建后首次屏障再重复捕获未变化仓库。0.16.21 起，已变化的仓库会在整仓捕获后建立逐文件工作树基线，之后仓库内文件变更按文件级增量。关系当前已由完成批次写好 probe 基线的，直接标记初始化完成。
- **测试**：新增旧关系无 probe 基线、目标已有校验指纹时自动对齐且未变仓库不重捕，随后仅变化仓库进入批次的回归；`sync` 54 项，全量 **152 passed / 0 failed**。

## 限制超长目标会话的自动历史预载（0.16.19）

- **现场**：0.16.18 部署后用户恢复源端同步，源端批次 4 的快照只有约 **7.3 MB**（1 个普通文件、1 个仓库的 0.5 MB bundle、1 个会话，无忽略文件），增量与 Git 基线修复生效；但随后源端对目标端心跳/连接全部超时（`target_unreachable`，连续失败 59 次），目标端迁移面板一直卡在加载。
- **原因**：DSH 对话视图不是虚拟化列表。目标会话有 6.5 万事件，旧版客户端的自动历史助手会逐页拉取约 58 页，再把整段历史保留在 ChatView 和事件窗口；这会让目标端渲染器/Host 承受过大内存和渲染压力，甚至拖死插件面板与网络监听。
- **修复**：`client.js` 的自动分页助手增加两道安全阀：只有尾页首个事件序号不超过 6,000 的会话才自动预载，且每个绑定最多自动加载 8 页；更大的会话保留 DSH 原生手动滚动，不再自动拉取。小/中型会话仍保留逐页加载、失败退避重试、加载看门狗（Promise 长时间未完成的保护计时）、conversation facet 门控和切回重开。该限制取代了 0.16.16–0.16.18 中“尽量加载完整历史”的自动行为。
- **取舍**：超长目标会话的旧轮交付区不再自动加载；要自动展示此类交付区，必须改用轻量交付物索引/按需跳转，不能把全部历史塞进非虚拟化视图。当前优先恢复目标端可用性。
- **测试**：新增“大历史不自动分页”“自动分页最多 8 页”两个客户端测试；`client` 21 项，全量 **154 passed / 0 failed**。

## 同步状态响应上限与网络错误误报（0.16.20）

- **现场**：0.16.19 部署后目标端进程恢复、面板可打开、内存正常，但源端 `_postStatus` 仍持续报 `target_unreachable: 无法连接目标设备：网络错误`；心跳 `/v1/sync/ping` 成功，待传批次 4 卡住。
- **原因**：多工作区状态的明文 JSON 约 2.16 MB，AES-GCM 密封后的响应约 3.85 MB；`postJson` 默认 `maxResponseBytes` 为 2 MiB，读取到超限即销毁响应，异常没有错误码，被 `_postTarget` 映射为“网络错误”。0.16.17 新增的 `ctimeMs` 与 0.16.18 新增的 Git 指纹让包含 7 个工作区、9,062 文件、1,043 目录、6 个仓库的状态超过了默认上限；心跳等小响应不受影响。
- **修复**：`lib/service.js` 新增 `MAX_LAN_RESPONSE_BYTES = 16 * 1024 * 1024`，`_postTarget` 调用 `_postJson` 时显式传入 `maxResponseBytes`。认证、加密与状态结构不变；大响应上限对所有目标请求生效。
- **测试**：新增 service 回归确认 `_postTarget` 向传输层传入至少 16 MiB 的响应上限；全量 **155 passed / 0 failed**。两端升级到 0.16.20+ 后，源端应能读取加密状态并继续上传待处理批次 4。

## 仓库内部工作树文件级增量（0.16.21）

- **背景**：0.16.17/0.16.18 只有仓库级增量。仓库内任意文件变化仍整仓捕获（bundle、未提交补丁、全部未跟踪与忽略文件），目标端整仓备份、替换并重新计算指纹；两个大仓库合计约 3.8 GB 忽略文件时，很小的改动也会整仓重传。
- **源端探针与基线**：`probeGitRepository()` 在原有摘要之外返回工作树 overlay（未提交的已跟踪修改、未跟踪文件、可迁移的 Git 忽略文件，以及已跟踪但缺失的路径）、`gitStateDigest`（HEAD、分支、refs、远端、`core.autocrlf`）和 `indexDirty`。源端 Git 基线升级为 version 2，保存逐文件 metadata（path/kind/size/mtimeMs/ctimeMs/mode，已知时含 SHA-256）与 Git 状态摘要。
- **批次内容**：当目标端具有能力、上一基线为 version 2、Git 状态摘要不变、暂存区干净且 overlay 中没有符号链接/其它不支持状态时，快照只为本批变化的 worktree 文件与删除项生成 `incremental` 仓库条目（`files`、`deletedFiles`），不生成也不上传 bundle/patch。此前已跟踪的未提交修改之后恢复为 HEAD 内容时，会重新写入目标；恢复为缺失的已跟踪路径以 `deletedFiles` 记录，删除的未跟踪/忽略文件也从目标移除。
- **目标端原位应用**：`materializeTree()` 跳过 incremental 仓库；`applyToTargets()` 先核对目标仓库的 HEAD、分支与全部 heads/tags 引用和批次一致，再从 blob 原子替换列出的文件并删除列出的路径；只备份会被覆盖/删除的文件（`backup-manifest.json` 的 `overwrittenFiles` 与 `incrementalRepositories`），不复制整个仓库；失败/回滚沿用文件级恢复。`target_git_state_mismatch` 表示目标端 Git 状态已偏离批次，拒绝原位更新。`result.applied.incrementalGitRepositories` 单独计数。
- **目标校验摘要**：目标端把已验证的逐文件指纹记录保存在 `incoming.json`（version 3），增量批次只需依据上一份已验证记录与本批文件更新/删除项推导新摘要，并在每次回执前保存，避免每个批次重读多 GB 的整个仓库。旧目标基线（无逐文件记录）首次增量会完整哈希一次以建立记录。对端 `status`/心跳只暴露仓库摘要和能力，不传输逐文件记录。
- **回退与安全边界**：HEAD、分支、标签、远端、行尾设置变化，暂存区有变更、存在未合并项、替换为非普通文件或旧目标没有能力时，仍走原整仓替换路径（bundle+patch+全量未跟踪/忽略文件）。目标端 `_validateIncomingBatch` 要求 incremental 仓库已存在于目标基线；`_validateTransferManifest` 校验路径、类型、blob 与大小/哈希。Git 暂存区不保留；仓库内提交级增量仍未实现。
- **升级与兼容**：目标端在心跳与状态中广播 `capabilities.gitFileIncremental`；源端只在对端 0.16.21+ 时发 incremental 条目，旧目标继续收整仓批次。对未变化仓库，源端从探针摘要直接建立逐文件 metadata 基线（不哈希内容）；已变化仓库首次仍整仓一次。目标端只用 0.16.21+ 才能进行原位增量；两端都升级后目标端能力被自动识别。
- **实测读数**：本机 6 个嵌套仓库中 5 个与上次成功基线摘要一致，可直接建立约 12,296 个 overlay 路径的基线；1 个当前编辑中的仓库有 19 个已跟踪未提交修改，需要下一次屏障整仓一次后转入增量。
- **测试**：新增 5 个同步回归，覆盖忽略/未跟踪文件原位增量且未变文件不重传、目标摘要与完整指纹一致、脏已跟踪修改/删除/恢复、目标 HEAD 分叉拒绝、暂存区变更回退整仓、无能力目标回退路径；全量 **160 passed / 0 failed**（`sync` 59、`client` 21、`sessions` 12、`reuse` 9、`identity` 3）。
- **0.16.21 部署与实机验证状态**：目标端已从 0.16.20 安装 0.16.21 并重启，安装包 SHA/标记校验通过、旧插件目录备份保留、6 个 DSH 进程全部响应、监听 42819 正常；本机源端已重载 0.16.21 并识别 `gitFileIncremental` 能力。空闲后的首个文件屏障把当前编辑中的插件仓库整仓捕获一次，6 个仓库均为 version=2 逐文件基线；随后真实增量批次只把 README.md 列为 1 个文件增量，目标端备份的 `replacedRepositories` 为空，目标 README SHA-256 与源端一致（181,720 字节），目标 incoming 的该仓库基线升级为 version=3（50 条逐文件记录）。

## 目标端首批次 Host 内存风险（0.16.21 实机事件，2026-12-31）

- **现象**：修正目标路径映射后重建关系，首批次快照约 6.95 GB，包含 43 个会话导出（合计约 752 MB）与 3,039 个附件。目标端在会话恢复阶段 Node 堆耗尽崩溃（默认堆约 4 GB），DSH 面板报“DSH 未能把操作送达 Host”，源端持续 `target_unreachable`。崩溃前已完成 8.5 GB 备份、覆盖 9,062 个文件、替换 6 个仓库并追加 2 个旧会话；目标端 incoming 基线仍停在 `batchSeq=0`。
- **原因**：`prepareSessionRestore()` 在应用前把全部会话导出一次性解析为事件数组，并为复用旧目标会话读取和保留目标端 `originalEvents`。模板中的 43 个会话合计 752 MB 导出，JSON 解析后的对象开销叠加目标端此前已加载的会话，超过默认 Node 堆上限。不是磁盘、物理内存或路径错误。
- **恢复过程**：暂停源端并保留待重试快照；重启目标端 DSH（全新 Host 进程）后恢复源端，重试同一批次成功。启动时虽尝试设置 `NODE_OPTIONS=--max-old-space-size=16384`，但实测打包版 DSH 忽略该变量（V8 `heap_size_limit` 仍约 4.4 GB），不能依赖加大堆解决；本次成功靠的是全新 Host 进程带来的较低初始内存，且峰值约 3.47 GB，余量很小。最终源端 `batchSeq=1`、无待处理批次/错误，目标端面板显示“已同步 1 批 · 9,062 个文件 · 43 个会话”，6 个 Host/DSH 进程响应正常，Host 私有内存在峰值约 3.5 GB 后回落到约 700 MB。
- **遗留风险**：目标端默认堆约 4 GB 未改变。在插件代码改为逐会话按需解析/释放（或源端按体积预算分批）之前，包含大量大历史会话的首批次仍可能再次触发 OOM。旧的目标端批次备份未删除。

## 远端不可达时不冻结/不快照与迟到交付刷新兼容（0.16.22）

- **源端门控**：`lib/sync.js` 新增 `_probePeer()`（认证 ping 并发布在线状态/能力）与 `_ensurePeerDetected(record, tickStartedAt)`；tick 在 `peerError` 仍处于 5 秒心跳窗口时整轮早退，不探测源文件。屏障批次在获取 quiesce 之前、会话批次在创建快照之前要求目标探测；同一 tick 的能力探测成功可复用，否则发送 `/v1/sync/ping`。目标不可达时记录 `peerError`，保留未清的文件/会话变化，不生成待上传批次，不设置 `freezing` 进度，不获取工具冻结，不创建快照，也不写 `lastError`；心跳成功后再按屏障/会话路径补传。`pendingBatch` 仍由正常状态/上传路径处理。
- **待命端与源端**：该门控只影响发起端（源端）；目标端不需要新协议。源端升级到 0.16.22+ 后，远端 DSH 未运行、网络不可达或目标端口无法认证时不会再因本地变化进入快照/冻结。
- **迟到交付刷新兼容**：DSH 0.4.1-alpha.1 的 `TurnTailNodeView` 没有订阅 `useTurnData('deliverables')`，`AssistantNodeView` 仅订阅 `turn-tail`。客户端对已同步目标会话的 `eventSource.change` 增量进行观察：只有追加的 `deliverables/presented` 所属轮次在当前已加载窗口里已有更早的 `turn/end` 时，才在同一页面可见且会话视图仍保留的 check 中通过 `ctx.uiConversation.binding(id)` 取得会话绑定并调用其内部 `rebuild()`（能力检测）重建该会话；这会让内置交付卡和最终回复行内引用重新读取数据。正常在 `turn/end` 前完成的 `present` 不触发；不修改会话日志或 DSH 核心。需要目标客户端插件 0.16.22+；上游应在 DSH 两个视图中补 `deliverables` 订阅后再移除该兼容。
- **测试**：新增客户端迟到交付刷新用例和同步离线门控用例；全量 **162 passed / 0 failed**（`sync` 60、`client` 22、`sessions` 12、`reuse` 9、`identity` 3）。
- **本轮状态**：仅提交并推送源码；未执行本机或远端安装、重载或重启，因此运行中的 DSH 需后续部署/重载 0.16.22+ 才采用上述行为。
