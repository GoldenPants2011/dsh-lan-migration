# Phase 1 实现说明：正向工作区迁移（实验版）

## 范围与授权链

Phase 1 在 Phase 0 的只读盘点、配对和 user-only 确认之上，增加从发起端到目标端的正向工作区迁移。写入目标文件需要同时具备：

1. 目标端用户在本地面板批准配对；
2. 目标端用户批准迁移计划，并为每个纳入工作区填写绝对目标路径；
3. 发起端用户在本地面板显式点击“开始迁移”。

批准决策 `decision` 包含 `selection`、`pathMappings`、`originalPlanHash` 与 `approvedPlanHash`。`approvedPlanHash` 覆盖原始计划哈希、选择与目标路径，后续快照清单必须携带同一 `approvedPlanHash`。Agent 工具 `lan_migration` 仍只有只读查询，不能批准、开始、重试或取消。

## 插件级 quiesce（`lib/quiesce.js`）

`startMigration(requestId)` 启动的后台任务首先调用 `QuiesceController.acquire()`：

1. `ctx.tools.guard()` 安装同步 guard：仅放行 `lan_migration`，其它工具返回带 `QUIESCE_ACTIVE` info 的拒绝；这是单调 guard，后续监听器不能重新允许。
2. 读取 `ctx.agents.list()`。跳过已 idle 的 Agent；对 running 且有 `whenIdle()` 的 Agent 等待其空闲。默认 15 秒超时，超时失败并释放 guard，**不调用 cancel**。
3. 对 live session 调用 `ctx.sessions.flush(session)`（若服务提供 list/flush），对 `sessionPersistence.flush()` 与 `drainFlushed()`（若存在）落盘。
4. 状态 `idle → freezing → flushing → frozen`；`release()` 移除 guard、恢复 idle，幂等。请求取消或超时都走同一释放路径。
5. 快照完成（或失败）后立刻释放冻结，传输阶段不再冻结源端。

限制：插件无法冻结外部程序、用户直接编辑或其它进程的写入。快照读取每个普通/未跟踪文件前后比较 size 与 mtime，变化则 `snapshot_source_changed` 中止；这是检测而非文件系统快照。严格停机模式不在 Phase 1。

`quiesce_timeout` 发生在任何快照读取之前，未生成 manifest；同一已批准任务会标记为可重试，由发起端用户再次操作后重新获取冻结。Agent 仍在运行时会按设计超时，不会强杀会话；实机操作应等 Agent 空闲，或在自动轮转的测试环境中先暂停目标后再由用户启动。

## 内容寻址快照（`lib/snapshot.js`）

工作目录：`$DSH_HOME/lan-migration/snapshots/<migrationId>/`，包含 `manifest.json`、`blobs/<sha256>`；创建前清理同一 migrationId 的旧目录。成功后源端快照在任务完成后清理，失败/取消时保留以支持续传。

### 普通目录与未跟踪文件

按 `decision.selection`：

- `included=false` 的工作区跳过；
- 工作区内只纳入计划顶层条目中非 optional 的条目，以及用户在目标端显式选中的 optional key（`0:<topName>`）；
- 递归时应用与盘点相同的默认目录/文件排除；符号链接/联接不跟随；
- 文件复制到临时文件并同时计算 SHA-256，完成后按 blob ID 原子移动；相同内容去重；
- 记录 `{path,size,mtimeMs,mode,blobId}`；同时记录遇到的目录（含空目录）用于恢复。

### Git 仓库

在工作区普通树中检测 `project/.git` 等嵌套仓库（`.git` 目录或 worktree 文件），整个仓库走 Git 路径：

1. 验证是工作树且根等于检测目录；拒绝跨出当前目录的根级仓库、含子模块（`160000`）的仓库、无 HEAD 提交的空仓库。
2. 检查所有已跟踪路径：任何组件命中 `private_material` / `credentials` / `machine_local` 即抛 `git_tracked_sensitive` 中止，未上传历史。已跟踪的构建/缓存类文件仍会存在于历史 bundle 中。
3. `git bundle create <tmp> --all HEAD`：保留历史、本地分支、标签与 HEAD。
4. `git diff --binary HEAD`：保留已暂存/未暂存的跟踪文件改动，含二进制补丁；无改动则 `patchBlobId=null`。
5. `git ls-files --others --exclude-standard -z`：列出未跟踪且未被 `.gitignore` 忽略的文件；再次应用默认敏感/缓存/临时排除；符号链接跳过；作为 `git-untracked` blob。
5.1（0.16.13）`git ls-files --others --ignored --exclude-standard -z`：列出被 `.gitignore` 忽略的工作树文件；`isGitIgnoredPathTransferable()` 只排除凭据、私钥、私有材料、机器相关配置与 `.git` 元数据，`build`/`node_modules`/缓存/依赖/运行时目录若被 Git 忽略则保留；只接受普通文件，符号链接跳过；作为 `git-ignored` blob 写入 `ignoredFiles`。目标端在 clone/patch 与 `untrackedFiles` 之后恢复；切换指纹也会覆盖这些已传输文件（旧基线使用 legacy 指纹过渡一次）。
6. 记录 `refs/heads/*` 与 `refs/tags/*` 的 `{name,commit}`，以及 `headCommit`、`headBranch`/`detached`。
7. `git remote` 的 URL 经 `sanitizeRemoteUrl()` 去除 URL 内嵌用户名/口令（如 `https://user:secret@host/...` → `https://host/...`），记录 `redactedRemoteCount`。不读取系统凭据管理器，不记录 token。
8. 记录源仓库解析后的 `core.autocrlf`（`true`/`false`/`input`，未设置按 `false`），恢复时用于 clone 与 apply 以保持行尾。

