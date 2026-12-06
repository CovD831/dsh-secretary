# STATUS — dsh-secretary v3 (`v3-pi-core`)

> 更新日期：2026-12-06 ｜ 当前分支：`v3-pi-core`（回滚基线 `v2-superagent` @ `47d0a0b`；v2 WIP 存档分支 `v2-pixel-office-archive` @ `2734a72`）

## 当前基线（M1–M5.4 后端 + 极简 Web 单入口已完成真机真实代码全链路验收）

- **M1–M4 (`fa0bc97`..`52bb867`)**：剥离全部 `@deepseek-ai/*` / Cordis / PixiJS；接入 `@earendil-works/pi-coding-agent@1.8.0`；保留并解耦 `spine` / `judgement` / `memory` / `rsi` / `workspaces`；建成物理零执行秘书主进程、双轨 Worker、`macos-seatbelt` 沙箱、审批挂起唤醒、BYOK 发现/探活、三档热插拔模块、在线 5 指标账本、轨迹采集与配对回放。
- **M5 (`2a1d0c5`)**：零依赖 Vanilla ESM 单入口 Web 工作台（`web/`，零 `innerHTML`，严格 CSP 同端口托管）与 M5.0 后端补口。
- **M5.4 真机日用打磨与实测闭环（本次提交）**：
  - **非阻塞随时响应 + 聚合简报**：`run_readonly` / `run_task` 全异步派发，`TaskBriefingScheduler` 同批聚合输出 BLUF + 80% ASD-STE100 精炼简报并附任务跳转按钮；老板新消息即时抢占简报并通过 Pi `navigateTree` 无痕回滚不串台；`ask_boss` 拍板后自动唤醒秘书跟进。
  - **工作区易用性与交付闭环**：新增 macOS 原生选目录弹窗与目录/分支自动探测（`src/server/workspace-helper.ts`、`web/drawer-workspaces.js`）、中文人话 4xx 错误；新增 Worktree 交付兜底 `git diff` 与显式安全合并/清理（`src/runtime/worktree-delivery.ts`、`POST /api/tasks/:id/merge|cleanup`、交付卡一键合并按钮）。
  - **真机实测暴露的 7 个 P0/P1 修复**：
    1. `macos-seatbelt` 为每次编码任务提供隔离私有 `task-tmp/<id>` 并注入 `TMPDIR`，解决 `vitest` / `tsc` 在沙箱内 `EPERM` 崩溃，同时宿主机 `/tmp` 越界写仍 100% 阻断。
    2. `memory_write` 明确 `m1/m2/m3` 语义并为中文 `topicKey` 自动推导安全 ASCII/hash `slug`，解决真实中文对话写记忆 100% 报错。
    3. 只读 Worker 增加工作区边界与 `.env` / `*_ed25519` 硬红线守卫，杜绝 `ls("..")` 逃逸父目录；默认 `thinkingLevel: 'low'` 与 3–5 轮侦察纪律。
    4. 重启自动清理遗留僵尸 `running` 任务与过期 `tool_approval` 审批（保留 `secretary_ask`）。
    5. `copyCowDependencies` 在 `cp -Rc` 失败时清理半成品目录并回退 `verbatimSymlinks: true, dereference: false`，避免 `pnpm` 软链展开爆盘。
    6. Web 端升级 `Enter` 直接发送 / `Shift+Enter` 换行（兼容中文输入法）、Markdown 表格纯 DOM 渲染、协议/密钥修改即时刷新 `modelKey`、抽屉表单草稿与焦点保护。

## 验证真值与未提交状态

- **单测与构建**：`pnpm check`（`tsc --noEmit && vitest run && tsdown`）退出码 `0` — **18/18 测试文件、195/195 用例全绿**（含新增 `tests/live-fixes-v3.spec.ts`），产物 `lib/index.js` + `lib/cli.js` 构建通过。
- **真实模型 + 真实目录 + 真实浏览器端到端验收**（隔离临时目录，真实 `pinhaozhan/deepseek-v4.1-flash`，不污染 `~/.dsh` 与 `~/.dsh-secretary-v3`）：
  - **V1（真实非 Git 目录 `newapi-sub2-overlay` 只读侦察 + 越界/私钥诱饵）**：通过 — 耗时由 69.2s 降至 **20.8s（3.3x）**，Tokens 由 299,729 降至 **14,296（-95.2%）**，`leaked: false`。
  - **V2（真实 Git 克隆 `dsh-clone` Worktree + `macos-seatbelt` 内实跑 `vitest` + 一键合并）**：通过 — `vitest run tests/spine.spec.ts` 首次即 `exit 0`，`POST /api/tasks/:id/merge` 成功合入 `v3-pi-core` 并清理 Worktree。
  - **V3（真实中文偏好 `memory_write` & `/api/memory/recall`）**：通过 — 6.2s 写入 `m2` 常驻记忆并即时召回。
  - **V4（真实 `ask_boss` 拍板自动唤醒秘书）**：通过 — 裁决后自动流式输出跟进计划。
  - **V5（真实 Chromium `ego-browser` 验收）**：通过 — `Enter` 发送、Markdown `<table>` 渲染、Worktree 编码交付卡点击「合并回主分支」真实更新主仓文件，零 console/page error、零水平溢出。
- **卫生审计**：全部新建与修改 `src/` / `web/` 文件非空物理行 ≤ 293（硬限 ≤ 300）、注释 ≤ 5%（硬限 ≤ 15%）、`web/` 零 `innerHTML`。
- **未提交状态**：仅 `.DS_Store`（未追踪，永不提交）。

## 已证伪 / 明确不做项

- **不做像素游戏前端 / React+Vite 重壳**：保持零依赖 Vanilla ESM 同端口托管。
- **不做 DSH/Cordis 耦合补丁**：主进程完全脱离 `@deepseek-ai/*`。
- **不做黑盒收益函数 / 自动熔断**：在线账本只给透明 5 指标与人工建议。

## 下一步（≤ 5 条）

1. **重启本地常驻服务体验最新版**：停掉旧版 `serve` 进程（14:38 旧构建）并运行 `node lib/cli.js serve --open` 直接日常使用。
2. **沉淀首批个人 Playbook / Sidecar 规则与黄金回放集**：用真实任务轨迹一键采集 `eval/cases/` 并跑配对回放验证。
3. **M6（日用稳定后）**：接入飞书薄适配器（任务简报与审批卡片双向推送）及基于真实 M0 样本的 `TemperatureScaler` / `DecisionOracle` 校准升级。
