# STATUS — dsh-secretary (`v3-pi-core` · v8.10 `[MECH-028]` + `[MECH-029]` + `[MECH-030]`)

> 更新日期：2026-12-26 ｜ 基线提交：`d388567`（`v3-pi-core`）｜ 产物：`app/dist/` 与 `lib/` 已最新构建

## 当前基线
- **v8.9 基线（`fa67c1d`）**：命名非 Git 事务空间 / `WorkItem(matter)` 与 `Watch` 收敛（`[MECH-026]`）+ Worktree 安全回收与存储瘦身（`[MECH-027]`）。
- **`[MECH-028]` 跨沙箱外部写门禁与工作流 `check` 门返工（`0c72823`）**：
  - `src/runtime/sandbox-risk.ts`, `src/runtime/sandbox.ts`, `src/runtime/capabilities.ts`：分段补齐 HTTP 写请求、`* publish`/`twine`/`gem`/`docker push`/`kubectl`/`helm`/`terraform` 外部写 `ask` 门，并修复串联命令 `readonly` 洗白 `spend` 绕过。
  - `src/runtime/workflows/{types,check-rework,runner,store,index}.ts` + 前端工作流 rail/编辑器：零 Token 沙箱脚本门 `check`（三态诚实 + 硬红线）与有界打回 `reworkToStep`（`maxReworks <= 2` 原地复用 `worktree`/`taskId`）。
- **`[MECH-029]` 租约级越组子进程与双 Fork 孤儿树收割（`cdde4af`）**：
  - `src/runtime/process-reaper.ts`, `src/runtime/process-control.ts`, `src/runtime/sandbox.ts`, `src/runtime/cli-adapters/sandbox-cli.ts`, `src/runtime/long-run-control.ts`：`buildSandboxChildEnv` 注入 `DSH_PROC_LEASE`；`killProcessGroup` -> `reapProcessTree` 于发 `SIGTERM` 前采样 `ps eww` 快照捕获 `setsid` / `ppid=1` 逃逸子树（严格保护 `0/1`、`selfPid` 与全量祖先 `protectedPids`/`protectedPgids`），宽限窗后再采快照补发 `SIGKILL`。
- **`[MECH-030]` 出站固定 DNS 与 Connected-Socket 远端 IP 防重绑定门禁（`d388567`）**：
  - `src/runtime/outbound-http.ts`, `src/runtime/web-ssrf.ts`, `src/runtime/connectors/{mtls-fetch,gateway}.ts`, `src/runtime/notifications.ts`, `src/runtime/interconnect/a2a-client.ts`：非复用独立 `Agent`（`keepAlive: false`）在 `connectValidatedTcp`（TLS 握手与 HTTP 首字节流出前）校验 `wrapLookup` + socket `'lookup'`/`'connectionAttempt'`/`'connect'`/`remoteAddress`；收口全量默认出站传输（含 `a2a-client` `allowPrivateHost + selfPort` 域名回环解析拦截）。

## 未提交状态与明确不做项
- **未提交状态**：无未提交业务改动（`docs/MECHANISM-LEDGER.md` 与 `STATUS.md` 随本基线同步提交，`app/dist/` 与 `lib/` 已按需重新构建）。
- **明确不做**：严禁引入重型 DAG 画布/MySQL 状态表/双 LLM 互审放行，严禁触碰 `~/.dsh` 或 `.env`。

## 实测验证真值（隔离 `DSH_HOME`，未触 `~/.dsh` / `.env`）
- **仓规与全构建**：`pnpm check:guards && pnpm typecheck && pnpm build:app && pnpm build` 退出码 `0`（`prodFiles=487 (81168 lines) | test+scripts=174 (47571 lines, 58.6%)`；`vite build` `1836 modules` `1.42s`；`tsdown` 双目标完成）。
- **核心与回归单测（13 套件）**：`DSH_HOME=$(mktemp -d) pnpm vitest run tests/v810-loopforge-guards-workflow-check.spec.ts tests/v810-process-tree-reaper.spec.ts tests/v810-socket-ssrf-rebinding.spec.ts tests/v4-workflows.spec.ts tests/v80-workflow-stage-rail.spec.ts tests/v4-phase3-connectors.spec.ts tests/v4-profiles-gateways.spec.ts tests/stage5a-sandbox-watchdog.spec.ts tests/w2-followup-backend.spec.ts tests/stage7-web-tools.spec.ts tests/v4-p1-notifications.spec.ts tests/v86-vault-mtls-mcp.spec.ts tests/v88-a2a-interconnect.spec.ts` → **13/13 文件、73/73 用例 PASS**（`7.15s`）。

## 下一步（≤ 2 条）
1. 按需执行全仓回归：`DSH_HOME=$(mktemp -d) pnpm test`，或直接开展下一轮隔离 Swarm 真机压测（`node scripts/swarm-dogfood-harness.ts provision ...`）。
2. 收尾清理并归档本轮临时 worktree / 分支引用（确认无需回溯对比后执行）。
