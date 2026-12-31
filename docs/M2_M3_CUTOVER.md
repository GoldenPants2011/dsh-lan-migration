# M2 短停机切换与 M3 方向翻转

最后更新：2026-12-31 · 插件版本：0.16.22 · 需要 DSH `^0.4.1-alpha.1` · 两端插件均为 0.16.22.

## 范围与结论

在 M1 单向持续热备（`source → standby target`）之上增加：

- **M2 短停机切换**：目标端用户批准接管后，源端暂停工具、等待正在运行的轮次空闲、在最终屏障中补差，目标端校验**实际文件字节、目录和会话事件哈希**，校验通过才递增所有权代次并切换所有者。批准前或提交前都有取消/失败回退路径。
- **M3 方向翻转**：切换后的旧目标成为新源端，旧源成为只读待命目标端；继续使用同一同步关系、同一批密钥，但交换每条方向使用的密钥。旧源由插件级隔离守卫保持在待命状态。回退就是由当前源端再次发起一次切换。

这不是零停机热迁移、不是双向同时写入、不是 active/active 合并。最终屏障与接管期间 DSH 工具被拦截，外部程序仍不被冻结。

## 状态模型

持久关系新增字段（旧 0.10.0 状态文件缺失时按默认值读取）：

| 字段 | 含义 |
| --- | --- |
| `ownershipGeneration` | 所有权代次，建立时为 1；每次成功翻转递增 1。两端持久记录一致，用于拒绝陈旧切换请求和崩溃恢复。 |
| `keyDirection` | `forward` 或 `reverse`。密钥仍为最初派生并保存的 `c2s` / `s2c`；`reverse` 时新源端用 `s2c` 封装请求、`c2s` 解封响应，旧源端相反。 |
| `cutover` | 当前切换请求：`requestId`、`state`、`generation`、`requestedAt`、`decidedAt`、`lastError` 等。 |
| `cutoverReceipt` | 成功翻转后的回执：`requestId`、`generation`、`completedAt`、`role`。用于幂等重试和 UI 展示。 |
| `fenced` | 仅待命旧源使用；为真时本机 DSH 工具被隔离守卫拦截。 |
| `listener` | 本机在待命角色下用于接收和确认翻转的监听地址。 |

源端状态：`pending → approved → draining → finalizing → committing → 完成（本地翻转为 incoming）`。拒绝进入 `rejected`，批准后但提交前的失败进入 `failed`；`committing` 阶段的网络错误不会自动变成失败，而是保持隔离并幂等重试提交。

目标端状态：`pending → approved / rejected`。成功提交后 `incoming` 被删除，写入带 `cutoverReceipt` 的 `outgoing`；目标端不会仅因“收到请求”或“批准”而成为主端。

## 切换流程

1. **请求**：源端用户点击“请求切换”。源端要求持续同步未暂停、最近无错误、无待确认批次、已完成至少一批同步，发送加密 `/v1/sync/cutover/request`。
2. **批准/拒绝**：目标端显示请求、当前所有权代次和建议的下一任意代次。只有本机用户点击“批准接管”或“拒绝接管”才改变目标端状态。拒绝不改变任何一方角色。
3. **取消窗口**：源端在 `pending` 或 `approved` 阶段可调用 `cancelCutover`，向目标端发送 `/v1/sync/cutover/abort`；目标端清除请求。进入 `draining` 之后不再允许取消。
4. **排空与隔离**：源端看到批准后调用正常 `quiesce.acquire`：暂停 DSH 工具（只允许只读 `lan_migration`）、等待所有 status 非 idle 的 Agent `whenIdle()`，再 flush 会话持久化。若超时或失败，源端释放隔离、通知目标端撤销请求并保持源端所有权。
5. **最终补差**：在仍持有隔离守卫时生成屏障快照（文件与全会话，`includeFiles=true`, `activeSessionIds=∅`）。若已有待确认批次，先按既有游标恢复；否则有变化则推送一个 `mode=cutover` 的普通同步批次。没有变化时不制造空批次，但仍做基线核对。
6. **确认远端基线**：源端通过加密状态接口核对目标端 `batchSeq`、文件基线、目录基线、会话事件映射与自身完全一致，并确认目标端请求仍为 `approved`。不一致则失败、释放隔离并撤销。
7. **容器保护与旧源监听**：提交前源端确保自己有可接收的监听地址，并保存到切换记录；如果在此阶段崩溃，恢复后使用同一地址，避免目标端拿到失效的回连地址。
8. **提交接管**：源端发送 `/v1/sync/cutover/commit`，内容含请求/代次、批次号、文件/目录/会话摘要、旧源监听地址和旧源设备名称。
9. **目标端校验**：目标端在目标路径下重新计算每个基线文件 SHA-256、核对目录类型，并通过会话桥读取每个目标会话，核对事件数与事件数组哈希；同时确认目标工作区有根会话可挂接。任何不一致返回 `sync_cutover_verify_failed`，不翻转。
10. **目标端翻转**：校验通过后目标端原子写入新 `outgoing`（所有权代次 +1、方向翻转、会话映射互换、新反向计划/批准记录），删除旧 `incoming`，解除目标端自身可能存在的旧隔离守卫。新源端初始 `paused=true, flipPending=true`，等待旧源确认后再启动普通批次，避免旧源尚未落盘时抢跑。
11. **旧源翻转与隔离**：旧源收到成功响应后写入新 `incoming`（`fenced=true`、方向翻转、交换会话映射、保留同一隔离守卫句柄），删除旧 `outgoing`。它成为只读待命目标端，并以新的方向密钥接收反向批次。
12. **翻转确认**：旧源向新源发送加密 `/v1/sync/cutover/finalize`（携带请求/代次）。新源清除 `flipPending`、解除 `cutover-flip` 暂停并开始反向同步。该确认丢失时旧源定时重试；若旧源在发送前崩溃，新源保持暂停等待，不会在未确认隔离前写入。

## 方向翻转后的数据映射

- **反向计划**：目标端根据已确认的待命基线生成新的内部只读计划与批准记录。工作区 ID 是原目标工作区 ID，主目录是原目标根目录；顶层白名单来自已同步的文件与目录基线。反向计划与批准记录通过加密接管响应交给旧源，双方使用同一 `planHash` 与 `approvedPlanHash`。
- **会话**：原记录 `{sourceSessionId, targetSessionId}` 在反向记录中变成 `{sourceSessionId: 原 targetSessionId, targetSessionId: 原 sourceSessionId}`；事件计数与哈希同样交换。因此新源端在目标工作区继续写入的会话，会追加回旧源的原始会话；不会覆盖原会话基线之外的分支。DSH 原会话 ID 必须是 `session-<uuid>` 形状（真实 DSH 会话满足）；没有真实 UUID 的测试夹具用于 M3 时需要使用 UUID 形状的源 ID。
- **反向文件**：沿用同一个受批准顶层白名单；已有顶层条目内部的新增/修改/删除继续作为增量同步。**顶层白名单之外新增的顶层文件/目录仍不会自动纳管**；新源端待命期间本地新增的顶层条目不会进入新计划。原待命目标端独有的文件不会被删除，但也不在反向顶层白名单内，因此不会自动复制回旧源。
- **回退**：所有权代次为 N 时再次成功切换得到 N+1，方向在 `forward/reverse` 间再次交换。旧源只有在它成为当前待命目标端时才能由本机用户批准；当前源端发起请求。不存在自动定时回退，也不存在同时两端写。

## 端点与认证

全部沿用 `/v1/sync/*` 前缀与 `x-dsh-sync-channel` 通道头，使用独立同步密钥；所有权相关端点新增：

| 端点 | 方向 | AAD purpose / 响应 |
| --- | --- | --- |
| `/v1/sync/cutover/request` | 当前源端 → 当前目标端 | `sync-cutover-request` / `sync-cutover-request-ack`，绑定 `requestId` |
| `/v1/sync/cutover/abort` | 当前源端 → 当前目标端 | `sync-cutover-abort` / `sync-cutover-abort-ack`，绑定 `requestId` |
| `/v1/sync/cutover/commit` | 当前源端 → 当前目标端 | `sync-cutover-commit` / `sync-cutover-commit-ack`，绑定 `requestId` |
| `/v1/sync/cutover/finalize` | 旧源（新待命）→ 新源 | `sync-cutover-finalize` / `sync-cutover-finalize-ack`，绑定 `requestId` |

`x-dsh-cutover-request` 头携带请求 ID。状态端点额外返回 `cutover`、`ownershipGeneration`、`keyDirection`，源端通过原有加密状态响应观察目标端批准/拒绝。

**提交幂等**：目标端翻转后已没有 `incoming`。若成功响应丢失，旧源保持 `committing` 和隔离，重复提交同一请求；目标端发现当前 `outgoing.cutoverReceipt.requestId` 匹配时，用互换后的密钥打开该重复请求并重发同一份包含新计划/批准记录的加密响应。旧源拿到后才完成本地翻转。这样不会因为一次超时就把旧源重新当作普通源端继续写。

## 持久化与恢复

- 两端关系、密钥、代次、方向、切换状态都采用临时文件 + rename 原子写入 `<dataDir>/sync/`。
- 翻转时先写新角色记录，再删除旧角色文件。极小的崩溃窗口会同时留下两个文件：加载时比较 `ownershipGeneration`，选择更高代次；下次保存清理旧文件。若源端在写新 `incoming` 后崩溃，高代次的待命记录胜出；若目标端写新 `outgoing` 后崩溃，高代次的新源记录胜出。
- 待命旧源重启后自动恢复监听并重新申请隔离守卫（`start()` 触发，定时器也会重试失败）。若 `quiesce` 不可用，UI 显示隔离未生效的具体错误，不会声称已隔离。
- 新源重启后如仍带 `flipPending`，保持暂停；旧源继续幂等提交或补发翻转确认，确认成功才恢复反向批次。
- 若源端在 `committing` 之前崩溃，目标端尚未翻转；新进程重新走排空、最终补差与验证。若源端在 `committing` 之后崩溃，目标端已翻转或可幂等重试，新进程先重新取得隔离再继续提交，不恢复普通源端批次。

## 单写者与安全边界

- 旧源隔离使用现有 `QuiesceController` 的同一守卫句柄，**跨越最终补差、提交、本地翻转持续持有**，直到它再次成为源端（作为目标端提交接管时释放）或用户移除关系。
- 这只是插件级 DSH 工具隔离：外部程序、直接文件写入、绕过 DSH 的自动化仍可改动旧源文件；旧源若被外部使用，下一次反向增量会覆盖/删除基线内文件，或使会话追加因基线不一致而停止。界面明确要求不要绕过插件使用待命端。
- quiesce 只等待当前运行轮次结束，不取消长工具调用或生成中的回复，因此切换停机时间受最长活动轮次影响。最终目标端校验需要读取并哈希全部基线文件，停机时间也随基线体积增长。
- 最终快照后到旧源取得隔离之间，外部程序对源文件的修改不在捕获窗口内；插件不承诺文件系统级事务。
- 新源在旧源确认翻转前保持暂停；目标端校验失败不会递增代次，不删除待命数据，也不改变任何会话内容。
- 嵌套 Git 仍不支持持续同步；反向计划也不包含 Git 仓库。顶层白名单外新增项不会自动纳入。

