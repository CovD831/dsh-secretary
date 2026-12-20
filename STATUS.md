# STATUS — dsh-secretary v7.9.4 (`v3-pi-core` · OpenHuman 4 卡工程吸收与前缀缓存巩固)

> 更新日期：2026-12-20 ｜ 当前分支：`v3-pi-core`（`904da4e` / `17fd119` → `66ba078` → `53c97c2`）｜ 守护进程：`127.0.0.1:4330`（PID `78437`）

## 当前基线
- **Card 1（P0 · 前缀缓存巩固，`66ba078`）**：`src/trace/recorder.ts` 新增 8 字符 `systemHash`/`toolsHash`；新增 `scripts/audit-prefix-cache.ts`（复盘 `w6-s1` 检出 `toolDrift=5`、`wasteTok=13298`）；`MECH-002` 简化（`BriefingExecutor` 冻结 `tools[]` 不再 hide/restore `task_status`，保留运行时 `isBriefingInFlight()` 拒绝与提示词护栏）。
- **Card 2（P0 · 沙箱 spill 脱敏与只读放行，`66ba078`）**：`src/runtime/sandbox.ts` 在 `spill()` 落盘前用 `redactValue` 脱敏（含首段 `head` 与增量块）；`checkReadonlyToolGuard` 与 `worker-guard.ts`/`worker-pi-exec.ts` 允许编码工位只读 `read`/`grep` 自身 `taskTempDir`，`isHardRedline` 仍硬拦截。
- **Card 3（P1 · `MECH-008` 工作流草稿门禁，`53c97c2`）**：`workflow_save` 创建的配方强制 `enabled: false, draftedBy: 'agent'`；`WorkflowRunner.start` 拒绝未启用草稿并返回 HTTP `403`；新增 `POST /api/workflows/:id/enabled` 与治理台 `待启用草稿` 徽章/`启用` 按钮（旧无 `enabled` 自定义配方保持兼容）。
- **Card 4（P1 · 提醒去重与只读诊断，`53c97c2`）**：`secretary-context.ts` 对 `[待审未合并改动]` 做快照去重（`session_compact` 重置）；新增零计费只读 `src/runtime/doctor.ts`（`static`/`connect` 两档）、`GET /api/doctor` 与 `secretary doctor`。

## 验证真值
- **全仓单测**：`DSH_HOME=$(mktemp -d) npx vitest run` → **113 files / 580 passed（0 failed, 0 skipped）**（含 `tests/v79-openhuman-absorption.spec.ts` 与 `tests/v79-p5-wave4-convergence.spec.ts`）。
- **构建与静态护栏**：`pnpm build:app && pnpm typecheck && pnpm build` 退出码 `0`；`pnpm check:guards` 退出码 `0`（`prodFiles=378 (61518 lines)`，测试脚本比 `54.9%`，`docs/MECHANISM-LEDGER.md` 含 `MECH-001`–`MECH-008` 通过）。
- **活体只读诊断（PID `78437`）**：`node lib/cli.js doctor --tier=connect`（`ok: 8, warn: 0, fail: 0`）、`GET /api/doctor`（`ok: 6, warn: 0, fail: 0`）、`GET /api/doctor?tier=connect`（`ok: 8, warn: 0, fail: 0`）均返回 `ok: true`。

## 明确不做项
- 拒绝新增 `read_tool_output` 工具 schema、拒绝重写 `sandbox.ts` 为 `shell_process` 后台让渡架构。
- 拒绝引入独立工作流产物卸载子系统（避免过度抽象）。
- `doctor` 严禁增加任何付费 `live` 探针或 `--fix` 自动写修复开关。

## 下一步（≤ 3 条）
1. 在新工作树/无头环境运行一轮实景压测或前端烟测，验证运行时前缀零漂移（`tools_drift=0`）、`spill()` 日志只读回溯与 AI 工作流草稿启用交互。
2. 对新跑出的真实会话 trace 运行 `node scripts/audit-prefix-cache.ts` 做前后缓存命中对比验证。
3. 核对并收口 `v3-pi-core` 分支未端事项，准备进入合并评审。
