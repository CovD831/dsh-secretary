# STATUS — dsh-secretary v4 (`v3-pi-core` · Wave 4 收口版)

> 更新日期：2026-12-16 ｜ 当前分支：`v3-pi-core`（Wave 4 死代码清理与架构防漏收口；Direction A+B 基线 `3e4d7ba`；v2 回滚基线 `v2-superagent` @ `47d0a0b`）

## 当前基线

- **既有 v3/v4 护城河全量保留**：`@earendil-works/pi-coding-agent@1.8.0` 底座、物理零执行总秘、7 层 Git 记忆（M1–M6 + `git revert`）+ M0 事件脊、14 套 Deposit 与飞轮、唯一前端 `app/`（Vite 6 + React 19 + TS，严格 `style-src 'self'` CSP）、Direction A（Codex `app-server` 直连 + 持久验收）与 Direction B（多模型赛马 + 结构化 `/handoff`）全量保留。
- **Wave 4 Slice 1（`swarm/wave4-core-purge` @ `4afb929`）**：
  - 将在线使用的 [shard-cache.ts](file:///Users/abab/Desktop/dsh-secretary/src/spine/shard-cache.ts) 迁入 `src/spine/` 并删除死岛 `src/projection/`（4 删 + 1 迁）；清理死岛 `src/authoring/`（5 删）、`src/infra/{health,text}.ts`（2 删）与 13 个未实例化 `src/core/*` 文件；精简 [model.ts](file:///Users/abab/Desktop/dsh-secretary/src/core/model.ts)（94 非空行）与 [index.ts](file:///Users/abab/Desktop/dsh-secretary/src/core/index.ts)（1 非空行）保留在线原语，同步清理 `tests/{core-engine,authoring}.spec.ts` 及 3 份 RSI/Memory 测试的死依赖。
- **Wave 4 Slice 2（`swarm/wave4-routes-layer` @ `a2e4c25`）**：
  - 抽离 [notification-types.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/notification-types.ts) 切断 `src/ -> app/src/` 反向依赖；删除孤立向导路由 `/api/workspaces/{discover,init-git,detect-cow,inspect}` 及死辅助函数；统一复用 [watch-probes.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/watch-probes.ts) 的 `assertReadonlySafeCommand` 至 [patrol-scheduler.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/patrol-scheduler.ts)，移除 [api.ts](file:///Users/abab/Desktop/dsh-secretary/app/src/lib/api.ts) 未用的 `api.getPatrol`。

## 验证真值与未提交状态

- **Wave 4 净改动体量**：相对 `3e4d7ba` 共 **51 files changed, +176 / -5804 lines（净减少 5,628 行）**。
- **全仓 X-Ray 审计**：`src/**` + `app/src/**` 共 **277 个**产品 `.ts`/`.tsx` 文件，**100%（277/277）≤ 300 非空行**（最大 300 行：[online-collector.ts](file:///Users/abab/Desktop/dsh-secretary/src/rsi/online-collector.ts)）、**0 个** `src/** -> app/src/**` 反向导入、从 `{src/index.ts, src/cli.ts, app/src/main.tsx}` 出发 **277/277 可达（0 个孤立死文件）**。
- **构建与全仓单测**：`pnpm typecheck`（exit 0）、`pnpm build:app`（exit 0，864ms）、`pnpm build`（exit 0，2668ms）；`npx vitest run --maxWorkers=2` **73/73 测试文件、397/397 用例全绿**（68.05s）。
- **常驻服务烟测（`127.0.0.1:4330`）**：`node lib/cli.js stop && node lib/cli.js start` 重启成功（`pid=36992`），`GET /api/health` 返回 200（`ok: true`），`POST /api/browser-check`（`http://127.0.0.1:4330/`）返回 `status: 'pass'`（`httpStatus: 200`，0 `consoleErrors` / `pageErrors` / `failedRequests`，918ms）。
- **未提交状态**：已合入本地 `v3-pi-core` 并提交 `STATUS.md`（未推送远端；工作树仅保留未追踪 `.DS_Store`）。

## 已证伪 / 明确不做项

- **不放宽未知工具审批风险基线**（保留 `sandbox.ts` fail-safe 兜底与硬红线拦截）；**保留 Pi 直连工位加载项目 `AGENTS.md`**。
- **不做第 4 套平行返工轨道**：持久验收收敛与赛马自验复用 `DirectThread` 与冻结验收引擎，严禁在 Worker 沙箱暴露 `ego-browser`。
- **禁止休眠轮询耗 Token**：`resting` 状态仅依赖轻量 timer（`.unref()`）与 Seatbelt 只读预检唤醒，零 LLM 轮询。

## 下一步（≤ 5 条）

1. **Wave 3 进阶提速（按需）**：`AcpDirectDriver` 15 分钟热守护进程、`GET /api/v4/bootstrap` 合并首屏请求与基线分离树并行。
2. **远程同步与分支清理（待老板确认后）**：推送 `v3-pi-core` 至远端并清理已合入的 `swarm/wave4-*` 等本地临时分支。
