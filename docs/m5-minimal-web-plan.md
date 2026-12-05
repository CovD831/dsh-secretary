# M5 实施计划：极简 Web 单入口聊天前端（基于 v3 已锁定的 HTTP+SSE 后端）

> **适用分支**：`v3-pi-core`（前置基线 `52bb867`：M1–M4 纯后端已完成，16/16 测试文件 185/185 全绿，且已完成 `pinhaozhan.vip/v1` + `deepseek-v4.1-flash` 真机全链路实测）。
> **核心原则**：前端只是后端事实（M0 + Pi 无损轨迹 + HTTP/SSE 控制面）的薄投影与快捷操作层；**零 PixiJS 游戏包袱、零反向回写真源、零多 Session 切屏、单文件非空行 ≤ 300 行、注释 ≤ 15%**。

---

## 一、技术选型与边界（先定不做项）

### 1.1 推荐技术栈：零外部依赖 Vanilla ESM + 原生 CSS（同端口静态挂载）
- **为什么不引入 React + Vite + Tailwind**：
  - M5 只有 1 条主对话流 + 内嵌任务/审批/交付卡 + 3 个轻量右侧抽屉（任务与轨迹 / 模块与评估账本 / 设置），总代码量控制在 ~800–1100 行，拆为 5–6 个 ≤ 250 行的 ESM 模块足够清晰。
  - 由 `SecretaryHttpServer` 经 `extraRoutes` 直接在回环端口 `http://127.0.0.1:4330/` 托管静态资源，**彻底省掉双端口 CORS、Vite dev server、React 依赖与慢构建**；用户只需一条 `secretary serve`（或 `node lib/cli.js serve`）打开浏览器即用。
  - 所有页面严格通过已锁定的 `/api/*` 与 `/api/events/stream` 交互，未来若需要更复杂的可视化编排器，可零改动后端直接替换前端目录。
- **设计准则承接**：继承 [DESIGN.md](../DESIGN.md) 的 UX 原则（正交「获取模型」vs「检测连通」、破坏性操作就地二次确认、正文 ≥ 13px / 标签 ≥ 12px 禁 `textShadow`、错误先脱敏直报），但**放弃 v2 的 46 色胡桃木像素游戏皮肤**，改用高阅读密度的现代冷静深/浅工作台视觉（默认高对比暗色或跟随系统，主列限宽 780px 保证长文与代码 diff 易读）。

### 1.2 明确不做项（防范围蔓延）
- 不做像素办公室画布、工位小人、6 个独立模态抽屉。
- 不做多窗口/多 Session 侧边切换列表（永远收束为单一主对话时间线）。
- 不做终端模拟器和网页内代码编辑器（只做折叠式统一 Diff 与只读无损轨迹查看器）。
- 不接飞书薄适配器（留待 M5 狗食稳定后的 M6）。
- 不写任何 `innerHTML` 拼接未转义用户输入/模型输出（防 XSS：统一 DOM API + 转义后安全 Markdown 渲染器）。

---

## 二、后端微补口（M5.0 — 动前端前先补齐 5 个实测暴露的小缺口）

动工前端前，先在后端完成以下极小外科手术改动（总计 ~80 行）并补红绿单测：

1. **流式对话防并发与中途停止**：
   - [src/runtime/secretary-host.ts](../src/runtime/secretary-host.ts)：增加 `chatInFlight` 锁（并发请求返回明确错误，HTTP 层映射为 `409 Conflict`）与 `abortChat()`（调用 `this.secretarySession?.abort()`）；
   - [src/server/http-server.ts](../src/server/http-server.ts)：新增 `POST /api/chat/abort`；
   - `POST /api/chat` 遇到 `409` 或配置缺失（未配模型）统一返回 `4xx` 而非 `500`。
2. **只读轻轨提速（来自真机 39s 实测反馈）**：
   - [src/runtime/workers.ts](../src/runtime/workers.ts)：给 `mode === 'readonly'` 注入简短系统提示约束（仅返回关键结论与精确文件路径/行号，控字数），避免轻轨模型长篇展开拖慢往返。
