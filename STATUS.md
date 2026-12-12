# STATUS — dsh-secretary v4 (`v3-pi-core` · Muse 双向协同 + Magpie 正交解耦版)

> 更新日期：2026-12-12 ｜ 当前分支：`v3-pi-core`（v4/v4.1 基线 `f22cd36`；v3 基线 `c724a06`；v2 回滚基线 `v2-superagent` @ `47d0a0b`）

## 当前基线

- **既有 v3 护城河全量保留**：`@earendil-works/pi-coding-agent@1.8.0` 底座、物理零执行总秘、macOS Seatbelt `.env*` 内核禁读写 + Claude `0500` `PreToolUse` 钩子、7 层 Git 记忆（M1–M6 + `git revert`）+ M0 事件脊、14 套 Deposit 与飞轮、4 段 Diff 复核、温度缩放校准与零 Token `--precheck` 巡检。
- **v4 Wave 0–4（Direct Thread + 成熟软件谱系 UI + 无损三层信息呈递 L1→L2→L3）**：
  - 独立极薄 `app/`（Vite 6 + React 19 + TS，产物 gzip `121.8 kB` JS + `5.4 kB` CSS），默认托管 `app/dist/` 并支持 `?legacy=1` 回退。
  - 直连工位长会话（Pi / Claude 双向 `stream-json` / Codex / ACP）、本机历史会话只读接管、回合折叠、无损任务简报/原文/Diff/轨迹四页签钻取。