## 面板

- 同步卡片显示**来源设备 + 源路径**与**目标/本机设备 + 目标路径**，并显示所有权代次、方向密钥通道、待命监听地址、切换状态和回执。
- “发送持续同步提议”和暂停/继续按钮保持高亮；提交、取消、批准/拒绝接管等关键按钮也使用高亮/主操作样式。
- 顶部使用说明与 5 步链按当前进入的功能更新：一次性迁移、同步提议、持续热备（源/目标）、切换请求（源/目标）、方向翻转后的新源/待命备机。角色锁定说明与错误提示也随功能切换。
- 目标端待命/旧源隔离卡片显示警告；切换请求显示批准/拒绝按钮；源端显示请求/取消/清除按钮；进入最终屏障后进度文字随状态机变化。
- RPC 新增 `requestCutover(syncId)`、`setCutoverDecision(syncId, approve)`、`cancelCutover(syncId)`；Agent 工具仍只读，不暴露这些控制。

## 自动化测试

`tests/sync.test.mjs` 新增：

1. 完整 M2/M3 往返：源端有活动轮次时批准切换后必须等待空闲；最终补差包含请求之后产生的文件/会话；目标端验证通过后翻转；旧源被隔离；两端服务重建后角色、代次、方向、隔离与监听恢复；新源反向修改文件与会话追加回旧源；再次切换回退到正向、代次 3、恢复原源写入。
2. 目标端拒绝不改变角色，源端清除请求后可继续；目标端文件被本地篡改时实际字节校验失败，源端保持所有权、隔离释放、目标端请求撤销、代次不变。
3. 提交成功响应丢失：目标端已翻转但新源暂停等待；旧源保持隔离和 `committing`；重试提交经幂等回执完成本地翻转与最终确认，不产生双写。

`tests/client.test.mjs` 覆盖新增 RPC、按钮高亮、设备前缀路径、代次/回执渲染、在线/离线/暂停/尚未确认说明，以及同步提议、持续热备、切换和翻转待命各阶段顶部链与指引键。全量测试：**69 passed / 0 failed**（同步 12 项，其中 M1 8 项、M2/M3 3 项、对端心跳 1 项；其余既有回归与客户端断言保持通过）。

## 对端在线心跳（0.11.1）

- 新增加密 `/v1/sync/ping`，AAD 为 `sync-ping`（请求）与 `sync-ping-ack`（响应）；沿用当前 `keyDirection` 对应的封装方向，源端发 `paused` 与 `generation`，目标端返回 `syncId`、`enabled/paused`、`ownershipGeneration`。
- 源端复用原有 1.2 秒轮询定时器，最多每约 5 秒发一次心跳，独立于批次 `busy`，因此长时间快照/上传期间仍会持续表明在线。暂停关系仍发心跳；`flipPending` 等待旧源确认时跳过。认证成功刷新 `lastPeerContactAt/peerReachable/peerPaused` 并清零失败计数，失败只记录 `peerError/lastPeerFailureAt` 与失败计数，**不因单次超时立即标离线**；成功的状态/批次响应也刷新联系时间。丢失完成/提交响应属于歧义错误，不用于判定离线，由后续心跳决定。
- 目标端每次有效心跳刷新内存中的 `lastSourceContactAt/sourcePaused/sourceGeneration`；约 **30 秒**内没有任何认证联系时才判定离线（心跳间隔约 5 秒，可容忍数次抖动/超时），心跳单次超时 4 秒。旧 0.10 记录缺少在线字段时只从最后成功批次播种联系时间，避免升级后立即误报。
- 源端有本地待同步变更但对端显式不可达时，`status=offline`，不会继续显示“同步中/已同步”；暂停时主状态仍为 `paused`，同时在线徽标显示“离线”。目标端源端超时后 `status=offline`，仍是只读待命，不会自动成为主端。
- 面板显示在线/离线/尚未确认徽标、最近联系时间、目标端/来源端可用性行、离线原因与“本机变更仍排队、不计为已同步”的说明；“对端在线但已暂停”和“尚未确认”各有独立提示。中英文字典键齐全。
- 心跳只证明最近认证联系，不等同于最新批次已同步；网络抖动可能造成短暂离线/尚未确认。两端均需 0.11.1+ 才互相显示在线状态。

## 0.11.2 面板信息与心跳稳定性调整

- 顶部流程卡新增“热备方向：本机 → 对端”或“对端 → 本机”的高亮说明，随本机在当前功能中是源端还是待命目标端变化。
- 顶部 session 环境说明后再分一段，简要说明一次性迁移、持续热备、切换接管、旧源隔离和回退的总体功能。
- 移除“持续热备与切换（M1–M3）”标题右侧重复的在线/同步两枚标签，只在同步卡片右上保留一组；状态与对端在线两枚标签使用相同固定宽度网格（124px × 2），文字变化不再改变缩进。
- 待命提示按角色具体化：源端看到“请保持待命目标端空闲且只读”，明确不要运行目标端 Agent、继续会话或编辑文件，以及目标端离线时本机变更仍排队；正常待命目标端看到“本机是待命目标端，请保持只读”，明确切换翻转完成前不得写入；翻转后的旧源继续使用“本机已隔离为待命备机”。
- 同步卡片新增“功能与含义说明”块，分别解释**所有权代次**（每次成功切换/回退 +1、两端一致、拒绝陈旧请求与崩溃恢复）、**切换与回退**（源端排空 + 最终补差、目标端实算校验后接管；回退是再次批准的切换）以及**方向已翻转**（旧目标成为唯一源、旧源隔离待命、同一通道交换方向密钥）。
- 顶部原有角色提示位置改为按功能高亮当前说明：同步提议（源/目标）、持续热备源/待命目标、切换源/目标审核、翻转后的新源/待命备机；一次性迁移仍保留原“先发送只读计划的终端为发送端”文案。
- 心跳稳定性：单次失败不再立即显示离线，离线只在最后认证联系超过 30 秒窗口后成立；恢复心跳会清零失败计数，避免每秒状态误跳。源端状态在窗口内保持原先的在线/待同步状态，窗口中反复失败仍可通过 `peerError` 辅助排查。

## 0.11.3 暂停提示高亮

- “对端在线，但对端的持续同步已暂停。”由普通灰色小字改为带锁图标的强调提示框（`dsh-lanm-peer-paused`，使用既有蓝色强调边框与浅色底），与热备方向、当前功能提示保持同一高亮语义；仅在对端在线且确认已暂停时显示。

## 实机验收记录（2026-12-30）

- **环境**：源端为对端 `DESKTOP-EXAMPLE`（DSH 0.4.1-alpha.1、插件 0.11.0）；目标端为本端（DSH 0.4.1-alpha.1、插件 0.11.0）。两端均通过同一 0.11.0 部署包安装；对端重启 DSH 后自动加载持久化关系，本端重新加载插件后自动恢复到 incoming 监听。
- **切换前**：恢复此前暂停的示例关系（对端 `y:\dir` → 本端 `x:\dir`），本端目标端界面显示批准接管按钮，顶部指引/五步链已切到“短停机切换、校验与回退”：配对、建立热备、收到切换请求为已完成，批准接管为当前步骤。同步卡片的来源/目标路径显示为对端设备 · `y:\dir` 与本端设备 · `x:\dir`，并显示所有权代次 1/正向密钥通道。
- **M2 真实切换**：对端源端用户点击“请求切换”，状态为 `pending #2`；本端目标端用户点击“批准接管”；对端排空/最终补差并由目标端完成实际文件与会话校验后翻转。翻转后本端 `outgoing.json`：`ownershipGeneration=2`、`keyDirection=reverse`、`flipPending=false`、`paused=false`、`sourceRoot=x:\dir`、`target=<LAN-IP>:<port>`、`lastError=null`；本端面板顶部显示“源端 · 方向翻转后”，五步链“方向已翻转/反向同步”已完成、当前为“可再次切换回退”，并显示“请求切换回退”按钮与“方向已翻转，本机现在是新源端，旧源已成为受隔离的只读待命备机”。对端面板显示“本机 · 待命目标端 · 只读”，来源设备为本端、所有权代次 2/反向密钥通道，并提示本机 DSH 工具守卫持续生效。
- **M3 真实反向文件批次**：在本端新源端副本的示例文件追加测试标记，文件由 370 字节变为 403 字节。由于本端当前验收会话本身仍在运行，按 M1 设计文件屏障必须等 DSH Agent 空闲；为不阻塞验收，临时关闭本端运行中插件，用**同一 0.11.0 插件核心和克隆的持久关系/密钥状态**运行一次来源端进程（无活动 Agent），向真实对端旧源发送反向批次。对端旧源实际接收结果：`incoming.json` 为 `batchSeq=7`、`ownershipGeneration=2`、`keyDirection=reverse`、`fenced=true`、`lastError=null`；对端原示例文件实际为 403 字节且包含标记；对端面板显示已同步批次并保持只读待命角色。
- **恢复与游标对齐**：恢复本端副本为原 370 字节后再次运行离线来源端进程，反向批次 8 成功；对端 `incoming.json` 为 `batchSeq=8`、`lastError=null`，对端原示例文件实际回到 370 字节且不含标记。随后把克隆状态中已成功的批次游标写回本端真实状态并重新加载本机插件：本端 `outgoing.json` 为批次 8、代次 2、反向方向、`lastError=null`；本端面板显示来源设备/路径 `x:\dir` 与目标设备/路径 `y:\dir`、已同步 8 批、最近成功时间与切换回退按钮。
- **最终状态**：本机关系已通过面板“暂停”，停止后台继续复制；本机是新源端（代次 2、反向密钥、暂停、未隔离），远端旧源是只读待命目标端（同代次、反向密钥、`fenced=true`，其 DSH 工具被隔离）。远端旧源恢复为写入方需由本机点击“请求切换回退”，再由远端旧源本机用户批准接管；每次成功回退代次递增。**真实回退翻转未在本轮执行**，因为它会让本机成为被隔离的待命端，阻断当前正在进行的 DSH 验收会话；两次切换回退（正向→反向→正向、代次 3、恢复原源写入）已由 loopback 端到端测试完整覆盖。
- **0.11.1 在线心跳验收**：本机与远端均升级到 0.11.1 后，本机同步卡片显示“在线”徽标、目标端可用性和最近联系时间；远端旧源界面继续显示隔离待命。远端尚未升级/未提供 `/v1/sync/ping` 时，本机心跳失败并显示“对端已离线”徽标、目标端不可达原因以及“本机变更仍留在本地等待，不会显示为已同步”，即使本机 Agent 运行、存在待同步变更也不再显示为在线同步；远端升级并启动后，本机自动恢复“在线”并继续显示本机待同步状态。**真实关闭远端 DSH 进程的现场步骤未完成**：部署升级后远端 DSH 处于运行状态，验收期间 Windows 两次拒绝把 RDP 窗口置前（`FOREGROUND_DENIED`），无法输入关闭命令；自动化测试通过 `target_unreachable` 心跳失败与源端联系时间超时覆盖了同一状态机、`offline` 主状态、本地待同步保留及恢复在线。后续关闭远端 DSH 后，0.11.2 起等待约 30–35 秒可在本机看到“对端已离线”。
- **0.11.2 面板与心跳防抖验收**：两端均已部署 0.11.2。本机实际页面确认：session 说明之后新增迁移/热备概述段；流程卡显示“热备方向：本机 → 对端”；原“先发送只读计划成为发送端”位置显示按当前功能生成的高亮提示“当前功能：方向翻转后的新源端…”，五步链和说明仍正确；“持续热备与切换（M1–M3）”标题右侧不再有重复标签；同步卡片右上“在线 / 有变更待同步”两枚标签等宽对齐；源端待命提示具体为“请保持待命目标端空闲且只读”，并说明目标端不要运行 Agent、继续会话或编辑文件及目标端离线时本机变更仍留在本地；“功能与含义说明”分别展示所有权代次、切换与回退、方向已翻转的定义。心跳防抖实测：远端 0.11.2 重启并稳定运行后，本机连续观察超过一个 30 秒离线窗口（最近联系时间从 11:06:50 更新到 11:07:44），始终显示“在线”，未再周期性误报离线。
- **0.11.3 暂停提示验收**：两端均已部署 0.11.3。本机源端已暂停时，远端目标端实际页面显示带锁图标的蓝色高亮框“对端在线，但对端的持续同步已暂停。”，右上“在线 / 已暂停”两枚标签仍等宽对齐；同时顶部显示“热备方向：对端 → 本机”与按功能生成的“当前功能：方向翻转后的待命备机…”。
- **未实机覆盖**：真实关闭远端 DSH 进程后的在线→离线现场转换（自动化覆盖；界面已在旧版无心跳/心跳失败时实际显示离线提示），真实反向会话事件追加（自动化测试覆盖），真实拒绝/取消与目标校验失败（自动化测试覆盖），真实提交响应丢失恢复（自动化测试覆盖）。真实反向文件使用了同一核心的离线来源端进程而不是本机运行中的插件定时器，因为验收会话自身在运行；真实远端目标、监听、密钥、通道、校验与落盘均实际经过。

