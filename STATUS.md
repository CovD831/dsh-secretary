# STATUS — dsh-secretary v3 Backend (`v3-pi-core`)

> 更新日期：2026-12-05 ｜ 当前分支：`v3-pi-core`（回滚基线 `v2-superagent` @ `47d0a0b`；v2 WIP 存档分支 `v2-pixel-office-archive` @ `2734a72`）

## 当前基线（M1–M4 纯后端已完成 + 真机模型闭环实测通过）

- **M1 (`fa0bc97`)**：剥离全部 22 个 `@deepseek-ai/*`、Cordis、SuperAgent 工单壳与 PixiJS 像素前端（净删 ~57k 行）；接入 `@earendil-works/pi-coding-agent@1.8.0`（MIT）；保留并解耦 `spine` / `judgement` / `memory` / `rsi` / `workspaces` 五大核心资产；新建 `src/storage/state-store.ts` 与无损轨迹层 `src/trace/`。
- **M2 (`b1ef06f`)**：物理零执行秘书主进程 `src/runtime/secretary-host.ts`（`noTools: 'builtin'` + 6 专用工具）、快慢双轨调度 `src/runtime/workers.ts`（`readonly` 免 Worktree；`coding` 支持 `worktree` / `in-place`）、macOS `sandbox-exec` 写隔离、审批挂起唤醒、BYOK 模型发现/探活正交接口、回环 HTTP+SSE 服务。
- **M3 + M4 (`efdc8a2`)**：三档零阻力热插拔模块 `src/modules/`（`.md`/`SKILL.md`、`.ts`、Sidecar、`DEPOSIT.md` + 渐进准入与故障隔离）；在线 5 指标透明账本、轨迹脱敏采集、With vs Without 配对回放与 `RuleDecisionOracle`（`src/eval/`）；完整组合根 `src/server/app.ts` 与可执行薄 CLI `src/cli.ts`。
- **真机实测与顺序修复 (`52bb867`)**：使用真实外部渠道（`pinhaozhan.vip/v1` + `deepseek-v4.1-flash`）全隔离跑通 BYOK、零执行秘书+轻轨只读、Worktree+`macos-seatbelt`+结单验证、Sidecar 拦截+审批唤醒、在线账本与配对回放；修掉扩展执行顺序（改为 `traceRecorder → 用户模块 → guardExt`，既保 `trace_tool_blocked` 完整 `input` 又免无效审批弹窗）及 `ZodError` 返回 `400`。

## 验证真值与未提交状态

- **验证命令**：
  - `pnpm check`（`tsc --noEmit && vitest run && tsdown`）：退出码 `0` — **16/16 测试文件、185/185 用例全绿**，产物 `lib/index.js` + `lib/cli.js` 构建通过。
  - 真机全链路实测（临时目录已自动清理，零密钥落盘）：5 大环节全部退出码 `0`；修复后复测确认 `no-curl-pipe` 直接拦截违禁 `bash` 零多余审批，被拒 `write` 在 `trace_tool_blocked` 完整保留 `input`。
  - 卫生审计：全部 v3 TS 文件非空行 ≤ 250（硬限 ≤ 300）、注释 ≤ 5.6%（硬限 ≤ 15%）、测试/产品比 30.7%、`@deepseek-ai` 残余 `0`。
- **未提交状态**：仅 `.DS_Store`（未追踪，永不提交）。

## 已证伪 / 明确不做项

- **不做像素游戏前端前置**：M5 直接做零 PixiJS 的极简单入口 Web 聊天工作台（详案见 `docs/m5-minimal-web-plan.md`）。
- **不做 DSH/Cordis 耦合补丁**：主进程完全脱离 `@deepseek-ai/*` 与 `cordis.patch.yml`。
- **不做黑盒收益函数 / 自动熔断**：在线账本只给透明 5 指标与 `keep | watch | prune_candidate` 建议，由老板拍板。
- **暂不提前上重型决策模型微调**：先靠 `RuleDecisionOracle` + M0 积累 ≥ 300 条真实样本后再无缝切换 `DecisionOracle`。
- **暂不接飞书**：飞书薄适配器延后至 M5 极简 Web 稳定之后的 M6。

## 下一步（≤ 5 条）

1. **执行 M5 极简 Web 单入口前端**（完整详案：[docs/m5-minimal-web-plan.md](docs/m5-minimal-web-plan.md)）：
   - 先做 M5.0 后端微补口（`POST /api/chat/abort` + 并发防重、只读轻轨提示词提速、`POST /api/modules/playbook`、`src/server/web-static.ts` 同端口托管）。
   - 再做零外部依赖 Vanilla ESM 前端（单列主对话流 + 内嵌审批/交付卡 + 3 个右侧按需抽屉：任务/轨迹、模块/评估账本、BYOK/工作区设置）。
   - 最后在隔离实例上跑真浏览器 6 条端到端验收路径与 `pnpm check`。
2. **补充高频个人工作流模块**：通过新界面沉淀 2–3 条常用 `.md` / Sidecar 规则并攒出首批真实 `eval/cases/` 黄金轨迹。
3. **M6（待 M5 狗食稳定后）**：挂接飞书薄适配器与基于真实 M0 样本的 `TemperatureScaler` / `DecisionOracle` 校准升级。
