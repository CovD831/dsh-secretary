# STATUS — dsh-secretary v3 (`v3-pi-core`)

> 更新日期：2026-12-07 ｜ 当前分支：`v3-pi-core`（回滚基线 `v2-superagent` @ `47d0a0b`；v2 WIP 存档分支 `v2-pixel-office-archive` @ `2734a72`）

## 当前基线（阶段 1–2 完成 + 阶段 3 方案落盘 + 外部播种 Pilot 实测收口 7 处底座窄腰）

- **M1–M5.4 & Phase A/B & Plan A 阶段 1–2 (`fa0bc97`..`1f31271`)**：`@earendil-works/pi-coding-agent@1.8.0` 底座、物理零执行秘书、双轨 Worker、`macos-seatbelt` 沙箱、7 层 Git 记忆、M0 事件脊、14 套内置 `deposits/`、在线 5 指标账本、v3 M0→RSI 1-hop 聚类分档与极简编辑风 Vanilla ESM 前端全部合入。
- **阶段 3 设计与外部播种自测台（`e079c0e` + 本次提交）**：
  - [stage3-verification-and-dogfood-plan.md](file:///Users/abab/Desktop/dsh-secretary/docs/stage3-verification-and-dogfood-plan.md) 锁定阶段 3 边界：**内核只补极薄结单前异上下文验证原语，策略作为可选内置 Deposit 接受 `ModuleLedger` 淘汰考核；AI 自测采用外部 Git 历史盲测（70%）+ 混沌剧本（30%）+ 老板 5 分钟品味抽检（10%）**。
  - 经 3 轮真实守护进程 Pilot（`deepseek-v4.1-flash` 与 `glm-5.3-flash`，跨 TS/Vitest 与 Python/pytest 两仓）实测，定位并收口 **7 处单测未覆盖的底座窄腰**：
    1. **预算计费口径**（[worker-guard.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/worker-guard.ts)、[workers.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/workers.ts)）：`computeBillableTaskTokens` 排除每轮重复累加的 `cacheRead`，失败任务保留 `tokens` 遥测，编码模式加入分段读节流与果断修改约束。
    2. **Worktree 隔离硬锁**（[secretary-tools.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/secretary-tools.ts)）：移除秘书 `run_task` 的 `editMode` 覆盖权，实测 Worktree 隔离合规率 `20% → 100%`（所有主仓 `CLEAN`）。
    3. **跨会话简报纪元隔离**（[task-briefing.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/task-briefing.ts)、[secretary-host.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/secretary-host.ts)）：`resetSessionEpoch()` 彻底清空并拦截旧会话任务/裁决串单（`3 次 → 0 次`）。
    4. **上游错误透出与遗留包名**（[briefing-prompts.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/briefing-prompts.ts)、[paths.ts](file:///Users/abab/Desktop/dsh-secretary/src/infra/paths.ts)）：Pi `stopReason='error'` 明确抛 `502` 不再洗白为空回复；`packageRoot()` 兼容 `dsh-secretary`。
    5. **推理档位实生效与只读接力**（[providers.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/providers.ts)、[workers.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/workers.ts)、[secretary-host.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/secretary-host.ts)、[briefing-prompts.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/briefing-prompts.ts)）：新增 `inferModelReasoning` 解决 BYOK 拉取模型缺失 `reasoning` 标志导致 `thinkingLevel` 静默失效的根因，默认档位收口 `'low'` 并放开只读侦察完成后的编码接力；`glm-5.3-flash` 在 `T02` 首次端到端通过未见盲测与撤修复双向翻转（`true_red_green`）。

## 验证真值与未提交状态

- **全量类型、单测与构建**：`pnpm check` 退出码 `0` — **22/22 测试文件、217/217 用例全绿**，`tsdown` 构建通过。
- **体量红线**：全部修改产品 TS 文件非空行 ≤ `294`（≤ 300）、注释占比 ≤ `4.5%`（≤ 15%）。
- **未提交状态**：提交后仅保留未追踪 `.DS_Store`（永不提交）。

## 已证伪 / 明确不做项

- **不做像素游戏前端 / React+Vite 重壳**：保持零依赖 Vanilla ESM 同端口托管。
- **不做在线自由涌现 / 扁虫动态裂变 / 硬编码双 Worker**：机制进内核（薄原语），策略走可选内置 Deposit 并入 M0 账本接受淘汰。
- **严禁 AI 自编题自扮演老板灌水 `bossRejectCount`**：机械真值由外部历史盲测与双向翻转裁判，主观品味由老板 5 分钟抽检单校准。

## 下一步（≤ 5 条）

1. **执行完整 Batch 1 基线自测（10 盲测历史单 + 5 混沌剧本，全栈 `glm-5.3-flash`）**：产出首批真实 M0 轨迹、盲测通过率、假绿率与 5 分钟老板抽检单。
2. **基于 Batch 1 实证数据落地阶段 3 最小原语**：实现 `src/runtime/isolated-verifier.ts`（≤ 220 行）并接活 `verify.diff-review` 与 `verify.adversarial-flip`（默认 `observe`），用同批盲测单做 A/B 对照。
3. **治理内置 `verify.changed-paths` 高 `unmeasured` 率**：根据 Batch 1 账本数据决定仅在显式申报变更路径时触发。
4. **阶段 4 多端 IM 适配**：待阶段 3 A/B 收口后接入统一薄 IM 通道（微信 / QQ / 飞书）。
