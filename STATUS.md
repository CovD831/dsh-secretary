# STATUS — dsh-secretary (`v3-pi-core` · v8.9 Named Spaces, Worktree GC & Storage Hygiene)

> 更新日期：2026-12-26 ｜ 功能基线：基于 `fe78bf7` 的本地未提交改动（v8.9 `[MECH-026]` + `[MECH-027]`）｜ 产物：`app/dist/` 与 `lib/` 已最新构建

## 当前基线
- **命名非 Git 空间与 `WorkItem`/`Watch` 收敛（`[MECH-026]`）**：
  - `src/workspaces/general-space.ts`, `src/runtime/space-matter-tools.ts`, `src/runtime/{work-item-matter,work-items,watches,workitem-wiring}.ts`, `app/src/components/{dock/FocusMatterSection,dock/FocusWatchSection,governance/SettingsWorkspacesPanel}.tsx`：支持可命名持久化非 Git 空间（`space_propose` 审批后建档）与有界 TTL 长期事务/追踪闭环。
- **Worktree 生命周期修复与存储/外部 Harness 瘦身（`[MECH-027]`）**：
  - `src/workspaces/gc.ts`, `src/server/workspace-extras.ts`, `src/runtime/direct-threads/{manager,thread-cleanup}.ts`：修复 `in-place` 仓库跳过 GC 与 `includeArchived: true` 阻塞归档 Worktree 回收，接入 `git worktree prune` 与 `inspectRepoWorktrees`（区分 `managed`/`external`）；`DirectThreadManager.delete()` 清理 `task-tmp`/`claude-direct`/匿名 `spaces/th-*`/干净已合并 Worktree 及自建外部会话，保护 `importedFrom` 与未合并/脏树（支持 `?discardUnmerged=1`）。
  - `src/runtime/{storage-hygiene-types,storage-hygiene-external,storage-hygiene}.ts`, `src/server/storage-routes.ts`, `src/cli-clean.ts`, `src/cli.ts`, `app/src/components/governance/SettingsStorageCard.tsx`：提供 M0/M1–M6 零删改（仅 `git gc`/`repack`）、SQLite `wal_checkpoint(TRUNCATE)`/`VACUUM`、过期会话/孤立态安全瘦身，以及需 `includeExternal && confirmExternal`（+10 分钟 TOCTOU 与符号链接防护，硬禁 `~/.dsh`/`.env`）的 Claude/Codex/Antigravity 陈旧历史扫描清理与运维页 UI。
  - `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `scripts/clean-dev-bloat.mjs`：合并根与 `app/` 为单工作区去重（`app/` 降至 `3.9M`、`app/node_modules` `28K`），新增 `pnpm clean:dev`（默认 `--dry-run`）。

## 未提交状态与明确不做项
- **未提交状态**：`[MECH-026]` 与 `[MECH-027]` 全部代码、测试、账本及构建产物在当前工作树未提交（`.git` 4 条 `prunable` 死链及本仓 `53` 项开发残留 `69.1 MB` 已实际清理至 `0`，`.local` 降至 `47M`、总仓 `543M`）。
- **明确不做**：严禁触碰 `~/.dsh` 或 `.env`、严禁删改 M0/M1–M6 真源、严禁后台静默删除外部原生历史或未合并/脏 Worktree。

## 实测验证真值（隔离 `DSH_HOME`，未触 `~/.dsh` / `.env`）
- **仓内开发残留实测**：`pnpm clean:dev --apply` 释放 `69,058,123` 字节（`53` 项），复扫 `candidatesCount=0`，`.local/{home,default-home,dsh-live,v1-art-archive}` 完好保留。
- **本机只读体检实测**：`node lib/cli.js clean` 耗时 `1.91s`（14 天默认档查出 `149.1 MB` 含 `sqlite-wal 4.1 MB`、`memoryLooseObjects=104`、`external 144 MB`；`--days=3` 档查出 `1.11 GB` 含 Antigravity `125` 项 / `957.9 MB`、Claude `105` 项 / `143.9 MB`、Codex `31` 项 / `2.48 MB`；同时实测发现 `~/.gemini/antigravity/brain` 总占 `2.6 GB`，其中 `.system_generated/logs` `1.79 GB`、`.system_generated/steps` `339 MB`、`scratch` `271 MB`）。
- **隔离 Daemon + 无头 Chrome 真 UI + CLI 闭环**：在临时隔离 `stateDir`/`HOME` 下完成 `POST /api/storage/clean`（400 门禁、安全瘦身 `memoryLooseAfter=0`、`sqliteVacuumed=true`、已归档已合并 Worktree 移除、M0 字节零变）与无头 Chrome 点击「存储与瘦身 → 清理陈旧外部历史 → 确认永久删除」（`0` 控制台/CSP/HTTP 报错，仅删陈旧外部历史并保留 `<5m` 新会话与全部 auth/settings）。
- **仓规、构建与全量回归**：`pnpm check:guards && pnpm typecheck && pnpm build:app && pnpm build` 退出码 `0`（`prodFiles=483 / 80246 lines | test+scripts=171 / 46671 lines, 58.2%`）；修后重跑 `tests/waist-hardening-v3.spec.ts` + 全套 `v89-*`/`workspaces`/`v87-settings-guards` 共 **8/8 文件、38/38 用例 PASS**；全仓 `160` 文件中 `157` 通过，余下 2 项非本轮问题为：默认 `PATH` 下 `~/.local/bin/pnpm` DSH 包装器触发 `stage5b-e2e-fixes` 失败（切 `PATH=/opt/homebrew/bin:$PATH` 实测 `4/4 PASS`），以及 `[MECH-026]` 未提交改动导致 `src/runtime/secretary-host.ts` 296 行超出 `v79-p1-git-readonly-preempt` 295 行上限。

## 下一步（≤ 2 条）
1. 注意本机大量 Antigravity 日志集中于最近 3–14 天内（14 天默认档会漏掉约 958 MB），如需日常清理可先运行 `node lib/cli.js clean --days=3` 核对明细，或考虑为设置页「存储与瘦身」补一个 `1 / 3 / 7 / 14 / 30 天` 阈值切换控件。
2. 核对 `git status`（及决定是否给 `[MECH-026]` 的 `src/runtime/secretary-host.ts` 瘦身 1 行）后，按显式路径提交 `[MECH-026]` 与 `[MECH-027]`，并可按需执行 `node lib/cli.js clean --apply` 收缩当前运行态 `4.1 MB` SQLite WAL 与 `104` 个记忆松散对象。
