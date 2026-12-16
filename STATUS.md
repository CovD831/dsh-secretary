# STATUS — dsh-secretary v4 (`v3-pi-core` · Step 2 原生内置蜂群收口版)

> 更新日期：2026-12-16 ｜ 当前分支：`v3-pi-core`（@ `8f473bd`；Wave 4 收口基线 `4a1f007`；v2 回滚基线 `v2-superagent` @ `47d0a0b`）

## 当前基线

- **既有 v3/v4 护城河全量保留**：`@earendil-works/pi-coding-agent@1.8.0` 底座、物理零执行总秘、7 层 Git 记忆（M1–M6 + `git revert`）+ M0 事件脊、14 套 Deposit 与飞轮、唯一前端 `app/`（Vite 6 + React 19 + TS，严格 `style-src 'self'` CSP）、Direction A（Codex `app-server` 直连 + 持久验收）与 Direction B（多模型赛马 + 结构化 `/handoff`）全量保留。
- **Step 2 原生内置多 Agent 蜂群引擎（`swarm/native-swarm-backend` @ `a7ea763`）**：
  - 新增 `src/runtime/swarms/`（`types.ts` / `store.ts` / `helpers.ts` / `orchestrator.ts` / `tools.ts` / `index.ts`）与 [v4-swarm-routes.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/v4-swarm-routes.ts)（`/api/swarms`、`POST /api/swarms/:id/{members,posts,status}`、`DELETE /api/swarms/:id/members/:name`）。
  - 复用 `DirectThreadManager` 异构长会话，提供 `#seq` SQLite 共享看板、`@mention` 门铃自动唤醒（`reviewer`/`integrator` 0 启动 Token）、`<dsh-board>` 通用协议提取 + Pi 原生 `post_message`/`read_board` 工具、总秘 `swarm_{manage,post,read}`、防循环熔断（`maxAutoTurns`）与 0-Token 停滞巡检（`tickStallMonitor`）。
- **Step 2 原生蜂群工作台 UI（`swarm/native-swarm-ui` @ `3b158dc`）**：
  - 新增 [SwarmModal.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/sidebar/SwarmModal.tsx)（预设 1/2 快速编队、成员花名册、worktree/in-place 编辑模式）与 [SwarmBoardPanel.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/dock/SwarmBoardPanel.tsx)（花名册实时状态、进工位/撤除/增派、`#seq` 看板流与老板直发指挥台），接入侧栏「蜂群」入口、Topbar、`/swarm` 命令与 `DiffDock` 页签。
- **实测摩擦修复（`8f473bd`）**：
  - 在 [process-control.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/process-control.ts) 与 [sandbox-cli.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/cli-adapters/sandbox-cli.ts) 放行 worktree `.git`（`gitdir`、`objects`、受限分支 `refs`/`logs` 与 `packed-refs`），使 Seatbelt 隔离下 `git add`/`git commit` 正常执行且仍阻断写入主仓工作树。
  - 在 [worker-guard.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/worker-guard.ts) 与 [sandbox.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/sandbox.ts) 为内置蜂群工具 `post_message`/`read_board` 放行灰区审批，同时保持未知工具 `rawScore: 0.2` 基线不变。

## 验证真值与未提交状态

- **全仓 X-Ray 审计**：`src/**` + `app/src/**` 共 **287 个**产品 `.ts`/`.tsx` 文件，**100%（287/287）≤ 300 非空行**（最大 300 行：[online-collector.ts](file:///Users/abab/Desktop/dsh-secretary/src/rsi/online-collector.ts)）、**0 个** `src/** -> app/src/**` 反向导入、**0 个** >15% 注释文件、从 `{src/index.ts, src/cli.ts, app/src/main.tsx}` 出发 **287/287 可达（0 孤立文件）**、`app/src/**` **0 内联 `style=` / 0 散落 raw hex**。
- **构建与全仓单测**：`pnpm typecheck`（exit 0）、`pnpm build:app`（exit 0，1705 modules，801ms）、`pnpm build`（exit 0，6 files / 1.82 MB，2686ms）；`npx vitest run --maxWorkers=2` **74/74 测试文件、403/403 用例全绿**（85.70s）。
- **Live 异构蜂群 E2E（`127.0.0.1:4330` · `pinhaozhan`）**：`Pi`（`deepseek-v4.1-flash`，worktree）编码 + `node --test`（6 pass）+ `git commit`（`d451e2c`）→ 发 `#3 @reviewer [ready]` 自动唤醒初始 `waiting`（0 启动 Token）的 `Codex`（`glm-5.4`，`in-place`）→ 核验 `git show` 后发 `#4 @coordinator [done] 审查通过`（总耗时 59s）；验证 Boss `#5` 发帖、`complete` + `cleanupWorktrees: true` 清理 worktree 目录，并已清理临时线程/仓库与还原工作区。
- **无头 Chrome CDP UI 检查（`http://127.0.0.1:4330/`）**：打开左栏 `SwarmModal`（预设 1/2 与 4/8 集成官渲染正常）与右栏 `DiffDock -> SwarmBoardPanel`（花名册与 `#1/#3/#4` 看板帖子渲染正常），**0 `consoleErrors` / CSP 错误、0 `pageErrors`、0 `failedRequests`、无横向溢出（`1440/1440`）**。
- **未提交状态**：已合入并提交至本地 `v3-pi-core`（未推送远端；工作树仅保留未追踪 `.DS_Store`）。

## 已证伪 / 明确不做项

- **不放宽未知工具审批风险基线**（保留 `sandbox.ts` `0.2` 基线与硬红线拦截）；**保留 Pi 直连工位加载项目 `AGENTS.md`**。
- **不做第 4 套平行返工轨道**：复用 `DirectThreadManager` 与冻结验收引擎，严禁在 Worker 沙箱暴露 `ego-browser`。
- **禁止休眠轮询耗 Token**：`waiting` 成员与 `resting` 状态仅依赖事件门铃与轻量 timer（`.unref()`），零 LLM 轮询。

## 下一步（≤ 5 条）

1. **Wave 3 进阶提速（按需）**：`AcpDirectDriver` 15 分钟热守护进程、`GET /api/v4/bootstrap` 合并首屏请求与基线分离树并行。
2. **远程同步与分支清理（待老板确认后）**：推送 `v3-pi-core` 至远端并清理已合入的 `swarm/native-swarm-*` 等本地临时分支。
