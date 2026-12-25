# STATUS — dsh-secretary (`v3-pi-core` · v8.8 + Wave 11 Convergence Baseline)

> 更新日期：2026-12-25 ｜ 功能基线提交：`037dacf`（Wave 11 收敛，基于 `25c0b2d`）｜ 未提交状态：无（工作树干净）｜ 产物：`app/dist/` 与 `lib/` 已最新构建

## 当前基线
- **Wave 11 压测收敛（`[MECH-022]`，`5d41239` / `93452df` / `037dacf`）**：
  - 实时流与输入台：`connectSse` 区分首次建连与 `hasOpened` 重连，按 `latestSeq` 回退重置游标并回调 `onReconnect` 重跑 `bootstrap()` 与 `api.getThread` 对账（`!chatInFlight` 清残态）；行首 `selectionStart===0 && selectionEnd===0` 按 `↑` 暂存草稿回溯并按 `↓` 恢复。
  - 治理与移动端：`settings-catalog` 补全「密码」与无子序列污染全拼词表；`VaultItemModal` 补齐 `clearNotes` 清空加密备注；`<768px` 修复 `.mp-popover` 右溢与执行器预设栏 `.gov-preset-bar` 换行裁切。
  - 后端守门与路由契约：`hasMutatingGitRefCommand` 免除 `git branch --show-current` / `git tag -l` 只读查询 `shell-blind` 误判；`createUserMemoryEntry`/`editUserMemoryEntry` 拦截活跃重复记忆（保留墓碑撤回重添）；`v4-routes.ts`、`memory-routes.ts` 与 `POST /api/tasks` 补齐 Zod/类型校验统一回 `400`。
- **v8.8 全局子代理并发/真递归深度树与极简工作区（`[MECH-021]`）**：`WorkspaceSlotCoordinator` 原子多键无死锁调度、受限 `spawn_subagent` 深度树、短命崩环熔断与极简「模型/工作区」页。
- **v8.0–v8.7 核心底座（`[MECH-015]`–`[MECH-020]`）**：Mira 舞台、同构路由池 + `holdWriter`、`ConnectorVault` 零明文代理、双层配置与 `dsh.ui.prefs.v1`、`human_only` 私人凭据库、外脑记忆闭环与四执行面权限归零。

## 已证伪 / 明确不做
- 非行首光标按 `↑` 仍保持未发草稿不被覆盖；纯只读 `git branch`/`tag` 白名单以外的写入/模糊参数仍严格判 `unmeasured(shell-blind)`。
- `in-place` 编码严禁并发（强制 `=1`）；私人凭据（`human_only`）严禁暴露给 Agent 或落盘明文；拒绝前端状态回写后端真源与 4×4 跨协议隐式互译。

## 验证真值（隔离 `DSH_HOME`，未触 `~/.dsh` / `.env` / `:4330`）
- **Wave 11 4 槽位隔离压测基线**：`736` M0 事件｜全局缓存命中 `72.7%`｜总费用 `$0.2614`；`/api/events/stream` Amdahl 归因 LLM `99.61%` vs Node+Tool `0.39%`（`/api/health` 压测下 `p95=3.08ms` 零阻塞）；`11/11` 组缺陷均完成先红后绿证伪。
- **仓规与全构建**：`pnpm check:guards && pnpm typecheck && pnpm build:app && pnpm build` 退出码 `0`（`prodFiles=457 / 75400 lines | test+scripts=161 / 44102 lines, 58.5%`）。
- **门禁回归**：合并后 14 套件 **66/66 用例 PASS**（含新增 `w11-sse-composer-fixes`、`w11-gov-mobile-ui`、`w11-backend-fixes` 在未改基线 `25c0b2d` 上 `3/3` 套件 `11/11` 用例先红）。

## 下一步（≤ 2 条）
1. 重启本机 `:4330` 守护进程以加载 Wave 11 全部前后端构建产物与 `[MECH-022]` 机制。
2. 跑一轮聚焦验证 Wave 11 修复后的复测（验证 `sse-reconnect`、`git branch --show-current` 护栏与移动端 390px 收敛状态）。