## 已知限制

- 不提供真正的零停机 DSH 核心级会话所有权转移；切换会等待活动轮次空闲并暂停工具，属于短停机。
- 不自动故障转移、不定时回退、不双向同时写；回退需要当前源端再次请求并由待命端用户批准。
- 目标端验证是全基线哈希校验，大工作区会增加实际停机时间；没有 rclone 式持续哈希日志或 Merkle 增量校验。
- 隔离仅覆盖经 DSH 执行的工具；外部写入不冻结。待命端不提供操作系统级只读 ACL。
- 反向顶层范围来自已确认基线，目标端新增的顶层条目不会自动同步回旧源。
- 源端在提交响应丢失后的恢复依赖其自身尽快重启并重新取得隔离；在它恢复前，旧源 DSH 工具可能尚未被隔离，这是一段真实风险窗口，需要操作者不要在旧源继续写入。
- **0.12.0 多工作区持续同步关系暂不支持切换与回退**：切换/回退的状态机、校验与反向计划目前以单工作区为前提。多工作区关系仍可持续同步、暂停/继续和移除；源端、目标端与面板都会明确拒绝切换请求（`sync_cutover_multi_workspace_unsupported`）。

## 持久设备身份在切换/翻转中的传递（0.14.0）

- 源端 `_sendCutoverCommit` 的 `sourceDevice` 载荷新增 `instanceId`、`fingerprint`、`signPublicKey`、可选 `hardwareId`；目标端 `_httpCutoverCommit` 用 `sanitizeDevice` 校验并保留这些字段，再交给 `_buildReverseOutgoing` 写入新的 `outgoing.target`，使旧源成为新目标后仍能校验其后续请求。
- 旧源收到提交结果后 `_applySourceFlip` 把 `incoming.sourceDevice` 设为旧 `outgoing.target` 设备快照对象（此前只有名称字符串），因此旧源作为新待命端仍能拒绝来源身份不符的请求，并按旧目标（新源）的 `target` 快照校验后续 `cutover/finalize` 与普通同步请求。
- 反向 outgoing 的 `target` 快照同样带 `fingerprint`、`signPublicKey` 与可选 `hardwareId`；`_httpCutoverCommitRetry` 与 `_httpCutoverFinalize` 在密文校验前调用 `_verifyDeviceRequest` 校验来源设备。0.14.0 之前创建的关系若缺少身份字段仍按兼容路径跳过校验。
- 该身份传递依赖两端均为 0.14.0+；切换不能把旧版本关系自动升级为带持久身份绑定的关系，如需绑定请重新配对。硬件序列变化会被对端拒绝，需两端确认后重新配对。

## 多工作区切换/回退与待命端本地 end-seed（0.16.0）

- **适用范围**：持续同步关系无论包含 1 个还是多个工作区都可请求切换/回退；需两端 0.16.0+。源端请求、待命端批准、源端排空并生成最终补差批次、目标端校验、代次递增、密钥方向交换、旧源隔离的整体流程不变，阶段状态与错误码沿用既有定义。
- **全工作区校验**：`_verifyTargetBaseline` 遍历 `workspaces[]`，逐个校验基线普通文件 SHA-256 与大小、目录类型、全部会话事件（基线前缀哈希 + 基线后仅允许 `session/end-seed {}` 标记），以及有会话的目标工作区仍可挂接根会话。任一工作区校验失败返回 `sync_cutover_verify_failed`，整条关系保持原角色与所有权代次，不会只切换部分工作区。
- **反向计划与提交**：`_buildReverseOutgoing` 为每个工作区生成 `workspaces[]` 项：`workspaceId` 为旧目标端本地工作区 ID，`targetWorkspaceId` 为旧源端工作区 ID，路径与文件/目录/会话基线互换；`plan.workspaces`、`decision.selection`、`decision.pathMappings` 与 `selected` 合计包含全部工作区。提交载荷带每工作区摘要（`workspaces[]`），目标端验证全部摘要与 `batchSeq` 后写新 outgoing 并提交；ack 的 `sessionBaselines` 携带翻转后的每工作区会话映射（含 `sourceMarkerPositions`/`markerPositions`），旧源据此写入 fenced incoming。提交响应丢失的幂等重试从持久 outgoing 重建同一 ack。
- **源端/目标端本地标记**：会话基线新增 `sourceMarkerPositions`（源端本地生命周期标记，canonical 坐标）与既有 `markerPositions`（目标端本地标记）。翻转时，旧目标端基线之后的尾部 `session/end-seed {}` 允许存在并记为 `sourceMarkerPositions`（位置为基线的 canonical 内容数），旧目标端已有 `markerPositions` 一并成为新源端本地标记；旧源端已有的 `sourceMarkerPositions` 成为新目标端的 `markerPositions`。两端通过 `sessionBaselines` 交换这些列表。`remapSessionSeqBetween` 以 canonical 内容坐标为中间量双向映射信封与内部序号引用；`snapshot.js` 的 append 会话导出先按源端本地标记规范化后缀，并在 manifest `sync` 中携带 `sourceMarkerPositions`；`session-restore.js` 的追加仍按目标本地 `markerPositions` 映射，结果返回 `sourceMarkerPositions` 写回两端基线。投递 `throughSeq` 等外部坐标不重映射。
- **其余约定不变**：待命端在基线之后出现非 `session/end-seed` 事件（被继续写入、运行 Agent 等）或文件/目录被改动，仍会拒绝切换/回退，不会悄然合并；待命端仍不应被使用，隔离只覆盖经 DSH 执行的工具，不是操作系统级只读 ACL；切换是短停机而不是零停机热迁移；不是双向 active/active 或自动故障转移；顶层白名单之外新增顶层条目仍不自动纳管；两端切换/回退需同代协议（0.16.0+）。
- **自动化覆盖**：`tests/sync.test.mjs` 新增双工作区切换/反向增量/回退端到端用例：待命端某个工作区文件被改会拒绝整条关系翻转；仅在待命端打开一个会话产生的尾部 end-seed 被容忍并带入新源端本地标记；反向增量跳过源端本地标记并把 `messageSeqs` 等引用移回旧源坐标；再次回退后标记角色互换且原工作区可继续正向增量。`tests/reuse.test.mjs` 增加 `remapSessionSeqBetween` 双向引用映射单元测试。
## 0.16.0 隔离双机实验记录（2026-12-30）

- **原因与范围**：验收时本机与远端均运行 0.16.0，唯一持续同步关系包含 6 个工作区（含本机正在运行的验收会话 `default-workspace`）。直接在该关系上切换会让本机排空等待活动 Agent 空闲，并在成功后把本机变成受隔离的待命端，从而阻塞正在进行的验收会话；因此没有翻转真实关系或真实 DSH 会话。实验改在两端 `示例工作区A` 目录内的临时 `lab-0160` 子目录进行（本地 `x:\demo-a\lab-0160\alpha|beta`，远端 `y:\demo-a\lab-0160\alpha|beta`），该目录是真实热备白名单外的新顶层条目，不进入现有关系；实验结束后已删除。
- **实验方式**：两端分别运行独立的 0.16.0 `MigrationService` 进程，经局域网真实配对、加密通道与 HTTP 同步协议；本机用 `E:\dsh-toolchain\node\node.exe`，远端用 `DeepSeek Harness.exe` 的 `ELECTRON_RUN_AS_NODE=1` 模式（复用 DSH 程序的入站防火墙规则）。会话为内存中的临时会话桥（不是真实 DSH 会话）；文件写入是真实磁盘；每个进程使用独立临时数据目录，结束后清理。
- **结果（23 项检查全部通过）**：① 双工作区种子同步（batchSeq 1，两个工作区各一个根会话与文件）；② 在远端待命端仅对 alpha 目标会话追加一个 `session/end-seed {}`（模拟打开待命会话）；③ 篡改远端 beta 目标文件后请求切换：两端代次仍为 1，源端 `cutover.state=failed`、`sync_cutover_verify_failed`，源端隔离释放、失败请求可清除；④ 恢复 beta 文件后再次请求/批准/提交：两个工作区一起翻转，两端代次 2、方向 `reverse`，旧源 `fenced=true` 且隔离生效，新源未暂停且 `flipPending=false`；⑤ 标记基线：新源 alpha 会话 `sourceMarkerPositions=[2]`、`sourceEvents=3`、`targetEvents=2`，旧源同步收到 `sourceMarkerPositions=[2]`，beta 两侧无标记；⑥ 新源继续写 alpha 会话（user 事件 seq 3、title 事件 seq 4，title 的 `messageSeqs=[3]`）和 beta 会话，并改两工作区文件；反向批次 2 成功：旧源原 alpha 会话实际追加为 seq 2、3，`messageSeqs` 变为 `[2]`，beta 无偏移追加，文件写回；旧源隔离在反向批次后仍生效；⑦ 回退请求/批准/提交：两个工作区一起翻回，代次 3、方向 `forward`，旧源重新成为源端，原待命端（现目标端）alpha 基线变为 `targetEvents=5`、`markerPositions=[2]`、`sourceMarkerPositions=[]`；⑧ 回退后原源端再写 alpha 文件成功正向同步（batchSeq 3、文件写至远端）。
- **清理与未覆盖**：两端 `lab-0160` 目录、离线进程与临时数据目录均已清理；真实 6 工作区关系保持代次 1/正向、`batchSeq=11`、`lastError=null`、心跳正常，未被实验翻转。**真实 DSH 会话和面板上的 6 工作区在线切换未在本轮执行**，原因是本机验收会话仍在运行；协议、标记与多工作区状态机已由 94 项自动化测试与本次隔离双机实验覆盖。后续在真实关系上操作时，应等本机所有 Agent 空闲、确认待命端无写入后，由当前源端点击“请求切换”、待命端批准“接管”；回退同理。
## 已加载目标会话追加的时间戳与基线（0.16.1）

