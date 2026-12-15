# STATUS — dsh-secretary v4 (`v3-pi-core` · Direction A + B 收口版)

> 更新日期：2026-12-16 ｜ 当前分支：`v3-pi-core`（Direction A + B 集成收口；此前 Wave 1–3 基线 `ccaa0fc`；v2 回滚基线 `v2-superagent` @ `47d0a0b`）

## 当前基线

- **既有 v3/v4 护城河全量保留**：`@earendil-works/pi-coding-agent@1.8.0` 底座、物理零执行总秘、7 层 Git 记忆（M1–M6 + `git revert`）+ M0 事件脊、14 套 Deposit 与飞轮、唯一前端 `app/`（Vite 6 + React 19 + TS，严格 `style-src 'self'` CSP）、Wave 1–3 安全封堵/KV-Cache 保活/流式去放大全量保留。
- **Direction A — Codex `app-server` 常驻直连驱动 + `DirectThread` 持久验收**：
  - [codex-driver.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/direct-threads/codex-driver.ts) 与 [codex-rpc.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/direct-threads/codex-rpc.ts) 实现双向 JSON-RPC 2.0 驱动：Seatbelt 隔离、暖进程复用、`turn/steer` & `turn/interrupt`、fail-closed 事前审批与崩溃恢复；[persistent-controller.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/direct-threads/persistent-controller.ts)、[v4-persistent-routes.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/v4-persistent-routes.ts) 与 [ThreadPersistentBar.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/dock/ThreadPersistentBar.tsx) 接通持久返工、2-strike 熔断、`resting` 休眠唤醒与合并 409 门禁。
- **Direction B — 多模型并行赛马（`ThreadRaceManager` + `RaceCompareBar`）**：
  - [race-manager.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/direct-threads/race-manager.ts) 与 [v4-race-routes.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/v4-race-routes.ts) 实现 `POST /api/races`、`GET /api/races/:raceId/compare`、`POST /api/races/:raceId/pick`：2–4 路独立 Worktree 并行编码与可选持续自验、M0 Spine `race.started` / `race.picked`、409 运行态/验收门禁与淘汰 Worktree 自动清理归档。
  - [RaceModal.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/sidebar/RaceModal.tsx)、[RaceCompareBar.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/dock/RaceCompareBar.tsx)、[ThreadSidebar.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/sidebar/ThreadSidebar.tsx)、[DiffDock.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/dock/DiffDock.tsx) 与 [slash-actions.ts](file:///Users/abab/Desktop/dsh-secretary/app/src/lib/slash-actions.ts) 接通 `⚡ 赛马` / `/race` 发起、Diff/Token/费用/验收态横向对比与胜出合入。
- **Direction B — 结构化 `/handoff` 上下文包 + 实测跨驱模型前缀修复**：
  - [handoff-pack.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/direct-threads/handoff-pack.ts) 与 [TimelineList.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/timeline/TimelineList.tsx) 注入改动文件/Diff 摘要/失败工具与验收项，`handoff-divider` 展示交接产物统计。
  - 修复真实 `pinhaozhan` `Pi -> Codex` 交接暴露的跨驱模型前缀污染：[pi-driver.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/direct-threads/pi-driver.ts) 与 [turn-executor.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/direct-threads/turn-executor.ts) 分离上报 `provider`/`model`，[types.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/direct-threads/types.ts) 提供 `stripProviderModelPrefix` 统一规范化 [codex-driver.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/direct-threads/codex-driver.ts) / [claude-driver.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/direct-threads/claude-driver.ts) / [external-driver.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/direct-threads/external-driver.ts) 与 [providers.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/providers.ts)。

## 验证真值与未提交状态

- **类型、构建与红线守卫**：`pnpm typecheck`（exit 0）、`pnpm build:app`（exit 0，813ms）、`pnpm build`（exit 0，2.70s）全绿；Direction B + E2E 修复共 26 个产品文件 **0 项违规**（全部 `≤ 296` 非空行、`≤ 5.7%` 注释、0 内联样式、0 硬编码十六进制色值、0 `transition: all`）。
- **自动化全仓单测**：**75/75 测试文件、517/517 用例全绿**（`npx vitest run --maxWorkers=2`，70.67s，含 `tests/v4-race-handoff.spec.ts` 5/5 与 `tests/codex-app-server-driver.spec.ts` 7/7）。
- **国产模型 `pinhaozhan` 实机全链路 E2E（`127.0.0.1:4330`）**：
  - **B1 双路赛马**：`Pi-DeepSeek`（`deepseek-v4.1-flash`）vs `Codex-GLM5.4`（`glm-5.4`）13s 均通过 `node --test` 持续验收；择优合入 `Codex-GLM5.4` 至 `main`，`node --test` 全绿，淘汰工作树自动删除归档。
  - **B2 结构化 `/handoff`**：`Pi`（`deepseek-v4.1-flash`）改码后 `/handoff` 至 `Codex`（`pinhaozhan`），时间线生成 `handoffPack`（`改动 1 文件 · +7/-0`），`CodexAppServerDriver` 22s 跑通边界检查与 `node --test`（4/4）。
  - **B3 无头 Chrome CDP**：验证 `RaceModal`、`RaceCompareBar` 与 `.handoff-divider` 正常渲染，0 `consoleErrors` / CSP 错误、0 `pageErrors`、0 `failedRequests`、无横向溢出；临时状态与工作区已完整复原。
- **未提交状态**：全部代码与 `STATUS.md` 已落盘本地 `v3-pi-core` 分支（未推送远端；本地常驻服务 `127.0.0.1:4330` 已加载最新构建并健康运行）。

## 已证伪 / 明确不做项

- **不放宽未知工具审批风险基线**（保留 `sandbox.ts` fail-safe 兜底与硬红线拦截）；**保留 Pi 直连工位加载项目 `AGENTS.md`**。
- **不做第 4 套平行返工轨道**：持久验收收敛与赛马自验复用 `DirectThread` 与冻结验收引擎，严禁在 Worker 沙箱暴露 `ego-browser`。
- **禁止休眠轮询耗 Token**：`resting` 状态仅依赖轻量 timer（`.unref()`）与 Seatbelt 只读预检唤醒，零 LLM 轮询。

## 下一步（≤ 5 条）

1. **Wave 3 进阶提速（按需）**：`AcpDirectDriver` 15 分钟热守护进程、`GET /api/v4/bootstrap` 合并首屏请求与基线分离树并行。
2. **Wave 4 死代码清理（按需）**：清理生产零实例化的旧版 `src/core/*`、`src/authoring/*`、`src/projection/*` 死文件及孤立测试。
