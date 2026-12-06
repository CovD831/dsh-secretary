# STATUS — dsh-secretary v3 (`v3-pi-core`)

> 更新日期：2026-12-07 ｜ 当前分支：`v3-pi-core`（回滚基线 `v2-superagent` @ `47d0a0b`；v2 WIP 存档分支 `v2-pixel-office-archive` @ `2734a72`）

## 当前基线（Phase A 后端 + Phase B 前端 + 真实代码库 Pi 轨迹自测取证优化全部收口）

- **M1–M5.4 (`fa0bc97`..`7c75c0f`)**：`@earendil-works/pi-coding-agent@1.8.0` 底座、物理零执行秘书、双轨 Worker、`macos-seatbelt` 沙箱、7 层 Git 记忆、M0 事件脊、三档热插拔模块、在线 5 指标账本、轨迹采集配对回放与 Vanilla ESM Web 雏形。
- **Phase A 后端打磨 (`843ff01`)**：14 套内置 `deposits/` 自动 `observe` 挂载与诚实分级（5 可执行 + 9 宿主域）、零阻力对话沉淀 Guard/Playbook、会话跨重启续接、记忆治理 API + 闲置做梦、BYOK 预设 / 嵌套仓扫描 / 安全 `git init` / Worktree GC、`maxTaskTokens` 预算熔断、RSI 提案与守护 CLI。
- **Phase B 前端工作台 (`7b2a386`)**：遵循 `gemini-frontend-design` 的零依赖「建筑纸面 + 深松石绿」编辑风工作台，4 抽屉全接线 Phase A 能力，经真实 Chromium `1440×900` 与 `390×844` 实机交互验收。
- **Phase B+ 真实代码库自测与 Pi 轨迹逐行取证修复（本轮里程碑）**：
  - 在真实 `dsh-secretary` Git 克隆 + 真实 `pinhaozhan/deepseek-v4.1-flash` + 真实 `macos-seatbelt` + 真实 `vitest` 环境下自跑两轮 5 环节端到端实测（Run #1 基线 vs Run #2 修复后），逐行解剖全部 Pi `.jsonl` 轨迹并修复 **11 项根因缺陷**：
    1. **关闭防崩溃与幽灵死循环止损**：`TaskRunner.shutdown()` 优雅中止并等待活跃 Worker、`host.close()` 先停任务再关 SQLite、增加默认轮次上限（只读 10 / 编码 35）与连续 5 次工具报错硬熔断（Run #1 编码任务失控跑 93 轮/343 万 Token 并以 `database is not open` 崩溃 -> Run #2 10 轮/10.3 万 Token 干净收工合并）；
    2. **安全边界闭环**：`osascript ... do shell script` 与嵌套 `sandbox-exec` 纳入硬红线；编码 Worker 的 `read/ls/find/grep` 同样受工作区+已链接 `node_modules` 边界守护，封死主机目录漫游；`isOsSandboxAvailable()` 改为真探针避免嵌套 Seatbelt exit-71 假死；
    3. **对话沉淀检视与更新流畅化**：新增 `module_inspect` / `module_remove` 秘书工具与 `GET/DELETE /api/modules/:id`、更新同 ID 规则自动兼容 `verify.` 前缀、修复 `maxChangedFiles` 撞多条 `mustAllowSamples` 导致自测误挂（R3 耗时 35.9s 错派子会话+自测失败重试 -> 8.2s 一次过且零多余子会话）；
    4. **编码效率与误拦清理**：收紧只读/编码环境提示词消除首轮摸黑（R1 105.5s/20.2 万 Token -> 47.0s/11.4 万 Token；R4 150s 超时崩溃 -> 70.8s 完成并合并 `35cf6ea`）；`verify.command-contract` 仅校验测试/构建/检查类命令的 `||` 吞错，彻底消除 `ls ... || echo` 误拦；
    5. **可执行 Deposit 配对回放与 Responses API 轨迹完整性**：`POST /api/eval/replay` + 前端按钮支持 `executable` `kind: 'deposit'`，采集用例同步记录会话 `cwd` 并在回放时相对化绝对路径（真实编码轨迹回放 `falseBlockDelta: 1 -> 0`）；`trace_provider_req` 兼容 OpenAI Responses API `payload.input`（`developer`）与 Gemini `systemInstruction`，实测补齐 `messageCount` 与 `systemPromptChars`（`2080`），`trace_tool_blocked` 补齐非空拦截原因。

## 验证真值与未提交状态

- **类型、单测与构建**：`pnpm check` 退出码 `0` — **19/19 测试文件、199/199 用例全绿**，`tsdown` 产物构建通过。
- **体量与前端卫生红线**：本轮全部 14 个修改产品文件非空行均 ≤ 289 行（≤ 300）、注释占比 ≤ 2.6%（≤ 15%），`web/drawer-modules.js` `innerHTML: 0` 且 `node --check` 通过。
- **真实代码库 + 真实 LLM 双轮实测**：Run #2 全 5 轮通过（R1 47.0s、R2 10.0s、R3 8.2s、R4 70.8s 含真实 `vitest` + `merge 200`、R5 采集/Deposit 回放 `falseBlockDelta: 0`/做梦巩固/记忆召回全闭环），补验 Responses API 实时写入 `messageCount` 与 `systemPromptChars`。
- **未提交状态**：提交后仅保留未追踪 `.DS_Store`（永不提交）。

## 已证伪 / 明确不做项

- **不做像素游戏前端 / React+Vite 重壳**：保持零依赖 Vanilla ESM 同端口托管。
- **不引入外链 Web 字体或前端打包器**：严格守住本地回环 CSP（`default-src 'self'`）与离线秒开。
- **暂缓单一 IM（飞书）接入**：待前后端稳定日用后统一规划多 IM 薄通道适配（微信/QQ/飞书）。

## 下一步（≤ 5 条）

1. **端到端 UI + 真实后端联调一次守护模式启动验收**：验证 `node lib/cli.js start` 拉起最新编译产物后，Web 抽屉内「配对回放」「模块详情/删除」与最新后端完全同步。
2. **用真实工作流持续跑多类代码仓（Node/Python/混合仓）并积累正反黄金回放集**：沉淀常见误拦/漏拦边界，打磨 `approval.smart-auto` 阈值校准。
3. **Phase C（前后端日用顺手后）**：抽象统一薄 IM 通道适配器，批量接入微信 / QQ / 飞书消息与审批卡片。