- **现场问题**：多工作区切换到对端后，在对端 `示例工作区B` 用已存在的会话生成文件，本机目标端在下一批同步报 `sync_target_session_diverged`（目标会话 `session-<local-1>`）。定位结果：切换完成 17:07:09.313；本机 DSH 于 17:07:17.905 给会话追加 `session/end-seed`；对端新源也追加自己的 end-seed；随后的成功批次把对端 marker 作为事件追加到本机会话。插件按准备的后缀（含源端 marker 的 `time=1798621638703`）计算目标基线哈希，但 DSH 的已加载 `Session.append(inputs)` 会把追加事件重新封装并赋新的目标端 `time=1798621637905`，实际落盘哈希不同，下一批用真实日志校验就必然失败。
- **修复**：`index.js` 的 `sessionBridge.appendSession` 在已加载会话路径返回 `live.append(inputs)` 的实际事件，持久化写入路径返回实际写入事件；`lib/session-restore.js` 在追加完成后按实际追加事件重算 `localEventsHash` 并校验追加数量；`targetEvents`/`targetHash` 随同步结果写回源端 outgoing，后续批次和切换校验都使用目标端实际日志哈希。目标端 0.16.1+ 即可修复该问题，建议两端同时升级。
- **回归**：`tests/sync.test.mjs` 的内存会话桥新增“模拟 live append 重写时间并返回实际事件”的开关，测试连续两批向已加载目标会话追加都成功，并断言源端基线的 `targetEvents` 与目标实际日志一致；另断言真实 `index.js` 会话桥返回实际追加事件。全量 96 passed / 0 failed。
- **限制**：已加载目标会话被 DSH 重新赋时间属于 DSH 行为；内容和本地标记计数不受影响。之后若移除并从这类旧目标副本重建/复用关系，0.16.1 及以前逐事件对齐比较包含时间戳，可能仍因时间不同拒绝复用；0.16.2 起复用对齐忽略目标端事件 `time`（仍比较类型与 data），不再因此拒绝。0.16.0 的现场关系已由用户在本机移除（解除隔离）；修复后应按“对端新源端 → 本机目标端”重新建立关系以带回对端新生成的文件和会话，而不是用旧关系强行重试。
## 切换校验容忍目标端 DSH 本地标题/投递元数据（0.16.2）

- **现场问题**：按“对端 → 本机”重建两工作区成功后（`exp-50mb.bin` 52,428,800 字节已到本机 `x:\demo-b`；17:34:31、17:35:06 两批，739 文件、3 会话），用户尝试在**对端请求切换、本机接管**，报 `sync_cutover_verify_failed`：目标端会话在基线之外出现了非生命周期事件 `session-<local-1>`（HTTP 409）。现场核对：本机目标会话 62 条连续事件，marker 索引 `[31,32,58]`；最近一次恢复种子后 DSH 自动追加了第 59–61 条纯本地元数据 `session/title-llm-request`、`session-log-deepseek/delivery-accepted`、`session/title`（基线之外共 4 条：1 条 end-seed + 这 3 条）。0.16.1 的切换与基线校验只容忍 end-seed，于是拒绝；这些元数据是会话标题/投递记录的本地日志，不是用户继续写入，也不需要对端回传。
- **修复**：`lib/sessions.js` 新增 `isTargetLocalSessionEvent`：空 `data` 的 `session/end-seed`，以及 `session/title`、`session/title-llm-request`、`session-log-deepseek/delivery-accepted` 三类 DSH 本地元数据均可容忍；`session/end-seed` 带非空数据的、`user/message`、`assistant/message`、`tool/*` 等真实内容仍判为基线外分叉并拒绝。`session-restore.js` 的基线校验与 `sync.js` 的 `_verifyTargetBaseline` 统一使用该判定，错误文案改为“非本地元数据事件（例如被继续写入）”。另 `reuseComparableEvent` 解构时忽略 `time`，使重建/复用对齐容忍 DSH 活跃 `Session.append` 重赋的目标时间；类型与 data 仍逐项比较。
- **回归**：`tests/reuse.test.mjs` 新增谓词与对齐测试（三类元数据 + end-seed 可容忍，真实 `user/message` 与非空 end-seed 拒绝；目标时间被重写仍对齐成功、内容改动仍拒绝）。`tests/sync.test.mjs` 新增 M1 连续批次在目标追加 4 条元数据后仍成功、再追加真实 `user/message` 则报 `sync_target_session_diverged` 且 batchSeq 不变；M2/M3 切换在目标有 4 条元数据 extras 时成功，反向同步的源/目标基线与 marker 映射正确，并继续把新源追加的 `user/message` 反向写入旧源原会话。另在复用对齐测试中补充真实形状断言（源含一个 `session/end-seed`，目标在其后再多一个 `end-seed` 并在尾部追加三条 DSH 本地元数据），期望 `prefixLength=3`、`markerPositions=[2,3,3,3]`；全量 100 passed / 0 failed。
- **限制**：容忍范围仅限上述 DSH 本地元数据与会话生命周期标记；目标端会话被用户或 Agent 继续写入（真实内容事件）仍会在切换或下一批同步被拒绝，此时应停止使用目标副本或重建关系。0.16.2 需两端 0.16.2+ 才完整（复用对齐忽略时间与切换校验容忍都依赖它）；旧关系在用户已解除后不能直接恢复，需重建。
## 直播 Agent 轮次计数与切换后续写（0.16.3）

- **现场**：0.16.2 两端部署后，用户按对端→本机重建并再次切换成功（17:52:51、17:53:04 本机成功批次；17:53:36 本机生成 `exp-10mb.bin` 10,485,760 字节）。17:54:12 本机同步报 `sync_failed: session "session-<local-1>": stored log is corrupt: SessionFormatError: turn/start does not open the expected turn`；解除本机关系后同步错误消失，但界面里上一轮回复被“运行了代码执行了命令”替代。解析本机会话 `session-<local-1>`：94 条连续事件，turn 顺序为 1（seq 10–30）、2（seq 34–57，来自对端）和又一条 2（seq 63–91，本机切回后新写）。第 63 条 `turn/start {turn:2}` 重复；DSH v4 校验要求 `turn/start` 的 turn 等于下一个尚未开始的轮次，因此报错；客户端按 turn 编号归并时旧 turn 2 的回复被新 turn 2 覆盖。
- **根因**：DSH 直播 `ReactLoopAgent` 在创建时把当前轮次固化到 `phase.lastTurn`，只有该 Agent 自己启动下一轮时才递增。插件把对端事件追加到它持有的 Session，Session 的 `turnBoundary` 投影会推进，但这个已存在 Agent 的固化计数不会更新。本机 Agent 自 17:07 起 `lastTurn=1`；17:34 同步追加了远端已结束的 `turn=2`，Agent 仍停在 1；17:53 本机成为新源端后启动下一轮，仍写 `turn=2`，于是日志与界面同时损坏。
- **修复**：`lib/sessions.js` 新增 `refreshLiveAgentTurnCounter(agents, sessionId)`：读取 `agents.turnBoundaryOf(agent.session)`；仅当没有未结束轮次、Agent 处于 `idle` 或 `maintenance`、且投影 `lastTurn` 大于 Agent 的 `phase.lastTurn` 时，提升 `phase.lastTurn`；运行中的 Agent 或未结束轮次不动，取不到字段时返回 false 不抛错。`index.js` 的会话桥在 `live.append` 后立即调用它（持久化追加 flush 后也尝试），并暴露 `refreshAgentTurnCounter`；`lib/sync.js` 的 `_verifyTargetBaseline` 在所有校验通过、翻转前对每个目标会话调用桥刷新，因此能修正升级前遗留的过期 Agent。这是针对 DSH 0.4.1 直播 Agent 内部字段的窄兼容层；DSH 若改变内部结构，helper 会安全地不生效，但届时应重新审查。
- **已损坏日志的修复**：升级本身不会自动修复历史日志。本机 `session-<local-1>` 已备份原始 zstd/JSONL 与旧投影缓存到 `<DSH_HOME>\lan-migration\session-repairs`；仅把 seq 63–91 的 11 个 `turn` 字段从 2 改为 3，其余内容不变；重压缩后原子替换，DSH `sessionFormatCatalog` 当前格式校验通过（94 条，turns [1,2,3]）。旧投影缓存 `storages\session_projcache\sessions\session-<local-1>.json` 已备份并移出，待 DSH 重启后重建。修复后必须重启 DSH，丢弃内存中的旧会话/Agent 才能继续使用；若在修复前继续使用该会话，内存中的旧 Agent 可能再次写入重复 turn。
- **回归**：`tests/reuse.test.mjs` 新增直播 Agent 轮次计数语义测试（空闲/维护中提升、运行中不改、未结束轮次不改、缺失字段安全返回）；`tests/sync.test.mjs` 新增真实会话桥在 `live.append` 后调用刷新、桥方法存在、切换校验调用桥刷新的断言。全量 **102 passed / 0 failed**（`sync` 23 项、`reuse` 7 项）。
- **限制**：插件无法通过 DSH 公开的 Agent 注册表按 id 卸载单个 Agent；该修复只刷新空闲/维护中的固化计数，不试图改变运行中的 Agent。目标端会话若正被使用或存在未结束轮次，插件仍会在基线校验时拒绝追加/切换，请先停止使用目标会话。两端都需升级到 0.16.3+；从 0.16.2 留下的已损坏日志仍需手工修复并重启 DSH。
- **日志物理帧要求（2026-12-30 现场补充）**：DSH 的 `session.v4.jsonl.zstd` 是 zstd 帧序列，第一帧必须且只能包含会话头部行，`dsh-session-persistence-jsonl` 的 `assertIndependentHeaderFrame` / `assertZstdHeaderFrame` 会在 list/读取时检查。初次修复把整份 JSONL 重压成单帧，逻辑格式目录 `sessionFormatCatalog` 能通过，但 DSH 重启后头部读取失败，会话从「示例工作区B」列表消失（`workspace.json` 仍关联该会话、文件仍在）。已重建为 95 帧（头部独立一帧 + 94 条事件各一帧，带校验和），共 95,423 字节、哈希 E14066DF…，内容与轮次 [1,2,3] 未变；直接实例化 `JsonlSessionPersistence` 调用 `list()/stat()` 验证返回 46 条且包含该会话（formatStatus=current）。修复历史日志时必须在逻辑修复后按该帧结构重新打包；运行中的 DSH 不会自动重新拉取已消失的冷会话，需要刷新窗口或重启 DSH。旧的单帧版本与重启时写回的旧投影缓存均已在 `session-repairs` 目录备份。
## 反向重建复用源端本地标记与投递水位（0.16.4）

