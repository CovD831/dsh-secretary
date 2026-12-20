# STATUS — dsh-secretary v7.9.4 (`v3-pi-core` · OpenHuman 4 卡吸收与 Wave 8 烟测收敛)

> 更新日期：2026-12-20 ｜ 当前分支：`v3-pi-core`（`66ba078` → `53c97c2` → `4396197`）｜ 守护进程：`127.0.0.1:4330`（PID `55578`）

## 当前基线
- **Card 1（P0 · 前缀缓存巩固，`66ba078`）**：`recorder.ts` 写入 `systemHash`/`toolsHash`；`scripts/audit-prefix-cache.ts` 离线归因分叉；`MECH-002` 简化冻结 `tools[]`，保留 `isBriefingInFlight()` 拦截。
- **Card 2（P0 · 沙箱 spill 脱敏与只读放行，`66ba078`）**：`sandbox.ts` 在 `spill()` 落盘前通过 `redactValue` 脱敏；允许编码工位只读 `read`/`grep` 自身 `taskTempDir`，`isHardRedline` 仍硬拦截。
- **Card 3 + T1 同步修复（`MECH-008`，`53c97c2` + `4396197`）**：`workflow_save` 强制 `enabled: false, draftedBy: 'agent'`，未启用调用返回 `403`；`4396197` 补齐 `WorkflowRunner.setRecipeEnabled` 并推送 `workflow.recipes.updated` SSE，修复新草稿需 reload 才显示的问题（`cl-ui-workflow-recipes-stale-after-agent-save` 已 `record-fix`）。
- **Card 4（P1 · 去重与只读诊断，`53c97c2`）**：`secretary-context.ts` 对 `[待审未合并改动]` 做快照去重；`src/runtime/doctor.ts` 提供 `static`/`connect` 两档零计费只读体检。

## 验证真值
- **全仓单测**：`DSH_HOME=$(mktemp -d) npx vitest run` → **113 files / 581 passed（0 failed, 0 skipped）**（含 `Card 3 SSE sync` 红绿回归）。
- **构建与护栏**：`pnpm build:app && pnpm typecheck && pnpm build` 退出码 `0`；`pnpm check:guards` 退出码 `0`（`prodFiles=378 (61524 lines)`，测试脚本比 `55.0%`，`MECH-001`–`MECH-008` 通过）。
- **Wave 8 实景烟测（`w8-s1`）**：全 4 会话 `toolDrift=0 / sysDrift=0 / wasteTok=0`，总秘 9 轮命中 **`85.8%`**（对照 Wave 6 `74.6% / toolDrift=5 / wasteTok=13298`）；`[待审未合并改动` 跨轮仅注入 **1 次**；AI 草稿启用前 `403`、启用后门禁跑通；`spill()` 触发 `29253` 字符落盘且零误拦（工人未对 `cmd-*.log` 发起 `read`/`grep`，该放行由单测覆盖）。
- **活体体检（PID `55578`）**：`GET /api/doctor?tier=connect` 返回 `ok: true`（`ok: 8, warn: 0, fail: 0`）。

## 明确不做项
- 拒绝新增 `read_tool_output` 工具 schema、拒绝重写 `sandbox.ts` 为 `shell_process` 后台让渡、拒绝工作流产物卸载子系统、`doctor` 严禁付费 `live` 探针与 `--fix`。

## 下一步（≤ 3 条）
1. 在日常浏览器打开 `:4330` 让总秘新存一条工作流草稿，不刷页面打开治理台目视终验 `workflow.recipes.updated` 即时同步（修复 `4396197` 后尚未重跑真浏览器 Wave）。
2. 按 `.artifacts/swarm/w8-triage.md` 优先推进既有 `T2_heavy_causal` 活跃问题簇（如 `cl-tool-error-ohs-report-bash`）或梳理 `v3-pi-core` 合并前清单。
3. 合并前复跑全仓单测与 `pnpm check:guards` 终验。
