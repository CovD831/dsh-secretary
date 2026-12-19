# STATUS — dsh-secretary v7.9.2 (`v3-pi-core` · Wave 5 修复、机制账本与 Wave 5.1 实测收敛)

> 更新日期：2026-12-20 ｜ 当前分支：`v3-pi-core`（`c4b8f09` + `dc5ef39`；本地 `:4330` 守护进程 PID `72503` 已按最新构建重启生效）

## 当前基线

- **机制账本、仓卫与脱敏轨迹归档**（`c4b8f09`，`docs/MECHANISM-LEDGER.md` `MECH-001`–`MECH-007`）：
  - 确立「快修 4 条件 vs T2 双会话反实验 + 观察期 + Hub 过滤聚类 + 问题簇状态机」；`scripts/swarm-dogfood-harness.ts collect` 自动调用 `swarm-dogfood-archive.ts` 对 `m0/`、`sessions/`、`server.log` 与 `state.sqlite` 脱敏归档并滚动保留近 10 波；`pnpm check:guards` 守卫单文件行数、注释率、测试比与内联样式/硬编码色值。
- **Wave 5 十项问题修复闭环**（`dc5ef39`，25 文件；见 `tests/v79-w5-*.spec.ts`）：
  - **运行与验收门**（`MECH-006`）：`process-control.ts` / `sandbox.ts` 限定仅非隔离宿主机禁止读 `.env`（放行临时工作树内脚本检查），`acceptance-freeze.ts` / `worker-guard.ts` 将沙盒 `EPERM` 诚实降级为 `[unmeasured:sandbox-eperm]` 不触发假 `verify_failed`；`thread-store.ts` 与 `TimelineList.tsx` 收敛重启单条断流横幅与总秘 `【中断】` 回执。
  - **记忆隔离与 UI 人话收敛**（`MECH-007`）：`dreamer-llm.ts` / `dreamer-helpers.ts` 注入已知工作区目录、清零 `workspace:default` 并拦截 M3→M2 跨层泄露；`RulingDock.tsx` 改 `工作流门禁` + `拍板放行 / 中止流水线`；`SecretaryDeliveryBar.tsx` 持久可关闭冲突横幅；`TaskDetailPanel.tsx` / `TaskDiffTab.tsx` 切卡防闪；`mobile.css` 修复 390px 治理弹窗横滑；`ModulesTab.tsx` / `ModuleCard.tsx` / `declarative.ts` 简洁模式去技术术语。

## 验证真值

- **全量构建与单测（`dc5ef39` 同源产物）**：`pnpm check:guards` 过（`prodFiles=377 / 61273 行`，`test+scripts=54.2%`）；`pnpm build:app && pnpm typecheck && pnpm build` 退出码 `0`；`DSH_HOME=$(mktemp -d) npx vitest run` **112/112 文件、573/573 用例全过**。
- **Wave 5.1 两路并行真实浏览器复测（Wave 6：158 M0 / Cache 73% / `$0.0754`）**：
  - **已实证通关（8/10 完全通过 + 2 项主干收敛）**：Fix #1（Seatbelt + 验收无 `EPERM`/假 `verify_failed`）、Fix #2（`/w51-smoke` `工作流门禁`）、Fix #3（持久可关闭 `.sec-delivery-err` + 干净 Git）、Fix #4（Diff 切换零串卡 + 干净合入 `23c019f`）、Fix #5（总秘 `【中断】` 回执 + 跳转）、Fix #6（直连工位重启单横幅，0 重复状态条）、Fix #7（390px 治理弹窗横滑且关闭键 `369 <= 390`）、Fix #9（`m2/profile.md` 零跨层泄露）、`0 workspace:default`、M3 改口干净作废与 `0` M6 假冲突；`collect` 在 `w6-s1`（9 文件）/`w6-s2`（7 文件）完成归档且 `RAW_SECRET_HITS=0`。
  - **Wave 5.1 新暴露 4 项待收口尾项（已入 `triage`，未盲改热修）**：
    1. `T2_heavy_causal`（`reopened=1`）：`src/memory/dreamer-helpers.ts:66` `shouldDropM2CrossLayerLeak` 仅过滤 `layer==='m2'` 放行了 `m1`，致 `dsh-secretary` Turn 2 Escape 规则滑入 `global m1/modal-escape-rule.md`。
    2. `Observing` 文案 3 项：13/14 内置 `DEPOSIT.md` 标题为英文 ID 致 `ModuleCard` 简洁模式标题仍显 `verify.*`；`RulingDock` 摘要与 `MemoryTab.tsx:201` 仍露出字面 `**` / `` `...` ``。

## 明确不做项

- `triage` 中 `ohs-report` 外部样本仓缺失环境（`.venv` / 原始样本）失败簇不在本仓强改或洗白；不触碰 `~/.dsh` 与远端 `git push`；不在睡眠收口阶段未经反实验热修 `T2` 项。

## 下一步（≤ 3 条）

1. **走 T2 双会话反实验修 `src/memory/dreamer-helpers.ts` 的 M3→M1 跨层拦截**（把项目级规则拦截从 `m2` 扩至全局 `m1/m2` 并补回归测试）。
2. **确认或按 T1 收敛 3 项 `Observing` UI 文案尾项**（`DEPOSIT.md` 展示名、`RulingDock` 粗体剥离、`MemoryTab` 反引号渲染）。
3. **确认无阻塞后按指令推送 `v3-pi-core` 远端分支**。
