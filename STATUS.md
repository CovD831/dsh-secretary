# STATUS — dsh-secretary v4 (`v3-pi-core` · Muse 双向协同 + Magpie 正交解耦版)

> 更新日期：2026-12-12 ｜ 当前分支：`v3-pi-core`（v4/v4.1 基线 `f22cd36`；v3 基线 `c724a06`；v2 回滚基线 `v2-superagent` @ `47d0a0b`）

## 当前基线

- **既有 v3 护城河全量保留**：`@earendil-works/pi-coding-agent@1.8.0` 底座、物理零执行总秘、macOS Seatbelt `.env*` 内核禁读写 + Claude `0500` `PreToolUse` 钩子、7 层 Git 记忆（M1–M6 + `git revert`）+ M0 事件脊、14 套 Deposit 与飞轮、4 段 Diff 复核、温度缩放校准与零 Token `--precheck` 巡检。
- **v4 Wave 0–4（Direct Thread + 成熟软件谱系 UI + 无损三层信息呈递 L1→L2→L3）**：
  - 独立极薄 `app/`（Vite 6 + React 19 + TS，产物 gzip `121.8 kB` JS + `5.4 kB` CSS），默认托管 `app/dist/` 并支持 `?legacy=1` 回退。
  - 直连工位长会话（Pi / Claude 双向 `stream-json` / Codex / ACP）、本机历史会话只读接管、回合折叠、无损任务简报/原文/Diff/轨迹四页签钻取。
