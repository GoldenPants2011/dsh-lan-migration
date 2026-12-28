# Phase 0 实现说明（历史）

> 本文记录最初只读骨架。当前版本已进入 Phase 1 实验版，新增冻结、快照、加密续传与目标端恢复/回滚；以 README 与 [PHASE1.md](PHASE1.md) 为准。

## 目标与不变量

Phase 0 的目标是先把两条高风险链路做成可运行、可验证的骨架：

1. **只读盘点**：真实读取 DSH 当前注册的工作区，并给出可信的 dry-run 报表；
2. **人员授权**：局域网请求必须经过配对码证明与目标端用户在本地面板的确认。

不变量：

- 不写入用户工作区、不写 profile/凭据、不运行安装器、不改注册表；
- 目标端的“批准”只能由 Plugins → 局域网迁移 的本地面板触发；
- Agent 工具 `lan_migration` 只有 `status` / `dry_run` / `requests` / `pairings` 四种只读查询；
- 局域网载荷不依赖 DSH Web 的浏览器认证；使用插件自己的认证与加密；
- 联网默认关闭：只有用户点击“开始接收”后才监听 LAN 地址。

## Host / Client 通信

Host 入口 `index.js` 用 Cordis 的 `ctx.provide('lanMigration', instance)` 注册一个普通 JavaScript 服务对象，namespace 为 `lanMigration`；对象携带 DSH 0.4 Gateway 读取的版本化 source-mode Remote 元数据（`@deepseek-ai/dsh-typert-protocol/remote-methods`，版本 1，直接调用标记）。这样无需构建/生成步骤，也无需运行时的第三方包 import；本地链接安装的 bundle 可以只依赖 Node 内置模块。这是当前版本的 source-mode 兼容做法，升级 DSH 时应重新核对 Gateway 的 source-mode 协议。

Client 半部通过 DSH 自身的已认证 RPC 调用：

```js
ctx.connection.rpc.call('/api', 'lanMigration/state', { args: {} }, undefined)
```

Host 包装层把已知业务错误返回为 `{ ok: false, error: { code, message } }`，成功返回 `{ ok: true, value }`；Client 解开这一层后更新界面。错误码在界面中映射到中英文 locale 文案。远程方法不接受“批准权限”之类的参数，因为权限动作本身就是单独的本地面板方法；模型没有调用这些方法的工具。

## 只读盘点

`getWorkspaceDescriptors()` 从 `ctx.get('workspaceRegistry')` 实时读取：

- `workspace.id`、`title`、`defaultEnvironmentId`、`sessionIds.length`；
- `environments.get(defaultEnvironmentId).resources` 中的目录资源（主目录/附加目录）。

`scanWorkspaces()` 对每个目录只调用 `stat`、`readdir({ withFileTypes: true })` 和 `lstat`。不 `readFile`、不 `createReadStream`、不打开目录内容文件。目录联接和符号链接不跟随，直接计为排除；缺失路径只报告，不创建。

默认排除按名称/后缀分类（`private_material`、`credentials`、`machine_local`、`git_metadata`、`cache`、`runtime_state`、`dependencies`、`build_output`、`temporary`、`reparse_point`、`special_file`）。这是一层保守的默认策略，不是数据防泄漏的完整替代；后续阶段仍需独立审查。

大目录策略：顶层目录名为 `_work` 或统计体积 ≥ `largeDirBytes`（默认 1 GiB）时，标记 `optional: true, defaultSelected: false`，并进入工作区的 `optionalEntries`。`includedBytes` / `includedFiles` 及扫描总数的 `proposed*` 字段都排除这些大目录。目标端批准时可以显式勾选，但 Phase 0 仍不会传输。

计划 `buildPlanFromInventory()` 去掉临时扫描元数据，保留：工作区身份/标题/会话数、目录、顶层元数据、排除计数、可选大目录、预计大小/文件数和 `features` 标志（全部为 `false`）。发送前计算规范 JSON 的 SHA-256 作为 `planHash`。

## 局域网协议 v1

所有载荷是 UTF-8 JSON。规范 JSON 使用键排序、拒绝非有限数的 `canonicalize`，用于哈希和配对证明。没有第三方运行时加密依赖，只用 Node `node:crypto`/`node:http`/`node:dgram`。

### 1. 发现（仅提示）

- 目标端开始接收后监听 UDP `42820`（可配置；0 表示禁用），只在所选网卡上监听应答，并只回复同一子网的私有地址。
- 发起端向各私有网卡定向广播地址和 `255.255.255.255` 发送 `{ magic, v: 1, type: "probe", probeId }`，等待 1.4 秒。
- 目标端回复设备名、运行时指纹、instanceId、HTTP 端口。发起端只接受 probeId 匹配且来源为私有/回环 IPv4 的响应。
- 发现结果不携带也不能证明信任；配对仍必须完成下面的密码学握手与 UI 批准。

### 2. 配对握手

1. 发起端生成临时 X25519 密钥对和 16 字节随机 `clientNonce`，`POST /v1/pair/begin`，发送设备信息、公钥、nonce。
2. 目标端检查正处在接收状态、配对码窗口有效、请求限速；生成临时 X25519 密钥对和 `serverNonce`，计算：
   - `shared = X25519(serverPriv, clientPub)`
   - `transcript = SHA-256("…/pair-transcript" || clientNonce || serverNonce || clientPub || serverPub)`
   - `pairKey = HKDF-SHA256(shared, salt=transcript, info="…/pair-key" || code)`
