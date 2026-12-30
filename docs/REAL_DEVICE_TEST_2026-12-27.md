# 两机实机验证记录：2026-12-27

> 本文前半部分是 0.2.3 发起端与 0.2.2 目标端的文件迁移历史记录，当时会话迁移尚未实现。同日两端升级到 0.3.0 后的真实会话迁移结果见文末“追加：0.3.0 会话与文件一起迁移”。设计、映射与安全边界另见 [SESSIONS.md](SESSIONS.md)。

## 结果摘要

局域网迁移 Phase 1 实验版完成一次真实跨机迁移。发起端 `sender-pc · DSH` 将工作区 **示例工作区A** 的普通目录内容迁移到 `target-pc · DSH` 的独立新目录，目标端逐文件 SHA-256 与源端一致，源端和目标端业务文件均为 9 个、46,724 字节。

机器人工作区 **示例工作区C**（`F:\workspace-c`）在目标端审批时明确未选中；它只出现在加密只读计划中，没有传输其文件内容。其它三个工作区也没有选中。

## 环境和安装

- 发起端：`sender-pc · DSH`，WLAN 局域网地址 `192.0.2.10`，DSH 0.4.0-rc.1，局域网迁移插件 **0.2.3**。
- 目标端：`target-pc · DSH`，WLAN `192.0.2.20`，迁移监听 `192.0.2.20:42819`，远端插件 **0.2.2**（仅接收/恢复）。
- 安装方式：0.2.2 安装包从本机临时 HTTP 服务下载到远端；SHA-256 核对一致后解压至 `%USERPROFILE%\Documents\dsh-migration-lab\plugins\dsh-lan-migration`，通过远端 DSH Plugins → 添加插件 → 本地目录安装，并在界面点击立即启用。远端界面显示 `dsh-lan-migration` 版本 `0.2.2` 正在运行。
- 目标端为首次接收启用 Windows 防火墙的 DeepSeek Harness 入站访问；该 Windows 安全提示由用户本人确认。

## 最终成功任务

| 项目 | 结果 |
|---|---|
| 来源 | `F:\workspace-a` |
| 目标 | `%USERPROFILE%\Documents\dsh-migration-lab\received\示例工作区A` |
| 请求 ID | `<id>` |
| 迁移 job ID | `<id>` |
| 目标端批准时间（本地） | 2026-12-27 06:08:46 |
| 发起端显式启动时间（UTC） | 2026-12-26T22:10:01.539Z |
| 完成时间（UTC） | 2026-12-26T22:10:01.730Z |
| 结果 | `status: done`，`workspaces: 1`，`regularFiles: 9`，`gitRepositories: 0`，`bytes: 46724` |
| blob | 9/9，`bytesDone=bytesTotal=46724` |
| 覆盖已有文件 | 0 |
| 成功任务 manifest SHA-256 | `<hash>` |
| 目标端结果 | `appliedAt=2026-12-26T22:10:01.748Z`，`status: done` |
| 目标端备份目录 | `%USERPROFILE%\.dsh\lan-migration\backups\<id>-1798323001733` |

### 逐文件校验

本机 `Get-FileHash -Algorithm SHA256` 与远端 PowerShell 对目标目录计算同样清单后，通过 RDP 共享剪贴板取回比对：

- 源端：9 个文件，46,724 字节。
- 目标端：9 个文件，46,724 字节。
- 逐文件匹配：9/9，SHA-256 与字节数全部一致。
- 缺失：0；多余：0；不一致：0。
- 排序后的 `相对路径|字节数|SHA-256` 清单摘要两端均为：
  `<hash>`。

本记录不复制源文件内容或逐文件名称。该工作区是普通目录，不是 Git 仓库，因此本次实机验证覆盖普通文件路径；Git 历史/补丁/未跟踪文件路径由自动化测试覆盖。

## 失败任务与回滚证据