- **现场**：本机已生成 10 MB，作为新源端（`session-<local-1>`，95 条，markers `[31,32,58,94]`，turn 1/2/3）选择“先让对端接收”，对端旧目标会话 `session-<remote-1>`（58 条，旧源端，markers `[31,57]`）重建时于 18:18:15 报 `sync_target_session_diverged`（目标端已存在会话……但其历史与本次完整导出不一致）。真实日志逐事件比对：对齐在目标 j=32（agent/inbox/spliced）对源 i=32（session/end-seed）处中断。
- **根因**：`alignReusedSessionPrefix` 只跳过目标端本地标记，不跳过源端从旧目标角色带来的额外本地标记（本机多出的 end-seed、标题/投递元数据）。当关系方向反转、旧目标成为新源端时，源端日志比旧目标多出这些本地事件，旧对齐因此返回 null。另外，跳过源端标记后事件 seq 左移，`session-log-deepseek/delivery-accepted` 的 `throughSeq` 若保持原值可能 `>= event.seq`，DSH v4 校验会报 `delivery throughSeq must precede its marker`。
- **修复**：对齐时在目标端下一事件不匹配且不属目标本地标记时，跳过 incoming 端的本地元数据标记并记录其 canonical 位置到 `sourceMarkerPositions`；目标端本地标记位置仍按 canonical 坐标计算。create 模式复用使用 `remapSessionSeqBetween(suffix, sourceMarkerPositions, markerPositions)` 映射新后缀（同时修正其内部序号引用），并把检测到的源端标记通过恢复结果 `reusedSourceMarkerPositions` 回写源端 outgoing 基线。`delivery-accepted.throughSeq` 保持保守记录值（不夸大投递水位），仅在重映射后 `throughSeq >= event.seq` 时下调到 `next.seq - 1`；`reuseComparableEvent` 比较时忽略 `throughSeq`。
- **实机验证**：按真实快照的 ID/路径映射（本机会话 ID→<remote-1> ID、`x:\demo-b`→`y:\demo-b`）运行新对齐：`prefixLength=59`、`markerPositions=[]`、`sourceMarkerPositions=[32]`；映射后缀 36 条到目标 seq 58–93，合并目标 94 条；源 canonical = 95-1 = 94，目标 canonical = 94-0 = 94；DSH `sessionFormatCatalog` 当前格式校验通过（turns `[1,2,3]`）。目标端 `session-<remote-1>` 无需清理，可直接复用。
- **回归**：`tests/reuse.test.mjs` 新增源端本地标记对齐（含混合 canonical 标记）和 `throughSeq` 越界下调断言；`tests/sync.test.mjs` 新增端到端测试：先建立关系使对端持有旧目标会话，再让源端插入额外 end-seed、标题元数据和新消息，移除并重建关系，验证旧目标会话被复用、源端标记基线 `[2]` 回写、后续增量继续追加。全量 **104 passed / 0 failed**（`sync` 24 项、`reuse` 8 项）。
- **当前状态与操作**：本机 outgoing（`<sync-id>`）和对端 incoming 仍为 batchSeq 0、同一错误；本机 outgoing 处于 paused。两端升级 0.16.4 后，用户可在面板恢复/重试该关系（若界面仍显示错误，按提示继续或重新发起持续同步）；旧目标会话不需要删除。两端都需 0.16.4+。
## 目标端追加回读持久化事件与基线短暂重读诊断（0.16.5）

- **现场**：用户完成新一轮同步与切换后，对端作为目标端于 18:47:12 报 `sync_target_session_diverged`：目标端会话 `session-<remote-1>` 与上次同步基线不一致。本机 outgoing `<sync-id>` 为 batchSeq 6、gen 2、reverse、paused；对端 incoming 同 batchSeq 6、lastError 18:47:12.104。两端真实日志：本机源 143 条，基线 142 条哈希 `<hash>` 与记录一致；对端目标磁盘 139 条、markers `[31,32,58,94]`，用插件 `hashJson` 计算为 `<hash>`，与 outgoing/incoming 的 `targetHash` 完全一致；目标端批次 6 restore-result 记录 `localBaselineEvents=139`、`localEventsHash=<hash>`、`sourceMarkerPositions=[120,120,120]`；目标磁盘文件 mtime 18:47:08.528。逐条比对：canonical 内容一致，seq 95–138 仅因各自作为目标端被 DSH 重赋时间而不同。
- **根因定位**：目标端 `_validateIncomingBatch` 会先校验清单基线与 incoming 状态一致（不一致会报 `sync_session_baseline_mismatch`），因此第 7 批进入恢复事务时清单基线就是 139/`<hash>`；之后只有 `readSession` 失败或返回内容与磁盘不同才会触发该错误。0.16.6 查明：`readSession` 因丢失 `ignorable` 标记的插件记录冷读抛错，被恢复事务捕获为 `local=null`。DSH 直播 `live.append` 的事件经 JSONL 写入缓冲落盘，`session/flush` 触发 `drainLive`；追加回读与基线读取都可能受该异步写入路径影响。
- **修复/加固**：`index.js` 的直播 `appendSession` 在 `live.append` 与 `sessions.flush(live)` 后调用新增 `readPersistedAppendedEvents`，用 `persistence.open(id,'read')` 最多按 0+40+120+300+700 ms 回读刚追加的 seq/type，返回实际落盘信封作为同步基线（失败则回退 live 实际事件）；新增桥接 `flushSession(id)`（直播会话则 `await sessions.flush(live)`）。`lib/session-restore.js` 的 append 模式在读取前与每次重读前调用可选 `target.flushSession`，基线不一致时按 50+150+400+800 ms 重读；仍不一致才以 `sync_target_session_diverged` 失败，消息附带“预期前 N 条哈希 xxxx…，实际读到 M 条、前 N 条哈希 yyyy…”。真正被改动的目标历史仍会被拒绝，不会被截断或覆盖。
- **回归**：`tests/sync.test.mjs` 新增“目标端短暂返回旧前缀仍成功追加”和“目标端历史真实改动仍安全停止且错误带预期/实际诊断”两个测试；更新 bridge 源码断言。全量 **106 passed / 0 failed**（`sync` 26 项、`reuse` 8 项）。
## 保留 ignorable 插件记录标记，修复目标端冷读拒绝与 sync_target_session_diverged（0.16.6）

- **现场**：0.16.5 部署并重启对端后，对端 DSH 界面报会话 `session-<remote-1>` 历史加载失败：`plugin:timeline/request`（seq 131）unknown to this harness and not marked ignorable，refusing to interpret the log。事件检查：源端 `plugin:timeline/request`（源 seq 134）`ignorable: true`；对端目标日志 seq 131 键为 `type,seq,time,data`，缺少 `ignorable`。对端 DSH 没有 timeline 插件。
- **根因**：目标端桥接用 `live.append([type,data,opts])` 追加事件，该接口不能携带 `ignorable` 标记；插件记录落盘后丢失 `ignorable: true`。对端 `validateStoredEvents` 在冷读时拒绝整个会话，`readSession` 抛错被 `session-restore` 捕获为 `local=null`，于是 18:47:12 报 `sync_target_session_diverged`；而磁盘 139 条用 `hashJson` 计算仍等于基线 `<hash>`。目标端 `_validateIncomingBatch` 已先通过，故清单基线本身一致，问题在读取阶段。
- **修复**：新增 `lib/session-append.js`：`appendEventsToLiveSession(live, events, appendPluginRecord)` 按顺序拆批，普通事件合批走 `live.append`；`ignorable: true` 且 type 以 `plugin:` 开头的事件逐个走 DSH `dsh-session-store` 导出的 `appendPluginRecord(live, type, data)`，保留 `ignorable: true` 并用 `live.eventAt(seq)` 取实际提交事件；缺少该 API 时抛 `session_plugin_record_unavailable`，不再写入不可读日志。`index.js` 新增 `loadAppendPluginRecord`，从 `process.resourcesPath`/exe 相邻 resources 动态 import `app.asar/dsh/node_modules/@deepseek-ai/dsh-session-store/lib/index.js`，使用宿主同一模块实例。
- **数据修复与验证**：对端 `session-<remote-1>` 的 seq 131 补 `ignorable: true`，重建为 140 帧 zstd（150,236 字节）；用真实 DSH `JsonlSessionPersistence` 在临时目录读取返回 139 条、eventState `shared-frozen`、event 131 `ignorable=true`，哈希 `<hash>` 与插件 `hashJson` 一致。对端原始日志与 `incoming.json` 备份在 `<remote-lab>\deleted-sessions\session-<remote-1>-ignorable-repair-*`。本机 outgoing（2 处）与对端 incoming（2 处）的 <remote-1> `targetHash` 同步更新为 `<hash>`。本机 47 个会话扫描无缺失 ignorable。
- **回归**：`tests/sessions.test.mjs` 新增普通事件与两个 `plugin:*` 记录、带 `surfaceOp`/`sourceEventSeqs` 的普通事件混合追加单元测试，断言顺序、实际提交事件与 `ignorable: true`，并断言缺少 API 时抛 `session_plugin_record_unavailable`；`tests/sync.test.mjs` 更新 appendSession 源码断言。全量 **107 passed / 0 failed**（`sessions` 6 项、`sync` 26 项、`reuse` 8 项）。需两端 0.16.6+。
## 审计发现第一批修复（0.16.7）

