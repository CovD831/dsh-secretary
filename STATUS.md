# STATUS — dsh-secretary v4 (`v3-pi-core` · Muse 双向协同 + 零明文连接器版)

> 更新日期：2026-12-12 ｜ 当前分支：`v3-pi-core`（v4/v4.1 基线 `f22cd36`；Phase 1–3 `011a9f6`；S0 止血拆壳已收口；v2 回滚基线 `v2-superagent` @ `47d0a0b`）

## 当前基线

- **既有 v3 护城河全量保留**：`@earendil-works/pi-coding-agent@1.8.0` 底座、物理零执行总秘、macOS Seatbelt `.env*` & 连接器加密库内核禁读写 + Claude `0500` `PreToolUse` 钩子、7 层 Git 记忆（M1–M6 + `git revert`）+ M0 事件脊、14 套 Deposit 与飞轮、4 段 Diff 复核、温度缩放校准与零 Token `--precheck` 巡检。
- **v4 + v4.1（Direct Thread + Magpie 正交解耦 + Profile + 声明式工作流）**：
  - 独立极薄 `app/`（Vite 6 + React 19 + TS，产物 gzip `127.99 kB` JS + `5.43 kB` CSS），默认托管 `app/dist/` 并支持 `?legacy=1` 回退。
  - 直连工位长会话（Pi / Claude 双向 `stream-json` / Codex / ACP）、本机历史接管、Magpie/中转站探测同步、`AgentProfile` 正交配置、能力包门禁与 `/ideate-ship` / `/council` / `/google-ops` 工作流配方。
- **v4.2 Phase 1（主会话 ↔ 子会话双向汇报 + 总秘直派子会话，`d47b72b`）**：
  - [thread-briefing.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/direct-threads/thread-briefing.ts) + [secretary-tools.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/direct-threads/secretary-tools.ts)（`thread_list` / `thread_inspect` / `thread_dispatch`）+ 主频道一键「进入子会话 →」回执卡。
- **v4.2 Phase 2（三档审批记忆 + 追踪事项 Watches + 「需我关注」焦点收件箱，`44ef8c2`）**：
  - [approval-grants.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/approval-grants.ts)（`once / thread / persistent` 三档授权与一键撤销，实时推送 `grants.updated` 命中次数）+ [watches.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/watches.ts)（`reminder / thread / url / command` + `onlyWhen` 过滤）+ [FocusInboxPanel.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/dock/FocusInboxPanel.tsx)。
