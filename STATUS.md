# STATUS — dsh-secretary v3 (`v3-pi-core`)

> 更新日期：2026-12-07 ｜ 当前分支：`v3-pi-core`（回滚基线 `v2-superagent` @ `47d0a0b`；v2 WIP 存档分支 `v2-pixel-office-archive` @ `2734a72`）

## 当前基线（Batch 1 基线实测完成 + 3 处高 ROI 运行时短板收口）

- **M1–M5.4 & Plan A 阶段 1–2 (`fa0bc97`..`1f31271`)**：`@earendil-works/pi-coding-agent@1.8.0` 底座、物理零执行秘书、双轨 Worker、`macos-seatbelt` 沙箱、7 层 Git 记忆、M0 事件脊、14 套内置 `deposits/`、在线 5 指标账本、v3 M0→RSI 1-hop 聚类分档与极简编辑风 Vanilla ESM 前端全部合入。
- **Pilot + Batch 1 外部播种基线实测（`e079c0e`、`dff5cb9` + 本次提交）**：
  - 全链路 `glm-5.3-flash` 完成 Batch 1 全量 15 场景（11 盲测历史工单 + 4 控制面混沌）：5/5 测试仓主目录 `CLEAN`（100% `worktree` 隔离）、0 次 `maxTaskTokens` 误熔断、**假绿率 `0/11 (0%)`**、盲测通过率 `6/11 (54.5%)`、机械真红绿 `4/11 (36.4%)`，但正常结单率仅 `2/11 (18.2%)`；RSI 从 652 条 M0 事件中真实涌现出 `verify.changed-paths` `prune_candidate` 与 `src/policy.ts` 6 节点 1-hop `T2_heavy_causal` 提案（严格 `autoInstall: false`）。
  - 基于实证结论**暂缓 Stage 3 独立上下文验证核**，优先收口 Batch 1 暴露的 3 处腰部短板：
    1. **秘书口头假派发事后硬校验**（[briefing-prompts.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/briefing-prompts.ts)、[task-briefing.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/task-briefing.ts)）：`detectHallucinatedDispatch` 检测“文字声称已派发/立即执行但当轮 0 动作工具调用”，触发 `chat.retry` 并单次自动追发硬纠偏提示。
    2. **编码 Worker 防只读空转与收尾超时**（[worker-guard.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/worker-guard.ts)、[workers.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/workers.ts)、[providers.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/providers.ts)）：通过 Pi `turn_end` 边界钩子在连续探索 `10/16` 轮且零修改时注入 `coding_edit_nudge` 转向提醒；编码纪律明确短思考增量落刀、禁翻 `node_modules/`、定向单测优先且禁手工 `git stash` 翻面；合规接口默认 `maxTokens` 收敛为 `6144`（并已实测 `pinhaozhan` 不对 reasoning 强制生效 `max_output_tokens`）。
    3. **内置 `verify.changed-paths` 按显式声明启用**（[deposit-runtime.ts](file:///Users/abab/Desktop/dsh-secretary/src/modules/deposit-runtime.ts)、[bindings.ts](file:///Users/abab/Desktop/dsh-secretary/src/modules/bindings.ts)、[loader.ts](file:///Users/abab/Desktop/dsh-secretary/src/modules/loader.ts)、[app.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/app.ts)、[secretary-host.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/secretary-host.ts)、[workers.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/workers.ts)）：透传 `declaredPaths` 至 `buildDepositExtension`，仅工单显式申报路径时触发 `evaluateChangedPaths`，不破坏 `src/judgement/` 三态诚实契约，根除无申报工单刷屏 `unmeasured(shell-blind)`。

## 验证真值与未提交状态

- **全量类型、单测与构建**：`pnpm check` 退出码 `0` — **22/22 测试文件、220/220 用例全绿**，`tsdown` 构建通过。
- **体量红线**：全部修改产品 TS 文件非空行 ≤ `295`（≤ 300）、注释占比 ≤ `2.0%`（≤ 15%）。
- **未提交状态**：提交后仅保留未追踪 `.DS_Store`（永不提交）。

## 已证伪 / 明确不做项

- **暂缓 Stage 3 独立验证核（`src/runtime/isolated-verifier.ts`）**：Batch 1 实测假绿率 `0/11`、自报绿盲测失败率 `0/2`，在结单率拉上 `≥ 70%` 前落地只增时延与 Token 税。
- **不做像素游戏前端 / React+Vite 重壳**：保持零依赖 Vanilla ESM 同端口托管。
- **不做在线自由涌现 / 扁虫动态裂变 / 硬编码双 Worker**：机制进内核，策略走可选内置 Deposit 并入 M0 账本考核。
- **严禁 AI 自编题自扮演老板灌水 `bossRejectCount`**：机械真值由外部历史盲测与双向翻转裁判，主观品味由老板 5 分钟抽检单校准。

## 下一步（≤ 5 条）

1. **执行 Batch 1-R2 复测（11 盲测 + 4 混沌，含 C1 侦察后 `ask_boss` 与 C3 双探针修正）**：A/B 验证结单率是否从 `18.2%` 拉上 `≥ 70%`、口头假派发清零、`verify.changed-paths` 不再刷 `prune_candidate`。
2. **根据 Batch 1-R2 假绿与盲测漏杀率决定 Stage 3 启停**：仅当新基线假绿/漏杀 ≥ 15% 时才以低开销/opt-in 形态引入 `isolated-verifier.ts`。
3. **阶段 4 多端 IM 适配**：待 Batch 1-R2 验收收口后接入统一薄 IM 通道（微信 / QQ / 飞书）。
