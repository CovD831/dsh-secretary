# STATUS — dsh-secretary v4 (`v3-pi-core` · Muse 双向协同 + 零明文连接器 + 单轨极薄前端版)

> 更新日期：2026-12-12 ｜ 当前分支：`v3-pi-core`（v4/v4.1 `f22cd36`；Phase 1–3 `011a9f6`；S0 `a093264`；S1 `df39ef7`；S2 `632a57d`；S3 治理模块化视图与旧 `web/` 退役已收口；v2 回滚基线 `v2-superagent` @ `47d0a0b`）

## 当前基线

- **既有 v3 护城河全量保留**：`@earendil-works/pi-coding-agent@1.8.0` 底座、物理零执行总秘、macOS Seatbelt `.env*` & 连接器加密库内核禁读写 + Claude `0500` `PreToolUse` 钩子、7 层 Git 记忆（M1–M6 + `git revert`）+ M0 事件脊、14 套 Deposit 与飞轮、4 段 Diff 复核、温度缩放校准与零 Token `--precheck` 巡检。
- **v4 + v4.1（Direct Thread + Magpie 正交解耦 + Profile + 声明式工作流）**：
  - 唯一前端 `app/`（Vite 6 + React 19 + TS，纯静态 `app/dist/` 由同端口 [web-static.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/web-static.ts) 托管，严格 `style-src 'self'` CSP），直连 Pi / Claude 双向 `stream-json` / Codex / ACP 长会话、本机历史接管与 `/ideate-ship` / `/council` / `/google-ops` 工作流配方。
- **v4.2 Phase 1–3（`d47b72b` / `44ef8c2` / `011a9f6`）**：
  - 主↔子双向汇报与总秘直派子会话（`thread_list` / `thread_inspect` / `thread_dispatch`）、三档审批记忆（`once / thread / persistent`）、追踪事项 Watches、「需我关注」焦点收件箱、以及 L1 零明文连接器网关 + L2 `gh`/`wrangler` 能力包。
- **v4.3 S0–S2（`a093264` / `df39ef7` / `632a57d`）**：
  - 修复 `/ideate-ship` 盲审与 `spendGateApproved` 语义耦合，拆分超行 Worker 模块；
  - 打通单一主干自我迭代验收闭环（冻结验收单、基线红测、受保护路径 SHA-256 防篡改、外层单预算返工与 2-strike 熔断、确定性/独立核验分立计数、Diff 批量行内批注返工）；
  - 上线按工作区编码并发信号量（`maxConcurrentCoding` 激活真实 `queued` 排队）、全局每仓串行合并锁与主干前进自动变基重验（`409` 防过期绿灯）、以及顶栏/左栏队列与子会话精炼进展。
- **v4.3 S3（工作流模块化治理视图全量对齐 + 退役 65 个旧 `web/` 文件，已验收）**：
  - **护栏规则模块化动态视图**：新增 [ModulesTab.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/governance/ModulesTab.tsx)、[ModuleCard.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/governance/ModuleCard.tsx)、[ModuleCreateForm.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/governance/ModuleCreateForm.tsx) 与 [ModulesEvalPanel.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/governance/ModulesEvalPanel.tsx)；按模块实际声明的开放 `hooks` 动态分组（支持「按挂载节点分组 / 全部平铺」切换，不硬编码槽位），保留 5 档 stage 与跨 Harness 生效范围诚实标签；[loader.ts](file:///Users/abab/Desktop/dsh-secretary/src/modules/loader.ts) `inspect()` 同步暴露 `DEPOSIT.md` 五节正文（意图/判据/正反例/例外/修复指引），并集成在线 5 指标账本（含两步确认记误拦）、配对回放、RSI 摩擦提案与 SOP 草案一键预填。
  - **配方校验与只读步骤预览**：新增 [recipe-validate.ts](file:///Users/abab/Desktop/dsh-secretary/app/src/components/governance/recipe-validate.ts) 升级 [WorkflowRecipesTab.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/governance/WorkflowRecipesTab.tsx)，保留 JSON 文本域同时提供实时精确路径报错与只读步骤流预览（Profile、模式、能力包、`cwdFromStep`、`authorizesSpend`、`skipIfSameTargetAs`）。
  - **记忆治理与设置全补齐**：新增 [MemoryTab.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/governance/MemoryTab.tsx)（可信度三卡仪表、做梦巩固、M6 确认、M1–M4 撤销、`git revert` 历史回滚与即时召回）及 [SettingsRoutingPanel.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/governance/SettingsRoutingPanel.tsx)、[SettingsWorkspacesPanel.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/governance/SettingsWorkspacesPanel.tsx)、[SettingsOpsPanel.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/governance/SettingsOpsPanel.tsx)（BYOK 探活、角色路由、工作区 `maxConcurrentCoding`、联网检索、零 Token 巡检调度与温度校准）。
  - **彻底退役旧 `web/` 双轨**：已删除全部 65 个旧 `web/` 文件、3 套纯旧前端单测及 [web-static.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/web-static.ts) 中的 `?legacy=1` 回退分支，全仓轻装运行。

## 验证真值与未提交状态

- **构建、类型与体量守卫**：`pnpm typecheck`、`pnpm build:app`、`pnpm build` 全绿；`app/src/` 全部 `.ts`/`.tsx` 文件 ≤ 300 非空行、0 内联样式、0 `window.alert/confirm`、0 `transition: all`。
- **自动化单测 + 真浏览器实机验收**：全仓 Vitest 全绿（含新增 [v4-s3-governance.spec.ts](file:///Users/abab/Desktop/dsh-secretary/tests/v4-s3-governance.spec.ts) 3/3）；隔离实例 `http://127.0.0.1:4346` 真浏览器巡检全部 5 项治理页签与 905px 亮/暗双主题均通过（0 Console/Page 错误、0 CSP 违规、47 请求 0 个 HTTP ≥ 400、0 横向溢出）。
- **常驻服务**：S3 收口提交后本地 `127.0.0.1:4330` 已重启加载最新构建并通过全接口冒烟。

## 已证伪 / 明确不做项

- **不在 `dsh-secretary` 内重复造 Magpie**；**不迁基座至 `nanoMuse` / `OpenBot` / `diggerhq/openmuse`**；**不做重型 IDE 壳与明文凭据注入**。
- **不做第 4 套平行返工轨道（`verify_loop` / 独立 `acceptance/` / `demand-queue.ts`）**：统一收敛至 `WorkItem.acceptance` + 现有结单管线 + `launchWorktreeRework` 单一主干。
- **暂缓外部站点写操作（`ego-browser web_ops`）、跨 CLI 本地连接器代理与 Codex `app-server` 长连接**；`ego-browser` 在工位内禁直接暴露，待 Seatbelt 红测后再按需提供宿主侧 `localhost` 空白 Profile `browser_check`。

## 下一步（≤ 5 条）

1. **日常高强度实机使用 S0–S3**：在真实开发需求上跑通 `/ideate-ship` + 冻结验收单返工 + 队列排队 + 模块化治理页，收集真实摩擦用于沉淀新 Guard / Playbook。
2. **S4（按需启动，安全红测先行）**：在 macOS Seatbelt 沙箱内实测 `ego-browser nodejs` 是否逃逸守护进程，先在工位侧硬封禁 `ego-browser`，再按需上线宿主侧 `localhost` 空白 Profile 只读 `browser_check` 前端验收 Oracle。