- **v4.2 Phase 3（L1 零明文连接器网关 + L2 `gh`/`wrangler` CLI 能力包 + 连接器配置 UI，已验收）**：
  - 新增 [src/runtime/connectors/](file:///Users/abab/Desktop/dsh-secretary/src/runtime/connectors/index.ts)（`vault.ts` AES-256-GCM `0600` 加密凭据库与明文/URL/Base64 三重擦除、`presets.ts` GitHub/Cloudflare/Vercel/自定义预设、`gateway.ts` 域名锁/禁 3xx 重定向/SSRF 防护/三档授权接轨/`DELETE` 与敏感路径强制 `once`/M0 审计、`tools.ts` 总秘只读 `connector_read` 与 Worker `connector_call`）及 [connector-routes.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/connector-routes.ts)。
  - 扩展 [capabilities.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/capabilities.ts) 纳入 `github`（`gh`）与 `cloudflare`（`wrangler`）读写分级审批与最小化 Seatbelt 放行；[sandbox.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/sandbox.ts) 与 [patrol-scheduler.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/patrol-scheduler.ts) 内核禁读 `connectors/vault.(key|enc)` 并剥离 `SECRETARY_VAULT_KEY`。
  - 新增 [ConnectorsTab.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/governance/ConnectorsTab.tsx) 接入治理弹窗「连接器」页签与 `⌘K` 快捷入口，支持预设速填、脱敏展示、一键测连通、全局只读锁与启停。
- **v4.3 S0（止血修 Bug + 超行核心文件纯拆壳，已验收）**：
  - 修复 `/ideate-ship` 盲审 Bug：[types.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/workflows/types.ts) / [runner.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/workflows/runner.ts) / [store.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/workflows/store.ts) 支持 `cwdFromStep` 与 `{{steps.<id>.files}}` / `{{steps.<id>.diff}}`，复核步骤落在实现 Worktree 并直接接收宿主采集的真实 `git diff`。
  - 修复 `spendGateApproved` 语义耦合 Bug：`gate` 新增显式 `authorizesSpend?: boolean`（默认 `false`，仅 `/google-ops` 扣费门置 `true`），批准 Spec 不再顺带撤掉下游扣费拦截。
  - 4 个超行核心文件按职责纯拆分（零行为变更、全量兼容重导出）：`worker-guard.ts`（219）+ `worker-types.ts`（144）、`worker-pi-exec.ts`（250）+ `worker-exec-shared.ts`（101）、`external-worker-exec.ts`（267）+ `external-worker-helpers.ts`（82）、`workers.ts`（254）+ `worker-runner-helpers.ts`（88）。

## 验证真值与未提交状态

- **构建、类型与体量守卫**：`pnpm typecheck`、`pnpm build:app`（gzip `127.99 kB` JS + `5.43 kB` CSS）、`pnpm build` 全部 exit `0`；S0 涉及的 11 个前后端核心文件全部 ≤ 298 非空行、注释率 ≤ 2.0%。
- **自动化单测**：全仓 60 套单测 **464/464 PASS**（含新增 S0 先红后绿工作流回归测试 `tests/v4-workflows.spec.ts` 3/3；需原生 `/opt/homebrew/bin` 在 PATH 前）。
- **常驻服务实机冒烟**：本地常驻 `127.0.0.1:4330` 已加载最新构建并验证健康检查与 Phase 1–3 / S0 核心接口。
- **未提交状态**：S0 已锁定提交，工作树干净。

## 已证伪 / 明确不做项

- **不在 `dsh-secretary` 内重复造 Magpie**；**不迁基座至 `nanoMuse` / `OpenBot` / `diggerhq/openmuse`**；**不做重型 IDE 壳与明文凭据注入**。
- **不做第 4 套平行返工轨道（`verify_loop` / 独立 `acceptance/` / `demand-queue.ts`）**：Opus 5.5 终审确认统一收敛至 `WorkItem.doneMeans` + 现有结单管线 + `launchWorktreeRework` 单一主干。
- **暂缓外部站点写操作（`ego-browser web_ops`）、跨 CLI 本地连接器代理与 Codex `app-server` 长连接**；`ego-browser` 在工位内禁直接暴露，待 Seatbelt 红测后再按需提供宿主侧 `localhost` 空白 Profile `browser_check`。

## 下一步（≤ 5 条）

1. **S1（下一个 Sprint 最紧实切口）**：复活 `WorkItem.doneMeans` 为结构化冻结验收单（基线红测 + 受保护路径快照防作弊），接通现有结单管线与 `launchWorktreeRework`（Pi + 外部 CLI 统一、2-strike 熔断）；前端交付卡分开计数确定性/模型判定、`FocusInbox` 补 `workflowRuns`、移植 Diff 批注返工。
2. **S2**：`TaskRunner` 引入按工作区编码并发信号量（激活 `queued`）+ 全局串行合并锁（合并前变基最新主干并重跑验收单）+ `ThreadSidebar` 展示 `lastReport.brief`、`origin` 与排队数。
3. **S3**：治理页对齐旧 `web/`（按开放 `hooks` 动态分组展示可插拔模块 + 账本/回放/RSI 提案 + 记忆 history/revert + 配方 Zod 报错与只读步骤预览），随后退役 65 个旧 `web/` 文件。
4. **S4（按需）**：先跑 `ego-browser` Seatbelt 逃逸红测，再按需上线宿主侧 `localhost` 只读 `browser_check` 前端验收 Oracle。