- **来源**：独立只读审计子智能体对 0.16.6 的审计（1 Critical/4 High/4 Medium/3 Low）。本版先落地 7 项低到中等风险修复，Critical 直播追加失败回滚与其余项见下。
- **修复**：① Windows 大小写折叠路径冲突：`lib/path-case.js` 的 `assertNoCaseInsensitiveCollisions` 在清单校验时拒绝最终文件/目录/删除集的折叠冲突；② 顶层白名单文件或整个顶层目录删除：已有文件基线（同步批次 >1 或增量基线存在）时跳过缺失条目，由基线差集生成 `deletedFiles`，首次种子仍抛 `snapshot_source_changed`；③ 回传 receipt：`_updateReceiptAfterReturn` 按 `replicaSessionId` 合并，仅文件/未选会话批次保留旧映射；④ 普通非打包文件：清单校验强制 `size/sha256` 与 blob 记录一致；⑤ Git 历史敏感路径：`captureGitRepo` 扫描 `git log --all HEAD --format= --name-only -z`，命中已删除的历史敏感文件即抛 `git_history_sensitive`，不生成 bundle；⑥ 切换根会话校验：`_verifyTargetBaseline` 要求目标工作区实际根会话集合与基线 `root:true` 目标会话完全一致；⑦ 面板：存在持续同步关系时隐藏“停止计划”按钮（同步提议阶段保留）。
- **测试**：新增顶层文件/顶层目录删除、receipt 合并、Windows 大小写冲突（含仅大小写改名墓碑）、Git 历史敏感文件、根会话解绑、普通文件 blob 元数据不一致等回归；全量 **111 passed / 0 failed**（`sync.test.mjs` 28 项、`client.test.mjs` 14 项、`reuse.test.mjs` 8 项等）。本地 0.16.7 尚未实机部署，当前实机仍运行 0.16.6 且热备/切换正常。
- **未处理**：Critical 直播追加失败后的内存/磁盘回滚一致性；嵌套 Git 仓库内容未纳入切换校验；目标端 `_commitIncoming`/`_saveIncoming` 失败仍确认 done；待命端批准切换后无本地取消/移除路径；chmod 等元数据变化不同步。
## 审计剩余项修复与直播回滚安全降级（0.16.8）

- **Critical #1 安全降级**：`lib/session-append.js` 在提交任何普通批次前先确认目标端可写入 ignorable 插件记录；`lib/session-restore.js` 拒绝同一批次的多个直播追加会话，并先追加冷会话、最后追加直播会话；`index.js` 在直播追加已部分提交后写入 `append-unsafe` 进程实例标记，后续追加以 `sync_target_live_rollback_requires_restart` 拒绝并要求重启目标端 DSH。重启后内存从磁盘重建，标记因进程实例不同而失效。
- **嵌套 Git 切换校验**：`lib/snapshot.js` 新增 `discoverGitRepositories` 与 `fingerprintGitRepository`（HEAD、heads/tags、受管工作树与未跟踪文件）。目标端每批 includeFiles 应用后记录各仓库 `{ repoPath, digest }`；切换提交前重新扫描目标端仓库集合与指纹，不一致以 `sync_cutover_verify_failed` 拒绝；翻转后旧源在成为待命目标时立即建立自己的基线。
- **目标端持久化确认**：确认 `done` 前短暂重试 `_saveIncoming`；仍失败返回 `sync_target_state_persist_failed`，清理活跃批次并后台继续重试；源端保留 pending，在随后的状态查询中采用目标端内存基线恢复。
- **待命端撤回批准**：approved 状态下可再次调用 `setCutoverDecision(syncId, false)`，与提交共用切换锁并在提交处理中复核状态；源端收到 rejected 后以 `sync_cutover_rejected` 结束且不翻转。
- **文件权限位**：`mode` 纳入文件基线与增量比较，仅 chmod 变化也会生成新批次并在目标端恢复权限。
- **测试**：全量 **118 passed / 0 failed**，含权限位往返、批准撤回、持久化失败恢复、Git 工作树/仓库集合切换拒绝与翻转后 Git 基线等新用例。
- **尚未实机验证**：切换成功后含 `.git` 目录的实机测试（自动化已覆盖嵌套 Git 切换校验）；会话归档/取消归档是否以及如何随同步传播，另行设计。
## 会话归档状态随持续同步镜像（0.16.9）

- **背景**：DSH 的归档状态在 `workspaceRegistry.archivedSessionIds`，不在会话日志里；归档会话保留工作区 `sessionIds` 槽位。此前归档只改变源端注册表，目标端副本仍显示且继续同步；取消归档后源端原会话仍在闭包内，因此继续同步。
- **源端**：每轮同步快照读取 `getArchivedSessionIds()`。事件未变、仅归档状态改变的会话以 `workspace.sync.archiveChanges`（`{ sourceSessionId, targetSessionId, archived }`）小条目随批次发送，不重发会话事件；新会话或事件有变化的会话条目携带 `archived`。`_hasChanges` 识别归档变更。
- **目标端**：会话事件写入并在工作区挂接完成后，事务按顺序调用 `setSessionArchived`（归档使用 `archiveSession(id,{stopActivity:true})`，取消归档使用 `unarchiveSession(id)`）；记录旧状态，失败时在 `rollbackEntries` 中恢复已改归档、会话与文件。归档应用失败则该批次不确认 `done`，源端退避重试。
- **切换**：提交前 `_verifyTargetBaseline` 校验目标端实际归档集合与基线哈希一致（不一致以 `sync_cutover_verify_failed` 拒绝）；翻转时 `_swapSession` 与 ack 校验保留 `archived`。
- **范围与限制**：仅持续同步关系（M1/M2/M3）镜像归档状态；一次性迁移与增量回传不迁移归档状态。旧发送端不带归档字段时目标端保持现状；要让归档随同步镜像，两端需 0.16.9+。
- **测试**：全量 **123 passed / 0 failed**，新增归档/取消归档镜像、新建即归档会话、目标归档失败重试、部分归档成功后的回滚、切换前归档状态不一致拒绝等用例。
## 切换请求首次点击无响应的修复（0.16.10）

- **现象**：源端点击“请求切换/请求切换回退”后按钮短暂变灰，但没有错误提示，对端也没有待批准卡片；连续点击几次才成功。
- **根因**：`requestCutover` 在同步循环任意一次 tick 进行中都直接返回 409 `sync_busy`。tick 约每 1.2 秒一次（即使没有变化也生成热会话快照），点击很容易撞上；而客户端错误只会渲染在整个面板最底部，用户通常看不到。
- **修复**：服务端在 `_busy` 时最多等待 6 秒让在途 tick 完成，随后重新校验暂停/错误/待确认批次/已有切换/首批水位；并发重复点击只允许一个请求在途；超时仍以 `sync_busy` 报错。客户端记录产生错误的操作 id，把切换操作错误显示在切换按钮旁；存在待确认批次时禁用请求按钮。
- **测试**：新增“等待在途检查后成功”“超时仍报 sync_busy”“重复点击只发送一次”三项同步测试及客户端源码断言；全量 **126 passed / 0 failed**（`sync` 40 项）。
## 分块上传重试、多直播会话与暂停语义修复（0.16.11）

- **分块上传重试**：`_pushSnapshot` 对分块上传的连接错误（例如 ECONNRESET）在同一批次内按 1/2/4/8/8 秒退避重试同一分块，最多 5 次；耗尽后才抛 `sync_upload_failed`（消息包含已重试次数）。短暂断连不再直接让整批失败。
- **多个直播会话**：目标端可能因 DSH 重启/自动恢复同时打开多个待追加会话。`SessionRestoreTransaction` 不再拒绝多个直播会话：冷会话仍先写入，直播会话按清单顺序随后写入。若直播追加或本批后续步骤（如归档应用）失败，`rollback()` 在恢复检查点前调用桥接 `markSessionAppendUnsafe`，标记本批已成功追加的每个直播会话；后续追加以 `sync_target_live_rollback_requires_restart` 拒绝，需重启目标端 DSH。
- **目标端暂停**：`setSyncPaused` 不再因 `_incomingBatch` 存在而拒绝暂停；暂停只禁止后续批次，在途批次允许完成。
- **测试**：新增目标端应用期间暂停、分块 ECONNRESET 批次内重试、多个直播会话追加、后续直播/归档失败时标记重启等用例；全量 **130 passed / 0 failed**（`sync` 42 项、`sessions` 10 项）。

## 同步阶段进度与对端长轮次交付区修复（0.16.12）

- **对端长轮次交付区**：两端日志对照确认 `deliverables/presented` 事件、文件描述和目标路径映射完整，目标文件存在。DSH 冷读历史每页最多 500 条消息，超长轮次可能从中间开始；窗口缺少该轮 `turn/start` 时，内置轮尾与交付区不会构建。客户端对已同步的目标会话识别“首个部分轮次缺少起点且窗口内已有该轮交付事件”，自动调用 `loadOlder()` 补齐起点（最多 8 页；不改会话日志）；加载后内置交付区恢复。
- **冻结与快照进度**：源端在等待 quiesce 前写入 `phase=freezing` 与开始时间，随后 `snapshotting` 显示已读文件数；上传阶段继续显示字节与分块进度。
- **目标应用进度**：`_httpComplete` 按 `verifying → materializing → backup → files / attachments / sessions → commit` 更新活动批次；`applyToTargets` 提供全局文件计数与会话/附件回调，`SessionRestoreTransaction` 每创建或追加一条会话后上报 `sessionsDone / sessionsTotal`。
- **源端可见性**：目标 `_targetState()` 与 UI 状态共享 `_incomingProgress()`；源端在等待 `/v1/sync/complete` 期间短间隔轮询状态并更新自己的 `progress.stage` 与计数。旧目标端没有该字段时仍按原流程完成。
- **面板**：显示标题、百分比（可计算时）、文件/附件/会话计数、已用时间；未知总量阶段显示动画进度条，减少“卡住”的误判。
- **兼容与测试**：新增 `targetSessionIds` 与进度字段，均为增量字段，协议版本不变；全量 **136 passed / 0 failed**（`sync` 44 项、`sessions` 11 项、`client` 17 项）。要同时显示这些阶段与阶段计数，需两端 0.16.12+。

## 补齐半截轮次交付区与 Git 忽略目录传输（0.16.13）

- **交付区仍缺失的根因**：0.16.12 的 `partialDeliverableTurn` 只在当前窗口内已经看到 `deliverables/presented` 时才补载；如果交付事件位于分页起点之前，窗口只含该轮结束段时不会触发。DSH 客户端的分页可能从一轮中间开始，因此“已完成但缺 `turn/start`”本身就足以判断需要补载。
- **客户端修复**：`partialCompletedTurn` 检查首个带 `turn` 的事件；若它不是 `turn/start` 且窗口内存在该轮 `turn/end`，自动调用 `loadOlder()`，最多 8 页，直到轮次起点进入窗口。所有本机已同步目标会话生效，不改会话日志；仍在流式进行、尚无 `turn/end` 的轮次不会额外加载。
- **Git 忽略文件**：`captureGitRepo()` 增加 `ls-files --others --ignored --exclude-standard` 扫描，写入仓库清单的 `ignoredFiles`。`build`、`node_modules`、缓存、依赖、运行时目录等默认目录名不再阻止 Git 忽略的工作树文件；`private_material`、`credentials`、`machine_local`、`git_metadata` 等安全类别、符号链接仍排除。目标端 `materializeTree` 在 clone/patch 与 untracked 之后恢复这些文件；清单校验会检查路径、敏感类别、重复项与 blob。
- **切换指纹兼容**：`fingerprintGitRepository()` 的版本 2 指纹纳入已传输的忽略文件；`_captureGitBaselineForRoot()` 写入 `version: 2`。旧状态没有版本字段时，`_verifyTargetBaseline()` 使用 `legacy: true` 重算旧指纹，升级本身不会导致已有关系的切换校验失败；下一批包含文件的同步后写为新基线。
- **测试**：全量 **138 passed / 0 failed**（`sync` 45 项、`sessions` 11 项、`client` 17 项）。新增：任意已完成半截轮次判定、交付事件在分页之前的自动补载模拟、Git 忽略的 `build`/依赖文件快照与恢复、敏感忽略文件排除、忽略文件变化指纹、热备中忽略文件更新与敏感文件不传输。