Git 可执行文件选择（0.6.1）：`resolveGitExecutables()` 会探测官方 Git 安装、`%LOCALAPPDATA%\Programs\Git`、GitHub Desktop 的 `app-*` 自带 Git 以及 Flutter MinGit，以 `git --version` 选择最高版本作为普通操作的主 Git；`DSH_GIT_EXECUTABLE` 或显式路径仍最优先。Git for Windows 2.56.x 存在超长 junction 仓库根的回归，所以达到长路径阈值的嵌套仓库使用最新且非 2.56.x 的可用候选（本机/远端为 MinGit 2.15.1）。如果没有兼容旧版本，长路径仓库根的 Git 操作可能失败，但普通文件长路径仍由 Node 文件 API 处理。

`manifest.json` 结构：

```jsonc
{
  "schemaVersion": 1,
  "migrationId": "...",
  "requestId": "...",
  "planHash": "<sha256(canonical plan)>",
  "approvedPlanHash": "<decision.approvedPlanHash>",
  "createdAt": "...",
  "sourceDevice": { "instanceId": "...", "name": "...", "platform": "win32", "fingerprint": "..." },
  "workspaces": [{
    "workspaceId": "...",
    "title": "...",
    "sourcePrimaryPath": "...",
    "targetRootPath": "D:\\Restored\\...",
    "directories": ["empty-me", "src"],
    "regularFiles": [{ "path": "README.md", "size": 123, "mtimeMs": 0, "mode": 420, "blobId": "<sha256>" }],
    "gitRepositories": [{
      "repoPath": "project",
      "headCommit": "...",
      "headBranch": "main",
      "detached": false,
      "refs": [{ "name": "refs/heads/feature", "commit": "..." }],
      "coreAutocrlf": "false",
      "remotes": [{ "name": "origin", "url": "https://example.com/repo.git" }],
      "bundleBlobId": "<sha256>",
      "patchBlobId": "<sha256>|null",
      "untrackedFiles": [{ "path": "notes/x.txt", "size": 1, "mtimeMs": 0, "mode": 420, "blobId": "<sha256>" }],
      "ignoredFiles": [{ "path": "build/output.bin", "size": 123, "mtimeMs": 0, "mode": 420, "blobId": "<sha256>" }]
    }]
  }],
  "blobs": [{ "id": "<sha256>", "size": 123, "sha256": "<sha256>", "kinds": ["file"] }],
  "totals": { "workspaces": 1, "regularFiles": 1, "gitRepositories": 1, "untrackedFiles": 1, "ignoredFiles": 1, "blobs": 4, "bytes": 456 }
}
```

快照完成后不再读取源工作区；后续传输只使用 `blobs/` 与 `manifest.json`。

零字节 blob（0.16.14）：空文件哈希为 `e3b0c442…`。源端对 `size === 0` 的文件本来就跳过全部分块；目标端 `verifyStagingBlobs()` 现在在清单声明 0 字节而暂存文件缺失时先创建空文件，再按常规校验大小与 SHA-256。该修复覆盖持续同步与一次性迁移，非空 blob 缺失仍报 `blob_missing`。

## 加密传输（`lib/service.js`）

所有传输端点在现有 LAN HTTP 服务上，来源必须是已批准配对的对端 IPv4，并复用 `c2s`/`s2c` AES-256-GCM 方向密钥。控制消息外层请求体为 `{protocol:1,sealed:"v1.<nonce>.<ciphertext>.<tag>"}`；每类消息的 AAD 绑定角色与标识。0.9.0 起数据分块走二进制格式（`application/octet-stream`，`nonce(12) || tag(16) || ciphertext`），不再双重 Base64/JSON 包装；默认块大小 1 MiB（最大 1 MiB）。旧 JSON 分块端点仍被 0.9.0 目标端接受以兼容 0.8.0 发送端；发送端使用按服务共享的 keep-alive HTTP Agent 复用连接。

### `POST /v1/transfers/begin`

请求头：`X-DSH-Pairing-Id`、`X-DSH-Request-Id`、`X-DSH-Migration-Id`、`X-DSH-Manifest-Hash`。正文密封 `{protocol,manifest}`；AAD：

```
dsh-lan-migration/v1/transfer-begin|<pairingId>|<requestId>|<migrationId>|<manifestHash>
```

目标端校验：配对 approved、来源地址、请求 approved、计划 migrationId 相同、密文认证、`hashJson(manifest)===manifestHash`，再执行仅基于已批准决策的清单验证：

- `schemaVersion=1`、ID/哈希一致；
- 纳入的工作区集合等于批准选择；
- 每个 `targetRootPath` 等于该工作区批准的 `pathMappings`（解析为绝对规范化路径比较）；
- 每个路径安全（相对 POSIX、无 `..`/反斜杠/空字节），顶层组件属于该工作区已批准包含的顶层条目；
- 文件和目录不得命中默认排除规则；仓库内未跟踪文件也不得命中；
- 所有引用的 blob 必须存在；无未引用 blob；
- Git HEAD/refs/commit/remote 字段格式合法；
- blob 数与大小受本机上限控制（默认 50 GiB）。

首次 begin 创建 `transfers/<migrationId>/blobs/` 并初始化接收进度；同任务重复 begin（同一清单哈希）返回已接收进度或已保存结果，用于续传。不同内容复用同一任务 ID 返回冲突。

响应为 `s2c` 密封 `{protocol,accepted,jobId,status,progress:{blobId:receivedBytes},result?}`，AAD 带 `transfer-begin-ack`。

### `POST /v1/transfers/chunk`

请求头：`X-DSH-Pairing-Id`、`X-DSH-Migration-Id`、`X-DSH-Blob-Id`、`X-DSH-Offset`。正文明文（在 c2s 密封内）：`{protocol,data:<base64>,sha256:<sha256(raw)>}`；AAD：

```
dsh-lan-migration/v1/transfer-chunk|<pairingId>|<migrationId>|<blobId>|<offset>
```

目标端按任务串行化分块：

