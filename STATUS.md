# STATUS — dsh-secretary (`feat/command-desk` · v2.1 Phase 1–5B 收口)

> 更新日期：2026-12-30 ｜ 分支：`feat/command-desk`（基于 `a53b7e5`，含 Phase 1–5B；待显式确认是否 `git push`）

## 当前基线（Phase 1–5B 已实现并实证）
- **Phase 1（`36057f6` `[MECH-052]`）**：搜索密钥入 Vault、单端口 `LoopbackGatewayServer`、`VaultKeyProvider` 2s 非交互锁、`GET /api/assets/summary` 与 M0 审计补齐。
- **Phase 2（`75a85b0` `[MECH-053]`）**：未知工具 Fail-Closed、POSIX 分词回环豁免、`AssetPolicyStore`、请求前 `BudgetGate`、四类 `RulingManager` 与跨重启 `blocked_prereq` 续跑。
- **Phase 3（`c589a11` `[MECH-054]`）**：大脑快答/深谋双会话隔离与 `<=800` 字交付、`agy`/`codex app-server --stdio` + `compact`、按密级隔离 `/mcp`、`parity` 矩阵与 `asset:<id>` 闭环。
- **Phase 4（`ed8f9c3` `[MECH-055]`）**：`MediaBlobStore`（独立 `<stateDir>/media-blobs`）+ 5 协议 `AsyncJobRunner` + `@media:<id>` 血缘引用；Muse 持久化 `RelayEdgeMailbox`（`lib/relay.js`）；v10.2 实时控制台上线。
- **Phase 5A（`a53b7e5` `[MECH-056]`）**：DirectThread 交付闭环（批注/解决/检查点回滚/变基解冲突与自动收尾）；`SecretaryHost.slots` 跨栈统一工作区并发信号量；Claude Code 取消 BYOK 自动 `--bare` 误杀，升级双向 `stream-json` `can_use_tool` 事前审批与协议 `interrupt` 保活；`DiffDockThreadPane.tsx` 交付控件上线。
- **Phase 5B（`[MECH-057]` · 路线 B1 务实收口 · 本次提交）**：
  - **清晰双引擎架构定型**：`DirectThreadManager` 专管交互式长会话工位，`TaskRunner`（4,971 行、43 组单测）专管无头后台任务/S1 验收/工作流/定时巡检，共用 `SecretaryHost.slots` 与 `git-delivery-ops.ts`。
  - **TaskRunner Claude `/mcp` 桥接与只读收敛**：`external-worker-exec.ts` + `claude-adapter.ts` 为非严格 `claude` 后台任务注入 `--mcp-config <taskTempDir>/mcp-host.json`；`local-mcp-bridge.ts` 对 `readOnlyOnly` 租约收窄工具列表为 `ask_boss`/`asset_list`/`memory_recall`/`skill_read`。
  - **移动端 Diff 交付齐平**：`MobileSourceSheet.tsx` 新增 `mobile-thread-delivery-pills`、持久化行级批注返工、行内 `ExistingComments` 解决切换、`变基并解冲突` 与两步 `回滚检查点`。
- **最新实证数字**：`pnpm check:guards`（`OK | prodFiles=600 (99446 lines) | test+scripts=209 (57757 lines, 58.1%)`）、前后端 `tsc --noEmit` 0 错、`pnpm build`、`pnpm build:app`、`DSH_HOME="$(mktemp -d)" npx vitest run --maxWorkers=4` **197/197 文件、977/977 用例全通过**；`ego-browser` `390×844` 移动端实测胶囊、内联批注、`变基并解冲突` 与两步 `确认回滚 (r1)?` 全就绪，0 报错无横向溢出（`390===390`）。

## 已证伪 / 明确不做项与诚实边界
- **不强合双引擎（路线 B1）**：保留 `TaskRunner` 与 `/api/tasks/*` 专职无头/验收/工作流池，避免与长会话状态机耦合。
- **诚实边界**：`external-worker-exec` 单次 `-p` Claude 沿用 `PreToolUse` hook 而非双向 `stdio` 控制面；缺原生 `agy`/`gemini`/`opencode`/`muse` 及实时外部账单回传时保持 `fixture_verified` 或 `unmeasured`。

## 下一步（≤ 5 条）
1. 审阅或推送 `feat/command-desk` 至远端（`git push`）并合入主干。
2. 如需部署多设备中继与 Muse：发布打包后的 `lib/relay.js` 并持久化 `--data-dir`。