## 修复零字节 blob 同步暂存校验（0.16.14）

- **现场**：Git 忽略目录开始参与同步后，待发批次中有 372 处条目引用同一个 0 字节 blob `e3b0c442…`（空字符串的 SHA-256）；源端快照目录中的该 blob 存在且为 0 字节。继续同步到目标端校验时，报 `blob_missing: 缺少 blob e3b0c44298fc…`。
- **根因**：源端上传循环对 `offset === blob.size` 直接跳过，零字节文件没有任何分块可发；目标端接收开始只创建 `blobs/` 目录，不会创建对应的空文件，`verifyStagingBlobs()` 的 `lstat` 因此找不到文件。此前由 Git 忽略目录带进来的大批空缓存/锁文件触发了这条从未覆盖的路径。
- **修复**：`verifyStagingBlobs()` 在清单声明 `blob.size === 0`、暂存文件缺失且错误为 `ENOENT` 时创建空文件（`wx`，并发冲突按 `EEXIST` 处理），随后照常校验文件类型、大小与 SHA-256。非空 blob 缺失仍报 `blob_missing`，已有错误大小的文件仍按原规则拒绝。修复位于目标端公共校验路径，持续同步与一次性迁移、已有批次重试均生效；源端无需发送空分块。
- **测试**：全量 **139 passed / 0 failed**（`sync` 45 项、`sessions` 11 项、`client` 17 项）。新增或加强：快照夹具纳入 0 字节 Git 忽略文件并验证恢复；热备端到端同步同一空忽略文件及后续更新；`verifyStagingBlobs()` 对缺失零字节 blob 自动补齐、对缺失非空 blob 仍拒绝。

## 复用旧目标会话的工具结果 surface 路径对齐（0.16.15）

- **现场**：0.16.14 部署后，用户恢复同步，远端在恢复会话时于 23:58:53 报 `restore_failed: tool/result surface replacement may change only content`。目标端留下 `append-unsafe` 标记（对应正在同步的会话），但磁盘上的目标会话日志未被写入，最后修改时间仍是之前已确认的基线。
- **根因**：重建关系复用了旧目标会话。旧目标事件由早期关系按 `d:\…` 目标根保存，新关系批准的是 `D:\…`；前缀复用比较允许路径大小写差异，因此前缀对齐成功，但后续按新目标根映射的追加事件仍带新大小写。DSH 的 `tool/result` surface 替换只允许 `message.content` 不同，`message` 元数据、`turn`、`step`、`error`、`meta` 必须与目标原事件严格相等。真实源/目标日志中，追加后缀有 22 个替换指向旧目标已有工具结果：4 个严格相等，16 个仅路径大小写/斜杠等价，0 个存在其他非 `content` 差异。DSH 遇到这 16 个中的第一个即拒绝整批。
- **修复**：`lib/sessions.js` 新增 `alignReusedSurfaceReplacements()`；`lib/session-restore.js` 在所有 append 路径完成序号/ID 重映射后、计算目标基线哈希前调用。对单节点 `tool/result` surface 替换，若目标原事件与替换事件去掉 `message.content` 后仅在 `cwd`/`path` 的 Windows 等价拼写上不同，则保留替换的内容，并采用目标原事件的其余字段；真实元数据差异仍原样交给 DSH 拒绝。已插入后续会话的事件也会被纳入原事件查找。
- **实机数据核验**：用修复后的函数重放真实源会话、旧目标会话与目标根映射，22 个替换中 `content` 之外的不匹配从 16 个降为 0 个；目标日志无需改写。远端需重启 DSH 以清除本次失败留在内存中的 `append-unsafe` 标记，并加载新版插件；本机关联关系已由用户移除，需重新建立同步关系后再验证。
- **测试**：全量 **141 passed / 0 failed**（`sync` 45 项、`sessions` 12 项、`client` 17 项、`reuse` 9 项）。新增：surface 对齐只改路径拼写、保留新内容、真实非 `content` 差异不修；复用旧目标会话的恢复路径按 DSH 规则校验，修复前后可复现该错误。
- **部署状态**：本机插件已重载 0.16.15；远端已安装 0.16.15 并重启，面板显示 `v0.16.15`，安装文件已核对新对齐函数及恢复路径调用。旧 `append-unsafe` 标记的进程实例已不存在，目标会话磁盘日志仍保持失败前的基线。两端关系均已由用户移除，远端不会自动恢复监听；需先在远端点击“开始接收”，再重建同步关系验证。本机临时服务与取证文件、本次中止重试遗留的 6.9 GB 未引用快照已清理。**未提交/未推送**。

## 自动预载目标会话历史与取消源快照守卫（0.16.16）

- **现场**：0.16.15 部署后用户重新建立同步，批次 1 成功，远端最新两轮的单 xlsx 交付区已显示；用户要求打开旧会话时自动加载更早分页，让更早轮次的多附件交付区也不必手动滚动才可见。另有多轮现场反馈：源端大快照期间暂停或移除关系，DSH 工具守卫仍会阻挡工具，只有重启 DSH 才恢复。
- **历史自动预载**：DSH 客户端已有 `ISession.loadOlder()`。`client.js` 的已同步目标历史助手对当前打开的绑定逐页调用它，每页发布并渲染后才请求下一页，直到 `hasMore=false`；不修改会话日志。完成后再触发由 `hasMore=false` 短路；DSH `bufferOlder()` 重新置为 `hasMore=true` 后同一绑定会再次预载。另设无进展保护：若请求结束但首个事件序号未推进就停止重试；页面不可见时暂停，重新可见的下一次状态轮询唤醒已有绑定。最初尝试过 `loadThrough(0)` 一次性跳到最早事件，实机在 6.5 万事件的会话上把 DSH 进程推到约 4.4 GB 内存并长时间无响应，因此改为渐进分页，保留面板响应性。完整预载仍会随历史增长占用更多内存。
- **守卫取消**：持续同步的源端 barrier 阶段创建 `AbortController` 并记在 `_activeBarrier`，同时把 signal 传给 `quiesce.acquire()` 与 `createSnapshot()`。暂停/移除调用 `_abortActiveBarrier()`：若仍在等待 Agent 空闲，`quiesce.acquire()` 以取消结束并释放守卫；若在快照中，文件读取、包处理、Git 子进程会随 signal 中止，tick 的 `finally` 释放守卫。`_createSyncSnapshot()` 在 signal 取消时清理未完成快照目录；tick 对主动取消跳过退避和错误写入，因此暂停不会留下 `snapshot_cancelled` 错误。上传/目标应用阶段的在途批次不回滚。
- **测试**：全量 **144 passed / 0 failed**（`sync` 48 项、`client` 17 项、`sessions` 12 项、`reuse` 9 项）。新增：已同步目标会话自动逐页加载完整历史（逐页请求、空页/完成后不重复、缓冲后再次触发、未使用一次性跳转）、无进展页停止自动重试；暂停取消快照并释放守卫且不记错误、恢复后可完成批次；暂停取消 quiesce 等待；移除取消快照并释放守卫。

## 按需屏障、只传变化项与自动分页可靠化（0.16.17）

- **现场**：用户反馈没有会话新增时持续同步仍反复进入全量冻结、快照和热备，对端 `backups` 反复出现大量备份；同时 0.16.16 后旧轮次交付区仍不能自动显示。
- **同步根因与修复**：旧实现每 5 分钟（无 watcher 时 30 秒）无条件标记文件待同步；包含文件且工作区有嵌套 Git 仓库时每批都完整捕获全部仓库，目标端每批都备份、替换并重新指纹全部仓库；空闲 tick 还会生成空的会话快照且残留。0.16.17 先用 metadata/Git 探针决定是否需要屏障，屏障内按文件 metadata 跳过未变化文件、从未变化的 Git 仓库不进入清单，目标端只重新指纹本批变更仓库并保留其他仓库基线；仅会话批次不创建空备份目录；没有变化的会话不创建快照，未用/失败/取消的快照清理，启动时清理遗留未引用 `snapshots/sync-*`。被改动的 Git 仓库仍整仓传输、替换并备份一次。（0.16.21 起仓库内工作树文件按文件级增量原位更新，Git 状态或暂存区变化仍整仓替换，见下节。）升级后第一次屏障可能为旧基线补一次探测基线/ctime。
- **交付区分页诊断（三条只读子智能体，未访问远端）**：DSH 轮次模型与日志核对显示，本机源日志的 26 个 `deliverables/presented` 全部有合法负载与完整 `turn/start`、`turn/end`，压缩、end-seed、归档、显示模式不会隐藏旧轮交付区；DSH 在事件进入窗口后会重建所有轮尾交付节点。更早的 0.16.16 实现在任一页结束于 `historyLoadStatus='error'` 后永久停用自动分页，而 DSH 的手动“加载更早”会在 error 下重试，正好解释“手动滚有、自动没有”；同时 DSH 切走会话时 `bufferOlder()` 会释放预载窗口，助手仍在没有 conversation facet 的最近绑定上后台加载，隐藏窗口轮询还曾可能因漏掉 visibilitychange 停摆。已修：error 状态按 2/5/10/20/30 秒有界退避重试（同一窗口首事件最多 5 次），60 秒加载 Promise 看门狗；仅在 conversation facet 仍存在时自动分页，返回后重新开始；隐藏时保留轮询；目标会话从关系移除后清理绑定；补 DSH 会话控制器注入。
- **测试**：全量 **151 passed / 0 failed**（`sync` 53 项、`client` 19 项、`sessions` 12 项、`reuse` 9 项）。新增无变化不冻结/不备份、仅普通文件变化不带未变仓库、仅变化一个仓库不带未变兄弟、仅会话不建空备份、遗留快照清理、分页 error 退避恢复、无 conversation facet 暂停与返回恢复等回归。远端已升级到 0.16.17 并在面板确认 v0.16.17；目标会话最终确认仍需保持前台观察；切走目标会话再返回时 DSH 会清空旧窗口，需要重新逐页预载。

## 升级时沿用目标端 Git 基线（0.16.18）

