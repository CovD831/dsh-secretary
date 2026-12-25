# STATUS — dsh-secretary (`v3-pi-core` · v8.8 Global Subagent Concurrency/Depth, Crash-Loop Guard & Minimalist Workspaces Baseline)

> 更新日期：2026-12-25 ｜ 功能基线提交：`3bc950d` ｜ 未提交状态：无（工作树干净）｜ 产物：`app/dist/` 与 `lib/` 已最新构建

## 当前基线
- **v8.8 全局子代理并发/真递归深度树与极简工作区（`[MECH-021]`）**：
  - `WorkspaceSlotCoordinator` 原子多键无死锁信号量（`workspace-semaphore.ts`）：All-or-Nothing 多键获取 + 非阻塞扫描防跨仓饿死 + 三档优先级挂起让槽、`in-place` 强制独占互斥 `=1` 及 `readonly` 独立快道。
  - 受限真递归与崩溃熔断（`subagent-delegation.ts`, `workitem-wiring.ts`, `secretary-host.ts`）：`spawn_subagent` `executionMode: 'sequential'` 权限单调不放大（禁 `readonly`/`in-place`/跨仓派 `coding`）、子任务静默且裁决溯源根 `WorkItem`、父子共享预算防 M0 双重记账、启动连续 `>=2` 次 `<30s` 短命崩溃清毒 `owed` 护栏。
  - 极简工作区与调度设置（`SubagentRoutingSection.tsx`, `SettingsWorkspacesPanel.tsx`）：「模型」页收归即改即存数字框（护零假值陷阱与越界 `role="alert"` 阻断），「工作区」页去并发/模式胶囊与内层框套框。
- **v8.7 极简设置语法、5 类私人凭据库与人话外脑记忆（`[MECH-020]`）**：6 项静态门禁、扁平导航、RFC 6238 TOTP 与 `human_only` 私人凭据库（`/reveal` 回环双硬门）及人话「记忆」页（原地 CRUD / M6 冲突替换 / `autoMemorize` 双点硬门）。
- **v8.6 三层安全治理正交解耦（`[MECH-019]`）**：托管凭据动态引用与 `409` 防误删、零依赖 `node:https`（`agent: false`）mTLS、`mcp.json` 去明文与四执行面统一「权限」归零。
- **v85 双层诚实遥测与分层模型选择（`[MECH-018]`）**：派生只读遥测、`dsh.ui.prefs.v1` 模型策展及 `SegmentedControl` + `inert` 焦点归还闭环。
- **v84 统一设置工作台（`[MECH-017]`）**：双层配置解耦、模糊/拼音检索与独立复核门控。
- **v79–v83 Vault 路由池与 Mira 舞台（`[MECH-015]`, `[MECH-016]`）**：`EmptyStageCards`、并行派发卡、卡顿诊断、`ConnectorVault` 零明文回环代理与 `holdWriter` SSE 无感容灾。

## 已证伪 / 明确不做
- `in-place` 编码子任务严禁并发（强制 `exclusive: true, limit: 1`）；`readonly` 或 `in-place` 父代理严禁越权派 `coding` 子任务；外部 CLI 工位不注入内置 `spawn_subagent` 递归工具。
- `login`/`note` 私人凭据严禁暴露给 Agent 或落盘明文至 M0–M6；拒绝在 `mcp.json` 保留明文、拒绝第三方 HTTP/mTLS 依赖与前端偏好反向回写后端真源。
- 拒绝维护 4×4 跨协议隐式互译与消费级 OAuth 爬虫；显式指定的工位/任务模型保持 `0%` 静默代换。

## 验证真值（隔离 `DSH_HOME`，未触 `~/.dsh` / `.env` / `:4330`）
- **仓规与全构建**：`pnpm check:guards && pnpm typecheck && pnpm build:app && pnpm build` 退出码 `0`（`prodFiles=457 / 75260 lines | test+scripts=158 / 43425 lines, 57.7%`）。
- **终审与撤回证伪**：Neon `#77` 零缺陷放行 `3bc950d`，后端 `in-place` 互斥与前端 `0` 假值 2 处变异真撤回变红拦截；集成回归 **15/15 套件、70/70 用例 PASS**（主工作树合入后复跑 6 套件 **29/29 用例 PASS**）。
- **真机浏览器 E2E**：隔离 `:4397` 浅色主题真机无头 Chromium 验收，桌面 `1280x840` 与移动 `390x844` 双视口零横向溢出、零报错（`consoleErrors: []`、`cspViolations: []`、`HTTP >= 400: 0`）。

## 下一步（≤ 2 条）
1. 重启本地运行中的 `:4330` 服务进程以加载 v8.7–v8.8 全部新机制（私人凭据库、记忆 CRUD、原子多键并发调度、递归深度树与崩环护栏）。
2. 在日常多工蜂并行协作与 `maxSubagentDepth=2` 场景下真实狗粮验证调度手感与父子预算熔断，按 `iteration-discipline` 慢环迭代。
