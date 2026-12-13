# STATUS — dsh-secretary v4 (`v3-pi-core` · Muse 双向协同 + 零明文连接器 + 单轨极薄前端版)

> 更新日期：2026-12-13 ｜ 当前分支：`v3-pi-core`（S0–S4 `67ef373`；GitHub Fine-grained PAT 降级 `2a4cc64`；连接器 Muse 化升级已收口；v2 回滚基线 `v2-superagent` @ `47d0a0b`）

## 当前基线

- **既有 v3 护城河全量保留**：`@earendil-works/pi-coding-agent@1.8.0` 底座、物理零执行总秘、macOS Seatbelt `.env*` & 连接器加密库 & `ego-browser`/Ego Lite IPC 内核阻断 + Claude `0500` `PreToolUse` 钩子、7 层 Git 记忆（M1–M6 + `git revert`）+ M0 事件脊、14 套 Deposit 与飞轮、4 段 Diff 复核、温度缩放校准与零 Token `--precheck` 巡检。
- **v4.0–v4.3（S0–S3 + Phase 1–3）**：
  - 唯一前端 `app/`（Vite 6 + React 19 + TS，纯静态 `app/dist/` 托管，严格 `style-src 'self'` CSP，已彻底退役旧 `web/` 双轨），直连 Pi / Claude 双向 `stream-json` / Codex / ACP 长会话、主↔子双向汇报、三档审批记忆、Watches、「需我关注」焦点收件箱、零明文连接器网关；
  - 单一主干冻结验收闭环（基线红测、受保护路径 SHA-256 防篡改、外层单预算返工 + 2-strike 熔断、确定性/独立核验分立计数）、工作区并发信号量与全局串行变基重验合并锁；
  - 全量模块化治理视图（开放 `hooks` 动态分组、5 档 stage、`DEPOSIT.md` 五节正文、5 指标账本、配方 JSON 校验与步骤预览、记忆可信度仪表与 `git revert`）。
- **v4.4 P0–P1（Orca 对标交互 + GitHub 面板 + 零明文出站推送）**：
  - 左栏/顶栏 4s 缓存 `+N/-M` 改动量与紧凑 Token 微标、双击原地重命名、零依赖 Diff 语法高亮 + 换行/`F7` Hunk 跳转 + 左缘拖宽 + 直连工位批量行内批注、长方案「逐段批注」（Plan Annotator）；
  - 右栏只读 `GitHub` 页签（零明文 `github` 连接器优先 + `gh CLI` 降级，Issue 一键起 Worktree + PR 失败 CI 经 `[UNTRUSTED_GITHUB_DATA nonce=...]` 反注入回填）；
  - 复用 `ConnectorVault` + `isBlockedIp` SSRF 防护的飞书（HMAC-SHA256 卡片）/ Telegram / 通用 Webhook 出站推送引擎与配置面板。
- **v4.4 S4（`ego-browser` 沙箱红测封堵 + 宿主侧只读 `localhost` `browser_check` 验收预言机，已验收）**：
  - **实证沙箱逃逸与三层硬封禁**：在真实 macOS Seatbelt 内实测证实 `ego-browser nodejs -e ...` 可经 IPC 绕过写边界逃逸到未沙箱化的 `/Applications/ego lite.app`（`exitCode: 0`, `escaped: true`）。现已在 [process-control.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/process-control.ts)（`buildSeatbeltDenyEgoRules`，覆盖 Pi [sandbox.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/sandbox.ts) 与全异构 CLI [sandbox-cli.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/cli-adapters/sandbox-cli.ts)，同时把 `sandbox.ts` 瘦身至 287 非空行）、Pi `isHardRedline` 与 Claude `0500` [claude-pretool-hook.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/cli-adapters/claude-pretool-hook.ts) 三层硬阻断 `ego-browser` 执行、`~/.local/share/ego` 路径与 `com.citrolabs.ego.*` Unix Socket，红测翻绿（`Operation not permitted` / `EPERM`）。
  - **宿主侧零依赖 `browser_check` 预言机**：新增 [browser-check-types.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/browser-check-types.ts)、[browser-check.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/browser-check.ts) 与 [browser-check-routes.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/browser-check-routes.ts)（`POST /api/browser-check` + `GET /api/browser-checks/:file`）。每次运行拉起本机无头 Chrome/Chromium + 临时空白 `--user-data-dir`（零个人 Cookie、`finally` 销毁），经 Node 原生 `WebSocket` 执行固定只读 CDP 探测（锁死回环主机且拦截非回环跳转、0 console/page/HTTP≥400、4 类 DOM 断言、可选 PNG 截图），缺浏览器/连不通/超时诚实返 `unmeasured`。
  - **接入 S1 冻结验收闭环与前端展示**：[work-item-acceptance.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/work-item-acceptance.ts)、[acceptance-settle.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/acceptance-settle.ts)、[worker-runner-helpers.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/worker-runner-helpers.ts) 与总秘 `run_task` 接入 `browserCheck` 确定性验收项；[AcceptanceReportCard.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/dock/AcceptanceReportCard.tsx) 与 [AcceptanceEditForm.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/dock/AcceptanceEditForm.tsx) 支持展示「浏览器」徽标、截图预览及就地编辑验收 URL。