- **现场**：0.16.17 部署后恢复同步，首次屏障生成了约 3,972 MB 源端快照；其中约 3,817.9 MB 是两个上次成功同步后未变化的 Git 仓库的忽略工作文件，实际业务变化只有 1 个普通文件与 4 个会话。快照完成后源端 `batchSeq=3`，目标端应用了全部 6 个仓库，造成不必要的传输、磁盘写入与目标备份。
- **原因**：旧 `outgoing.json` 没有 Git 仓库 probe 基线。0.16.17 探测只能将缺少基线的仓库当作变化；首次屏障在建立基线前已经把它们全部捕获。
- **修复**：目标状态响应新增各工作区 `gitRepositories` 的目标端校验指纹；源端启动/首次无待处理批次 tick 时，若存在缺少 probe 基线的仓库，则取目标状态并确认 `batchSeq` 相同，逐仓库计算源端内容指纹。只有源端与目标指纹相同才登记轻量 `probeDigest` 并跳过；不同或目标无记录则正常捕获。已有全部 probe 基线的关系直接记录初始化版本，不做目标往返或额外哈希。目标旧版本或网络不可用时回退旧行为，失败重试间隔 30 秒。
- **边界与测试**：该修复不追溯撤销已经完成的 0.16.17 批次，只防止未来升级/重建后首次屏障再次重捕未变化仓库；首次比较仍会读取一次仓库内容计算哈希，但不生成同规模快照/备份；变更仓库仍整仓传输、替换、备份。新增旧关系基线自动对齐与仅变化仓库进入批次的回归；全量 **152 passed / 0 failed**（`sync` 54 项、`client` 19 项、`sessions` 12 项、`reuse` 9 项）。用户再次切换到远端后已部署 0.16.18 并重启，目标端安装文件校验含 Git 指纹状态字段与自举逻辑，面板显示 `v0.16.18`；两端同步仍保持手动暂停，批次 3 已应用的目标仓库和备份未删除。

## 限制超长目标会话自动历史预载（0.16.19）

- **现场**：0.16.18 部署后源端恢复，发现批次 4 仅约 7.3 MB（1 个普通文件、1 个仓库、1 个会话），说明增量修复已生效；但目标端随后无响应：源端心跳/连接全部 `target_unreachable`（连续失败 59 次），目标端迁移面板卡在加载。源端仍有 pending 批次 4，因目标不可达重试。
- **判断**：目标端进程虽刚重启，但目标会话在 0.16.18 客户端下打开时会自动拉取约 58 页旧历史。DSH 对话视图非虚拟化且保留完整事件窗口，打开/切换该 6.5 万事件会话可导致目标端渲染器与 Host 资源耗尽；目标端面板不可用与此吻合。该风险在 0.16.16–0.18 的分页修复后一直存在，本轮必须优先消除。
- **修复**：`client.js` 自动历史助手新增安全阀：尾页首事件序号超过 6,000 不自动预载；即使符合条件，每个绑定最多自动加载 8 页。大历史使用 DSH 原生手动滚动；小/中型会话保留逐页加载、error 退避、加载看门狗与 conversation facet 门控。超长会话旧轮交付区不再自动加载，后续若要自动展示需另做轻量交付索引/按需跳转。
- **验证状态**：`client` 21 项、全量 **154 passed / 0 failed**。用户切回远端后，首次安装被旧的渲染器崩溃对话框挡住（脚本未覆盖文件），关闭对话框后重跑成功：目标端升级到 0.16.19、6 个进程恢复、监听恢复、面板显示 v0.16.19。目标端最大进程约 692 MB、所有进程 Responding=True；但源端 `_postStatus` 仍持续报网络错误，心跳正常。

## 同步状态响应上限与网络错误误报（0.16.20）

- **原因**：同步状态包含 7 个工作区、9,062 文件、1,043 目录和 6 个 Git 仓库校验值；明文约 2.16 MB，加密后约 3.85 MB，超过 `postJson` 默认 2 MiB 响应上限。超限时响应被销毁且异常无错误码，`_postTarget` 报 `target_unreachable`/网络错误；心跳响应很小所以仍成功，造成“目标端在线但批次重试失败”。
- **修复**：`lib/service.js` 增加 16 MiB `MAX_LAN_RESPONSE_BYTES`，`_postTarget` 向传输层传递 `maxResponseBytes`；协议、认证、加密和状态结构不变。新增 service 回归，全量 **155 passed / 0 failed**。
- **验证状态**：目标端已安装并运行 0.16.19（含大历史安全阀；首次安装被旧崩溃对话框阻止，关闭后重装成功），面板显示 v0.16.19、进程内存正常且 Responding=True。本机源端重载 0.16.20 后，大状态响应已能读取，批次 4 在 02:53:11 完成：`batchSeq=4`、无 pending/error、peerReachable=true、无源端快照；批次仅约 7.3 MB，含 1 个普通文件、1 个仓库、1 个会话。目标端仍为 0.19，当前源→目标路径工作正常；若未来方向翻转，目标端需升级到 0.20+ 才能读取大加密状态响应。

## DSH 原生交付区的界面架构边界（只读核查）

- **结论**：DSH 0.4.1-alpha.1 的原生交付卡片是 `conversation.chat.turnTail` 的槽位内容，而不是独立的交付物列表/投影。`DeliverablesTail` 只在已加载的 `turn-tail` 节点内渲染，`deliverablesDefinition` 依赖 `turn/start`，`turn-tail` 依赖同一轮 `turn/end`；没有 `turn/start` 或 `turn/end` 在已加载窗口中，就不会生成对应交付数据/卡片。`ChatFlow` 对已加载的全部 `entries` 直接渲染，未做虚拟化；加载全部旧页会把整段对话保留在 DOM/内存中。
- **原生机制**：全日志 `turnOutline` 提供 `TurnNavigator` 的轮次轨道，但不包含交付物信息；点击未加载轮次时导航逻辑调用 `loadThrough(seq)`，会按需加载到该轮。也就是说，旧交付卡片的原生路径是“先加载该轮历史，再显示卡片”。
- **对当前问题的影响**：同步数据正确，所有旧轮交付事件完整且手动滚动/跳转能显示；无法同时自动加载超长会话的全部旧卡片又保持目标端可用，是 DSH 界面缺少独立、虚拟化/懒加载的交付物区域所致，不是继续调 `loadOlder` 参数可以消除的插件缺陷。0.16.19 因此对大历史关闭自动全量预载，改为原生手动/轮次轨道导航。
- **次要上游缺口**：`TurnTailNodeView` 直接读取 `owner.turn.data` 而不订阅 `useTurnData('deliverables')`，若交付数据在 turn-tail 节点身份稳定时变更，可能不刷新；当前已核对的 26 个交付事件均在 `turn/end` 之前且分页按轮对齐，因此不是本次的主要原因。0.16.22 起插件对已同步目标会话的迟到 `deliverables/presented` 执行会话级重建补偿（见 M1 文档）；DSH 核心仍未修改，上游订阅缺口仍待修复。
- **后续选项**：使用 TurnNavigator 按需跳到旧轮；在迁移面板实现轻量“旧交付物索引”（Host 只读解析目标会话事件，显示可打开/预览的交付文件，不加载聊天历史）；或上游 DSH 改造为虚拟化/独立交付物 projection。当前仅记录结论，未修改 DSH 核心或新增交付物索引功能。

## 仓库内部工作树文件级增量（0.16.21）

- **范围**：只对嵌套 Git 仓库的工作树文件做文件级增量（未提交的已跟踪修改、未跟踪文件、可迁移的 Git 忽略文件与删除项）；Git 状态变化、暂存区/未合并/非普通文件等不支持状态或旧目标无能力时仍回退整仓替换。不是仓库内部提交级增量，也不保留目标端 Git 暂存区。
- **协议与目标应用**：incremental 仓库条目只含 `files`、`deletedFiles` 与不变的 HEAD/分支/refs/远端等元数据；目标端 `materializeTree()` 跳过它，`applyToTargets()` 先核对目标仓库 HEAD、全部 heads/tags 引用和当前分支必须与批次一致，再从 blob 原子替换文件并删除路径，沿用文件级备份与回滚。目标端 `_validateIncomingBatch` 要求增量仓库已存在于目标基线；`_validateTransferManifest` 校验路径、类型、blob 大小/哈希。目标仓库 Git 状态偏离时返回 `target_git_state_mismatch`。
- **切换与回退**：incremental 批次不改目标仓库 HEAD/refs/分支；最终补差同样可以使用仓库内增量。目标端收到批次后，以已验证的逐文件指纹记录（incoming.json 的 version 3）加上本批更新/删除项增量推导新摘要并持久化，不重读多 GB 仓库；旧目标基线首次增量会完整哈希一次建立记录。切换校验读取目标仓库实际指纹与基线摘要比对，version 3 与 version 2 使用相同指纹算法，不触发 old legacy 算法。
- **兼容与升级**：目标端 ping/状态广播 `capabilities.gitFileIncremental`，源端只在对端具备能力时发送增量条目；旧目标继续接收整仓批次。升级关系里未变化的仓库可从探针元数据直接建立源端逐文件基线，不读内容；已变化的仓库首次仍整仓一次。目标端 capability 只表示能校验/应用 incremental 清单；实机需两端 0.16.21+ 才能启用。
- **测试**：新增 5 个 sync 回归（原位增量与未变文件不重传、目标摘要与完整指纹一致、脏已跟踪修改/删除/恢复、目标 HEAD 分叉拒绝、暂存区与无能力目标回退整仓）；全量 **160 passed / 0 failed**。
- **0.16.21 部署与实机验证状态**：目标端已升级并重启到 0.16.21（安装包 SHA/标记校验通过，旧插件备份保留，6 个 DSH 进程和监听恢复），源端已重载 0.16.21 并识别能力。空闲后的首个文件屏障把插件仓库整仓捕获一次，6 个仓库均为 version=2 逐文件基线；随后真实增量批次只包含 README.md 的 1 个文件增量，目标备份无整仓替换记录（`replacedRepositories=[]`、`incrementalRepositories` 记录该仓库 1 文件 0 删除），目标 README SHA-256 与源端一致（181,720 字节），目标端该仓库基线升级为 version=3（50 条逐文件记录）。切换校验尚未在实机再次执行，自动化覆盖。

## 目标会话迟到交付刷新兼容与离线门控（0.16.22）

- **迟到交付刷新**：源端窗口/目标会话的 DSH 原生交付卡依赖 `turn/end` 的轮尾节点；DSH 0.4.1-alpha.1 的 `TurnTailNodeView` 与 `AssistantNodeView` 没有订阅 `deliverables` 数据。插件客户端仅在已同步目标会话中出现“同轮 `turn/end` 之后追加 `deliverables/presented`”时重建该 Conversation，刷新内置交付卡与最终回复行内引用；不改变会话事件、切换校验或基线。
- **远端不可达时不冻结/不快照**：待命源端在屏障/会话快照前通过 `_ensurePeerDetected()` 认证探测目标；目标未响应时整轮跳过，不冻结工具、不进入 `freezing`、不生成快照或待上传批次。待命端无需升级协议；目标恢复后由心跳和下一次 tick 补传。
- **测试与状态**：新增两条回归；全量 **162 passed / 0 failed**。本轮只提交并推送源码，未部署、重载或重启目标端 DSH；0.16.22+ 的源端 Host 与目标客户端插件需分别部署后才会生效。
