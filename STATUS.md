# STATUS — dsh-secretary v3 (`v3-pi-core`)

> 更新日期：2026-12-08 ｜ 当前分支：`v3-pi-core`（回滚基线 `v2-superagent` @ `47d0a0b`；v2 WIP 存档分支 `v2-pixel-office-archive` @ `2734a72`）

## 当前基线（Plan A 阶段 1–3 全闭环收口，端到端实测通过）

- **M1–M5.4 & Plan A 阶段 1–2 (`fa0bc97`..`1f31271`)**：`@earendil-works/pi-coding-agent@1.8.0` 底座、物理零执行秘书、双轨 Worker、`macos-seatbelt` 沙箱、7 层 Git 记忆、M0 事件脊、14 套内置 `deposits/`、在线 5 指标账本、v3 M0→RSI 1-hop 聚类分档与极简编辑风 Vanilla ESM 前端全部合入。
- **外部播种自测 R1 → R2 A/B 收口（`e079c0e`、`dff5cb9`、`202a30c`）**：全栈 `glm-5.3-flash` 15 场景复测将正常结单率从 `18.2%` 拉至 `63.6%`、盲测通过率 `54.5% → 72.7%`、真红绿 `36.4% → 72.7%`，零落盘与口头假派发清零。
- **Plan A 阶段 3 异上下文对抗验证原语与可靠性加固（`549c67e` + 本次提交）**：
  1. **结单前异上下文对抗 diff 复核核**（[isolated-verifier.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/isolated-verifier.ts)，219 非空行）+ 接活内置 `verify.diff-review`（[deposit-runtime.ts](file:///Users/abab/Desktop/dsh-secretary/src/modules/deposit-runtime.ts) 等，可执行内置 Deposit 5→6，默认 `observe` 接受 M0 账本考核，低风险 `fast` 改动 21ms 零 LLM 开销跳过）。
  2. **真实守护进程端到端退回返工闭环实证（`glm-5.3-flash`）**：开启 `verify.diff-review = active` 跑 `C5` 刻意漏接 `worker-guard.ts` 现场——结单前被异上下文审阅精准拦截（`[critical] sandbox.ts:132 / worker-guard.ts:80`，M0 实录 `effectCount=1, denyCount=1`）并触发 `continue: true` → Worker 依证据自动返工补接 `worker-guard.ts` 与测试 → **盲测 `c5.blind.spec.ts` PASS + 机械翻面 `true_red_green`**；另在 `T07` 真绿现场实测 `approve → allow`（0 误拦）。
  3. **TaskRunner 诚实错误与断流恢复加固**（[workers.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/workers.ts)、[worker-guard.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/worker-guard.ts)、[briefing-prompts.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/briefing-prompts.ts)、[secretary-host.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/secretary-host.ts)）：修复 `TaskRunner` 漏接 `message_end(stopReason='error')` 导致中途断流假报 `completed` 的漏洞，遇瞬时 SSE 断流给 1 次有界续跑、持续失败诚实 `failed`；`briefing` 通道增 1 次瞬时断流重放；`detectHallucinatedDispatch` 补齐「发出决策卡」措辞；只读第 8 轮 `readonly_wrapup_nudge` 两次实测均救活第 9 轮完整交卷；编码纪律明文禁 `| tail` / `sandbox-exec` / `git archive` 手工实验。

## 验证真值与未提交状态

- **全量类型、单测与构建**：`pnpm check` 退出码 `0` — **23/23 测试文件、231/231 用例全绿**，`tsdown` 构建通过。
- **体量红线**：全部修改/新建产品 TS 文件非空行 ≤ `298`（`workers.ts` 297、`isolated-verifier.ts` 219）、注释占比 ≤ `2.0%`（≤ 15%）；受保护核心目录（`src/judgement|spine|memory|rsi|workspaces`）零改动。
- **未提交状态**：提交后仅保留未追踪 `.DS_Store`（永不提交）。

## 已证伪 / 明确不做项

- **不做像素游戏前端 / React+Vite 重壳**：保持零依赖 Vanilla ESM 同端口托管。
- **不做在线自由涌现 / 硬编码双 Worker 强制税**：`verify.diff-review` 默认 `observe` 入账本考核，`fast` 改动零 LLM 开销。
- **严禁 AI 自编题自扮演老板灌水 `bossRejectCount`**：机械真值由外部历史盲测与双向翻转裁判，主观品味由老板抽检校准。

## 下一步（≤ 5 条）

1. **开启日常真实使用 / 或按需再跑一轮完整 Batch 2 外部历史盲测**（检验加固后的全量结单率与长期记忆 Dreamer/RSI 演进）。
2. **评估内置 `verify.command-contract` / `verify.rerun` 晋级至 `active/enforce`**（待后续账本数据确认 0 误拦后由老板一键切档）。
3. **阶段 4 多端 IM 适配（放最后）**：待核心研发体验打磨满意后，再接入统一薄 IM 通道（微信 / QQ / 飞书）。
