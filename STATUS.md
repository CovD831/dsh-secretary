# STATUS — dsh-secretary v3 (`v3-pi-core`)

> 更新日期：2026-12-08 ｜ 当前分支：`v3-pi-core`（回滚基线 `v2-superagent` @ `47d0a0b`；v2 WIP 存档分支 `v2-pixel-office-archive` @ `2734a72`）

## 当前基线（Plan A 阶段 1–3 + Calm Atelier v3 前端 + 阶段 4A & 4B 已落地）

- **M1–M5.4 & Plan A 阶段 1–3 (`fa0bc97`..`4e98ef7`)**：`@earendil-works/pi-coding-agent@1.8.0` 底座、物理零执行秘书、双轨 Worker、`macos-seatbelt` 沙箱、7 层 Git 记忆、M0 事件脊、14 套内置 `deposits/`、在线 5 指标账本、RSI 1-hop 提案与结单前异上下文对抗 Diff 复核（[isolated-verifier.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/isolated-verifier.ts)）。
- **Calm Atelier v3.1 左右双车道汇报与空间解耦**：更新 [DESIGN.md](file:///Users/abab/Desktop/dsh-secretary/DESIGN.md)；低频治理面板（`工作流 / 记忆 / 设置`）升格为顶栏呼出的 920px 居中宽幅浮层（`Esc` 秒回）；右侧常驻栏纯化为响应式 `clamp(360px, 34vw, 460px)` 的「微缩像素沙盘 + 子进程与汇报台」（固定置顶「运行中子进程」→ 自动展开完整 Markdown / 表格 / Diff / 合并 / `在左栏接着聊` / `让秘书提炼` / `已阅` 的「最新汇报（待阅）」卡 → 事项看板与历史记录，顶栏同步显示 `新汇报 N` 徽章）；默认 `briefingMode: 'receipt'` 下左侧主对话 100% 保持纯净同步对话（零异步卡片/零自动刷屏挤走视口），后端 [workitem-wiring.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/workitem-wiring.ts) + [secretary-host.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/secretary-host.ts) 在老板下一轮发言边界静默同步已完成任务摘要进秘书上下文，并支持按需 `POST /api/tasks/:id/brief`。
- **阶段 4A（一等 `WorkItem` + 行级 Diff 批注返工 + 持久 `owedBriefing`）**：
  1. [work-items.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/work-items.ts) + [workitem-wiring.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/workitem-wiring.ts)：聚合多轨任务与拍板、自动推导 `working / needs_you / ready_to_merge / done / cancelled`、结单硬闸 `closeGuard`（未合并 worktree / 活跃任务 / 待裁决一律拒关返回 409 + `blockers`），全总线事件含 `ruling.cancelled` 实时同步。
  2. [task-briefing.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/task-briefing.ts)：持久化 `owedBriefing` 队列，重启后在记忆与 FTS 初始化就绪后经 `restoreOwed()` 自动补报，不漏交付。
  3. [workers.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/workers.ts) + [stage4-routes.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/stage4-routes.ts)：新增 `GET/POST /api/work-items`、`POST /api/work-items/:id/close`、`POST /api/tasks/:id/comment`（复用原 worktree 目录与原分支原地返工并续接会话，拒绝路径穿越与并发写）与 `GET /api/harnesses`。
- **阶段 4B（5 款异构 CLI Worker 适配器）**：
  1. [cli-adapters/](file:///Users/abab/Desktop/dsh-secretary/src/runtime/cli-adapters/registry.ts)：支持 `Claude Code`（`stream-json` + `--resume`）、`Codex CLI`（`exec --json` / `exec resume`）、`DSH`（`headless` / ACP，强制自动隔离 `DSH_HOME` 且拒收 `~/.dsh`）、`OpenCode` / `Antigravity agy` / `Gemini CLI`（JSON-RPC 2.0 ACP over stdio，带 RPC 退出防死锁守卫）。
  2. [sandbox-cli.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/cli-adapters/sandbox-cli.ts) + [external-worker-exec.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/external-worker-exec.ts)：macOS Seatbelt 始终在末尾硬禁 `.ssh`/`.aws`/`.dsh` 读写并在 `readonly` 模式下内核级禁写 `workDir`；无事前工具钩子时诚实标记 `preToolGuardStatus: 'unmeasured'`，统一走 `verifyCommands`（失败严禁洗白为 `completed`）与 `runDiffReview` 事后复核返工闭环，累计首轮与返工轮 Token/费用。
  3. **Orca 模式异构配置继承 + 进程级 Overlay（绝不改写本机全局配置）**：[local-config.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/cli-adapters/local-config.ts) 只读探测本机 `~/.claude/settings.json` / `~/.codex/config.toml` 非敏感摘要与候选模型列表（绝不碰 `~/.dsh` 与密钥）；[providers.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/providers.ts) + [claude-adapter.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/cli-adapters/claude-adapter.ts) 支持按客户端配置 `model` / `effort` / `providerId`（Claude 用完即焚的 `0600` `--settings` 临时覆写绕过宿主 `settings.json` 的 `env` 覆盖，Codex 用 `-m` + `-c model_reasoning_effort=...`）；前端 [drawer-settings.js](file:///Users/abab/Desktop/dsh-secretary/web/drawer-settings.js) 在每行展示只读本机默认配置并折叠收纳进程级覆写。

## 验证真值与未提交状态

- **全量类型、单测与构建**：`pnpm check` 退出码 `0` — **26/26 测试文件、246/246 用例全绿**，`tsdown` 构建 6 files (1.17 MB) 通过；本机常驻守护运行于 `http://127.0.0.1:4330`（`ego-browser` 实拍验证零内联 `style=`、零右栏杂 Tab、零消息流游走子进程、920px 宽幅设置浮层及 `Esc` 闭环）。
- **真实 `/opt/homebrew/bin/claude` (`2.1.333`) 二进制端到端与 Orca Overlay 实测**：在隔离 worktree + 真实 macOS Seatbelt 下验证 `Read/Edit` + `node --test` + WorkItem 409/200 + `POST /api/tasks/:id/comment` 真实 `--resume <uuid>` 原分支续聊返工（`resumeSawPriorContext: true`）+ `readonly` 禁写保护；并实测 `GET /api/harnesses` 本机配置探测（`40` 个候选模型、`dsh` 零触碰）以及绑定 `providerId` + `model: deepseek-v4.1-flash` 走临时 `0600` `--settings` 成功覆盖本机 `127.0.0.1:3425` 且 `~/.claude/settings.json` SHA-256 零字节变动。
- **硬红线核验**：`src/judgement|spine|memory|rsi|workspaces` 与 `src/server/http-server.ts` 零改动；全部 17 个新增/变更 `src/**/*.ts` ≤ 296 非空行、注释 ≤ 2.1%；`web/` 零内联 `style=`、零 `alert/confirm`、零 `transition: all`。
- **未提交状态**：提交后仅保留未追踪 `.DS_Store`（永不提交）。

## 已证伪 / 明确不做项

- **不做多 Session 左侧栏、不做重型 React+Vite+PixiJS 壳**：保持零构建 Vanilla ESM + 原生 Canvas2D 只读投影。
- **不做消费级订阅 OAuth 抽取/裸模型代理**：外部 CLI 严格以官方未改动二进制（无头流 / ACP）由用户本机登录态调用。
- **严禁 AI 自编题自扮演老板灌水 `bossRejectCount`**：机械真值由外部历史盲测与双向翻转裁判。

## 下一步（≤ 5 条）

1. **按需拉起本机模型网关后做真机模型实跑**：启动你本地 `claude` 所指上游网关（或配置官方/中转 Key），直接在前端派发一次真实 `claude` 任务走完整人工评审与合并。
2. **后端稳定性加固**：限流 `waiting_quota` 自动续跑、Dreamer 防僵尸记忆回写守卫。
3. **评估内置 `verify.command-contract / rerun / diff-review` 晋级 `active/enforce`**（依真实账本数据由老板拍板）。
4. **多端 IM 适配（微信 / QQ / 飞书，放最后）**。
