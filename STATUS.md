# STATUS — dsh-secretary v7.9.9 (`v3-pi-core` · ClaudeWeb 4-Card Absorption)

> 更新日期：2026-12-22 ｜ 当前分支：`v3-pi-core`（含 v7.9.8 `58c6012` + v7.9.9 `1b9deb5`）｜ 常驻服务：`http://127.0.0.1:4330`（已重启，PID `38511`）

## 当前基线（v7.9.9 已合入并完成实机 E2E 验签）
- **Card 1（`[MECH-013]`）**：`app/src/lib/ruling-dock.ts` + `useRulingDockGuard.ts` + `RulingDock.tsx` + `RichComposer.tsx` + `useWorkbenchData.ts` 落地键盘审批闭环（600ms 冷却/切回前台及遮罩关闭重置、忽略 `e.repeat`、预存草稿 `carried` 渲染期同步保护不误拒、IME `keyCode===229` 防护、高危 `once`/`workflow.gate` 禁空回车改用 `⌘/Ctrl+Enter`、后写驳回理由 `note` 直传）。
- **Card 2（`[MECH-014]`）**：`src/runtime/worktree-delivery.ts` 补齐 `--git-path` 进行态（`MERGE_HEAD`/`CHERRY_PICK_HEAD`/`REVERT_HEAD`/`rebase-merge`/`rebase-apply`）`409` 拦停、条件式 `merge --abort` 与 `discardUnmerged=false` 脏目录保护。
- **Card 3**：`scripts/check-repo-guards.mjs` 固化 `DESIGN.md` 反模式机检（`FORBIDDEN_DIALOG`、`FORBIDDEN_TRANSITION_ALL`、`FORBIDDEN_COLD_PALETTE`、`RAW_HEX_IN_STYLES`）并支持 `--app-src=<path>`。
- **Card 4**：`turn-collapse.ts` `失败 N` 置前、`TurnCollapseGroup.tsx` + `timeline.css` 用 `hidden` 保活内部步骤展开态、`context-telemetry.ts` 诚实区分显式 `0%` 缓存与未上报。

## 验证真值（隔离 `DSH_HOME`，未触 `~/.dsh` 与 `.env`）
- **构建与守卫（末次代码改动后实跑）**：`pnpm check:guards && pnpm build:app && pnpm typecheck && pnpm build` 退出码 `0`（`prodFiles=407 (66146 lines)`, `test+scripts=130 (36619 lines, 55.4%)`）。
- **单测全量回归（末次修改后实跑）**：`DSH_HOME=$(mktemp -d) npx vitest run --maxWorkers=2` → `119/120` 通过（`617` passed），`tests/v4-s4-browser-check.spec.ts` 并发下触及默认 5s 超时，独立复跑 `DSH_HOME=$(mktemp -d) npx vitest run tests/v4-s4-browser-check.spec.ts` → **4/4 passed (1.62s)**；定向 4 组吸收单测 `20/20 passed`。
- **真实浏览器实机验收（`ego-browser` Chromium 158 + 隔离服务 `127.0.0.1:4398/4399`）**：全链路通过 Card 4（`26k · 缓存 0%`、失败前置、`hidden` 折叠保活）、Card 1（含实机抓出并修复 `carried` 首帧闪现竞态后的复验）、Card 2（`MERGE_HEAD` 409 UI 拦截、`/cleanup` 脏检 409、两步合并落地 `main`）及深/浅双主题截图巡检，`window.__qaErrors` 零 JS/CSP 报错。

## 下一步（≤ 2 条）
1. 在 `http://127.0.0.1:4330` 体验新版工作台 `RulingDock` 键盘闭环、折叠保活与 Worktree 合并门。
2. 如需后续吸收 ClaudeWeb，可按优先度评估「只读导入本机 MCP/供应商配置」或「30ms 并发流合包」独立开卡。