- 校验 blob 属于清单、偏移 + 长度不超过 blob.size、原始长度 ≤1 MiB、base64 规范、SHA-256 等于明文声明；
- 当前暂存文件大小等于 offset 才按位置写入；若大小已等于 `offset+len` 且该区间哈希一致，则视为上次确认丢失后的幂等重试；
- 其他偏移不一致返回 `offset_mismatch`；写入失败会截断回原 offset（offset=0 则删除临时 blob）。
- 成功更新 `progressMap`，返回 s2c 密封 ack `{jobId,blobId,blobReceived,blobSize}`，AAD 带 `transfer-chunk-ack`。

源端仅从自己的不可变快照按偏移读取；顺序上传。网络错误使任务进入可续传失败状态，`retryMigration` 再次 begin 获取目标进度，只上传剩余分块/偏移。

### `POST /v1/transfers/complete`

请求头：`X-DSH-Pairing-Id`、`X-DSH-Migration-Id`、`X-DSH-Manifest-Hash`。正文 c2s 密封 `{protocol}`；AAD `transfer-complete|<pairingId>|<migrationId>|<manifestHash>`。目标端对任务串行：

1. `status=verifying`：对 staging 中每个 blob 验证存在、大小与完整 SHA-256；缺失/不匹配则失败，不进入应用。
2. `status=restoring`：物化 staging 树：
   - 普通文件从 blob 复制到 `tree/ws-NNN/<relative>`，设置 mtime/mode；
   - bundle 复制到临时 `.bundle`，`git clone --no-hardlinks -c core.symlinks=false -c core.autocrlf=<记录值>`，删除默认 bundle remote，重建记录的 remotes；
   - 用 `git update-ref` 恢复记录的本地分支/标签，checkout 原分支或 detached HEAD，核验 HEAD commit；
   - 应用 `git diff --binary HEAD` 补丁，再恢复未跟踪文件；
   - 不把记录中带凭据的 URL 写回目标，不使用源 `.git` 目录替换目标。
3. `applyToTargets()`：预检目标路径与冲突、备份、原子替换、失败回滚。
4. 结果 s2c 密封 `{jobId,result}`，AAD `transfer-complete-ack|...` 返回给源端。成功后清理目标 staging 的 blobs/tree，保留备份和 `restore-result.json`；失败保留 staging 供诊断。

完成端点可能在目标端执行数分钟；源端等待超时默认 10 分钟。若目标端已完成但响应丢失，重试 begin/complete 会返回已保存结果。

## 目标端校验、恢复与回滚（`lib/restore.js`）

- `verifyStagingBlobs()`：校验所有 blob ID 格式、唯一性、文件类型、大小与 SHA-256。
- `prepareSessionRestore()`（0.16.15）：复用旧目标会话时，若追加的 `tool/result` surface 替换只在 `cwd`/`path` 的 Windows 盘符大小写、斜杠或尾部分隔符上与新映射不同，先把该替换的非 `content` 字段对齐到目标既有工具结果，再重算追加后的基线哈希；真实非 `content` 差异仍原样交给 DSH 拒绝。
- `materializeTree()`：只写 `dataDir/transfers/<jobId>/tree`，不触碰最终目标。Git 输出/ref/remote 做参数与格式校验，参数由 `spawn` 数组传递，无 shell。
- `applyToTargets()` 预检（所有目标任何写入之前）：
  - 目标根为绝对非根路径，且与插件数据目录、其它目标根不重叠；
  - 目标已有目录不得是符号链接/非目录；普通文件的目标路径若已存在必须是普通文件；
  - 一次性迁移/回传的 Git 仓库目标路径必须不存在（任何已有仓库/占位都拒绝）；持续同步（`workspace.sync`）允许目标已有普通 Git 仓库目录，但该目录必须含 `.git`，非 Git 目录、符号链接或文件仍拒绝；
  - 持续同步的仓库内增量条目（`repo.incremental === true`，0.16.21）要求目标仓库已存在且是含 `.git` 的普通目录；目标仓库 HEAD、全部 heads/tags 引用与当前分支在应用前必须与批次一致，否则以 `target_git_state_mismatch` 拒绝原位更新；
  - 普通文件路径不能与 Git 仓库目标路径重叠；目录/仓库路径不能相交错误。
- 备份：先遍历所有将被覆盖的普通文件，复制到 `dataDir/backups/<jobId>-<time>/files/...`，保留 mode/mtime；持续同步批次还会把将被替换或删除的已有 Git 仓库整体复制到备份目录的 `repos/ws-xxx/<repoPath>`，写 `backup-manifest.json` 的 `replacedRepositories`。0.16.21 的仓库内增量条目只把本批会被覆盖/删除的文件复制到 `files/ws-xxx/<repoPath>/<path>`（并记入 `overwrittenFiles`），同时写 `incrementalRepositories` 摘要，不复制整个仓库；备份阶段失败时不改目标。
- 应用：
  - 逐级创建目标目录并记录新建目录；
  - 普通文件从 staging 复制到目标同目录随机 `.lanm-*.tmp`，设置元数据，再 `rename` 替换；记录新文件或覆盖备份映射；0.12.3 起 Windows 上若目标已存在且带只读属性，会临时清除只读位后再 `rename`，替换失败则恢复原权限；
  - Git 仓库从 staging 树 `fs.cp` 到目标路径；一次性迁移/回传要求目标不存在；持续同步若目标已有 Git 仓库，先按备份记录删除并用新仓库替换，否则按新建仓库处理；
  - 0.16.21 仓库内增量条目不从 staging 树复制仓库：核对目标仓库 Git 状态后，从 blob 原子替换 `files` 中的工作树文件，并删除 `deletedFiles` 中的路径；每个文件/删除都记入回滚状态，沿用逐文件备份恢复；
  - 已完成文件/仓库保持本地独有文件不变。
