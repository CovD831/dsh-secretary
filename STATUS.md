# STATUS — dsh-secretary v4 (`v3-pi-core` · Muse 双向协同 + 零明文连接器版)

> 更新日期：2026-12-12 ｜ 当前分支：`v3-pi-core`（v4/v4.1 基线 `f22cd36`；Phase 1 `d47b72b`；Phase 2 `44ef8c2`；v2 回滚基线 `v2-superagent` @ `47d0a0b`）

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

## 验证真值与未提交状态

- **构建、类型与体量守卫**：`pnpm typecheck`、`pnpm build:app`（gzip `127.99 kB` JS + `5.43 kB` CSS）、`pnpm build` 全部 exit `0`；Phase 3 新增产品文件均 ≤ 260 非空行、零内联样式。
- **自动化单测**：全仓 60 套单测 **463/463 PASS**（含新增 `tests/v4-phase3-connectors.spec.ts` 5/5，覆盖 AES-256-GCM、SSRF/路径穿越/3xx 拒重定向、三档审批、`gh`/`wrangler` 分级、真 macOS Seatbelt `vault.key` 禁读与实机 HTTP 连通测试；需原生 `/opt/homebrew/bin` 在 PATH 前）。
- **隔离实机浏览器验收**：Phase 3（`4343` + 本地 Token API 桩 `4352` + 流式 LLM 审计桩 `4351`）跑通连接器加密入库与脱敏、在线测连通、总秘 0 点击 `connector_read`、工位 `POST /deployments` 永久授权与二次 2ms 静默命中（SSE 实时更新 `命中 1 次`）、`DELETE /tokens/1` 强制 `once`；0 Console / 0 CSP / 0 HTTP ≥ 400、14 次 LLM 线缆请求 0 明文/Base64 泄露、905px 0 溢出。
- **未提交状态**：Phase 3 已锁定提交，工作树干净；旧常驻服务需重启后加载 Phase 1–3 全量新能力。

## 已证伪 / 明确不做项

- **不在 `dsh-secretary` 内重复造 Magpie**：不自建 OAuth 订阅聚合或协议转译网关，统一消费 Magpie / 中转站。
- **不迁基座至 `nanoMuse` / `OpenBot` / `diggerhq/openmuse`**：保留嵌入式 Pi 核，路线 A 三阶段能力已全部落地收口。
- **不做重型 IDE 壳与明文凭据注入**：无 Electron / Monaco / xterm / 内置浏览器；所有连接器 Token 严禁进入模型上下文、子进程环境或前端 DOM。

## 下一步（≤ 5 条）

1. **重启本地常驻服务（`127.0.0.1:4330`）并配置常用连接器**：在治理弹窗「连接器」填入 GitHub / Cloudflare / 自建服务器 Token 实测真实环境下的 0 点击查询与三档审批手感。
2. **（按需）接入 L3 浏览器登录态连接器**：仅当高频遇到纯无 API/无 Token 的网页后台时，再以独立只读/审批门方式接入本机受控浏览器会话。
3. **补齐 Codex `app-server` 长连接与 Diff 行内批量批注返工，稳定后退役旧 `web/`**。
