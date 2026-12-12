# STATUS — dsh-secretary v4 (`v3-pi-core` · Muse 双向协同 + 零明文连接器版)

> 更新日期：2026-12-12 ｜ 当前分支：`v3-pi-core`（v4/v4.1 `f22cd36`；Phase 1–3 `011a9f6`；S0 `a093264`；S1 `df39ef7`；S2 信号量+串行变基重验已收口；v2 回滚基线 `v2-superagent` @ `47d0a0b`）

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
  - 4 个超行核心文件按职责纯拆分（零行为变更、全量兼容重导出）：`worker-guard.ts` + `worker-types.ts`、`worker-pi-exec.ts` + `worker-exec-shared.ts`、`external-worker-exec.ts` + `external-worker-helpers.ts`、`workers.ts` + `worker-runner-helpers.ts`。
- **v4.3 S1（单一主干自我迭代验收闭环 + FocusInbox 补齐 + Diff 行内批量批注返工，已验收）**：
  - **冻结验收单与防作弊快照**：新增 [work-item-acceptance.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/work-item-acceptance.ts)、[acceptance-freeze.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/acceptance-freeze.ts) 与 [acceptance-settle.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/acceptance-settle.ts)，复活 [work-items.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/work-items.ts) `doneMeans` 为结构化 `AcceptanceContract`（基线红测防空洞绿灯、受保护路径 SHA-256 快照防作弊、Pi 写前拦截 + Claude `PreToolUse` 双重防线、确定性命令与独立模型逐条判定分立计数、三态诚实 `UNMEASURED` 不洗白）。
  - **单一外层返工与 2-strike 熔断**：接通 `workers.ts` / `worker-pi-exec.ts` / `external-worker-exec.ts` 唯一结单闸门（启用验收闭环时压平内层嵌套重试，Pi 与外部 CLI 统一走泛化 `launchWorktreeRework`、同指纹 2-strike 熔断与预算上限）；[stage4-routes.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/stage4-routes.ts) 新增 `PATCH /api/work-items/:id/acceptance` 与 `POST /api/work-items/:id/reverify`。
  - **前端验收卡、焦点收件箱与批注返工**：新增 [AcceptanceReportCard.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/dock/AcceptanceReportCard.tsx)（确定性/独立核验分开计数 + 就地改验收单重跑）、[DiffCommentDrawer.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/dock/DiffCommentDrawer.tsx) 与 [TaskDiffTab.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/dock/TaskDiffTab.tsx)（移植行内批量批注返工 + 已解决切换 + 单文件回滚）、[FocusWorkflowCards.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/dock/FocusWorkflowCards.tsx)（`FocusInbox` 补齐 `workflowRuns` 行内 Gate 拍板），并升级 [WorkflowRunPanel.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/dock/WorkflowRunPanel.tsx) 为 `StreamingMarkdown` 渲染。
- **v4.3 S2（按工作区编码并发信号量 + 全局串行合并锁与变基重验 + 左栏/顶栏队列态势，已验收）**：
  - **编码并发信号量（激活 `queued`）**：新增 [workspace-semaphore.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/workspace-semaphore.ts) 接入 [workers.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/workers.ts)（支持 `WorkspaceDef.maxConcurrentCoding` 默认 `1`、同 taskId 返工重入防死锁、只读与异仓不阻塞、排队期直接 `cancel` 与停机全量排空）。
  - **全局串行合并锁 + 防过期绿灯**：升级 [worktree-delivery.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/worktree-delivery.ts) 与 [http-server.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/http-server.ts) 引入按仓库 `withRepoMergeLock`；合并前若主干已前进（`behind > 0`），自动 `git rebase` 并重跑冻结验收单（或工作区 `verifyCommands`）与受保护路径防篡改校验，冲突或重验失败 `409` 拦截并保留 Worktree 现场。
  - **左栏与顶栏队列呈现**：升级 [ThreadSidebar.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/sidebar/ThreadSidebar.tsx)（展示 `总秘` 来源标、`待拍板`、`排队 N` 与单行 `lastReport.brief` 精炼进展）及 [Topbar.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/Topbar.tsx)（区分运行与排队计数）。

## 验证真值与未提交状态

- **构建、类型与体量守卫**：`pnpm typecheck`、`pnpm build:app`（gzip `134.69 kB` JS + `6.20 kB` CSS）、`pnpm build` 全部 exit `0`；`app/src/` 0 内联样式、0 `alert/confirm`、0 `transition: all`；S2 全部触及产品文件 ≤ 294 非空行、注释率 ≤ 5.5%。
- **自动化单测**：全仓 62 套单测 **474/474 PASS**（含新增 `tests/v4-s2-queue-merge.spec.ts` 3/3，覆盖同仓编码 FIFO 排队/只读不阻塞/异仓并发/排队取消、主干前进自动变基重验防语义冲突 409 拦截与 `rebased+reverified`、以及 `withRepoMergeLock` 并发串行化；需原生 `/opt/homebrew/bin` 在 PATH 前）。
- **常驻服务与未提交状态**：S2 已锁定提交，本地 `127.0.0.1:4330` 已重启加载最新构建并通过接口冒烟。

## 已证伪 / 明确不做项

- **不在 `dsh-secretary` 内重复造 Magpie**；**不迁基座至 `nanoMuse` / `OpenBot` / `diggerhq/openmuse`**；**不做重型 IDE 壳与明文凭据注入**。
- **不做第 4 套平行返工轨道（`verify_loop` / 独立 `acceptance/` / `demand-queue.ts`）**：统一收敛至 `WorkItem.acceptance` + 现有结单管线 + `launchWorktreeRework` 单一主干。
- **暂缓外部站点写操作（`ego-browser web_ops`）、跨 CLI 本地连接器代理与 Codex `app-server` 长连接**；`ego-browser` 在工位内禁直接暴露，待 Seatbelt 红测后再按需提供宿主侧 `localhost` 空白 Profile `browser_check`。

## 下一步（≤ 5 条）

1. **S3（下一个推荐 Sprint）**：治理页对齐旧 `web/`（按开放 `hooks` 动态分组展示可插拔模块 + 账本/回放/RSI 提案 + 记忆 history/revert + 配方 Zod 报错与只读步骤预览），随后退役 65 个旧 `web/` 文件。
2. **S4（按需）**：先跑 `ego-browser` Seatbelt 逃逸红测，再按需上线宿主侧 `localhost` 只读 `browser_check` 前端验收 Oracle。
