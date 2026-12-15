# STATUS — dsh-secretary v4 (`v3-pi-core` · Direction A 收口版)

> 更新日期：2026-12-16 ｜ 当前分支：`v3-pi-core`（Direction A 集成收口；此前 Wave 1–3 基线 `ccaa0fc`；v2 回滚基线 `v2-superagent` @ `47d0a0b`）

## 当前基线

- **既有 v3/v4 护城河全量保留**：`@earendil-works/pi-coding-agent@1.8.0` 底座、物理零执行总秘、7 层 Git 记忆（M1–M6 + `git revert`）+ M0 事件脊、14 套 Deposit 与飞轮、唯一前端 `app/`（Vite 6 + React 19 + TS，严格 `style-src 'self'` CSP）、Wave 1–3 安全封堵/KV-Cache 保活/流式去放大全量保留。
- **Direction A — Codex `app-server` 常驻直连驱动**：
  - [codex-driver.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/direct-threads/codex-driver.ts) 与 [codex-rpc.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/direct-threads/codex-rpc.ts) 实现双向 JSON-RPC 2.0 驱动：Seatbelt 隔离（`extraDenyReadDirs: [connectors, models]`）、暖进程复用、`thread/start` & `thread/resume`、回合中实时 `turn/steer`（`canSteer: true`）与 `turn/interrupt` 优雅终止、fail-closed 事前审批门禁（硬红线 + `PreToolGuardPolicy` + `RulingManager`）及进程崩溃自动 `thread/resume` 恢复。
  - [turn-executor.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/direct-threads/turn-executor.ts)、[manager.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/direct-threads/manager.ts) 与 [index.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/direct-threads/index.ts) 已将 `harness === 'codex'` 接入 `CodexAppServerDriver` 并同步 `canSteer`（创建、更新、历史接管、交接）。
- **Direction A — `DirectThread` 持久 / 休眠模式与冻结验收收敛**：
  - [persistent-controller.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/direct-threads/persistent-controller.ts) 与 [persistent-helpers.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/direct-threads/persistent-helpers.ts) 实现线程级持久运行与冻结验收闭环：自主多轮返工至全过、同指纹 2-strike 熔断 + `needsBoss`（`<dsh-needs-boss>`）、0-Token `resting` 休眠态（`thread_rest` 工具 / `<dsh-rest>` 延时与 Seatbelt 只读 `checkCommand` 唤醒、重启续接、Boss 消息/中止覆盖）、受保护路径篡改检测自动还原、`maxTokenBudget` / `deadline` 硬止损。
  - [v4-persistent-routes.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/v4-persistent-routes.ts)、[v4-routes.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/v4-routes.ts) 与 [app.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/app.ts) 暴露 `PUT /api/threads/:id/persistent`、`POST .../persistent/verify`、`POST .../persistent/wake`，并在 `POST /api/threads/:id/merge` 强制拦截未验收/篡改线程（HTTP 409）。
- **Direction A — 前端持久态面板与 Orca 视图联动**：
  - [ThreadPersistentBar.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/dock/ThreadPersistentBar.tsx)、[DiffDock.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/dock/DiffDock.tsx)、[DiffDockThreadPane.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/dock/DiffDockThreadPane.tsx)、[Topbar.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/Topbar.tsx)、[ThreadSidebar.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/sidebar/ThreadSidebar.tsx)、[TimelineList.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/timeline/TimelineList.tsx)、[App.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/App.tsx) 与 [orca-parity.css](file:///Users/abab/Desktop/dsh-secretary/app/src/styles/orca-parity.css) 接通持久配置、验收状态、休眠唤醒操作与时间线状态展示，零内联样式及越权硬编码色值。

## 验证真值与未提交状态

- **类型、构建与红线守卫**：`pnpm typecheck`（exit 0）、`pnpm build:app`（exit 0，845ms）、`pnpm build`（exit 0，2.72s）全绿；`ccaa0fc..HEAD` 全量 22 个改动产品文件（含 `app/src/styles/orca-parity.css`）**0 项违规**（全部 `≤ 294` 非空行、`≤ 5.3%` 注释、0 内联样式、0 硬编码十六进制色值、0 `transition: all`）。
- **自动化全仓单测**：**74/74 测试文件、510/510 用例全绿**（`npx vitest run --maxWorkers=2`，70.47s，含 `tests/codex-app-server-driver.spec.ts` 6/6 与 `tests/v4-persistent-threads.spec.ts`）。
- **未提交状态**：全部代码与 `STATUS.md` 已落盘本地 `v3-pi-core` 分支（未推送远端；本地常驻服务 `127.0.0.1:4330` 待按需重启加载新构建）。

## 已证伪 / 明确不做项

- **不放宽未知工具审批风险基线**（保留 `sandbox.ts` fail-safe 兜底与硬红线拦截）；**保留 Pi 直连工位加载项目 `AGENTS.md`**。
- **不做第 4 套平行返工轨道**：持久验收收敛直接复用现有 `DirectThread` 与冻结验收引擎，严禁在 Worker 沙箱暴露 `ego-browser`。
- **禁止休眠轮询耗 Token**：`resting` 状态仅依赖轻量 timer（`.unref()`）与 Seatbelt 只读预检唤醒，零 LLM 轮询。

## 下一步（≤ 5 条）

1. **重启本地常驻服务并实测真实 Codex/持久线程**：重启 `http://127.0.0.1:4330`，实测 `CodexAppServerDriver` 真实 `/opt/homebrew/bin/codex app-server` 暖会话与 `resting` 唤醒闭环。
2. **Wave 3 进阶提速（按需）**：`AcpDirectDriver` 15 分钟热守护进程、`GET /api/v4/bootstrap` 合并首屏请求与基线分离树并行。
3. **Wave 4 死代码清理（按需）**：清理生产零实例化的旧版 `src/core/*`、`src/authoring/*`、`src/projection/*` 死文件及孤立测试。