- **v4.1 三层正交升级（Magpie 网关解耦 × Agent Profile × 能力包审批门 × 可沉淀多步工作流）**：
  - **模型供给与执行器解耦**：新增 [gateway-discovery.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/gateway-discovery.ts)（只读探测 Magpie `127.0.0.1:3425` / 任意中转站 `/v1/models` 并同步，绝不触碰凭据文件）；[providers.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/providers.ts) 新增 `resolveExplicitModel`；[pi-driver.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/direct-threads/pi-driver.ts)、[worker-pi-exec.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/worker-pi-exec.ts)、[claude-driver.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/direct-threads/claude-driver.ts) 与 [external-worker-exec.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/external-worker-exec.ts) 全线打通按工位/按步骤透传 `(provider, model, effort)`；去掉 Claude 默认 `--strict-mcp-config` / `--disable-slash-commands` 阉割（改为可选 `strictIsolation: true`）；新增可选 `omp` CLI 探测与 ACP 适配。
  - **工位预设 & 能力包扣费前硬审批门**：新增 [profiles.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/profiles.ts)（`AgentProfile` 正交组合 + 语义级 `fallbackProfile` 防环 + 同源 `targetKey`）与 [capabilities.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/capabilities.ts)（`gflow` / `colab` 仅在挂载时最小化放行 `XDG_CONFIG_HOME` 与状态目录；只读查询放行、扣费/租卡/未知子命令强制弹审批卡；只读模式下硬禁非能力包 Bash）。
  - **声明式可沉淀工作流引擎**：新增 [src/runtime/workflows/](file:///Users/abab/Desktop/dsh-secretary/src/runtime/workflows/index.ts)（`types.ts` / `store.ts` / `runner.ts` / `secretary-tools.ts`）与 [workflow-routes.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/workflow-routes.ts)，内置 `/ideate-ship`、`/council`、`/google-ops` 三条配方，支持串行接力、并行会诊、Gate 拍板附意见传下游、`skipIfSameTargetAs` 同源自动折叠、M0 落账与 `POST /api/workflows/precipitate` 跑通即沉淀。
  - **前端指挥台收口**：拆分 [SettingsTab.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/governance/SettingsTab.tsx)（Magpie 一键同步 + Profile 管理）与 [WorkflowRecipesTab.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/governance/WorkflowRecipesTab.tsx)，新增 [WorkflowRunPanel.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/dock/WorkflowRunPanel.tsx) 右侧实时流水线面板，`RichComposer` 动态 `/` 补全所有配方，新建工位支持选 Profile 或自选 `(harness, provider, model)`。
- **v4.2 Phase 1（主会话 ↔ 子会话双向汇报 + 总秘直派子会话，提交 `d47b72b`）**：
  - [thread-briefing.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/direct-threads/thread-briefing.ts)（`ThreadSupervisorBridge`）+ [secretary-tools.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/direct-threads/secretary-tools.ts)（`thread_list` / `thread_inspect` / `thread_dispatch`）+ 主频道一键「进入子会话 →」回执卡与「总秘派发」标签。
- **v4.2 Phase 2（三档审批作用域记忆 + 对话追踪事项 Watches + 主管统一「需我关注」焦点栏，已验收）**：
  - 新增 [approval-grants.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/approval-grants.ts) 并接入 [rulings.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/rulings.ts) 与 [worker-guard.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/worker-guard.ts)：支持 `once / thread / persistent` 三档授权与一键撤销；硬红线与含管道/串联的复合命令强制 `once`，扣费/算力最高限 `thread` 禁跨会话永久放行。
  - 新增 [watches.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/watches.ts)、[watch-probes.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/watch-probes.ts)、[watch-tools.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/watch-tools.ts) 与 [focus-routes.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/focus-routes.ts)：支持 `reminder / thread / url / command` 四类零变化 0-Token 探测 + 便宜模型 `onlyWhen` 过滤，挂入现有 `PatrolScheduler` 周期；总秘新增 `watch_create / watch_list / watch_resolve`。
  - 新增 [FocusInboxPanel.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/dock/FocusInboxPanel.tsx) 统一聚合待拍板审批（三档按钮）、待处理子会话与后台队列、追踪关注事项与已记授权撤销，并补齐 [sse.ts](file:///Users/abab/Desktop/dsh-secretary/app/src/lib/sse.ts) 的 `watch.updated / grants.updated / thread.report_ready / workflow.updated` 实时事件订阅。

## 验证真值与未提交状态

- **构建、类型与体量守卫**：`pnpm typecheck`、`pnpm build:app`（gzip `125.60 kB` JS + `5.39 kB` CSS）、`pnpm build` 全部 exit `0`；全仓 `app/src/` 与 Phase 2 新增后端文件均 ≤ 287 非空行、零内联样式。
- **自动化单测**：全仓 59 套单测 **458/458 PASS**（含新增 `tests/v4-phase2-grants-watches.spec.ts` 3/3 与 `tests/v4-thread-supervisor-bridge.spec.ts` 4/4；需原生 `/opt/homebrew/bin` 在 PATH 前）。
- **隔离实机浏览器验收**：Phase 1（`4341`）5/5 路径与 Phase 2（`4342`）3/3 路径（对话建 Watch → SSE 实时上屏 → 立即检查触发 `Now` 与主频道回执 → 三档审批永久放行 → 二次 2ms 静默命中 → 撤销后重新拦截）均 0 Console / 0 CSP / 0 HTTP >= 400、905px 窄屏 0 溢出。
- **未提交状态**：Phase 2 已锁定提交，工作树干净；旧常驻服务需重启后加载新路由。

## 已证伪 / 明确不做项

- **不在 `dsh-secretary` 内重复造 Magpie**：不自建订阅 OAuth 聚合、协议转译网关或同模型池内限额切线，统一把 Magpie / 中转站作为模型源消费。
- **不迁基座至 `nanoMuse` / `OpenBot` / `diggerhq/openmuse`**：三者分别存在 GPL+Electron/dsh 重壳、Docker+Postgres 重基础设施与云平台绑定问题；保留嵌入式 Pi 核，按路线 A 吸收其双向汇报、分级授权、追踪项与零明文连接器设计。
- **不做 Orca 重型 IDE 壳**（无 Electron / Monaco / xterm / 内置浏览器），不做 Codeg 无限画布 / Rust 重写与 CodexHost 跨机 Mesh；连接器严禁将明文密码或 Token 注入模型上下文。

## 下一步（≤ 5 条）

1. **启动 Phase 3（L1+L2 零明文连接器网关）**：针对 GitHub / Cloudflare / 服务器 Token 类网站建本地加密 Vault（Keychain / `0600` AES-256-GCM）+ Loopback 鉴权代理，统一纳管 `gflow` / `colab` / `gh` / `wrangler` 与远端 API，并复用 Phase 2 的三档作用域授权。
2. **重启本地常驻服务（`127.0.0.1:4330`）用真实模型实测 Phase 1+2 手感**：体验总秘派发子会话、三档授权降点击与「需我关注」焦点收件箱。
3. **补齐 Codex `app-server` 长连接与 Diff 行内批量批注返工，稳定后退役旧 `web/`**。
