# STATUS — dsh-secretary (`v3-pi-core` · v8.14 `[MECH-045]` 与 Wave 17–18 纯国模全链路已验证)

> 更新日期：2026-12-27 ｜ 基线提交：`096df62`（`v3-pi-core`，含 `e5077f0` + `096df62` `[MECH-045]`）｜ 产物：`lib/` 与 `app/dist/` 已构建

## 当前基线（`[MECH-042]`–`[MECH-045]`）
- **`[MECH-042]`–`[MECH-044]`（`91e8894`）**：Tailscale 回环只读探针与跨机一键联动、Gitee/禅道连接器预设与 `ticket-to-pr` 配方、R0 防假绿沉淀与 `browser-check` 无损红框截图已并入主线。
- **Wave 17 缺陷闭环簇 1（`e5077f0`）**：`worker-guard.ts` 在 `stopReason === 'error' | 'aborted'` 时跳过 `agent_before_settle` `verifyCommands` 消除 429 后伪 `verify_failed` 并发雪崩；`profiles.ts` 与 `workflows/runner.ts` 区分显式 `pinnedModel` 并令 `reviewer` 预设对齐 `settings.models.reviewer`；`worker-pi-exec.ts` 移除 `turns <= 1` 脆弱条件以稳健触发已配 `roleCfg.fallback`。
- **`[MECH-045]` 三态诚实结单（`096df62`）**：`pi-driver-helpers.ts` / `pi-driver.ts` 捕获 `message_end` `stopReason === 'error'|'aborted'` 与 `auto_retry_end` 失败，杜绝 `PiDirectDriver` 流式出错假绿 `idle/completed`；`worker-guard.ts` / `worker-pi-exec.ts` 在老板拒绝 `tool_approval` 且零补丁落盘时跳过无意义复核，以 `finishFailed` 诚实结单。

## Wave 17–18 纯国模实测与仓门实证（隔离 `DSH_HOME=$(mktemp -d)`）
- **Wave 17 全量 6 槽（`pinhaozhan` 国模 + 本机 CLI）**：510 M0 事件，全局缓存命中 **83.0%**，总费用 **\$0.5708**；除闭环修复 4 个 T1 根因外，2 项 T2（`cl-tool-blocked-ls`、`cl-tool-error-mini-app-bash`）经只读取证确认为预期护栏/TDD 正常行为；13 项单次 UI/边界问题按纪律留存 `Observing`。
- **Wave 18 回归 4 槽（Slots 1, 2, 4, 6，零手动改配置）**：428 M0 事件，全局缓存命中 **85.9%**，总费用 **\$0.6677**，**4 个已修簇全部 0 复发（`reopenedCount = 0`）**；实证 `Doubao-Seed-2.0-Code`/`minimax-m4` 502/503 自动回落 `glm-5.4`/`kimi-k3.1-pro`、`adversarial_review` 准确路由 `deepseek-v4.1-flash`、`domestic-pi` 上游错诚实 `error`、拒批零改码诚实 `failed`、257 个脱敏面零明文泄露。
- **仓规 / 构建 / 全量单测**：`pnpm build && pnpm build:app` 退出码 `0`；`pnpm check:guards` 退出码 `0`（`prodFiles=536 (90168 lines) | test+scripts=198 (53441 lines, 59.3%)`）；`pnpm typecheck` 退出码 `0`；`DSH_HOME=$(mktemp -d) npx vitest run` 退出码 `0` — **186/186 测试文件、915/915 用例全绿（65.15s）**。
- **未提交脚手架**：工作树仅保留 Wave 17–18 准备文件 `scripts/swarm-dogfood-harness.ts`、`scripts/w17-sandbox-helpers.ts`、`scripts/eval-packs/w17-domestic-matrix.json`（含隔离 Vault 复制、`'manual'` 归一与 `MatrixRoleModel.fallback` 辅助支持）。

## 已证伪 / 明确不做项
- 拒绝将 `resolveRoleFallbackModel` 在未配置 `fallback` 时静默跨模型替代直接改码（违背 `[MECH-016]`，已整理为 `human_spec_ruling` 待拍板）。
- 拒绝未经多轮复现对 Wave 17–18 单次 `Observing` 项（含 macOS Seatbelt `sun_path > 103B` 等）做表象修补；晨报见 `.artifacts/swarm/w17-overnight-summary.md`。

## 下一步（≤ 5 条）
1. 审阅 `.artifacts/swarm/w17-overnight-summary.md`，就 3 项 `human_spec_ruling`（无配置 `fallback` 策略、只读 Auto-Think 升档阈值、`workflow.gate` 推荐极性）拍板定规。
2. 决定是否将未提交的 3 个 Wave 17 harness 准备脚本按独立 commit 纳入仓内版本控制。
3. 视 `Observing` 后续复现频率，优先排查高频卡点（macOS Seatbelt `taskTempDir` `sun_path` 103B 上限、`write` 工具覆盖已追踪文件的合成 diff、`secretary` 派发 `browserCheck` 与沙箱进程回收冲突）。
