# STATUS — dsh-secretary (`v3-pi-core` · v8.7 Minimalist Settings Grammar, 5-Type Private Vault & Human Memory Baseline)

> 更新日期：2026-12-25 ｜ 功能基线提交：`d31283a` ｜ 未提交状态：无（工作树干净）｜ 产物：`app/dist/` 与 `lib/` 已最新构建

## 当前基线
- **v8.7 极简设置语法、5 类私人凭据库与人话外脑记忆（`[MECH-020]`）**：
  - 设置页极简硬约束与扁平导航（`DESIGN.md` §八、`scripts/check-repo-guards.mjs`、`GovernanceModal.tsx`）：6 项零误报静态门禁、扁平 8 主项 + 折叠「高级」区左栏、合并「通用」及全设置即改即存。
  - 5 类私人密码与凭据库（`vault-items.ts`, `totp.ts`, `vault-routes.ts`, `SettingsVaultPanel.tsx`, `VaultItemModal.tsx`）：对标 Bitwarden/1Password，`login` 含零依赖 RFC 6238 TOTP / `note` 实行 `human_only` 物理隔离；`/reveal` 物理回环双硬门与 M0 零明文审计；SSH 密钥跨连接器复用。
  - 人话外脑「记忆」页（`MemoryTab.tsx`, `MemoryAdvancedDrawer.tsx`, `src/memory/user-crud.ts`, `memory-routes.ts`）：原地搜索/回车新增/原地编辑/常驻切换/1 键忘掉+撤回、默认折叠高级诊断；M6 冲突 `approve` 真替换闭环与 `autoMemorize` 双点硬门。
- **v8.6 三层安全治理正交解耦（`[MECH-019]`）**：托管凭据动态引用与 `409` 防误删、零依赖 `node:https`（`agent: false`）mTLS、`mcp.json` 去明文迁入 `ConnectorVault` 与四执行面统一「权限」归零。
- **v85 双层诚实遥测与分层模型选择（`[MECH-018]`）**：派生只读遥测防突发门槛、`dsh.ui.prefs.v1` 模型策展及 `SegmentedControl` + `inert` 焦点归还闭环。
- **v84 统一设置工作台（`[MECH-017]`）**：双层配置解耦、模糊/拼音检索与独立复核门控。
- **v79–v83 Vault 路由池与 Mira 舞台（`[MECH-015]`, `[MECH-016]`）**：`EmptyStageCards`、并行派发卡、卡顿诊断、`ConnectorVault` 零明文回环代理与 `holdWriter` SSE 无感容灾。

## 已证伪 / 明确不做
- `login`/`note` 私人凭据严禁暴露给 Agent 或落盘明文至 M0–M6；`/reveal` 缺 `x-dsh-human-reveal` 头或非回环来源必须拦截。
- 拒绝在 `mcp.json` 保留明文 `headers`/`env`、拒绝为 mTLS 引入第三方 HTTP 依赖或全局长连接池复用；前端视觉与模型策展偏好严禁反向回写后端真源。
- 拒绝维护 4×4 跨协议隐式互译与消费级 OAuth 爬虫；显式指定的工位/任务模型保持 `0%` 静默代换。

## 验证真值（隔离 `DSH_HOME`，未触 `~/.dsh` / `.env` / `:4330`）
- **仓规与全构建**：`pnpm check:guards && pnpm typecheck && pnpm build:app && pnpm build` 退出码 `0`（`prodFiles=455 / 74573 lines | test+scripts=156 / 42836 lines, 57.4%`）。
- **回归单测与撤回证伪**：独立终审（`d31283a`）**24/24 套件、110/110 用例 PASS** 且 2 项静态门禁注入撤回变红拦截；主工作树合入后复跑 `v87-*` + `v86-*` **8/8 套件、30/30 用例 PASS**。
- **真机浏览器 E2E**：隔离 `:4396` 编译产物 + 真机 Chromium 验收，桌面 `1280x840` 与移动 `390x844` 四大页面（`general` / `vault` / `connectors` / `memory`）零横向溢出、零报错（`cspViolations: []`、`consoleErrors: []`、`HTTP >= 400: 0`）。

## 下一步（≤ 2 条）
1. 按需重启本地运行中的 `:4330` 服务进程以加载最新 v8.7 后端路由（私人凭据库、TOTP、记忆 CRUD 与 `autoMemorize` 双点硬门）。
2. 真实狗粮验证 5 类私人凭据日常取用（含 TOTP 复制倒计时清剪贴板）与人话外脑记忆增改忘撤回手感，按 `iteration-discipline` 慢环迭代。
