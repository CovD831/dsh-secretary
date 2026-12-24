# STATUS — dsh-secretary (`v3-pi-core` · v8.6 Vault, Connectors & Unified Permissions Baseline)

> 更新日期：2026-12-25 ｜ 功能基线提交：`2f650e6` ｜ 未提交状态：无（工作树干净）｜ 产物：`app/dist/` 与 `lib/` 已最新构建

## 当前基线
- **v8.6 三层安全治理正交解耦（`[MECH-019]`）**：
  - 独立「安全存储」与托管凭据总览（`SettingsVaultPanel.tsx`, `ConnectorConnectModal.tsx`, `ConnectorShapeFields.tsx`, `ConnectorsTab.tsx`）：支持 `secretRefId`/`tlsRefId` 动态引用、引用计数徽标与 `409` 防误删保护。
  - 零依赖 mTLS 与 MCP 去明文（`src/runtime/connectors/mtls-fetch.ts`, `gateway.ts`, `src/runtime/mcp-secrets.ts`, `mcp-registry.ts`）：基于 `node:https`（`agent: false`）执行 `kind='tls'` 客户端证书调用；`mcp.json` 明文 `headers`/`env` 原子迁入共享 `ConnectorVault` 并补齐输出脱敏。
  - 四执行面统一「权限」中心（`SettingsPermissionsPanel.tsx`, `PermissionsSurfaceList.tsx`, `src/runtime/approval-grants.ts`, `src/server/focus-routes.ts`）：聚合 `thread`/`persistent` 授权，提供两步确认 `DELETE /api/grants` 与 `ruling.grants_reset` M0 审计归零。
- **v85 双层诚实遥测与分层模型选择（`[MECH-018]`）**：派生只读遥测防突发门槛（`chunkCount >= 2 && decodeMs >= 200 && outTok >= 10`）、`dsh.ui.prefs.v1` 模型策展（收藏/最近/黑名单）及 `SegmentedControl` + `inert` 焦点归还闭环。
- **v84 统一四分组设置工作台（`[MECH-017]`）**：双层配置解耦、模糊/拼音检索与独立复核门控。
- **v80–v83 Mira 舞台 & v79 Vault 路由池（`[MECH-015]`, `[MECH-016]`）**：`EmptyStageCards`、并行派发卡、卡顿诊断、`ConnectorVault` 零明文回环代理与 `holdWriter` SSE 首包前无感容灾。

## 已证伪 / 明确不做
- 拒绝在 `mcp.json` 磁盘保留明文 `headers`/`env`；拒绝为 mTLS 引入额外第三方 HTTP 依赖或全局长连接池复用（严格 `agent: false`）。
- 前端视觉与模型策展偏好严禁写入 M0–M6、SQLite 或后端真源；未达防突发门槛或历史导入消息诚实省略 `tokPerSec` / `TTFT`。
- 拒绝维护 4×4 跨协议隐式互译与消费级 OAuth 爬虫；显式指定的工位/任务模型保持 `0%` 静默代换。

## 验证真值（隔离 `DSH_HOME`，未触 `~/.dsh` / `.env` / `:4330`）
- **仓规与全构建**：`pnpm check:guards && pnpm typecheck && pnpm build:app && pnpm build` 退出码 `0`（`prodFiles=449 / 73779 lines | test+scripts=152 / 41918 lines, 56.8%`）。
- **回归单测与撤回证伪**：独立终审（`2f650e6`）**20/20 套件、87/87 用例 PASS**（含 4 组 `v86-*.spec.ts`）且 2 项挂载撤回变红拦截；主工作树合入后复跑 `v86-*` + `v84-settings-ia-search` **5/5 套件、16/16 用例 PASS**。
- **真机浏览器 E2E**：隔离 `:4397` 编译产物 + 真机 Chromium 验收（暗色主题），`cspViolations: []`、`consoleErrors: []`，桌面 `1280x840` 与移动 `390x844` 三张面板均零横向溢出。

## 下一步（≤ 2 条）
1. 按需重启本地运行中的 `:4330` 服务进程以加载最新 v8.6 后端路由、mTLS 执行器与 `mcp.json` 去明文迁移。
2. 真实狗粮验证「安全存储」引用轮换（含常驻 stdio MCP 重连生效）及四执行面权限中心日常使用手感，按 `iteration-discipline` 慢环迭代。