在成功迁移前，同一次实验曾批准路径 `F:\workspace-a` 并完成冻结、快照与上传。目标端在恢复前检查/创建目标目录时失败，因为远端没有 F: 盘；随后改在真实存在的 C: 盘目录完成迁移。

| 项目 | 结果 |
|---|---|
| 请求 ID | `<id>` |
| 迁移 job ID | `<id>` |
| 失败原因 | `ENOENT: no such file or directory, mkdir 'F:\'` |
| 已冻结快照并上传 | 9 个 blob / 46,724 字节；`bytesDone=bytesTotal`、`blobsDone=blobsTotal` |
| 目标应用前失败 | `appliedBeforeFailure.files = 0`，`gitRepositories = 0` |
| 回滚 | `rollback: succeeded`，`rollbackErrors: []` |
| 目标端备份目录 | `%USERPROFILE%\.dsh\lan-migration\backups\<id>-1798322671486` |
| 备份 manifest | 仅 `backup-manifest.json`（163 字节），`overwrittenFiles: []` |

成功任务的备份目录同样只含 `backup-manifest.json`（217 字节），`overwrittenFiles: []`；没有覆盖文件，因此没有业务文件副本。两份备份元数据保留了目标根路径和任务 ID，可用于审计。

## 本轮发现并修复的缺陷

1. **目标路径未转发（0.2.1 → 0.2.2）**：Host Remote 包装器 `approveRequest(requestId, selection)` 丢掉第三个 `pathMappings` 参数。已改为转发，并新增 `remote.test.mjs` 回归测试。
2. **冻结超时后任务卡死（0.2.2 → 0.2.3）**：`quiesce_timeout` 发生在快照之前，但任务被标记不可重试，且同一已批准计划不能再次启动。现在这类未生成 manifest 的冻结失败标记为可重试，可由发起端用户重试同一请求；测试注入首次冻结超时后成功重试并完成上传。

自动化套件共 **24 项全部通过**，包含真实临时 Git 仓库、注入分块断线续传、坏分块、目标冲突、应用失败回滚，以及上述两条修复的回归覆盖。

## 操作注意事项

