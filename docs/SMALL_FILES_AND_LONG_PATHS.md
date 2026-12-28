# 小文件打包与 Windows 长路径（0.6.0）

本文说明 0.6.0 的小文件 pack 格式、增量与覆盖语义、长路径边界处理、Git 别名方案和验证结果。相关总体流程见 [PHASE1.md](PHASE1.md) 与 [RETURN_SYNC.md](RETURN_SYNC.md)。

## 1. 小文件打包

### 适用范围

- 只打包工作区普通文件，大小 **0 到 64 KiB（含 64 KiB 与 0 字节）**。
- 会话日志、会话附件、Git bundle/patch/未跟踪文件不进入 pack，仍走原有单文件 blob。
- 大文件（>64 KiB）继续原有的流式单文件 blob，不因 pack 改变。
- pack 按工作区分别生成，不跨工作区；条目在写入前按规范化相对路径排序，因此相同输入得到确定的 pack 字节。

### 切包阈值

- 每包最多 **512 个条目**。
- 每包文件数据总量最多 **8 MiB**；这是文件数据预算，不包含索引头开销（索引头上限 16 MiB，512 条长路径也在其中）。
- 批量缓冲在内存中最多保存当前 pack 的小文件读取结果。达到阈值即写出一个 pack blob，然后继续下一批；不会把所有文件读入内存。
- 小文件在打包**之前**读取并计算内容 SHA-256；与增量基线比较后，未变文件直接跳过，不进入 pack。

### Pack v1 格式

```text
magic: "DSHMPK1\0"           8 bytes
headerLength: uint32 LE      4 bytes
header: UTF-8 JSON           headerLength bytes
data: 各文件原始字节依次连接
```

索引头：

```json
{
  "version": 1,
  "entries": [
    {
      "path": "相对/工作区/路径.txt",
      "offset": 512,
      "length": 123,
      "sha256": "文件内容 SHA-256",
      "mode": 420,
      "mtimeMs": 1700000000000
    }
  ]
}
```