- 应用阶段任何错误：逆序恢复已覆盖文件（从备份复制并回元数据；Windows 上目标若为只读先临时清除只读位，失败时恢复）、删除新建文件、删除新建 Git 仓库、从备份恢复被替换/删除的旧 Git 仓库、移除新建空目录。返回 `{status:'failed',code,message,rollback:'succeeded'|'failed',rollbackErrors?,backupDir,appliedBeforeFailure}`。备份始终保留。
- 目标根路径的盘符必须存在且目标端可写；路径仅通过字符串校验但盘符缺失时，会在实际创建目录阶段以 `ENOENT` 失败，此时 `appliedBeforeFailure` 为 0，不写入业务文件。字符串路径校验不替代真实磁盘可用性验证。
- 成功结果写入 `transfers/<jobId>/restore-result.json`，并返回 `{status:'done',applied:{workspaces,files,gitRepositories,incrementalGitRepositories,bytes},backupDir,overwrittenFiles}`（`incrementalGitRepositories` 为 0.16.21 新增）。

`files` 只统计普通文件；未跟踪文件数量在清单 `totals.untrackedFiles` 中。

## UI 与状态

- 面板是独立的主操作面板：Client 在 `sidebar.panellist` 注册 `id=lan-migration` 的图标入口，在 `main` 注册 `key=lan-migration` 的完整页面；侧边栏点击图标直接切换主面板，不依赖先打开 Plugins 页。原 `plugins.tab` 入口保留。
- 目标端待批准卡片为每个包含的工作区显示/编辑“本机目标路径”，默认填计划中的源路径；路径为空或非绝对时本地警告并禁用批准，服务端仍强制 `validateTargetRoot`。批准按钮调用 `approveRequest(requestId, selection, pathMappings)`。
- 发起端已批准卡片显示目标批准的选择、目标路径；未创建任务前显示“开始迁移”按钮，用户点击才调用 `startMigration(requestId)`。
- 迁移任务列表显示方向（发送/接收恢复）、阶段、进度条、字节/blob/文件计数、错误、回滚与备份位置；发起端在排队/冻结/快照/上传阶段可取消，在上传失败或取消且可续传时显示“重试续传”；验证/目标恢复阶段不能从发起端中断。
- 顶部冻结横幅来自 `quiesce.getState()`；Agent 只读状态包含 `transfers` 摘要与计数但不含密钥/明文。
- 顶部流程卡（0.6.2）：标题下渲染 4 步“使用流程”说明；醒目角色条用大号箭头和颜色标记“本机”当前状态并显示当前对端；链式 5 步进度按本机角色分别显示发送端或接收端路径，已完成/当前/待完成/错误四种状态。
- 流程级角色互锁（0.6.3）：机位只由**活动流程**决定——活动传输（`queued/freezing/snapshotting/uploading/verifying/restoring/receiving/cancelling`），或尚未启动传输的活动请求（发送端 `pending_target`/`approved`，接收端 `awaiting_user`/`approved`；带 `transferId` 的已启动请求不算）。空闲、仅开启接收、仅配对均显示“本机 · 待命”；先发送只读计划的一方成为发送端，对端收到请求后成为接收端。活动流程显示“角色已锁定”并禁用相反入口：发送端锁定禁用“开始接收”；接收端锁定禁用“发起配对”“发送只读计划”“开始迁移”“重试续传”和“停止接收”（按钮 `title` 给出原因）。流程完成/失败/取消/拒绝/过期后 `locked=false`，保留完成链并提示已解锁；若之后重新开启接收或出现更新的配对，面板回到待命。回传即由另一方发送新计划开始的新的反向流程。
- 待命准备链（0.6.5）：待命状态不再以纯提示替换链式步骤，而是显示角色中立的 5 步准备链（`flow.step.pair` → `flow.step.firstPlan` → `flow.step.approvePlan` → `flow.step.start` → `flow.step.complete`，即“配对 → 一方发送计划 → 批准计划 → 开始迁移 → 迁移完成”）。存在已批准配对（出站/入站/已信任配对）时“配对”为 `done`、“一方发送计划”为 `current`；否则“配对”为 `current`。待命说明 `flow.standbyHint` 保留在链下方；活动或已结束流程继续按角色显示各自链与锁定/解锁提示。
- 两端链阶段对齐（0.7.1）：接收端链由原来的 5 步（开启接收 → 批准配对 → 收到计划 → 批准计划 → 恢复完成）改为与发送端同一阶段索引的 5 步：`flow.step.listenPair`（接收并配对）→ `flow.step.receivePlan`（收到计划）→ `flow.step.approvePlan`（批准计划）→ `flow.step.waitStart`（等待开始）→ `flow.step.restoreComplete`（恢复完成）。发送端链保持 `flow.step.pair`（配对）→ `flow.step.sendPlan`（发送计划）→ `flow.step.planApproved`（对端批准）→ `flow.step.start`（开始迁移）→ `flow.step.complete`（迁移完成）。接收端 `waitStart` 在请求已批准但尚未创建传输时为 `current`，传输存在后为 `done`；`restoreComplete` 仅在传输存在且进行中时 `current`，不再与 `waitStart` 同时高亮。这样等待对端批准时两端都亮第 3 步、待开始时都亮第 4 步、传输中/完成/失败都在第 5 步。两端继续使用各自主题色（发送端蓝色、接收端绿色）。翻译键 `flow.step.listen` 与 `flow.step.approvePair` 被 `flow.step.listenPair` 与 `flow.step.waitStart` 取代。
- 发送端可见高亮（0.7.2）：DSH 的 `--dsw-alias-brand-primary` 是随主题反色的主文字色（暗色近白、亮色近黑），不是蓝色。`.dsh-lanm-topflow.is-sender` 改为 `--lanm-role: var(--dsw-alias-state-business-primary, var(--dsw-static-blue-500, #3b82f6))`（亮色主题 deepseek-500，暗色主题 deepseek-400），软背景与边框基于 `--lanm-role` 计算；角色条箭头、角色名、`.is-done` 节点填充、`.is-current` 节点边框/文字/光环与连接线都会得到明确的蓝色。接收端保持 `--dsw-alias-state-success-primary`（绿色）。客户端测试新增断言防止发送端重新使用单色的 `brand-primary` 令牌。
- 脱机检测（0.7.0，0.7.3 修正）：后台 `refresh()` 每轮并行探测出站配对（`awaiting_target_approval`/`approved`）及出站请求（`pending_target`/未启动传输的 `approved`），`pair-status` 与 `request-status` 请求携带 `x-dsh-heartbeat: 1`。探活失败累计 `offlineFailures`，连续 `OFFLINE_FAILURE_THRESHOLD=3` 次不可达，或对端返回 `pairing_expired`/`request_not_found`、已批准配对不再返回 `approved` 时，产生离线信号。接收端在 `POST /v1/pair/status`、`POST /v1/requests/status` 看到心跳头时更新 `pair/request.heartbeat=true` 与 `lastSeenAt`；仅对带心跳能力的对端执行接收端超时（`HEARTBEAT_TIMEOUT_MS=10000`），避免旧版发送端被误判。存在活动传输任务时不执行脱机重置；该情况下由传输失败路径处理。
- 快照期心跳窗口修正（0.7.3）：发送端 `startMigration()` 会立刻给请求设置 `transferId`，此后发送端不再轮询 `/v1/requests/status`（只保留 `refresh()` 的配对级 `/v1/pair/status` 心跳）；接收端的入站请求直到 `/v1/transfers/begin` 到达前仍是 `approved` 且没有 `transferId`。原 `_heartbeatExpired()` 即使配对心跳新鲜，仍会因请求级 `lastSeenAt` 超过 10 秒而判定离线，快照超过 10 秒时就会误重置面板。现 `_heartbeatExpired()` 先收集心跳新鲜（10 秒内）的入站配对 `freshPairings`，请求循环遇到同一 `pairingId` 时直接跳过；配对心跳若也超时，配对循环本身仍返回离线。新增 `service.test.mjs` 用例模拟“请求心跳过期但配对心跳新鲜”不应重置，以及配对心跳也过期后仍会重置。
- 角色提示与关键操作高亮（0.7.4）：顶部角色提示文案改为“先发送只读计划的终端为发送端；流程结束后才可互换收发角色。”，使用 `.dsh-lanm-guide-hint` 的圆角胶囊样式（强调色跟随 `--lanm-role`，带浅色背景、边框与加粗）。根节点定义共享蓝色强调变量 `--lanm-accent`（`--dsw-alias-state-business-primary`，兜底 `--dsw-static-blue-500`/`#3b82f6`）及浅色背景/边框混合色；四个入口按钮（开始接收、扫描局域网、发送只读计划、扫描工作区）使用 `.dsh-lanm-btn-highlight`，迁移请求的“本机目标路径”输入框使用 `.dsh-lanm-input-highlight`，均在不悬停、不聚焦时也保持蓝色强调，禁用/只读时回退为弱化或中性外观。`client.test.mjs` 增加静态断言锁定文案、四个按钮与输入框的高亮类及常驻样式。
- 会话导出超限消息（0.7.4）：`serializeSessionExport` 只掌握重新映射后的目标会话 ID；`snapshot.js` 捕获 `session_export_too_large` 后改以**源会话 ID** 报错，并说明 128 MiB 上限、本次迁移尚未开始上传，以及可在目标端批准时为该工作区取消勾选“同时迁移历史会话”或先归档/拆分会话后重发计划。上限不变，过大的单个会话仍会明确失败而不是截断。
- 大会话流式迁移（0.7.5）：单会话导出上限由 128 MiB 提高到 **256 MiB**。`sessions.js` 新增 `sessionExportChunks()` 生成器，按约 1 MiB 目标分块逐行编码 JSONL 并在写入前累计检查上限；`snapshot.js` 新增 `addSessionExport()`，用 `Readable.from(...)` + `pipeline()` 直接流式写入临时 blob 后再内容寻址入库，不再调用 `serializeSessionExport()` 拼接整个字符串和整块 Buffer。目标端 `prepareSessionRestore()` 改用新增的 `parseSessionExportFile()`：按块读取、用 `StringDecoder` 处理跨块 UTF-8 多字节字符、逐行 `JSON.parse` 并同时累计字节数和 SHA-256；先校验清单大小/摘要，再抛出延迟的解析错误，保持损坏 blob 的报错优先级。`serializeSessionExport()`/`parseSessionExport()` 保留原有接口并委托流式实现以保证字节一致。`sessions.test.mjs` 新增用例覆盖多块中文/表情导出、与整块导出字节一致、流式解析、大小/摘要不符、非法 JSON 错误优先级，以及显式较小上限的逐行拒绝。
- 大清单密文上限修正（0.7.6）：`protocol.openJson(key, sealed, aad, maxSealedChars = 4 MiB)` 默认值保持用于控制消息；`/v1/transfers/begin` 传入 `MAX_TRANSFER_MANIFEST_BYTES`（48 MiB，与请求体上限一致）。此前含 2,863 个 blob、1,971 个会话附件、9,042 个普通文件的清单为 5,492,920 字节，序列化后的密文超过 4 MiB，在解密前即被 `openJson` 拒绝，却被统一包装成 `invalid_transfer_manifest`，导致前端显示为“目标端拒绝了数据分块”。新增 `protocol.test.mjs` 大密文默认拒绝/显式放宽测试，以及 `service.test.mjs` 回归用例：向已批准请求的 `/v1/transfers/begin` 发送超过 4 MiB 的合法密文，断言进入解密后流程（返回 `manifest_hash_mismatch` 而非 `invalid_transfer_manifest`）。客户端新增 `err.manifestRejected` 与 `err.transferMismatch`，不再把清单/任务标识错误映射为分块错误。
- 目录指示（0.7.6）：`getUiState().paths` 暴露 `dataDir`、`snapshotsDir`、`transfersDir`；`_publicTransfer()` 为出站任务附加 `snapshotDir`（默认 `<dataDir>/snapshots/<jobId>`）、为入站任务附加 `receiveDir`（`<dataDir>/transfers/<jobId>`）。客户端在接收端工作区卡片显示“快照生成目录（发送端本机）”和“快照接收目录 · 本机目标路径”，并将标签文本与路径值分别用 `dsh-lanm-dir-label`（胶囊底色/边框）和 `dsh-lanm-dir-value`（强调色）常驻高亮；发送端请求卡片新增逐工作区的目录摘要（快照生成目录、快照接收目录或“尚未填写”），本机卡片显示暂存根目录，任务卡片显示实际快照/接收暂存目录。接收端目标路径输入框仍可编辑。
- 可选大目录清单校验修复（0.7.7）：`_validateTransferManifest()` 构造 `allowedTop` 时原来连续执行 `entry.optional === true && !selectedOptionals.has(...)` 与 `defaultSelected === false` 两个跳过条件，导致可选大目录即使被目标端用户勾选仍被排除。现改为与 `snapshot.js` 一致的分支：可选条目仅在已选中时加入，非可选条目仅在 `defaultSelected !== false` 时加入。新增 `service.test.mjs` 用例验证显式选中的可选目录可通过校验，未选中的 `defaultSelected:false` 条目仍被拒绝；并用真实失败清单（6 个工作区、2,868 个 blob、2,729,630,406 字节，选中 `opt-in-dir-a`/`opt-in-dir-b`）完整通过修复后的 `_validateTransferManifest()`。
- 可选暂存根目录（0.7.7）：`MigrationService` 新增可配置的 `snapshotsRoot` 与 `transfersRoot`（构造参数或 `setStorageRoots({ snapshotsRoot, transfersRoot })`），默认 `<dataDir>/snapshots` 与 `<dataDir>/transfers`，设置持久化到 `<dataDir>/storage-roots.json`（临时文件 + rename），重启加载。输入为空/null 会恢复对应默认；必须为绝对非根路径、不能等于插件数据目录本身；两个根不能相同或互相包含；保存时创建目录并写入/删除探针文件验证可写。快照根位于任一待快照工作区目录内时在 `startMigration`/`retryMigration` 与快照执行前拒绝（`snapshot_root_inside_source`），并可通过同一已批准请求重试；接收暂存根位于任一目标恢复目录内时在新建入站任务前拒绝（`transfer_root_inside_target`，409）。`snapshot.js:createSnapshot` 新增 `snapshotsRoot` 参数并保留 `dataDir` 兼容回退；`_runOutgoingJob` 传入配置值；`_httpTransferBegin` 以 `<transfersRoot>/<jobId>` 创建入站暂存目录；`_publicTransfer` 的 `snapshotDir`/`receiveDir` 与新根一致。`getUiState().paths` 增加 `defaultSnapshotsDir`/`defaultTransfersDir`。客户端本机卡片新增两个可编辑输入框与“保存暂存目录”按钮（留空保存恢复默认，提示仅新任务生效），API 新增 `setStorageRoots`。`migration.test.mjs` 用自定义两个根跑完整迁移并验证任务目录；`service.test.mjs` 验证持久化、重启加载、非法/重叠设置拒绝、资源目录保护与恢复默认。
- 目录浏览与热备备份保留（0.11.4）：`storage-roots.json` 增加 `syncBackupRetention`（整数 1–100，默认 10），`setStorageRoots` 可只保存保留数量（不改根）；`getUiState().paths` 增加 `backupsDir`/`syncDir`/`syncBackupRetention`/`defaultSyncBackupRetention`。Host `openDirectory(kind)` 仅按白名单打开 `data`/`backups`/`snapshots`/`transfers` 四个本机目录，调用系统文件管理器，并通过浏览器 RPC `openDirectory` 暴露；不接收任意路径。`ContinuousSyncManager.pruneBackups()` 只清理名称匹配 `sync-<批次>-<毫秒时间戳>` 的直接备份目录，保留最新 N 个，不触碰 UUID 命名的一次性迁移/回传备份；目标端批次结束后在后台触发，正在应用时跳过，插件启动与保存设置也会触发。见 `docs/M1_WARM_STANDBY.md`。
- 恢复后会话即时可见与标题回填（0.7.8）：`lib/session-publish.js` 新增。会话由插件直接写入 `sessionPersistence`，不会触发 DSH 的 `session/created`；冷会话列表只从投影缓存读取 `title`/`sessionListMetadata`，所以恢复后需要重启才能看到列表项且标题为“未命名”。恢复事务 `SessionRestoreTransaction.apply()` 在新建会话、挂接工作区等全部成功后，对每个新建会话调用 `target.publishRestoredSession()`：从 `session/title`、`turn/start`、`user/message` 事件折叠标题、blank 与 lastPromptAt，使用 `sessionProjectionCache.write()` 写入 `title` 与 `sessionListMetadata` 投影行（stateVersion 均为 1，行 seq 为最后事件 seq），然后 `ctx.emit('api-session/added', summary)` 推送包含 `projections.kind:'cached'` 的摘要。`index.js` 的 `createSession` 返回 `handle.inheritedEventCount` 供缓存身份使用；新增 `publishRestoredSession` 桥接方法。插件加载时还会调用 `backfillSessionProjections()`，对没有投影缓存的冷会话按 2000 条事件切片读取日志并补写缓存/推送摘要（跳过 live 会话与已有缓存的会话，避免覆盖）；因此升级重启后的既有恢复会话也能获得正确标题。发布/缓存为 best-effort，失败不影响已完成的迁移事务。新增 `sessions.test.mjs` 用例覆盖摘要折叠、缓存行、事件发布、分批回填、已有缓存跳过与缺失缓存服务降级；恢复桥接测试断言迁移成功后发布每个新建会话。
- 开源发布准备（0.8.0）：插件面板顶部在标题下、流程卡前常驻显示 `sessionNotice` 说明：历史会话从原终端迁移并恢复到新环境，目标端重新生成会话 ID 并重映射工作目录/结构化路径；DSH 提示词/模型等缓存不随会话复制，缓存命中率会变化，首次续聊可能更慢。新增 `PROGRESS.md`、MIT `LICENSE`、README 安全/脱敏与许可证章节，以及官方 “powered by dsh” 徽章。文档与测试完成脱敏：用户名/主机名/IP/真实工作区名/会话与任务 UUID/哈希/指纹/真实会话标题已替换为占位符或示例值；测试继续使用合成数据。自动化 53 项通过，链接检查通过。
- 传输提速与任务指标（0.9.0）：`protocol.js` 新增 `sealBytes`/`openBytes`/`BINARY_SEAL_OVERHEAD`；`_uploadManifestAndBlobs` 以二进制密文发送分块（AAD 追加分块 SHA-256，请求头为 `x-dsh-protocol` 与 `x-dsh-chunk-sha256`），`_httpTransferChunk` 依据 `content-type` 同时支持二进制与旧 JSON 分块。默认 `chunkBytes` 为 1 MiB；`MigrationService` 为每个任务创建 `metrics`：`phases` 记录 `snapshotMs`/`uploadMs`/`completeMs`（发送端）或 `receivingMs`/`verifyMs`/`materializeMs`/`applyMs`（目标端），`upload`/`receive` 记录字节数、分块数、平均/最大块耗时、失败重试、续传跳过字节和 MiB/s 吞吐；目标端 `result.metrics` 随完成确认回传给发送端。`client.js` 在任务卡片显示耗时、速度、分块数和重试次数；中英文文案与测试同步更新，全量 54 项通过。
- DSH 0.4.1 兼容适配（0.9.1）：DSH 0.4.1-alpha.1 的 Cordis 将服务可见性绑定到 provider fiber 的 ready 状态。`index.js` 现在导出 `inject = ['tools', 'agents', 'sessions', 'sessionPersistence']`，保证 `ctx.tools.register` 与 `QuiesceController` 捕获的四个服务均已就绪；启动回填改为 `ctx.inject(['sessionData', 'sessionProjectionCache', 'sessionPersistence', 'sessions'], ...)` 后再调用 `backfillSessionProjections`。只读工具声明 `host: 'independent'`，避免会话选中其他执行主机时以 `HOST_UNSUPPORTED` 失败。`package.json` 的 `engines.dsh` 更新为 `^0.4.1-alpha.1`，版本升至 0.9.1；其余使用的持久化、工作区、附件、投影缓存、guard 与 Client RPC 接口经对照仍兼容。
- 重置与提示（0.7.0）：离线自动重置或“停止计划”都调用 `_resetLocalPanel`：`_stateEpoch` 递增以丢弃在途刷新结果，`stopListening()` 关闭监听/发现，清空 `pairings`、`handshakes`、`pairingWindow`、`outgoingRequests`、`incomingRequests`、`discovered`、`inventory`；`transfers` 保留，但每个历史任务标记 `flowDetached=true`（`deriveLocalFlow` 不再让其驱动顶部链），出站可续传任务置 `resumable=false`。`getUiState().lastReset = { at, reason, deviceName }`，`reason` 为 `peer_offline`、`peer_stopped` 或 `local_stop`。开始接收/发起配对/发送计划时清除提示。
- 停止计划（0.7.0）：`stopPlan()` 要求无活动传输任务且无在途发送；先对每个待批准/已批准出站配对调用带 HMAC（用途 `plan-stop`）的 `POST /v1/plan/stop`，对端返回 `migration_busy` 时中止，其他不可达/旧端 404/`pairing_not_found` 忽略；随后重置本机。对端 `_httpPlanStop` 校验配对方向、来源地址、HMAC 及运行中任务，先回复 200，再异步执行同样的重置（`reason: 'peer_stopped'`）。客户端顶栏在存在监听/配对/请求状态时提供“停止计划”按钮，活动迁移时禁用并显示原因；重置后清空地址、配对码、选择与目标路径等表单状态。
- 服务层角色互锁（0.6.4）：服务层用同一套活动流程定义作为权威检查，而不是只依赖面板禁用按钮。`sendRequest()` 在接收端存在活动流程（入站 `awaiting_user`、已批准但未启动传输、或入站传输任务处于活动状态）时抛出 `role_locked_receiver`；发送尝试从开始扫描/构建计划到 HTTP 响应返回都计入 `_outgoingSendInFlight`，视为本机已承诺出站。目标端 `POST /v1/requests` 在本机存在出站承诺（在途发送、`pending_target`、已批准未启动传输或活动出站任务）时以 409 `role_locked_sender` 拒绝相反方向的计划；`startMigration()`/`retryMigration()` 在接收端活动流程中同样拒绝；`POST /v1/transfers/begin` 在本机为活动发送端时拒绝新的入站传输，防御混合版本或绕过面板的客户端。
- 同时发送的语义：两端几乎同时各自发送时，每个请求都会在对方处看到“本机正在出站”的承诺而被拒绝，或其中一方的请求先被接受、另一方随后被本地/远端 guard 拒绝——因此**最多只有一方成为发送端、最多一条请求被接受**。完全重叠时可能双方都未发送成功（都收到 `role_locked_sender`/`role_locked_receiver`），此时双方均为待命，任意一方稍后重试即可成功，不会出现双方同时各自持有活动发送流程。一方拒绝计划后，对端需要刷新才能看到拒绝并释放发送端角色；在此之前反向发送会被对端以 `role_locked_sender` 拒绝，客户端显示对应的可重试提示。同一发送端在已发送计划后继续发送变化后的新计划仍被允许。
- 只读计划去重（0.6.1）：`sendRequest()` 以去掉 `requestId`/`migrationId`/`createdAt` 后的计划内容哈希识别同一计划；已有 `pending_target` 或未开始传输的 `approved` 同计划请求时直接复用，不新增列表项。目标端 `POST /v1/requests` 也会把同内容的旧 `awaiting_user` 请求替换为最新一条，旧 ID 保留在 `seenRequests` 中防止重放。计划内容变化、请求被拒绝/过期或已有传输任务后发送会创建新请求。

