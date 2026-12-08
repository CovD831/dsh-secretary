# STATUS — dsh-secretary v3 (`v3-pi-core`)

> 更新日期：2026-12-08 ｜ 当前分支：`v3-pi-core`（回滚基线 `v2-superagent` @ `47d0a0b`；v2 WIP 存档分支 `v2-pixel-office-archive` @ `2734a72`）

## 当前基线（Plan A 阶段 1–3 + Calm Atelier v3 零构建前端已落地）

- **M1–M5.4 & Plan A 阶段 1–3 (`fa0bc97`..`4e98ef7`)**：`@earendil-works/pi-coding-agent@1.8.0` 底座、物理零执行秘书、双轨 Worker、`macos-seatbelt` 沙箱、7 层 Git 记忆、M0 事件脊、14 套内置 `deposits/`（6 可执行 + 8 宿主域）、在线 5 指标账本、RSI 1-hop 提案、结单前异上下文对抗 Diff 复核（[isolated-verifier.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/isolated-verifier.ts) 实测 `C5` 拦截返工闭环与 `T07` 0 误拦）、以及 `TaskRunner`/`briefing` 诚实错误与断流续跑加固全部合入。
- **Calm Atelier v3 零构建前端正式落地（本次提交）**：
  1. 冻结根目录 [DESIGN.md](file:///Users/abab/Desktop/dsh-secretary/DESIGN.md) 并在 [AGENTS.md](file:///Users/abab/Desktop/dsh-secretary/AGENTS.md) 挂载跨会话防漂移指针（暖宣纸 / 胡桃夜灯双主题、零左侧多 Session 栏、零内联 `style=` 严守 `style-src 'self'` CSP）。
  2. 从 `v2-pixel-office-archive` 精准复用 40 张 38 色归档 PNG（200 KB）并在 [web-static.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/web-static.ts) 放行 `.png` 静态白名单；以纯零构建原生 Canvas2D 实现 6 层等距微缩像素沙盘（[diorama-canvas.js](file:///Users/abab/Desktop/dsh-secretary/web/diorama-canvas.js)、[diorama-plans.js](file:///Users/abab/Desktop/dsh-secretary/web/diorama-plans.js)），严格只读投影 `tasks/rulings/streaming`，支持 `1x/2x/全园/收起` 与点小人直达。
  3. 重构 [index.html](file:///Users/abab/Desktop/dsh-secretary/web/index.html)、[styles.css](file:///Users/abab/Desktop/dsh-secretary/web/styles.css)、[app.js](file:///Users/abab/Desktop/dsh-secretary/web/app.js)、[chat-feed.js](file:///Users/abab/Desktop/dsh-secretary/web/chat-feed.js) 与单行待拍板条 [ruling-strip.js](file:///Users/abab/Desktop/dsh-secretary/web/ruling-strip.js)，完整保留 4 大治理抽屉全部功能并通过真实后端 + `ego-browser` 桌面/暗色/窄屏 `390×844` 视觉验收。

## 验证真值与未提交状态

- **全量类型、单测与构建**：`pnpm check` 退出码 `0` — **23/23 测试文件、231/231 用例全绿**，`tsdown` 构建通过。
- **受保护核心目录**：`src/judgement|spine|memory|rsi|workspaces` 零改动。
- **未提交状态**：提交后仅保留未追踪 `.DS_Store`（永不提交）。

## 已证伪 / 明确不做项

- **不做多 Session 左侧栏、不做重型 React+Vite+PixiJS 壳**：保持零构建 Vanilla ESM + 原生 Canvas2D 只读投影。
- **不做消费级订阅 OAuth 抽取/裸模型代理**：外部 CLI 严格以官方未改动二进制（无头流 / ACP）由用户本机登录态调用。
- **严禁 AI 自编题自扮演老板灌水 `bossRejectCount`**：机械真值由外部历史盲测与双向翻转裁判。

## 下一步（≤ 5 条）

1. **阶段 4A（架构待拍板）**：后端轻量一等对象 `WorkItem`（`doneMeans` + 聚合多轨任务/拍板 + `closeGuard`）与 **Worktree 行级 Diff 批注返工接口** + 前端右侧接入事项卡与行级批注。
2. **阶段 4B（异构 CLI Worker 适配器）**：在 `WorkerRuntimeAdapter` 下接入 5 家无头/ACP 客户端（`Claude Code`、`Codex`、`DSH`、`OpenCode`、`Antigravity agy / Gemini ACP`），保持 `worktree` + `macos-seatbelt` + `verify.diff-review` 统一硬底线。
3. **后端稳定性加固**：Worker 完工持久 `owed` 标志防重启漏简报、限流 `waiting_quota` 自动续跑、Dreamer 防僵尸记忆回写守卫。
4. **评估内置 `verify.command-contract / rerun / diff-review` 晋级 `active/enforce`**（依真实账本数据由老板拍板）。
5. **多端 IM 适配（微信 / QQ / 飞书，放最后）**。