- **v4.1 三层正交升级（Magpie 网关解耦 × Agent Profile × 能力包审批门 × 可沉淀多步工作流）**：
  - **模型供给与执行器解耦**：新增 [gateway-discovery.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/gateway-discovery.ts)（只读探测 Magpie `127.0.0.1:3425` / 任意中转站 `/v1/models` 并同步，绝不触碰凭据文件）；[providers.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/providers.ts) 新增 `resolveExplicitModel`；[pi-driver.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/direct-threads/pi-driver.ts)、[worker-pi-exec.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/worker-pi-exec.ts)、[claude-driver.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/direct-threads/claude-driver.ts) 与 [external-worker-exec.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/external-worker-exec.ts) 全线打通按工位/按步骤透传 `(provider, model, effort)`；去掉 Claude 默认 `--strict-mcp-config` / `--disable-slash-commands` 阉割（改为可选 `strictIsolation: true`）；新增可选 `omp` CLI 探测与 ACP 适配。
  - **工位预设 & 能力包扣费前硬审批门**：新增 [profiles.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/profiles.ts)（`AgentProfile` 正交组合 + 语义级 `fallbackProfile` 防环 + 同源 `targetKey`）与 [capabilities.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/capabilities.ts)（`gflow` / `colab` 仅在挂载时最小化放行 `XDG_CONFIG_HOME` 与状态目录；只读查询放行、扣费/租卡/未知子命令强制弹审批卡；只读模式下硬禁非能力包 Bash）。
  - **声明式可沉淀工作流引擎**：新增 [src/runtime/workflows/](file:///Users/abab/Desktop/dsh-secretary/src/runtime/workflows/index.ts)（`types.ts` / `store.ts` / `runner.ts` / `secretary-tools.ts`）与 [workflow-routes.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/workflow-routes.ts)，内置 `/ideate-ship`、`/council`、`/google-ops` 三条配方，支持串行接力、并行会诊、Gate 拍板附意见传下游、`skipIfSameTargetAs` 同源自动折叠、M0 落账与 `POST /api/workflows/precipitate` 跑通即沉淀。
  - **前端指挥台收口**：拆分 [SettingsTab.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/governance/SettingsTab.tsx)（Magpie 一键同步 + Profile 管理）与 [WorkflowRecipesTab.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/governance/WorkflowRecipesTab.tsx)，新增 [WorkflowRunPanel.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/dock/WorkflowRunPanel.tsx) 右侧实时流水线面板，`RichComposer` 动态 `/` 补全所有配方，新建工位支持选 Profile 或自选 `(harness, provider, model)`。
- **v4.2 Phase 1（主会话 ↔ 子会话双向汇报 + 总秘直派子会话，已验收）**：
  - 新增 [thread-briefing.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/direct-threads/thread-briefing.ts)（`ThreadSupervisorBridge`）：老板在任意直连子会话里对话后，回合结束自动快慢双轨提炼汇报、脱敏并按 `threadId` 合并进待消费上下文，切回主会话 `before_agent_start` 无损消费一次；普通老板直聊静默入上下文防刷屏，总秘派发/出错/待拍板项主动落可点击回执卡与 M0 脊。
  - 新增 [secretary-tools.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/direct-threads/secretary-tools.ts)（`thread_list` / `thread_inspect` / `thread_dispatch`），让物理零执行总秘可直接新建或续派子会话（毫秒级返回 `threadId`），并纳入反假派发硬校验。
  - 前端 [TimelineList.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/timeline/TimelineList.tsx) 支持主频道子会话汇报卡一键「进入子会话 →」跳转及子会话内「总秘派发」来源标签。

## 验证真值与未提交状态

- **构建、类型与体量守卫**：`pnpm typecheck`、`pnpm build:app`（gzip `122.17 kB` JS + `5.38 kB` CSS）、`pnpm build` 全部 exit `0`；新建 `thread-briefing.ts`（213 非空行）与 `secretary-tools.ts`（173 非空行）均 ≤ 300 行、注释率 < 1%，`app/src/` 零内联样式。
- **自动化单测**：全仓 58 套单测 **455/455 PASS**（含新增 `tests/v4-thread-supervisor-bridge.spec.ts` 4/4；需原生 `/opt/homebrew/bin` 在 PATH 前以避免命中 `~/.dsh` 的 shim）。
- **隔离实机浏览器验收（临时进程 `127.0.0.1:4341` + 本地 SSE 模型服务 `4349`，零触碰 `~/.dsh` 与常驻 `4330`）**：5/5 条真实用户路径全通（总秘 `thread_dispatch` 新建 → 子会话真实 `read` 工具 → 主频道「子会话汇报」一键穿梭 → 老板子会话直聊静默汇报且密钥脱敏 → 回主会话自动感知 + `thread_list`/`thread_inspect` → 表格待拍板触发 `fastWorker` 蒸馏红卡 → 续派复用同线程），0 Console / 0 CSP / 0 HTTP >= 400、905px 窄屏 0 溢出，并修正回执卡底栏 `padding-left: 0` 对齐。
- **未提交状态**：Phase 1 已锁定提交（v4/v4.1 基线 `f22cd36` 之上），工作树干净；旧常驻服务需重启后加载新路由。

## 已证伪 / 明确不做项

- **不在 `dsh-secretary` 内重复造 Magpie**：不自建订阅 OAuth 聚合、协议转译网关或同模型池内限额切线，统一把 Magpie / 中转站作为模型源消费。
- **不迁基座至 `nanoMuse` / `OpenBot` / `diggerhq/openmuse`**：三者分别存在 GPL+Electron/dsh 重壳、Docker+Postgres 重基础设施与云平台绑定问题；保留嵌入式 Pi 核，按路线 A 吸收其双向汇报、分级授权、追踪项与零明文连接器设计。
- **不做 Orca 重型 IDE 壳**（无 Electron / Monaco / xterm / 内置浏览器），不做 Codeg 无限画布 / Rust 重写与 CodexHost 跨机 Mesh；连接器严禁将明文密码或 Token 注入模型上下文。

## 下一步（≤ 5 条）

1. **按显式路径提交 Phase 1，并重启本地常驻服务实测手感**：从总秘说一句话触发 `thread_dispatch`，切进子会话继续聊两轮再切回总秘追问进展。
2. **启动 Phase 2（减少点击 + 追踪关注项 + 主管收件箱）**：给 `RulingManager` 加 `once / thread / persistent` 三档授权作用域记忆；在 `PatrolScheduler` 上加对话自动创建的 `Watch / Follow-up` 与便宜小模型 `only_when` 过滤；前端收敛「需我关注（Needs You）」焦点视图。
3. **启动 Phase 3（L1+L2 零明文连接器网关）**：针对 GitHub / Cloudflare / 服务器 Token 类网站建本地加密 Vault + Loopback 鉴权代理，统一纳管 `gflow` / `colab` / `gh` / `wrangler` 与远端 API。
4. **补齐 Codex `app-server` 长连接与 Diff 行内批量批注返工，稳定后退役旧 `web/`**。
