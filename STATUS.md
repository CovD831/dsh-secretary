# STATUS — dsh-secretary v3 (`v3-pi-core`)

> 更新日期：2026-12-05 ｜ 当前分支：`v3-pi-core`（回滚基线 `v2-superagent` @ `47d0a0b`；v2 WIP 存档分支 `v2-pixel-office-archive` @ `2734a72`）

## 当前基线（M1–M5 后端 + 极简 Web 单入口前端已完成并通过真浏览器验收）

- **M1 (`fa0bc97`)**：剥离全部 22 个 `@deepseek-ai/*`、Cordis、SuperAgent 工单壳与 PixiJS 像素前端（净删 ~57k 行）；接入 `@earendil-works/pi-coding-agent@1.8.0`（MIT）；保留并解耦 `spine` / `judgement` / `memory` / `rsi` / `workspaces` 五大核心资产；新建 `src/storage/state-store.ts` 与无损轨迹层 `src/trace/`。
- **M2 (`b1ef06f`)**：物理零执行秘书主进程 `src/runtime/secretary-host.ts`（`noTools: 'builtin'` + 6 专用工具）、快慢双轨调度 `src/runtime/workers.ts`、macOS `sandbox-exec` 写隔离、审批挂起唤醒、BYOK 模型发现/探活正交接口、回环 HTTP+SSE 服务。
- **M3 + M4 (`efdc8a2`, `52bb867`)**：三档零阻力热插拔模块 `src/modules/`、在线 5 指标透明账本、轨迹脱敏采集、With vs Without 配对回放与 `RuleDecisionOracle`（`src/eval/`）、真机渠道全链路实测与扩展顺序修复。
- **M5（本次收口）**：
  - **M5.0 后端补口**：`chatInFlight` 409 防并发、`POST /api/chat/abort` 中止流式回复、未配模型 400 拦截与热切模型、只读轻轨精简提速提示词、`GET /api/modules` 增返 `moduleDirs` 与 `POST /api/modules/playbook` 热创建、`src/server/web-static.ts` 同端口静态安全托管（白名单后缀 + 目录/符号链接穿越阻断 + 严格 CSP）及 CLI `--open`。
  - **M5.1–M5.2 极简 Web 前端 (`web/`)**：零外部依赖 Vanilla ESM + 原生 CSS（9 文件，零 `innerHTML`），单列主对话流（实时 `chat.delta` 吐字、内嵌任务运行胶囊、待裁审批/决策卡、折叠 Diff + `verifyResults` 交付卡）+ 3 个按需右侧抽屉（任务与无损轨迹/一键采集、模块管理/新建 Playbook/5 指标账本/配对回放、BYOK 正交发现探活/4 角色路由/工作区）。

## 验证真值与未提交状态

- **验证命令**：
  - `pnpm check`（`tsc --noEmit && vitest run && tsdown`）：退出码 `0` — **17/17 测试文件、187/187 用例全绿**（含新增 `tests/web-v3.spec.ts`），产物 `lib/index.js` + `lib/cli.js` 构建通过。
  - **M5.3 真浏览器端到端实测**（独立临时目录 `node lib/cli.js serve --port=0` + Mock OpenAI SSE + `ego-browser` Chromium）：全部 6 条核心路径（空白引导与 BYOK 正交发现/探活/密钥脱敏、流式对话与只读轻轨、编码任务审批拒绝+Diff/`exit 0` 交付卡、无损 Trace 展开与 `clean/defect` 采集、无 `cases/` 升 `enforce` 诚实报红+新建 `.md` Playbook+5 指标账本+配对回放建议晋升、`F5` 刷新还原）全部通过，零 console error / 零未捕获 rejection，已视觉复核零隐藏元素泄露与零抽屉水平溢出。
  - **卫生审计**：全部新增与修改 `src/` / `web/` 文件非空行 ≤ 292（`web/*` ≤ 244，硬限 ≤ 300）、注释 ≤ 5.3%（硬限 ≤ 15%）、`web/` 零 `innerHTML`、测试/产品比 28.8%。
- **未提交状态**：仅 `.DS_Store`（未追踪，永不提交）。

## 已证伪 / 明确不做项

- **不做像素游戏前端 / React+Vite 重壳**：保持零外部依赖 Vanilla ESM 同端口静态托管，前端仅做后端真源的薄投影与快捷操作层。
- **不做 DSH/Cordis 耦合补丁**：主进程完全脱离 `@deepseek-ai/*` 与 `cordis.patch.yml`。
- **不做黑盒收益函数 / 自动熔断**：在线账本只给透明 5 指标与 `keep | watch | prune_candidate` 建议，由老板拍板。
- **暂不提前上重型决策模型微调**：先靠 `RuleDecisionOracle` + M0 积累 ≥ 300 条真实样本后再无缝切换 `DecisionOracle`。

## 下一步（≤ 5 条）

1. **真实日用狗食（`node lib/cli.js serve --open`）**：在本地回环页面接入真实常用模型与 1–2 个工作区，实测日常问答、只读查码与编码交付流畅度。
2. **沉淀首批个人工作流模块与黄金用例**：通过网页「模块 / 评估」抽屉新建 2–3 条常用 `.md` Playbook / Sidecar 规则，并用真实任务轨迹采集首批 `eval/cases/` 黄金集。
3. **M6（待 M5 狗食稳定后）**：挂接飞书薄适配器与基于真实 M0 样本的 `TemperatureScaler` / `DecisionOracle` 校准升级。
