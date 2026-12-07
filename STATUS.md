# STATUS — dsh-secretary v3 (`v3-pi-core`)

> 更新日期：2026-12-07 ｜ 当前分支：`v3-pi-core`（回滚基线 `v2-superagent` @ `47d0a0b`；v2 WIP 存档分支 `v2-pixel-office-archive` @ `2734a72`）

## 当前基线（Plan A 阶段 1 全链路探针 + 阶段 2 v3→RSI 窄腰桥接 + 独立双门禁验收全部完成）

- **M1–M5.4 (`fa0bc97`..`7c75c0f`)**：`@earendil-works/pi-coding-agent@1.8.0` 底座、物理零执行秘书、双轨 Worker、`macos-seatbelt` 沙箱、7 层 Git 记忆、M0 事件脊、三档热插拔模块、在线 5 指标账本、轨迹采集配对回放与 Vanilla ESM Web 雏形。
- **Phase A 后端打磨 (`843ff01`) & Phase B 极简编辑风前端 (`7b2a386`) & 首轮 Pi 轨迹审计 (`2ed2f63`)**：14 套内置 `deposits/` 分级挂载、对话沉淀 Guard/Playbook、4 抽屉全接线、11 项首轮轨迹根因修复（关闭防崩溃、连续报错熔断、沙箱/读越界收口、deposit 回放路径相对化、Responses API 发包摘要）。
- **Plan A 阶段 1+2：Swarm 全链路探针 + v3→RSI 窄腰桥接 + 沙漏窄腰收口 + 独立双门禁复验（本轮里程碑）**：
  - **v3 M0 → `src/rsi/` 零框架轻桥接**：[problem-clustering.ts](file:///Users/abab/Desktop/dsh-secretary/src/rsi/problem-clustering.ts) 接入 `module.invoked` 与 `worker.tool_blocked`（同一工单相邻 2 seq 吸收防双计 + 保留 `input.path` 焦点），[routes.ts](file:///Users/abab/Desktop/dsh-secretary/src/eval/routes.ts) 的 `GET /api/eval/proposals` 注入零 LLM 1-hop 导入图并返回 `sharedLoci` / `tier` / `tierReasons`（严格保持 `autoInstall: false`），前端 `工作流` 抽屉直显「分档 + 窄腰」。
  - **后端 5 条真实守护进程/Python仓探针 + 前端真实 Chromium 探针联合聚桶修复 6 处沙漏窄腰**：
    1. **模块生命周期竞态与标识腰**（[loader.ts](file:///Users/abab/Desktop/dsh-secretary/src/modules/loader.ts)、[depositor.ts](file:///Users/abab/Desktop/dsh-secretary/src/modules/depositor.ts)）：`opChain` 串行化 `reload/setStage/remove` + 原子 Map 替换根治并行沉淀时 `active` Guard 竞态降级回 `observe`；提取 `DEPOSIT.md` `# 标题` 保留中文展示名；沉淀器内部统一剥离重复 `verify.` 前缀。
    2. **记忆召回与做梦契约腰**（[dreamer.ts](file:///Users/abab/Desktop/dsh-secretary/src/memory/dreamer.ts)、[session-window.ts](file:///Users/abab/Desktop/dsh-secretary/src/memory/session-window.ts)、[recall.ts](file:///Users/abab/Desktop/dsh-secretary/src/memory/recall.ts)、[http-server.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/http-server.ts)）：修复 `MemoryDreamer.runNow()` `chained.finally` 新 Promise 引用恒不等导致 `dreamer.running` 永久卡 `true` 的根因；屏蔽 `[系统通知：` 防内部简报 Prompt 渗入 `m2/profile.md`；`/api/memory/recall` 补全 `residentEntries` / `triggeredEntries` / `retrievedEntries` 及匹配并集；防御畸形 `triggerKeys` 防 500。
    3. **CLI 与跨语言 Worktree 卫生腰**（[cli.ts](file:///Users/abab/Desktop/dsh-secretary/src/cli.ts)、[sandbox.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/sandbox.ts)、[workers.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/workers.ts)）：支持空格分隔 `--state-dir <dir> --port <n>` 参数；子进程注入 `PYTHONDONTWRITEBYTECODE=1` 并在 `gitChangedFiles` 过滤 `__pycache__/`、`*.py[co]`、`.DS_Store`。
    4. **前端工作台前后端同步腰**（[api.js](file:///Users/abab/Desktop/dsh-secretary/web/api.js)、[drawer-modules.js](file:///Users/abab/Desktop/dsh-secretary/web/drawer-modules.js)、[drawer-eval.js](file:///Users/abab/Desktop/dsh-secretary/web/drawer-eval.js)、[drawer-tasks.js](file:///Users/abab/Desktop/dsh-secretary/web/drawer-tasks.js)、[drawer-memory.js](file:///Users/abab/Desktop/dsh-secretary/web/drawer-memory.js)、[drawer-settings.js](file:///Users/abab/Desktop/dsh-secretary/web/drawer-settings.js)、[drawer-workspaces.js](file:///Users/abab/Desktop/dsh-secretary/web/drawer-workspaces.js)、[styles.css](file:///Users/abab/Desktop/dsh-secretary/web/styles.css)、[policy.ts](file:///Users/abab/Desktop/dsh-secretary/src/policy.ts)）：接线 `详情`/`删除`（内置禁删）、采纳提案即时清卡片、`.table-wrap` 响应式不挤表头、任务抽屉补齐 Diff/Worktree 按钮与采集即时刷新、`maxTaskTokens: null` 支持清回不限、嵌套 Git 扫描保持展开。
  - **独立双门禁验收集（无自报绿灯）**：Gate 1 独立反实验验证官完成 **4/4 撤回变红→恢复变绿**（且过程中揪出 2 条弱测试/提前返回假绿并加固）；Gate 2 独立实机验证官在真实守护进程 + Chromium `1440×900` & `390×844` 完成 **10/10 全通过**（`consoleErrors: 0`、`pageErrors: 0`、`overflow: false`、`minFontPx: 13`）。

## 验证真值与未提交状态

- **全量类型、单测与构建**：`pnpm check` 退出码 `0` — **21/21 测试文件、211/211 用例全绿**，`tsdown` 构建通过。
- **体量与前端卫生**：本轮全部 19 个修改产品文件非空行均 ≤ `295`（≤ 300）、注释占比 ≤ `2.6%`（≤ 15%），`web/*.js` 零 `innerHTML` 且全量 `node --check` 通过。
- **未提交状态**：提交后仅保留未追踪 `.DS_Store`（永不提交）。

## 已证伪 / 明确不做项

- **不做像素游戏前端 / React+Vite 重壳**：保持零依赖 Vanilla ESM 同端口托管。
- **不提前造独立重型聚类平台**：复用 `src/rsi/` 轻桥接，待真实日用攒出 30–50+ 条轨迹后再进入阶段 3（补丁反哺合拆桶 + T2 两道机械门禁产品化）。
- **暂缓单一 IM（飞书）接入**：待 1.0 稳定日用后进入阶段 4 统一薄通道适配（微信/QQ/飞书）。

## 下一步（≤ 5 条）

1. **投入真实日常使用积累轨迹（进入阶段 3 前置期）**：用 `node lib/cli.js start --open` 直接托管日常代码仓，自然攒出 30–50+ 条真实任务与摩擦轨迹。
2. **阶段 3 产品化（数据就绪后）**：把本轮在开发流里已跑通的两道机械门禁（T2 双向翻转门 + 异上下文独立验收集）与补丁-用例反哺合/拆桶沉淀为产品原生 Deposit/能力。
3. **阶段 4 多端 IM 适配**：抽象统一薄 IM 通道层，批量接入微信 / QQ / 飞书消息与审批推送。
