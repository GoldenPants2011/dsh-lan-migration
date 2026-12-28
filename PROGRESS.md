# PROGRESS

最后更新：2026-12-29 · 当前版本：**0.8.0**（开源发布准备）

## 当前状态

`dsh-lan-migration` 是一个 DeepSeek Harness（DSH）局域网迁移插件：在两个已配对、均经用户批准的 DSH 实例之间，加密传输工作区文件、可选的 Git 仓库快照与可选历史会话，并在目标端校验、备份、恢复与回滚；支持基于基线的增量回传同步（包括活跃原会话追加与安全新分支）。

- **阶段**：Phase 0 只读规划已完成；Phase 1 正向迁移、会话迁移、增量回传为实验能力。
- **自动化验证**：**53 项测试全部通过**（Node.js 22+，真实临时 Git 仓库、临时目录与 loopback 双服务；无真实凭据或用户数据）。
- **实机范围**：Windows 两机验证已完成（普通/长路径文件、Git、会话、回传与交付卡片），历史实机记录已脱敏。
- **界面**：顶部流程卡、5 步链式进度、角色互锁、脱机检测、停止计划、目录指示与暂存根目录设置、恢复后即时会话发布均已实现。

## 功能概览

### Phase 0：只读规划与配对

- 动态发现已注册工作区；只读盘点元数据、默认排除、安全分类与可选大目录。
- 独立私有/回环 IPv4 局域网通道；一次性高熵配对码；X25519 + HKDF 方向密钥；目标端本地面板批准配对。
- 只读计划加密（AES-256-GCM）并绑定配对、请求与计划哈希；按内容语义去重。
- Agent 工具 `lan_migration` 只读；批准、启动、取消、配对与监听只能由本地面板用户操作。

### Phase 1：正向迁移

- 目标端逐工作区批准目标路径、可选大目录与“同时迁移历史会话”；源端用户显式开始后先执行插件级 quiesce，再生成内容寻址快照。
- 普通文件、Git bundle/patch/未跟踪文件、Windows 长路径、小文件 pack；加密分块上传、断线续传；目标端 staging、校验、备份、原子替换与失败回滚。
- 可选历史会话：稳定闭包、新目标会话 ID、`cwd`/结构化路径/会话引用重映射、附件内容地址、JSONL 流式导出与流式预检、事务回滚。
- 可选配置发送端快照暂存根与接收端接收暂存根，持久化到插件数据目录；默认位于 `<插件数据目录>/snapshots` 与 `<插件数据目录>/transfers`。
- 恢复完成后为新会话写入 `title`/`sessionListMetadata` 投影缓存并发出 `api-session/added`，同时后台回填既有缺失缓存的冷会话标题；无需重启 DSH 即可显示会话与正确标题。

### 回传同步

- 正向迁移后持久化两端谱系/基线；远端可重新配对并向原工作区发起回传。
- 未变普通文件不重传；远端新增/修改/删除按基线增量处理，覆盖/删除前备份。
- 会话在本机原会话未分叉且基线匹配时追加（含活跃原会话），否则建立安全新分支；不做事件级三方合并。
- `present` 交付卡片、结构化路径与附件引用按映射回写。

## 版本进展

- **0.6.x**：顶部流程指引、角色互锁、协议层并发防护、待命链、小文件 pack 与 Windows 长路径、Git 版本优先选择、计划去重。
- **0.7.0**：脱机检测、停止计划与对端通知。
- **0.7.1–0.7.2**：两端链阶段对齐；发送端改用可见的蓝色语义令牌。
- **0.7.3**：修复快照期间接收端因请求级心跳缺失误判离线。
- **0.7.4–0.7.7**：角色提示与关键操作高亮；大会话流式迁移与 256 MiB 单会话上限；大清单解密上限修复（4 MiB → 48 MiB）；目录指示与可选暂存根目录；可选大目录清单校验修复。
- **0.7.8**：恢复后会话即时可见与标题投影回填；既有恢复会话后台补录标题。
- **0.8.0**：面板顶部新增“迁移会改变会话（session）环境”说明；补齐 README/PROGRESS、MIT LICENSE 与 “powered by dsh” 徽章；完成文档/测试脱敏审计。

## 验证

```powershell
node --test .\tests\protocol.test.mjs .\tests\inventory.test.mjs .\tests\quiesce.test.mjs .\tests\snapshot.test.mjs .\tests\service.test.mjs .\tests\migration.test.mjs .\tests\client.test.mjs .\tests\remote.test.mjs .\tests\sessions.test.mjs .\tests\return.test.mjs .\tests\packs.test.mjs
```

当前结果：**53 passed / 0 failed**。测试覆盖协议与加密、工作区盘点、quiesce、快照/恢复/回滚/续传、权限与角色互锁、会话闭包与重映射、附件、增量回传、标题投影发布、pack 与长路径。

## 已知限制与后续

- quiesce 仅拦截经 DSH 执行的工具调用；快照会检测源文件变化，但不是文件系统级事务。
- 配对、批准、迁移任务与续传进度只保存在当前 Host 内存；DSH 重启后需重新配对并重新发送计划。
- 目标端已有同名 Git 仓库时拒绝覆盖；根级 Git 工作区、子模块、空仓库、多目录环境暂不支持。
- 单个历史会话导出上限 256 MiB；超大日志仍需要更多磁盘/时间，标题回填与投影缓存依赖当前 DSH 投影版本（1）。
- 会话回传不会合并本机与远端各自新增的事件：原会话已分叉时建立新分支；无三方合并。
- 标题以日志中的 `session/title` 事件为准；从未生成标题事件的会话保持 DSH 的“未命名”语义。
- 主要验证平台为 Windows；跨平台路径、Git 与文件系统行为仍需更多平台测试。
- 尚未配置 CI 与 npm 发布；源码已公开于 GitHub 仓库 [GoldenPants2011/dsh-lan-migration](https://github.com/GoldenPants2011/dsh-lan-migration)，`package.json` 保持 `private: true`（暂不发布 npm），通过 DSH 本地插件目录安装。

## 开源准备与安全审计

- **许可证**：MIT（见 [LICENSE](LICENSE)）；`package.json` 声明 `license: MIT`。
- **徽章**：README 末尾使用官方 “powered by dsh” 徽章并链接 DSH 项目页。
- **文档**：README、PROGRESS、docs/ 与测试样例已统一术语；面板顶部已加入会话环境/缓存命中率说明。
- **脱敏**：
  - 文档与测试中的真实用户名、主机名、内网 IP、工作区名、真实路径、会话/任务/工作区 UUID、SHA-256/指纹、真实会话标题与对话指令已替换为 `%USERPROFILE%`、RFC 5737 示例 IP、`<id>`/`<hash>`/`<fingerprint>`、`示例工作区A…F`、`opt-in-dir-a/b` 或示例标题。
  - 仓库不包含模型密钥、登录凭据、配对码、私钥、真实用户会话正文或真实备份文件。
  - 测试使用合成凭据字符串、临时目录与固定的零值 UUID；运行时数据目录不进入仓库。
- **发布状态**：已完成 Git 初始化并推送至 GitHub 公开仓库 [GoldenPants2011/dsh-lan-migration](https://github.com/GoldenPants2011/dsh-lan-migration)；包名改为非作用域 `dsh-lan-migration`，版权署名保持 `2026 dsh-lan-migration contributors`。暂未发布 npm、未配置 CI 或版本标签；后续可选配置 CI、发布 npm 与创建标签/Release。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