3. 目标端返回 `serverPublicKey`、`serverNonce`、设备信息；配对码本身不经过网络。
4. 发起端计算同一 `pairKey` 与 `proof = HMAC-SHA256(pairKey, …transcript… || device)`，`POST /v1/pair/confirm`。
5. 目标端常量时间验证 proof。成功才创建 `pairingId`（128 bit 随机），状态 `awaiting_target_approval`；连续失败会删除握手。
6. 两端由 `pairKey` 经 HKDF 派生方向密钥 `c2s`（发起端→目标端）和 `s2c`（目标端→发起端）。
7. 用户在本地面板批准后，目标端才把内存记录改为 `approved`，发起端轮询时收到密封的已批准状态。

配对码是 120 bit 随机值（15 字节 → 24 个 Crockford Base32 字符，成组显示 6 组），默认 10 分钟有效，且**成功配对一次后立即轮换**；旧码不能再次用于注册设备。目标端在配对码轮换或停止接收时清除未完成握手；已证明但等待 UI 批准的请求有独立的 5 分钟过期时间。配对/信任记录不落盘。

### 3. 只读计划请求

```
POST /v1/requests
X-DSH-Pairing-Id: <pairingId>
X-DSH-Request-Id: <requestId>
X-DSH-Plan-Hash:  <sha256(canonical plan)>
body: { protocol: 1, sealed: "v1.<nonce>.<ciphertext>.<tag>" }
```

- 只接受已批准配对，且来源地址必须与配对握手地址一致。
- 需要有效的 `requestId` 与 64 位十六进制 `planHash`。
- `sealed = AES-256-GCM(c2s, JSON{plan, planHash})`，AAD 为 `…/request|<pairingId>|<requestId>|<planHash>`。因此请求头里的请求 ID 或计划哈希被改动都会导致认证失败。
- 目标端验证 GCM tag，重新计算 `hashJson(plan)` 与 `planHash` 一致，拒绝重复的 requestId（24 小时内记住已接受 ID），检查计划结构、设备 instanceId 与配对记录一致、时间戳窗口。
- 计划在目录和元数据层面进入 `awaiting_user`；在 UI 确认前不改变任何用户数据。
- 决策在内存中按用户修改后的选择计算 `approvedPlanHash` 并记录。返回给发起端的状态通过 `/v1/requests/status` 轮询，响应同样用 `s2c` 密钥 AES-GCM 密封；轮询认证使用 `HMAC-SHA256(pairKey, purpose || ids)`，双方以常量时间校验。

### 4. 防重放与失败处理

- 相同 `requestId` 再次提交 → `409 replay_detected`，不会覆盖现有请求。
- 密文、AAD、计划哈希、来源地址、配对状态任一不匹配 → 拒绝，不创建请求。
- 配对/请求状态有 TTL，过期后界面显示“已过期”。
- 停止接收后仍保留内存中的待确认请求，但本地面板禁用批准/拒绝并提示重新开始接收；服务端同样拒绝记录无法回传的决定，避免发起端无限等待。重新开始接收后仍可处理未过期的待确认请求。
- 目标端重启（内存清空）后，旧 `pairingId` 查询返回 404，发起端将配对/请求标为过期并要求重新配对，不降级为无认证通道。
- 局域网接口只使用 `POST`；所有正文有大小上限、来源为私有/回环 IPv4、配对/状态接口有每分钟限速；错误响应不回显密钥或密文。
- 这只是 Phase 0 控制面；没有文件数据传输，也就没有“半文件”应用路径。未来的传输阶段必须继续使用 staging、哈希校验、断点续传和回滚设计。

## 本地面板 API（仅 DSH 已认证 Client）

`lanMigration` namespace 暴露：`state`、`scan`、`startListening`、`stopListening`、`rotatePairingCode`、`scanLan`、`pairWithTarget`、`approvePairing`、`rejectPairing`、`approveRequest`、`rejectRequest`、`sendRequest`、`refresh`。

这些方法由 `client.js` 通过 `ctx.connection.rpc.call` 调用。`approvePairing`、`rejectPairing`、`approveRequest`、`rejectRequest`、`startListening`、`stopListening`、`rotatePairingCode`、`pairWithTarget`、`sendRequest` 没有 Agent 工具映射。`lan_migration` 工具只读调用 `service.readOnlyForAgent()`，其 `status` 输出不含配对码、密钥或任何原始凭据。

## 当前实现限制

- 内存状态：Host 重启清空。
- 没有 profile 迁移、工具链检查输出（Phase 0 范围）、quiesce、文件传输。
- 只支持 Windows/Node 桌面端所用的 Node 内置 API（`node:crypto` X25519 等）；Linux 理论可用但未验证。
- 发现只做子网定向广播，不实现 mDNS/组播；跨网段需手动输入地址。
- HTTP 请求都是短请求；没有流式/分块能力，符合本阶段仅传小型 JSON 计划的范围。
- `client.js` 是手写 lazy-CJS 工厂，无 JSX/打包步骤；任何 UI 改动都应通过本地 Plugins 页真实渲染验证。
