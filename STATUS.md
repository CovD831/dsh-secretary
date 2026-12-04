# STATUS — dsh-secretary v3 Backend (`v3-pi-core`)

> 更新日期：2026-12-04 ｜ 当前分支：`v3-pi-core`（回滚基线 `v2-superagent` @ `47d0a0b`；v2 WIP 存档分支 `v2-pixel-office-archive` @ `2734a72`）

## 当前基线（M1–M4 纯后端重构已完成）

- **M1 (`fa0bc97`)**：剥离全部 22 个 `@deepseek-ai/*`、Cordis、SuperAgent 工单壳与 PixiJS 像素前端（净删 ~57k 行）；接入 `@earendil-works/pi-coding-agent@1.8.0`（MIT）；保留并解耦 `src/spine/`、`src/judgement/`、`src/memory/`、`src/rsi/`、`src/workspaces/` 五大核心资产；新建 `src/storage/state-store.ts` 与无损双层轨迹层 `src/trace/`。
- **M2 (`b1ef06f`)**：实现物理零执行秘书主进程 `src/runtime/secretary-host.ts`（`noTools: 'builtin'` + 6 专用工具）、快慢双轨调度 `src/runtime/workers.ts`（只读轻轨免 Worktree / 编码重轨可选 `worktree` 或 `in-place`）、macOS `sandbox-exec` 写边界隔离 `src/runtime/sandbox.ts`、审批挂起唤醒 `src/runtime/rulings.ts`、BYOK 模型发现/探活正交接口 `src/runtime/providers.ts`、回环 HTTP+SSE 服务 `src/server/http-server.ts`。
- **M3 + M4 (`efdc8a2`)**：
  - 开放插入点三档热插拔模块 `src/modules/`：支持 `.md`/`SKILL.md`、单文件 `.ts`（Pi/jiti 隔离加载）、跨语言 Sidecar（stdin/stdout JSON 或本地 HTTP）与严格 `DEPOSIT.md`；带故障隔离、三态 `unmeasured` 与渐进准入（`shadow`/`observe`/`active` 零阻力，`enforce` 强制校验红绿 `cases/`）。
  - 务实评估器与决策模型预留口 `src/eval/`：在线 5 指标透明账本（`GET /api/eval/ledger`）、真实轨迹脱敏采集（`POST /api/eval/capture`）、With vs Without 配对离线回放（`POST /api/eval/replay`，复用 RSI Bootstrap CI）、`RuleDecisionOracle`（已接 `TemperatureScaler` 并向 M0 写 `decision.oracle_scored` / `gate.calibrated_pre_screen`）。
  - 完整组合根 `src/server/app.ts`（`createBackendApp`）与可执行薄 CLI `src/cli.ts`（构建产物 `lib/cli.js`）。

## 验证真值与未提交状态

- **验证命令**：
  - `pnpm check`（`tsc --noEmit && vitest run && tsdown`）：退出码 `0` — **16/16 测试文件、185/185 用例全绿**（含 35 条老板记忆黄金集、macOS Seatbelt 沙箱红绿测试、M2/M3/M4 端到端全链路）。
  - 编译态 `lib/cli.js` 实测：`serve --port=0` 启动 + `modules` / `eval` 子命令联调退出码 `0`。
  - 卫生审计：全部 30 个 v3 TS 文件非空行 ≤ 250 行（硬限 ≤ 300）、注释占比 ≤ 5.6%（硬限 ≤ 15%）、测试/产品行数比 30.7%（硬限 ≤ 100%）、`@deepseek-ai` 残余引用 `0`。
- **未提交状态**：仅 `.DS_Store`（未追踪，永不提交）；无未提交源码改动。

## 已证伪 / 明确不做项

- **不做像素游戏前端前置**：先用真实日常任务狗食后端，再挂极简 Web 聊天壳（状态/预览/接管三层渐进视图）。
- **不做 DSH/Cordis 耦合补丁**：主进程不再依赖 `@deepseek-ai/*` 或 `cordis.patch.yml`。
- **不做黑盒收益函数 / 自动熔断**：在线账本只给透明 5 指标与 `keep | watch | prune_candidate` 建议，留给老板拍板。
- **暂不提前上重型决策模型（Jev / OpenJev）微调**：先靠 `RuleDecisionOracle` + M0 天然标签跑出 ≥ 300 条真实样本，再以零改接口方式替换 `DecisionOracle` 实现。
- **暂不把 M1–M4 强接飞书**：飞书薄适配器待 Web 最小前端与真实狗食稳定后再挂接同一 HTTP+SSE API。

## 下一步（≤ 5 条）

1. **真实 BYOK 狗食验收**：运行 `node lib/cli.js serve`，通过 `PUT /api/providers/<id>` 接入真实模型与一个本地 Git 仓，实际跑通问答、只读诊断、原地/Worktree 改码、审批拍板与 `secretary eval` 账本。
2. **极简 Web 聊天壳（M5）**：基于已锁定的回环 HTTP+SSE API（`/api/chat`、`/api/events/stream`、`/api/tasks`、`/api/rulings`、`/api/modules`、`/api/eval/*`）做单入口极简前端（对话流 + 内嵌审批/交付卡 + 轻量模块/账本抽屉）。
3. **补充高频内置模块包**：将个人最常用的 2–3 条工作流规则封装为 `modules/` 下的 `.md` / Sidecar 示例，在真实日常使用中攒出第一批 `eval/cases/` 黄金轨迹。
4. **累积真实 M0 标注后接入校准**：待真实使用攒够带人工裁决回填的 `gate.calibrated_pre_screen` 样本后，跑 `fitTemperatureScaler` 写入 `KV.governance.temperatureScaler` 或接入外部轻量分类模型实现 `DecisionOracle`。
