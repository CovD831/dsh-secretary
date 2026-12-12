# STATUS — dsh-secretary v4 (`v3-pi-core` · Paseo 对标 + 多 AI 协同与 Magpie 正交解耦版)

> 更新日期：2026-12-11 ｜ 当前分支：`v3-pi-core`（v3 基线 `c724a06`；v2 回滚基线 `v2-superagent` @ `47d0a0b`）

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

## 验证真值与未提交状态

- **构建、类型与体量守卫**：`pnpm build:app`、`pnpm typecheck`、`pnpm build` 全部 exit `0`；全部 13 个新建前后端产品文件均 ≤ 290 非空物理行、注释率 ≤ 3.1%，`app/src/` 零内联样式与 CSP 违例。
- **自动化单测**：全仓 57 套单测 **451/451 PASS**（含新增 `tests/v4-profiles-gateways.spec.ts` 4/4、`tests/v4-workflows.spec.ts` 2/2 与 `tests/v4-app-stream.spec.ts` 8/8；注：`stage5b-e2e-fixes.spec.ts` 需原生 `/opt/homebrew/bin/pnpm` 在 PATH 前以避免命中 `~/.dsh` 的 shim）。
- **隔离实机浏览器验收（临时进程 `127.0.0.1:4339`，不触碰常驻 `4330` 与 `~/.dsh`）**：6/6 项核心路径全部通过，0 Console 错误、0 CSP 违例、0 HTTP >= 400；已同步修复 905px 窄视口下 `.gov-row` 长文案按钮轻微右溢并重新构建。
- **未提交状态**：全部 v4 与 v4.1 改动尚未 `git commit`；旧常驻进程（`127.0.0.1:4330`，`pid: 39117`）仍跑旧版后端，需重启后加载新路由。

## 已证伪 / 明确不做项

- **不在 `dsh-secretary` 内重复造 Magpie**：不自建订阅 OAuth 聚合、协议转译网关或同模型池内限额切线，统一把 Magpie / 中转站作为模型源消费。
- **不做 Orca 重型 IDE 壳**（无 Electron / Monaco / xterm / 内置浏览器），不做 Codeg 无限画布 / Rust 重写与 CodexHost 跨机 Mesh。

## 下一步（≤ 5 条）

1. **重启本地常驻服务（`127.0.0.1:4330`）以加载新后端路由**：打开「模型与工位」点一次「探测并同步模型」（确保 Magpie 已启动）并按偏好填好 `lead / ideator / executor / reviewer` 四个 Profile。
2. **实跑一次 `/ideate-ship <真实需求>` 或 `/council <真实问题>`**：验证从主输入框 `/` 触发 → 右侧 `流水线` 实时追踪 → Gate 拍板 → 一键沉淀的完整手感。
3. **补齐 Codex `app-server` 长连接与 Diff 行内批量批注返工**。
4. **按显式路径提交 v4/v4.1 基线，稳定后退役旧 `web/`**。