- `offset` 是整个 pack buffer 的绝对偏移；`length` 是该文件字节数（可为 0）。
- 索引不压缩、数据不压缩，避免解压炸弹与平台归档格式差异；加密仍由现有 AES-256-GCM 分块层完成。
- pack 整体作为一个内容寻址 blob，`blobId = SHA-256(整个 pack)`；manifest 的 `blobs[].kinds` 包含 `file-pack`。
- 路径使用 UTF-8 原始相对路径，不依赖 ZIP/tar 的长路径扩展；manifest/UI/日志中不出现 Windows `\\?\` 前缀。

### Manifest（schemaVersion 2）与增量

工作区 `regularFiles` 中每个打包文件仍保留独立的：

```json
{
  "path": "相对路径.txt",
  "size": 123,
  "sha256": "文件内容摘要",
  "blobId": "整个 pack 的 SHA-256",
  "packOffset": 512,
  "packLength": 123
}
```

- `sha256` 是**单个文件内容**摘要，不是 pack blobs ID。
- `blobId` 指向 pack；`packOffset`/`packLength` 指向该文件在 pack 内的区间。
- 大文件直接 blob 仍使用 `blobId = 文件内容摘要`，不写 `packOffset`/`packLength`。
- 正向首次迁移（无基线）把所有选中工作区小文件按序装入 pack。
- 增量回传（`returnSync.incremental = true`）：发送端对每个当前普通文件按内容哈希与基线比较，只有新增/修改的文件进入 manifest 和 pack；未变小文件与小文件之外的大文件都不上传。`returnBaselineFiles` 始终记录**当前每个文件**的 `path/size/sha256`（内容摘要），所以下一次比较和远端删除判断不受打包影响。
- 远端已删除的基线文件记录在 `returnChanges.deletedFiles`，由恢复端备份后删除（沿用 0.5.0 逻辑）。
- 会话日志与 Git 仍按原有机制判断变化；Git 仓库回传仍为完整 bundle/patch/未跟踪文件。

### 目标端校验、解包与覆盖

恢复顺序保持“先验证、再 staging、最后才改真实工作区”：

1. `verifyStagingBlobs` 校验清单中每个 blob 的大小与整体 SHA-256（pack 也作为一个 blob 被校验）。
2. `materializeTree` 解析 pack 头：校验 magic、索引长度、版本、条目数、字段类型、路径重复、数据区间必须从数据起点连续、无重叠、无空洞、无尾随字节。
3. 对 manifest 中每个打包文件，用 `path/packOffset/packLength/sha256` 在 pack 中定位并校验：
   - 头中的 path、offset、length、sha256 必须与 manifest 完全一致；
   - 切片实际 SHA-256 必须等于文件 `sha256`，切片长度必须等于 `file.size`；
   - 任何错误抛出 `pack_manifest_mismatch` 或 `pack_file_hash_mismatch`，发生在目标工作区写入之前。
4. 解出的文件只写入本次任务的 staging 树 `ws-NNN/...`，不会边解包边覆盖真实文件。
5. `applyToTargets` 复用现有的 `preflight` 路径检查（普通文件可替换，符号链接/目录/其它类型冲突拒绝）和逐文件应用逻辑。
6. 普通文件使用同目录临时文件 + rename 替换；已存在的目标普通文件先复制到本次备份目录并写 `backup-manifest.json`。目标端独有的、不在清单中的文件保留。
7. 应用阶段失败时回滚已替换文件和新建文件/目录，保留备份供检查。

需要明确的覆盖语义：

- 判断“是否要传/是否要覆盖”的主要依据是**发送端文件内容哈希与持久化基线的比较**。未变文件不在 manifest 中，目标端不会触碰它们。
- 对于 manifest 中列出的文件，目标端即使发现当前目标内容已经与新内容相同，当前仍按“备份同内容旧文件后原子替换”处理，不额外做同内容跳过。这样做安全但重试时可能多一次备份；同内容跳过属于后续优化。
- 目标端没有基线时不凭“时间戳不同”猜测覆盖，只按清单与预检执行。
- staging 校验失败发生在 preflight/备份/写入之前；路径冲突在备份前拒绝。

### 服务端清单校验

`_validateTransferManifest` 接受 schemaVersion 1（旧版无 pack）与 2（0.6.0 pack），并对打包文件额外要求：

- `packOffset`、`packLength` 为非负整数，且 `packLength === file.size`；
- `file.sha256` 为 64 位小写十六进制；
- `packOffset + packLength <= pack blob size`；
- 引用的 blob 的 `kinds` 包含 `file-pack`；非打包文件不能引用 `file-pack` blob；
- 每个 pack blob 最多 512 个条目；
- 同一 pack blob 内文件数据区间不得重叠。

完整的 pack 头结构、内容哈希与连续性仍由恢复端 `decodePack`/`verifyPackEntry` 校验；两层校验相互独立。

### 版本兼容

- 0.6.0 快照 manifest 的 `schemaVersion` 为 **2**。
- 0.6.0 接收端兼容读取旧的 schemaVersion 1 清单（旧发送端没有 pack 字段，按原单文件方式恢复）。
- 只认识 schemaVersion 1 的旧接收端会在 `_validateTransferManifest` 拒绝 schemaVersion 2，**在写入任何目标文件之前失败**，不会把整个 pack 错写成单个文件。因此使用 pack 时两端都应升级到 **0.6.0+**。

## 2. Windows 长路径

### Node 文件系统边界

- 新增 `lib/long-path.js`。在 Windows 上，绝对路径长度达到 **240** 字符时，底层文件调用使用扩展长度形式：
  - 本地盘：`\\?\C:\very\long\...`
  - UNC：`\\?\UNC\server\share\...`
- 短于 240 字符的路径、manifest 路径、UI 路径、会话 `cwd`、日志和哈希路径都保持普通规范路径；只有底层调用边界转换。
- 快照与恢复中使用的 `readdir/lstat/stat/mkdir/readFile/writeFile/rename/rm/copyFile/cp/chmod/utimes/createReadStream/createWriteStream/realpath` 均经统一包装；`realpath` 结果去掉扩展前缀再参与比较。
- staging 树、备份目录（`backups/<job>/files/ws-NNN/<相对路径>`）、临时文件、pack 解包和回滚恢复都因此支持长路径；不需要为备份单独写一套长路径处理。
- 相对路径安全校验上限仍为 2048 字符（沿用现有规则）。

### Git 长路径：短目录联接别名

本机验证使用的 Git 为 **2.15.1.windows.2.1**。探测确认：即使加 `core.longpaths=true`，Git 仍无法对超过 MAX_PATH 的仓库根执行 `-C`、init 或 clone；而 `spawn` 的 `cwd` 传 `\\?\...` 前缀在 Node 下会直接失败。因此 0.6.0 对长路径 Git 仓库使用目录联接（junction）别名：

1. `withShortGitCwd` 在系统临时目录创建一个短随机目录，并在其中创建指向真实长仓库目录的 junction 别名。
2. 所有 Git 子进程以短别名目录作为 `cwd`；Git 只看到短路径，实际读写通过 junction 落到长路径仓库。
3. `git rev-parse --show-toplevel` 返回的别名路径经 `realpath` 解析回真实长路径，再与预期仓库根比较，仍可正确拒绝跨目录的根级仓库。
4. 别名只用于 Git 命令；快照中的未跟踪文件读取、bundle/patch 写 blob、恢复中的未跟踪文件与最终目录复制仍走长路径包装的 Node 文件 API。
5. 收尾时**只对 junction 自身执行非递归 `rmdir`**，确认别名条目移除后才删除临时父目录；即使清理失败也绝不递归进入真实仓库，目标数据不会被别名清理删除。

**Git 版本选择与 2.56.x 回归（0.6.1）**：`resolveGitExecutables()` 会探测 Program Files Git、用户 `Programs\Git`、GitHub Desktop 的 `app-*` 自带 Git 和 Flutter MinGit，并用 `git --version` 选择最高版本；`DSH_GIT_EXECUTABLE` / 显式路径仍最优先。GitHub Desktop **3.7.0 实际自带 Git 2.56.1**，不是 Git 3.7.0。实测 Git 2.56.1 会把短 junction 还原成真实超长仓库路径，在 `rev-parse`/`status` 等命令报 `Invalid path ... Filename too long`；Git 2.15.1 通过。因此 0.6.1 对需要长路径别名的嵌套仓库自动使用最新且非 2.56.x 的候选 Git（本机为 MinGit 2.15.1；远端为安装到 `%LOCALAPPDATA%\Programs\Git` 的 MinGit 2.15.1），普通仓库继续使用最新 2.56.1。显式设置 `DSH_GIT_EXECUTABLE` 时仍完全按该路径执行。

恢复端在目标仓库路径为长路径时，先创建空的真实目标目录，再把短别名作为 clone 目标，使旧 Git 能成功 clone；之后的 `remote` 清理/重建、`update-ref`、`checkout`、`rev-parse`、补丁应用均通过该别名执行。最终 `applyToTargets` 仍把 staging 仓库复制到批准的真实长路径目标。

- 短路径仓库不创建别名，行为与之前相同。
- 短别名要求系统临时目录本身足够短（别名完整路径 <200 字符）；否则明确抛出 `git_long_path_unavailable`。
- 位于长 UNC 网络路径的 Git 仓库无法使用本地目录联接，明确抛出 `git_long_path_unsupported`。普通文件（非 Git）的 UNC 长路径由 `\\?\UNC\` 形式处理。
- Git 的 `core.longpaths=true` 继续保留；`spawn` 的 `cwd` 不再传扩展前缀。
- 如果机器上只有 Git 2.56.x 而没有较旧兼容 Git，长路径嵌套仓库根操作可能因上游回归失败；普通文件长路径、普通短路径 Git 仓库不受影响。升级到修复该回归的 Git 后应重新评估回退条件。

### 仍存在的边界

- 插件能把文件恢复并由 DSH/Node 读取，但用户用第三方“默认应用”打开超过 260 字符路径时，是否成功取决于该应用本身。
- 单段文件名超过 NTFS 限制（通常 255 个 UTF-16 单元）或绝对路径超过 Windows 扩展长度总上限（约 32767）无法表示；当前计划/盘点阶段尚未专门预检并展示这些极端路径，会在快照/恢复时失败。现有工作区扫描未发现这类单段名称。
- 长路径 Git 仓库需要可用的系统临时目录创建 junction；极端受限环境下会明确失败，不会绕过限制写入错误位置。

## 3. 自动化验证

新增 `tests/packs.test.mjs`，当前全量测试为 **41 项**（原 31 项 + `packs.test.mjs` 10 项）。新增覆盖：

1. pack 往返：0 字节、Unicode 路径、64 KiB 边界；校验每个文件的偏移、长度、摘要与切片内容；同输入重复编码字节一致。
2. 解码拒绝：错误 magic、错误索引长度、尾随字节、区间重叠、区间空洞、内容字节篡改、manifest 偏移不一致、超过 512 条、超过 8 MiB 数据预算、单条超过 64 KiB。
3. 长路径辅助函数：短路径不变、本地与 UNC 超过阈值时加 `\\?\`/`\\?\UNC\` 前缀并可还原。
4. 快照/恢复端到端：小文件全部进入 1 个 pack，64 KiB 边界文件入 pack，65537 字节文件保留单文件 blob；目标端已有两个同名文件被备份后覆盖，本地独有文件保留；pack 解到 staging 后再应用。
5. 恢复拒绝篡改：manifest 文件摘要与 pack 头不一致时 `pack_manifest_mismatch`；pack 内容被改时 `pack_file_hash_mismatch`；整体 blob 被改时 `blob_hash_mismatch`；目标文件保持不变。
6. 增量回传：未变小文件、未变大文件都不进入 manifest/blob/pack；新增和修改的小文件只进入新 pack；基线保留当前所有文件的内容摘要；`deletedFiles` 正确。
7. 服务端清单校验：合法 pack 清单通过；负偏移、长度与大小不一致、非法摘要、同 pack 区间重叠均被拒绝。
8. 真实长路径文件：Windows 上相对目录加文件名使绝对路径超过 300 字符（含中文名称），完成快照、pack、staging、备份（备份路径同样超过 260 字符）、覆盖、注入失败后的回滚和备份核对；manifest 不含扩展前缀。
9. 真实长路径 Git：绝对路径超过 300 字符的嵌套仓库（含中文段）通过短 junction 别名完成 init/提交/分支/标签/工作树修改/未跟踪文件；快照生成 bundle/patch/未跟踪记录；恢复端 clone 后工作树、HEAD、分支、标签与补丁正确；最终应用到长路径目标后再次核对仓库状态。
10. Git 解析优先级：伪造程序安装与 GitHub Desktop `app-*` 目录，确认选择最高版本；Git 2.56.x 不作为长路径候选；显式配置最优先且不触发探测。

本机 `node --test` 全量通过；测试仅使用临时目录，不修改已注册的真实工作区或用户文件。

## 4. 2026-12-27 真实两机验证（0.6.0）

- 两端安装 **0.6.0**；目标端最初缺少 Git，快照/上传成功但在 materialize 阶段报 `git_unavailable`（无目标写入）。之后在远端用户目录安装 MinGit 2.15.1（`%LOCALAPPDATA%\Programs\Git`）并重启 DSH。
- 夹具 `G:\migration-test\0.6.0验收`：740 个工作文件 / 8,705,585 字节（含 600 个 200 字节文件、129 个 64 KiB 文件、321 字符长路径、313 字符路径的嵌套 Git 仓库）。
- 文件专用正向 job `<id>…` 成功：传输 7 blobs / 8,848,555 字节，应用 738 个普通文件 + 1 个 Git 仓库 / 8,705,649 字节；目标 `D:\0.6.0验收` 逐项核对（5/600/129 文件、65537 字节直传文件、323 字符长路径正文、Git HEAD/分支/标签/工作树/未跟踪文件）全部正确。按结构与 blob 数对应 3 个 pack + direct-65537 + bundle + patch + 未跟踪文件。
- 含 2 会话的正向 job `<id>…` 也成功（9 blobs / 9,130,109 字节，目标 `D:\0.6.0验收-会话`，新工作区 `<id>…`），用于建立回传基线。
- 增量回传：远端修改两个小文件、追加 65537 大文件 16 字节、新增 50 字节 Markdown、删除 1 个 200 字节文件；成功 job `<id>…` 只传 **6 blobs / 67,493 字节**（4 个普通文件、1 个 Git 仓库、2 个未跟踪文件；0 会话）。本机核对修改/新增/删除全部生效，未变的 65536、0 字节、b-001、两份共享 Markdown 哈希与基线一致；4 项旧内容备份完整，Git 仓库重建正确，谱系基线更新为 738 文件 / 2 会话。
- **0.6.0 已发现的限制**：
  1. 选择 **0 个会话**的正向迁移不创建目标 DSH 工作区、不持久化回传基线和收据（`sessionMigration` 映射只在会话恢复路径产生），因此无法直接从该目标回传。本轮用含 2 会话的正向迁移绕过；后续应修复为文件专用迁移也登记工作区并保存文件基线。
  2. 回传清单包含嵌套 Git 仓库时，目标端已有同名仓库会按设计以 `target_git_conflict` 拒绝，需人工处理后重试。
  3. 正向/回传的 Git 恢复保留了工作树内容、分支、标签和未跟踪文件，但 `git apply` 不写 index，原暂存文件（夹具中的 `staged.txt`）在目标端成为未跟踪文件；暂存区状态未保留。

完整日志与结果见 [REAL_DEVICE_TEST_2026-12-27.md](REAL_DEVICE_TEST_2026-12-27.md)。