- 冻结阶段等待当前活动 Agent 空闲，默认最多 15 秒，不会强制取消 Agent。自动验证轮次会持续占用 Agent，因此实机实验需由用户先暂停目标/自动轮次，再在 Agent 空闲时由发起端用户点击“开始迁移”。
- 目标路径虽然通过绝对路径语法与禁用根目录校验，但本地盘符是否存在只能在目标端实际访问时确认。应在批准前确认目标盘符存在且用户可写；本次 `F:\` 不存在时按设计失败且回滚成功，没有业务文件写入。
- 远端安装为 0.2.2，发起端为 0.2.3（仅发起端修复）。两端协议兼容，但后续继续使用建议同步到同一版本，以同时获得路径转发与重试修复。

## 追加：0.3.0 会话与文件一起迁移

同日把两端升级到局域网迁移 **0.3.0** 后，在同一对设备完成首次历史会话实机迁移。这一节与前面的 0.2.x 文件迁移是两次独立任务；先前目标 `%USERPROFILE%\Documents\dsh-migration-lab\received\示例工作区A` 保留不动，本次使用新的目标 `D:\target-a`。

### 环境与批准

- 发起端 `sender-pc · DSH`，插件 0.3.0，指纹 `<fingerprint>`。
- 目标端 `target-pc · DSH`，插件 0.3.0，指纹 `<fingerprint>`，监听 `192.0.2.20:42819`。
- 修订后的最终请求 `<id>`，原计划哈希 `<hash>`，批准选择哈希 `<hash>`。
- 目标端用户实际批准的 `selection` 仅 `示例工作区A`（`<id>`）为 `{included:true, optional:[], sessions:true}`；其余 4 个工作区全部 `included:false, sessions:false`，其中包含机器人工作区 `F:\workspace-c`。`pathMappings` 仅含 `d:\target-a`。
- 批准选择的统计：1 个工作区、9 个文件、46,724 字节、4 个根会话、4 条会话记录（0 个子会话）。目标端批准时间 2026-12-27 06:44:49（本地）。

### 成功任务与目标落盘

| 项目 | 结果 |
|---|---|
| 迁移 job ID | `<id>` |
| 结果 | `status: done`，应用 1 个工作区、9 个文件、4 个会话、0 个附件 |
| blob | 13/13，共 4,604,022 字节；目标应用业务文件 9 个、46,724 字节 |
| 覆盖已有文件 | 0 |
| 目标环境 | 新建，`defaultEnvironmentId=<id>`，资源 `{kind:"dir", path:"D:\\示例工作区A"}` |
| 目标工作区 | 新建，`<id>`，标题 `示例工作区A` |
| 目标根会话顺序 | `session-<id>`、`session-<id>`、`session-<id>`、`session-<id>` |
| 目标恢复时间（UTC） | `2026-12-26T22:47:36.081Z`，任务完成于 `22:47:36.227Z` |
| 目标备份 | `%USERPROFILE%\.dsh\lan-migration\backups\<id>-1798325255892` |
| 目标审计文件 | `transfers\<id>\` 下的 `restore-result.json`、`session-mapping.json`、`transfer-result.json` 均存在（2,416 / 1,872 / 2,506 字节） |

目标 PowerShell 核对：`D:\target-a` 递归普通文件数为 **9**；`%USERPROFILE%\.dsh\storages\workspace.json` 中存在上述新工作区，`title=示例工作区A`、`defaultEnvironmentId=<id>`，其 `sessionIds` 正好是上表四个新 ID 且顺序一致；对应环境记录只有一个目录资源 `D:\target-a`。

### 会话映射与实际可读性

四个目标会话都在 `%USERPROFILE%\.dsh\sessions\<目标 cwd 对应目录>\<新会话 ID>\session.v4.jsonl.zstd` 实际落盘，目标端未保留任何源会话 ID。四个源会话都是根会话、无子会话；源日志只分析事件类型和标题，没有把历史正文用于 Agent 盘点。

| 源会话 ID | 源端内容 | 目标会话 ID | 目标日志字节数 |
|---|---|---|---:|
| `session-<id>` | 标题“示例标题A”；有用户/助手消息 | `session-<id>` | 303,014 |
| `session-<id>` | 空会话：9 条命令/策略等记录，无消息、无标题；源端侧栏不显示 | `session-<id>` | 647 |
| `session-<id>` | 标题“示例标题B”；有用户/助手消息 | `session-<id>` | 286,843 |
| `session-<id>` | 标题“示例标题C”；有用户/助手消息 | `session-<id>` | 422,117 |

目标端 RDP 实测过程：

1. 恢复完成时面板显示“恢复完成：1 个工作区、9 个文件、0 个 Git 仓库、4 个会话”，并展开显示 4 条源→新 ID 映射；远端侧栏立即出现新工作区“示例工作区A”。
2. 运行中的远端界面当时没有列出“示例工作区A”下的会话条目；这是目标前端未即时刷新已挂接的会话，并非持久化失败。此时磁盘已有 4 个新会话目录和日志，工作区记录也已有四个新 ID。（这是 0.3.0 当时的行为；0.7.8 起恢复后会即时发布会话摘要并写入标题缓存，无需重启。）
3. 重启远端 DSH 后，侧栏“示例工作区A”下显示 4 个会话条目。逐条打开后，上述三条有内容的历史对话分别显示正确标题，并完整渲染历史用户/助手消息、工具调用/结果与表格；第四个进入空的“未命名”会话，与源日志本身为空一致。（0.7.8 起标题缓存会直接回填，无需逐条打开。）

### 失败、回滚边界与重试

- 首次点击开始时，Agent 仍在当前轮次执行工具，插件等待活动会话空闲 15 秒后返回 `quiesce_timeout`（更新于 UTC `22:45:42.435Z`）。失败发生在快照/冻结前，进度为 0 字节 / 0 blob，目标端没有任何业务文件或会话写入。
- 用户暂停自动轮次并在 Agent 空闲时重试后，同一已批准请求和任务继续完成。这再次实机验证了 0.2.3 引入的“无 manifest 的冻结超时可重试”，同时说明启动前必须让 Agent 真正空闲。
- 目标端运行中的界面不立即显示新会话，需要重启；这是本次发现的显示限制，未造成数据丢失。重启会清空目标端插件内存中的配对/任务列表，但落盘的工作区、会话、文件与审计文件保留。0.7.8 起该显示限制已修复。
- 实机覆盖：普通文件、4 个根会话、无附件引用、无子会话、全量新 ID 与目标工作区登记。带图片/文件附件的会话、父子会话闭包与挂接失败回滚仍由 `tests/sessions.test.mjs` 的真实双服务端到端测试覆盖，未在本次两机 GUI 中实机验证。

## 追加：0.5.x 增量回传与交付卡片实机验证

### 环境准备与清理

- 两端升级：远端安装 **0.5.0** 并通过界面确认新文案与新指纹；本机热加载先 0.5.0，随后为修复活跃写句柄回退升级到 **0.5.1**。目标端修复与发起端 0.5.0 协议兼容。
- 清理旧实验：停止远端 DSH，备份 `workspace.json` 后移除旧“示例工作区A”工作区与新会话记录，删除 `D:\target-a`、旧 `received-sessions`、`lan-migration` 数据、`cache`、`storages\session_projcache`。清理时一度只删 `tables.workspaces` 条目，遗留 `global.workspaceIds` 的悬空 ID，导致远端 `workspaceRegistry` 启动失败；首次迁移在目标会话创建后报 `workspace_service_unavailable`，回滚成功。删除该悬空全局 ID、重启后工作区服务恢复。这是清理脚本问题，不是迁移数据损坏。

### 正向基线

- 迁移范围：仅本机“示例工作区E”（`G:\migration-test`），1 个会话，0 个文件；目标 `D:\migration-test`。其他 5 个工作区（含机器人工作区）均未选中。
- 成功 job `<id>`，源会话 `session-<id>` → 远端 `session-<id>`，23 条事件、1 个会话 blob。目标新工作区 `<id>`，新环境 `<id>`。
- 与 0.4.0 实测一致，远端重启后才在“示例工作区E”侧栏看到迁移会话；重启保留持久谱系收据。

### 远端继续运行与交付产物

- 远端打开迁移后的“示例会话”，用户发送实验指令：在 `D:\migration-test` 创建 `remote-deliverable.md` 并调用 `present`。
- 远端会话实际创建文件并成功 present，界面出现交付卡片。回传前该文件 89 字节，路径为 `D:\migration-test\remote-deliverable.md`。

### 增量回传与安全分支

- 本机重新开启接收并生成新配对码；远端 0.5.0 作为发起端配对回本机并发送计划。远端扫描页列出两个已注册工作区，但实际回传计划只包含可回传收据对应的“示例工作区E”1 个工作区、1 个文件；没有携带默认工作区。
- 首次回传 job `<id>` 已传输 2 blob / 134,058 字节并应用 1 文件，但在追加原会话时因 `session "…dcda…" is already owned by an active write handle` 失败；回滚成功，文件、会话、工作区无部分残留。
- 修复为 **0.5.1**：追加前通过 `sessionPersistence.open(id, "write")` 探测可写性；被活跃写句柄占用时不争抢，直接建立新本机 ID 分支。新增单元覆盖后重新配对/批准/回传。
- 成功 job `<id>`：incoming `status=done`，应用 1 个工作区、1 个文件、1 个会话、0 删除、0 覆盖、89 字节；工作区复用原 `<id>`（`workspaceCreated=false`）。
- 回传分支 `session-<id>`，53 条事件，`action=create`；原会话 `session-<id>…` 保持不变。分支 cwd 为 `G:\migration-test`，其 `deliverables/presented` 事件路径经快照重写为 `G:\migration-test\remote-deliverable.md`。
- 本机实际文件 `G:\migration-test\remote-deliverable.md` 存在，89 字节，内容为“# 远端交付实验”与指定说明行；源端谱系收据已更新为新的本地分支 ID 与 53 条基线事件。

### 侧栏点击验证

重启本机 DSH 后，“示例工作区E”下出现两个会话：“示例会话 36分钟”（原会话）与“示例会话 13分钟”（回传分支）。打开回传分支并实际点击标题为 `remote-deliverable.md` 的交付卡片后，DSH 右侧栏新增该文件的 Markdown 标签页，显示本机完整路径、标题“远端交付实验”和正文“由远端会话生成，用于验证增量回传与侧栏预览。”。这验证了回传文件、交付事件路径和会话工作区绑定三者一致。

本次真实回传覆盖新增交付文件与会话新增事件、活跃写句柄分支回退、侧栏预览；未在两机同时修改/删除既有基线文件的场景，远端修改/新增/删除增量与备份回滚由 `tests/sessions.test.mjs` 的连续两次回传端到端测试覆盖。

## 追加：0.5.2 同一原会话追加与同名文档覆写实机验证

### 新基线

- 本机新增初始 `G:\migration-test\shared-notes.md`（74 字节，版本一），保留上次的 `remote-deliverable.md`；本机插件热加载 **0.5.2**，代码改为活跃原会话也优先通过 `ctx.sessions.get(id).append()` 写入并 flush。
- 重新配对后，本机发起新一轮正向迁移，目标为全新的 `D:\return-test`。批准范围仅“示例工作区E”：2 个文件（163 字节）与 2 个根会话（本机原 `session-<id>…` 和已有分支 `session-<id>…`），其他工作区未选中。
- 正向成功 job `<id>`：新远端工作区 `<id>`、环境 `<id>`；本机原会话的新远端映射为 `session-<id>`，基线 24 条事件。
- 远端重启后打开新工作区中只含最初简短问候的原会话，发送指令覆写 `D:\return-test\shared-notes.md` 为版本二并 `present`。远端界面确认新增一轮用户消息、助手回复与更新后的同名交付卡片。

### 真正的内容增量回传

- 本机开启接收并配对，远端发送回传计划；本机批准后远端启动。成功 job `<id>`：
  - 只传输 1 个普通文件、2 个会话 blob，总计 3 blobs / 279,193 字节；
  - 未变的 `remote-deliverable.md` 不在文件清单中，没有重传；
  - `shared-notes.md` 实际应用 146 字节，`overwrittenFiles=1`，备份目录 `%USERPROFILE%\.dsh\lan-migration\backups\<id>-1798332049967`。
- 备份文件为旧版 74 字节，内容仍是“这是本机迁移前的内容，版本一”；`G:\migration-test\shared-notes.md` 已替换成版本二全文：“这是远端会话更新后的内容，版本二。请回传覆盖本机旧文档，并继续保留本机原会话。”
- 两条绑定会话结果均为 `action=append`，没有创建任何新分支：远端原会话 `session-<id>…` 回写本机原 `session-<id>…`，远端历史分支 `session-<id>…` 对应本机已有分支 `session-<id>…`。工作区复用原 `<workspace-id>-…`。
- 原 `session-<id>…` 的持久化事件从迁移基线 24 条增长到 65 条（包含远端新增用户消息、助手回复、工具调用/结果与 `deliverables/presented`）；DSH 随后自动补标题请求与 `session/title`，文件最终 68 条。整个过程未发生额外自动模型回合。

### 原会话与本机文档继续可用

- 本机侧栏中原会话标题更新为示例标题“<test-session-title>”，未新建分支。打开原会话，可直接看到远端追加的测试用户消息（`<test-user-message>`）和助手交付回复，以及同名 `shared-notes.md` 交付卡片；无需重启等待新分支加载。
- 点击更新后的 `shared-notes.md` 卡片，右侧栏打开 `G:\migration-test\shared-notes.md` 的 Markdown 标签页并显示版本二标题与正文。由同一原会话、原工作区直接继续工作。

## 追加：0.6.0 小文件打包与长路径实机验证（2026-12-27）

### 部署与环境

- 0.6.0 安装包 204,806 字节，SHA-256 `<hash>`；经局域网传到远端覆盖插件目录后，远端 PowerShell 输出 `FILES_0_6_0_OK`、版本 `0.6.0`、`RESTARTED_0_6_0`。本机安装目录是指向工作区源码的 junction，热加载后版本同为 0.6.0。
- 夹具由脚本生成到 `G:\migration-test\0.6.0验收`：**740 个工作文件 / 8,705,585 字节**，加上原有 2 个 Markdown 共 742 个文件。包含 5 个边界文件、600 个 200 字节文件、129 个 64 KiB 文件、321 字符长路径文件（含中文目录与 0 字节文件），以及该长路径下的嵌套 Git 仓库（仓库路径 313 字符，`main`、`feature`、`v1`、已暂存 `staged.txt`、工作树修改 `tracked.txt`、未跟踪 `notes-untracked.md`）。
- 首次启动在 `quiesce` 阶段等待当前对话 Agent 空闲而 `quiesce_timeout`，没有快照、传输或目标写入。Agent 空闲后重试完成快照/上传（7 blobs / 8,848,555 字节），但目标端因找不到 Git 在 materialize 阶段以 `git_unavailable` 失败，`rollback=not_started`，目标目录不存在。
- 在获得用户同意后，把本机 Flutter 自带的 **MinGit 2.15.1** 安装到远端 `%LOCALAPPDATA%\Programs\Git`；远端确认 `git version 2.15.1.windows.2.1.g603511c649`、`LOCALAPPDATA_GIT_PRESENT`，并重启远端 DSH。随后重新配对、重新批准计划。

### 正向：文件专用与含会话

- **文件专用 job `<id>`**：`status=done`，目标 `D:\0.6.0验收`，应用 1 个工作区、738 个普通文件、1 个 Git 仓库、0 个会话，应用 8,705,649 字节，`overwrittenFiles=0`；传输 7 blobs / 8,848,555 字节。按夹具统计结构与 blob 数对应为：3 个 pack（128×64 KiB 切包、512 条目切包）、`direct-65537.bin` 单文件 blob、Git bundle、patch、未跟踪文件各 1 个。
- 远端实机核对：根目录含 `0.6.0验收`、`remote-deliverable.md`、`shared-notes.md`；`boundary=5`、`many-entries=600`、`many-bytes=129`、`direct-65537.bin=65537` 字节；目标端 323 字符长路径的 `中文长路径小文件.txt` 存在且正文为“长路径小文件：0.6.0 打包与恢复验收。”；嵌套 Git 仓库 `.git` 存在，`tracked.txt` 为修改后内容、`staged.txt` 与 `src/app.js` 内容正确、`notes-untracked.md` 存在，`HEAD` 为 `refs/heads/main`，`main`/`feature` 引用为 `<hash>`，`refs/tags/v1` 位于 `packed-refs`。用户可见文件共 742 个（738 普通文件 + Git 仓库内 4 个工作文件）。
- **发现缺口（0.6.0）**：选择 **0 个会话**的正向迁移不会在目标端创建 DSH 工作区，也不会持久化回传谱系/收据，因为 `sessionMigration` 映射只在会话恢复时产生。因此远端回传计划没有 `D:\0.6.0验收`，只列出了两个旧工作区。已记录为后续修复项；本轮改用含会话正向迁移继续验证回传。
- **含 2 会话 job `<id>`**：`status=done`，目标 `D:\0.6.0验收-会话`，应用 738 个普通文件、1 个 Git 仓库、2 个会话，传输 9 blobs / 9,130,109 字节；目标创建新工作区 `<id>`，新会话 `session-<id>` 与 `session-<id>`。远端界面显示恢复完成，之后回传计划包含该工作区及 738 个文件的基线。

### 增量回传（远端修改/新增/删除）

- 在远端新目标副本上：把 `0.6.0验收/boundary/中文名称-小文件.txt` 改为“远端修改版本：0.6.0 增量回传验收。”；新增 `0.6.0验收/远端-新增.md`（50 字节）；删除 `0.6.0验收/many-entries/f-0600.txt`；向 `direct-65537.bin` 追加 `REMOTE-0.6.0-MOD`（变为 65,553 字节）；把 323 字符长路径的 `中文长路径小文件.txt` 改为“长路径小文件：远端修改版本。”。其余夹具文件、Git 仓库、原有 2 个 Markdown 未修改。
- 本机只批准源目录 `D:\0.6.0验收-会话` 的工作区，742 个文件、**0 个会话**，目标锁定 `G:\migration-test`；两个旧工作区未选中。第一次回传 job `<id>` 只传输 6 blobs / 67,493 字节（4 个普通文件、1 个 Git 仓库、2 个未跟踪文件），但在应用前因本机同名嵌套 Git 仓库已存在报 `target_git_conflict`，`rollback=not_started`。
- 将本轮生成的本机夹具仓库临时移到工作区外的 `G:\migration-test回传前repo备份` 后，重新发送并批准回传请求 `<id>`。成功 job `<id>`：`status=done`，6 blobs / 67,493 字节；`regularFiles=4`、`gitRepositories=1`、`untrackedFiles=2`、`sessions=0`；应用 4 个普通文件 / 65,695 字节、删除 1 个基线文件、覆盖 4 项（3 个修改文件 + 1 个删除文件备份）。备份目录：`%USERPROFILE%\.dsh\lan-migration\backups\<id>-1798336676586`。
- 本机核对：中文小文件与长路径小文件均为远端修改版；`direct-65537.bin` 为 65,553 字节且尾部为 `REMOTE-0.6.0-MOD`；`远端-新增.md` 存在；`f-0600.txt` 不存在（`many-entries=599`）。未变文件哈希与基线一致：`exact-65536.bin` `<id>…`、`zero.bin` `<id>…`、`b-001.bin` `<id>…`、`shared-notes.md` 146 字节 `<id>…`、`remote-deliverable.md` 89 字节 `<id>…`。
- 备份核对：旧中文小文件 62 字节、旧长路径小文件 52 字节、旧 `direct-65537.bin` 65,537 字节（SHA-256 `<id>…`）、被删除的 `f-0600.txt` 200 字节；`backup-manifest.json` 的 `overwrittenFiles` 为 4 条。重建的 Git 仓库含 `tracked.txt`、`src/app.js`、`staged.txt`、`notes-untracked.md`，`HEAD` 为 `refs/heads/main`、`feature` 引用存在、`packed-refs` 含 `refs/tags/v1`。本机谱系 `<id>…` 更新为 `files=738`（含 `远端-新增.md`、不含已删除 `f-0600.txt`）、`sessions=2`。验证后已清理临时目录 `G:\migration-test回传前repo备份`。
- **已知边界**：① 0.6.0 文件专用正向迁移不建立目标工作区/回传基线，不能直接增量回传；② 回传包含嵌套 Git 仓库而目标已有同名仓库时按设计拒绝（`target_git_conflict`），不覆盖已有仓库；③ 正向恢复使用 `git apply` 而不写 index，`staged.txt` 在目标端成为未跟踪文件，回传后仍为未跟踪；文件内容保留但**暂存区状态未保留**，需要在目标端重新 `git add`。目标端缺少 Git 会在写入前以 `git_unavailable` 失败，需要事先安装 Git（本次为 MinGit 2.15.1）。