## Phase 1 当前不支持/限制

- 文件路径不迁移 DSH profile/激活配置/凭据/插件启用状态/工具链；不执行构建或测试钩子。0.3.0 起可显式勾选迁移历史会话日志及被引用附件，规则见 [SESSIONS.md](SESSIONS.md)；模型密钥、设置、运行中状态与未引用附件仍不迁移。
- 不回传、不做三方合并、Replace/Restore/Merge 或 profile 语义合并（Phase 3）。
- 不持久化配对、审批或传输任务；Host 重启后旧配对失效，不能续传。源端快照可能在 `$DSH_HOME/lan-migration/snapshots` 留下失败/取消残留；目标端 staging/backup 也会保留，需人工清理或使用备份恢复。
- 仅支持工作区内嵌套 Git 工作树；不支持工作区根级 Git 仓库、子模块、空仓库、Git LFS 特殊对象、worktree 独立 gitdir 等高级形态（部分会被明确拒绝，部分按普通 clone 语义处理）。
- 不保留 Git index 的暂存/未暂存区分：暂存与未暂存改动合并成一个工作树 patch，恢复后为工作树改动；分支、标签、HEAD、remote URL 保留。
- 不保留凭据、私钥、机器配置等默认排除内容、符号链接、ACL/ADS/创建时间等；嵌套 Git 中被 `.gitignore` 忽略的非敏感普通文件（包括构建产物）自 0.16.13 起会随同步传输（见 5.1）；普通文件的 mode 仅按 chmod 尽力保留。
- 一次性迁移/回传目标端已有 Git 仓库直接拒绝；0.12.1 起持续同步会在先备份旧仓库后替换目标 Git 仓库。目标端普通文件与持续同步的旧仓库都在覆盖前备份，但没有“从备份一键回滚”的界面/API，需要人工按 backup-manifest 恢复。
- 每个发起端同时只运行一个出站迁移；一个工作区的 DSH 环境若有多目录资源则拒绝。
- 插件级冻结不是操作系统级冻结；严格“停源 DSH + 独立 bootstrap”模式不在本阶段。