- **v4.5 连接器 Muse 化升级与 GitHub Fine-grained PAT 降级（已验收）**：
  - **对话内「连接」卡片 + 共用极简弹窗**：新增总秘专用防钓鱼卡片工具 `connector_prompt_connect`（[tools.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/connectors/tools.ts)，已知预设强锁官方 `baseUrl`）、时间线内联卡 [ConnectorPromptCard.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/timeline/ConnectorPromptCard.tsx)（经 SSE `connectors.updated` 实时翻绿）与共用弹窗 [ConnectorConnectModal.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/governance/ConnectorConnectModal.tsx)（预设只露 1 格 Token、自定义 URL 2 格自动推导 slug/私网与防钓鱼域名条、高级选项折叠、Fake-IP `198.18/19` 一键勾选重测）；[ConnectorsTab.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/governance/ConnectorsTab.tsx) 瘦身为快捷网格 + 两步删除确认。
  - **双凭据零明文鉴权与 CI 降级**：[presets.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/connectors/presets.ts) 与 [gateway.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/connectors/gateway.ts) 支持 `basic` 与 `key_secret_headers` 双凭据加密存储（`${id}:key` + `${id}`）及 Basic base64 组合串回包擦除；[github-tracker.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/github-tracker.ts) 在 Fine-grained PAT 访问 `/check-runs` 报 `403` 时自动降级聚合 `/actions/runs` 与 `/commits/:sha/status`。

## 验证真值与未提交状态

- **构建、类型与体量守卫**：`pnpm typecheck`、`pnpm build:app`（`index-BwfGCYJa.js` gzip `164.89 kB`）、`pnpm build` 全绿；全部新增/改动产品文件 ≤ 299 非空行、注释 ≤ 15%、0 内联样式与 CSP 违规。
- **自动化单测与无头 CDP 实测**：全仓 66 套单测 **463/463 PASS**（`vitest run --maxWorkers=2`，含 `v4-connector-ux.spec.ts` 4/4 与 `v4-phase3-connectors.spec.ts` 5/5）；无头 Chrome CDP 实测对话内双凭据连接卡渲染、加密保存 `200`、回包 `[REDACTED_SECRET]` 擦除及卡片翻绿（0 Console/Page/HTTP≥400 错误、0 横向溢出）。
- **常驻服务**：S4 收口提交后本地 `http://127.0.0.1:4330` 重启加载最新构建，并通过实机 `POST /api/browser-check` 自检（回环 `pass` + 截图 `200` + 外网 URL `400` 拒绝）。

## 已证伪 / 明确不做项

- **不在 `dsh-secretary` 内重复造 Magpie**；**不迁基座至 `nanoMuse` / `OpenBot` / `diggerhq/openmuse`**；**不做重型 IDE 壳与明文凭据注入**。
- **不做第 4 套平行返工轨道**：统一收敛至 `WorkItem.acceptance` 单一主干；**`ego-browser` 已实证可逃逸 Seatbelt，永久禁止在 Worker 沙箱内暴露**。
- **暂缓外部站点写操作（`ego-browser web_ops`）、跨 CLI 本地连接器代理与 Codex `app-server` 长连接**。

## 下一步（≤ 5 条）

1. **真实日常开跑与飞轮沉淀**：在 `http://127.0.0.1:4330` 配置真实的 GitHub 只读连接器与飞书群 Webhook，派发带 `browserCheck` 验收项的前端任务，积累真实 M0 账本与 RSI 摩擦提案。
2. **按需增强 `browser_check`**：若后续真实前端验收需要，再按需补齐「点击/选区级轻量 Design Mode 拾取」或「多视口批量检查（桌面 + 窄屏）」，不提前过度设计。
