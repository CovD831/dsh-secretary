# STATUS — dsh-secretary (`v3-pi-core` · v8.10 `[MECH-028]` External Write Fence & Workflow Check/Rework)

> 更新日期：2026-12-26 ｜ 基线提交：`fa67c1d`（v8.9 `[MECH-026]` + `[MECH-027]`）｜ 产物：`app/dist/` 与 `lib/` 已最新构建

## 当前基线
- **v8.9 基线已提交（`fa67c1d`）**：命名非 Git 事务空间 / `WorkItem(matter)` 与 `Watch` 收敛（`[MECH-026]`）+ Worktree 安全回收与存储/外部历史瘦身（`[MECH-027]`）。
- **跨沙箱外部不可逆写命令补盲（`[MECH-028]`）**：
  - `src/runtime/sandbox-risk.ts`, `src/runtime/sandbox.ts`, `src/runtime/capabilities.ts`：按 Shell 分段补齐 `curl -d/-F/-T/-X/--json/--form/--upload-file`（精准保住只读 `curl -fsSL`）、`wget --post-*`、`npm/pnpm/yarn/bun/cargo/poetry/vsce/ovsx publish`（同段 `--dry-run` 放行）、`twine upload`/`gem push`/`docker|podman|helm push`/`kubectl`/`helm`/`terraform|tofu` 外部写 `ask` 门禁，修复串联命令前段 `readonly` 洗白后段 `spend` 绕过。
- **工作流零 Token `check` 脚本门与有界打回返工（`[MECH-028]`）**：
  - `src/runtime/workflows/{types,check-rework,runner,store,index}.ts`, `app/src/types-focus.ts`, `app/src/lib/workflow-rail.ts`, `app/src/components/governance/{recipe-validate,WorkflowStageRail,WorkflowStepEditor,WorkflowRecipesTab}.tsx`, `app/src/components/dock/{WorkflowRunPanel,FocusWorkflowCards}.tsx`：新增零 Token 沙箱脚本门 `check`（禁模板插值防注入，走硬红线 + 三态诚实）与指向前置 `agent` 的 `reworkToStep`（`maxReworks <= 2`），返工原地复用同一 `worktree` 与 `taskId` 并注入报错/驳回意见（`{{rework.feedback}}`），前端同步编辑态与「打回返工」状态投影。

## 未提交状态与明确不做项
- **未提交状态**：`[MECH-028]` 全部代码、单测、`docs/MECHANISM-LEDGER.md`、`STATUS.md` 及构建产物在当前工作树未提交。
- **明确不做**：严禁引入重型 DAG 画布/MySQL 状态表/双 LLM 互审放行，严禁触碰 `~/.dsh` 或 `.env`。

## 实测验证真值（隔离 `DSH_HOME`，未触 `~/.dsh` / `.env`）
- **仓规与全构建**：`pnpm check:guards && pnpm typecheck && pnpm build:app && pnpm build` 退出码 `0`（`prodFiles=485 / 80591 lines | test+scripts=172 / 46971 lines, 58.3%`）。
- **核心单测**：`DSH_HOME=$(mktemp -d) pnpm vitest run tests/v810-loopforge-guards-workflow-check.spec.ts tests/v4-workflows.spec.ts tests/v80-workflow-stage-rail.spec.ts tests/v4-phase3-connectors.spec.ts tests/v4-profiles-gateways.spec.ts tests/stage5a-sandbox-watchdog.spec.ts tests/w2-followup-backend.spec.ts` → **7/7 文件、38/38 用例 PASS**（`5.66s`）。

## 下一步（≤ 2 条）
1. 核对 `git status --short` 并按显式路径提交 `[MECH-028]`（或按需补跑全仓 `DSH_HOME=$(mktemp -d) pnpm test`）。
2. 如需继续借鉴 LoopForge 剩余 2 项工程细节，可另开小卡评估 `process-control.ts` 越组子进程收割（`setsid`/double-fork）与 `web-ssrf.ts` Socket IP 防重绑定校验。
