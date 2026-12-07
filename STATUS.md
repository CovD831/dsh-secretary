# STATUS — dsh-secretary v3 (`v3-pi-core`)

> 更新日期：2026-12-07 ｜ 当前分支：`v3-pi-core`（回滚基线 `v2-superagent` @ `47d0a0b`；v2 WIP 存档分支 `v2-pixel-office-archive` @ `2734a72`）

## 当前基线（Batch 1-R2 验收过线 + Plan A 阶段 3 异上下文验证原语落地）

- **M1–M5.4 & Plan A 阶段 1–2 (`fa0bc97`..`1f31271`)**：`@earendil-works/pi-coding-agent@1.8.0` 底座、物理零执行秘书、双轨 Worker、`macos-seatbelt` 沙箱、7 层 Git 记忆、M0 事件脊、14 套内置 `deposits/`、在线 5 指标账本、v3 M0→RSI 1-hop 聚类分档与极简编辑风 Vanilla ESM 前端全部合入。
- **外部播种自测 R1 → R2 A/B 收口（`e079c0e`、`dff5cb9`、`202a30c`）**：
  - 全链路 `glm-5.3-flash` 跑完两轮 15 场景基线（11 历史盲测 + 4 控制面混沌）：正常结单率 **`18.2% (2/11) → 63.6% (7/11)`**，盲测通过率 **`54.5% (6/11) → 72.7% (8/11)`**，机械真红绿 **`36.4% (4/11) → 72.7% (8/11)`**；零落盘（`4→0`）、口头假派发（`1→0`）与 `verify.changed-paths` `prune_candidate` 噪音全部清零；5 测试仓 100% `worktree` 洁净。
  - R2 首次捕获 1 例「自测真红绿却漏接主入口」真实样本（`C5`：改了 `sandbox.ts` 却忘接 `worker-guard.ts` `readonly` 早退分支），为阶段 3 异上下文审阅提供了直接实证。
- **Plan A 阶段 3 最小内核原语与两处 R2 顺手短板收口（本次提交）**：
  1. **结单前异上下文对抗 diff 复核核**（[isolated-verifier.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/isolated-verifier.ts)，219 非空行）：`classifyDiffRiskTier`（`fast` 零开销跳过，`≥2` 代码文件 / `≥30` 行 / 核心守卫路由文件升档 `elevated`）、`parseDiffReviewOutcome`（三态诚实，畸形输出必返 `parse-failed`）、`runIsolatedDiffReview`（`SessionManager.inMemory` 零历史只读 Pi 会话 + `checkReadonlyToolGuard` 防越界 + 120s / 6 轮 / 100k billable Token 硬熔断 + 末 2 轮收口提醒）。
  2. **接活内置 `verify.diff-review`（默认 `observe`）**（[deposit-runtime.ts](file:///Users/abab/Desktop/dsh-secretary/src/modules/deposit-runtime.ts)、[bindings.ts](file:///Users/abab/Desktop/dsh-secretary/src/modules/bindings.ts)、[loader.ts](file:///Users/abab/Desktop/dsh-secretary/src/modules/loader.ts)、[workers.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/workers.ts)、[secretary-host.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/secretary-host.ts)、[app.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/app.ts)）：可执行内置 Deposit 由 5 增至 6（`host_scope_only` 降至 8），`gitWorktreeDiffSummary` 补齐未跟踪新源码文件行数统计，`active/enforce` 最多 2 轮退回后升级防无限重审。
  3. **只读收尾与反管道吞错纪律**（[worker-guard.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/worker-guard.ts)）：只读 Worker 第 8 轮注入 `readonly_wrapup_nudge` 防 10 轮空手熔断；编码提示明文禁止 `| tail` / `| head` / `; echo` 吞掉验证命令退出码。
  4. **真实现场双向验证（`glm-5.3-flash`）**：直接运行 `runIsolatedDiffReview + evaluateDiffReview` 复测 Batch 1-R2 真案——`C5` 77s 精准揪出 `worker-guard.ts:80-81` 未接线并判 **`critical → deny`**；`T07` 95s 验证主调用链完备并判 **`approve → allow`**（0 误拦）。

## 验证真值与未提交状态

- **全量类型、单测与构建**：`pnpm check` 退出码 `0` — **23/23 测试文件、229/229 用例全绿**（含独立验证官隔离红绿翻面双红复核），`tsdown` 构建通过。
- **体量红线**：全部修改/新建产品 TS 文件非空行 ≤ `298`（`isolated-verifier.ts` 为 `219` ≤ 220）、注释占比 ≤ `2.0%`（≤ 15%）、测试/产品代码比 `37%`（≤ 100%）；受保护核心目录（`src/judgement|spine|memory|rsi|workspaces`）零改动。
- **未提交状态**：提交后仅保留未追踪 `.DS_Store`（永不提交）。

## 已证伪 / 明确不做项

- **不做像素游戏前端 / React+Vite 重壳**：保持零依赖 Vanilla ESM 同端口托管。
- **不做在线自由涌现 / 硬编码双 Worker 强制税**：`verify.diff-review` 默认 `observe` 接受 M0 5 指标账本考核，低风险 `fast` 改动零 LLM 开销。
- **严禁 AI 自编题自扮演老板灌水 `bossRejectCount`**：机械真值由外部历史盲测与双向翻转裁判，主观品味由老板抽检校准。

## 下一步（≤ 5 条）

1. **开启 `verify.diff-review=active` 跑定向 A/B 对照（含 `C5` + `C1` + `T01`/`T04`/`T08`）**：实测异上下文退回返工能否直接把 `C5` 修绿、验证 `C1` 第 8 轮收尾后顺利发 `ask_boss`。
2. **评估是否按 RSI 建议将 `verify.command-contract` / `verify.rerun` 晋级至 `enforce`**（结合 `| tail` 约束生效后的 R3 账本数据决策）。
3. **阶段 4 多端 IM 适配**：待阶段 3 A/B 验收收口后接入统一薄 IM 通道（微信 / QQ / 飞书）。