3. **模块目录信息与网页内零阻力新建 Playbook**：
   - [src/modules/routes.ts](../src/modules/routes.ts)：`GET /api/modules` 增返 `moduleDirs` 路径方便用户放 `.ts`/Sidecar；新增 `POST /api/modules/playbook`（校验安全 `id` 后在 `<stateDir>/modules/<id>.md` 写入 Markdown Playbook 并触发 `reload()`），让非终端用户在网页里 2 步沉淀工作流。
4. **静态资源路由插件化**：
   - 新增 `src/server/web-static.ts`（≤ 90 行），返回 `ExtraRouteHandler` 挂进 [src/server/app.ts](../src/server/app.ts)：仅服务 `web/` 下白名单后缀（`.html/.js/.css/.svg`），严格防 `..`/符号链接穿越，附带 `Content-Security-Policy`（`default-src 'self'; script-src 'self'; connect-src 'self'`，禁内联脚本）。
5. **CLI 顺手支持 `--open`（可选，≤ 5 行）**：`secretary serve` 打印可直接点击的 `http://127.0.0.1:<port>`。

---

## 三、页面信息架构与核心交互（M5.1–M5.4）

单页应用布局极简，只有 **1 个顶栏 + 1 个主对话流 + 1 个可开关右侧抽屉（3 个 Tab）**：

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ [秘书状态灯] dsh-secretary v3   [待裁角标 N] [运行中任务 M]   [任务] [模块/评估] [设置] │
├───────────────────────────────────────────────────┬────────────────────────┤
│  主对话时间线（唯一入口，宽 ≤ 780px 居中）          │  右侧按需抽屉（默认收起）│
│  - 首次未配模型：顶部 1 条引导横幅直达「设置」      │  Tab 1: 任务 & 无损轨迹 │
│  - Boss 消息 / 秘书流式回复（chat.delta 实时吐字）  │   · 任务列表/取消/过滤  │
│  - 内嵌【任务进度条】实时展示 task.tool 正在跑的工具 │   · 展开查看完整 Trace  │
│  - 内嵌【待裁审批卡】直接行内「允许 / 拒绝 + 附言」  │   · 一键采集为回放用例  │
│  - 内嵌【持久化交付卡】摘要 + 改动文件 + 折叠 Diff  │  Tab 2: 模块 & 在线账本 │
│    + verifyCommands 退出码 + tokens/耗时/沙箱标记   │   · 四类模块列表+重载   │
│                                                   │   · 阶段切换(shadow/    │
├───────────────────────────────────────────────────┤     observe/active/     │
│  [多行输入框 Cmd/Ctrl+Enter 发送] [发送 / 停止]    │     enforce/disabled)   │
│  底部弱提示：当前默认模型 · 审批档位 · 工作区数     │   · 新建 .md Playbook   │
│                                                   │   · 5指标账本+配对回放  │
│                                                   │  Tab 3: 设置 (BYOK/工作区)│
│                                                   │   · Provider 增删改     │
│                                                   │   · 正交[获取模型][探活] │
│                                                   │   · 4角色模型路由+审批档│
│                                                   │   · 工作区路径/worktree │
└───────────────────────────────────────────────────┴────────────────────────┘
```

### 前端文件拆分计划（每个文件严格 ≤ 250 非空行）
| 文件 | 职责 | 预估行数 |
| :--- | :--- | :---: |
| `web/index.html` + `web/styles.css` | 语义化外壳、响应式布局、Diff/卡片/抽屉样式与焦点环 | ~220 |
| `web/api.js` | 统一 `fetch` 包装 + `EventSource` SSE 客户端（`sinceSeq` 断线续传 + 指数退避重连 + 状态灯） | ~130 |
| `web/markdown.js` | 零依赖安全 Markdown 与 Unified Diff 渲染器（纯 DOM / 严禁未转义 HTML） | ~140 |
| `web/chat-feed.js` | 主对话时间线：流式 `chat.delta` 气泡、内嵌任务运行胶囊、审批决策卡、持久化交付卡与停止按钮 | ~240 |
| `web/drawer-tasks.js` | 抽屉 Tab 1：任务列表、运行中取消、无损 Trace 时间线查看器、一键 `POST /api/eval/capture` 采集 | ~180 |
| `web/drawer-modules.js` | 抽屉 Tab 2：四类模块展示/重载/阶段切换（含 `enforce` 失败直报）、新建 `.md` Playbook、在线 5 指标账本、一键 `POST /api/eval/replay` 配对回放结果卡 | ~220 |
| `web/drawer-settings.js` | 抽屉 Tab 3：BYOK Provider 管理（正交「获取模型」与「检测连通」、密钥脱敏、就地二次确认删除）、4 角色模型绑定、审批档位、工作区与 `worktree / in-place` 切换 | ~230 |
| `web/app.js` | 极薄状态协调根：初始化拉取 `/api/health /feed /tasks /rulings /settings /providers /modules`，将 SSE 增量事件分发到各视图 | ~160 |

---

## 四、分步执行顺序（严格按序，每步可独立验收）

1. **Step 1（M5.0 后端微补口）**：补 `chatInFlight`/`abortChat`、`POST /api/chat/abort`、只读轻轨提示词精简、`POST /api/modules/playbook` + `moduleDirs`、`src/server/web-static.ts` 挂入 `createBackendApp`，写 `tests/web-v3.spec.ts` 覆盖静态托管、路径穿越阻断、并发 409、abort 与 playbook 热创建；跑 `pnpm check` 全绿。
2. **Step 2（M5.1 骨架 + SSE + 主对话流）**：完成 `web/index.html`、`web/styles.css`、`web/api.js`、`web/markdown.js`、`web/chat-feed.js`、`web/app.js`，跑通流式对话、断线重连恢复、内嵌审批卡与持久化交付卡。
3. **Step 3（M5.2 三个右侧抽屉）**：依次实现 `web/drawer-settings.js`（先让用户能零终端配好 BYOK 与工作区）→ `web/drawer-tasks.js`（轨迹与一键采集）→ `web/drawer-modules.js`（热插拔管理 + 在线账本 + 配对回放）。
4. **Step 4（M5.3 端到端真浏览器验收）**：起独立临时目录的 `node lib/cli.js serve --port=0 --state-dir=<tmp>` + 本地 Mock OpenAI SSE 服务，用真实浏览器逐项验证 6 条核心路径（无 console error / 无未捕获 rejection）：
   - 空白启动 → 引导进入设置 → 填 Mock Provider → 分别验证「获取模型」与「检测连通」→ 保存角色与工作区；
   - 主输入框发消息 → 看到实时 `chat.delta` 吐字与轻轨只读进度 → 最终回复落地；
   - 发起编码任务 → 主流内弹出待裁审批卡 → 点拒绝/允许后 Worker 唤醒完成 → 交付卡展示 diff 与 `verifyResults`；
   - 任务抽屉展开无损 Trace，点击一键采集为 `clean/defect` 回放用例；
   - 模块/评估抽屉新建 `.md` Playbook、重载模块、测试无 `cases/` 升 `enforce` 诚实报红、查看 5 指标账本并触发配对回放；
   - 刷新浏览器页面（`F5`）→ 历史对话、交付卡与待裁项完整还原无丢失。
5. **Step 5（卫生审计 + 收口提交）**：核验所有新建/修改文件 ≤ 300 非空行、注释 ≤ 15%、`pnpm check` 全绿、更新 `STATUS.md` 并显式路径提交。

---

## 五、新会话开场指令（直接复制即可开工）

> 请先阅读根目录 `AGENTS.md`、`STATUS.md` 和 `docs/m5-minimal-web-plan.md`，用 `git status` 和 `git log -n 5` 核验当前 `v3-pi-core` 基线后，按 `docs/m5-minimal-web-plan.md` 从 Step 1（M5.0 后端微补口）开始执行 M5 极简 Web 单入口前端开发，每完成一个里程碑跑真实命令与浏览器实测验证。