## 测试覆盖（`tests/`）

- `quiesce.test.mjs`：guard 白名单/拒绝、等待 idle、flush 次序、超时释放、取消、幂等 release。
- `snapshot.test.mjs`：真实临时 Git 仓库 + 普通文件；可选 `_work`；排除/敏感；bundle 历史、分支、标签、dirty patch、staged 新文件、untracked、ignored 文件传输（含零字节文件）；remote 凭据剥离；blob 校验与缺失零字节暂存 blob 补齐；恢复内容/分支/remote；已有文件备份/本地独有文件保留；注入 apply 失败回滚；敏感 tracked 与根级 Git 拒绝。
- `migration.test.mjs`：两个真实 `MigrationService` 通过 loopback LAN 配对、计划、路径映射批准、显式开始；注入分块上传中断→目标偏移续传；坏分块被拒绝且进度不变；恢复后文件/Git 校验；第二次目标已有 Git 仓库冲突在应用前失败。
- `remote.test.mjs`：Remote 包装器将批准选择与 `pathMappings` 原样转发给服务层。
- `migration.test.mjs` 还注入首次冻结超时，验证失败任务没有目标传输、标记可重试，并能在同一已批准请求上重试后继续完成。
- `sessions.test.mjs`：会话闭包/附件引用；目标显式勾选后新 ID、cwd、父会话与事件的会话/路径引用重映射；图片/文件附件复制；注入工作区挂接失败的全量回滚与重试成功。
- `sessions.test.mjs`（0.16.15）：模拟 DSH 的 `tool/result` surface 校验；复用旧目标会话时，旧目标根与新建关系目标根盘符大小写不同，追加的替换仅内容变化时通过，真实非 `content` 字段变化仍拒绝。
- `service.test.mjs` 新增角色互锁用例：发送端计划处于待审/已批准时接收端不能发送反向计划（`role_locked_receiver`）；接收端拒绝后发送端未刷新前反向发送被远端拒绝（`role_locked_sender`），刷新后可成功反向并锁定新接收端；注入活动入站记录时 `startMigration`/`retryMigration` 被拒绝且任务状态不变；活动发送端收到 `/v1/transfers/begin` 被拒绝；双向配对的两端同时 `sendRequest()` 时断言最多一方成功、最多一条入站请求，之后接收端本地被锁定，双方均失败时固定一侧重试可成功。
- `service.test.mjs` 新增脱机与停止计划用例（0.7.0）：接收端 0.6.x 退出后，发送端前两次失败不重置、达到 3 次阈值后自动重置并显示 `lastReset.reason='peer_offline'`、设备名正确，重新开始接收后提示清除；接收端以注入时钟验证心跳超过 10 秒才重置、未超时保持等待；`stopPlan()` 在有活动任务时以 `migration_busy` 拒绝，无活动任务时重置本机并通知对端同步重置，失败历史任务保留且 `flowDetached=true`、`resumable=false`；客户端测试补充“已分离历史任务不驱动顶部链”与按钮/提示/翻译键断言。
- 既有 `protocol.test.mjs`、`inventory.test.mjs`、`service.test.mjs`、`client.test.mjs` 继续回归 Phase 0 与本地化/资源检查。
