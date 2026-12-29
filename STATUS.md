# STATUS — dsh-secretary (`feat/command-desk` · v2.1 Phase 1–5A 收口)

> 更新日期：2026-12-30 ｜ 分支：`feat/command-desk`（基于 `ed8f9c3`，含 Phase 1–5A；未 `git push`）

## 当前基线（Phase 1–5A 已实现并实证）
- **Phase 1（`36057f6` `[MECH-052]`）**：搜索密钥入 Vault、单端口 `LoopbackGatewayServer`、`VaultKeyProvider` 2s 非交互锁、`GET /api/assets/summary` 及 M0 审计补齐。
- **Phase 2（`75a85b0` `[MECH-053]`）**：未知工具 Fail-Closed、POSIX 分词回环豁免、`AssetPolicyStore`、请求前 `BudgetGate`、四类 `RulingManager` 与跨重启 `blocked_prereq` 续跑。
- **Phase 3（`c589a11` `[MECH-054]`）**：大脑快答/深谋双会话隔离与 `<=800` 字交付、`agy`/`codex app-server --stdio` + `compact`、按密级隔离 `/mcp`、`parity` 矩阵与 `asset:<id>` 闭环。
- **Phase 4（`ed8f9c3` `[MECH-055]`）**：`MediaBlobStore`（独立 `<stateDir>/media-blobs`）+ 5 协议 `AsyncJobRunner` + `@media:<id>` 血缘引用；Muse 持久化 `RelayEdgeMailbox`（`lib/relay.js`）；v10.2 实时控制台面板上线。
- **Phase 5A（`[MECH-056]` · 本次提交）**：
  - **DirectThread 交付闭环**：持久化 `comments` / `checkpoints` / `reworkCount` / `activeRebase`；新增 `delivery-ops.ts` 与 `/api/threads/:id/{comments,comments/:commentId,rollback,rebase-resolve}`，`onTurnEnded` 自动收尾 `finalizeThreadRebaseAfterTurn`（完成续跑或安全 `--abort`），完整保留 43 组 `TaskRunner` 既有测试兼容。
  - **跨栈统一工作区并发信号量**：`SecretaryHost.slots` 共用于 `TaskRunner`（加 `ownsSlots` 守卫）与 `DirectThreadManager`（同步无阻塞快路径 + `runPromise` 排队等待、`general` 空间豁免、`.finally()` 先释槽再 `drainNextQueued`、`abort`/`interrupt`/`delete` 立即撤槽）。
  - **Claude Code P1 零阉割**：`claude-adapter.ts` 移除 BYOK 自动 `--bare`（仅 `strictIsolation`/`useBare` 开启）并尊重显式 `--permission-mode`；新增 `claude-control.ts` 与双向 `ClaudeDirectDriver`（编码 `--permission-mode default --permission-prompt-tool stdio`，事前红线/`readOnly`/资产策略/风险评估/`RulingManager` 审批，`control_request(interrupt)` 宽限保活常驻进程，超时降级 `terminate`）；同步升级 `DiffDockThreadPane.tsx`。
- **最新实证数字**：`pnpm check:guards`（`OK | prodFiles=600 (99366 lines) | test+scripts=209 (57623 lines, 58.0%)`）、前后端 `tsc --noEmit` 0 错、`pnpm build`、`pnpm build:app`、`DSH_HOME="$(mktemp -d)" npx vitest run --maxWorkers=4` **197/197 文件、975/975 用例全通过**；`ego-browser` 在 `1440×900` 与 `390×844` 视口实测 `DiffDockThreadPane` 与移动端 Diff 零报错零横向溢出（`1440===1440`, `390===390`）。

## 已证伪 / 明确不做项与诚实边界
- **Phase 5A 渐进策略**：为保障零破坏，暂保留 `TaskRunner`、`worker-pi-exec.ts` 及 `/api/tasks/*` 与 DirectThread 共存（旧栈移除延后至 Phase 5B 专项清理）。
- 本机暂缺原生 `agy` / `gemini` / `opencode` / `muse` 与实时外部 `claude` CLI 账单回传，保持 `fixture_verified` 或诚实标 `unmeasured`；`gflow-cli` 与已停服 Sora 显式排除。

## 下一步（≤ 5 条）
1. 推进 **Phase 5B（择机）**：将残留调用 `/api/tasks/*` 与 `TaskRunner` 的工作流与 43 组测试渐进迁至 DirectThread 后清理旧执行器。
2. 如需远端同步分支或上线：由老板显式确认后再 `git push feat/command-desk` 及部署 `lib/relay.js`。
