# DESIGN.md — dsh-secretary 产品设计与视觉规范（v4.0 · Paseo 对标版）

> 定位：面向个人研发老板的**双轨工程指挥台**（可折叠极简左栏「置顶总秘 + 按工作区聚合的直连工位线程」 + 居中 Paseo 级流式时间线与 Rich Composer + 按需呼出的右侧 Live Diff 审阅与治理浮层）。
> 审美方向：**静谧胡桃木制图室（Calm Atelier v4.0）**——延续暖宣纸 / 胡桃夜灯双主题与 38 色像素调色板，≥ 85% 面积保持暖中性底，去重框与柔焦 SaaS AI 味；正文、工具卡片、Diff 与语法高亮采用原生锐利排版；微缩像素沙盘作为可选彩蛋默认折叠。
> 技术栈（2026-12-11 老板批准解封）：独立 `app/` 目录采用**极薄 Vite + React 19 + TypeScript**，编译为纯静态 `app/dist/` 由同端口 `http-server.ts` 直出，严格遵守 `style-src 'self'` CSP（零内联 `style=`、零运行时 CSS-in-JS 注入、零 Electron / Monaco / xterm / PixiJS 重壳）；迁移期保留旧 `web/` 通过 `?legacy=1` 平滑回退。

---

## 一、以用户为核心的交互准则

1. **双轨心智与可折叠极简左栏**：
   - 左侧可折叠栏（`⌘B` 切显隐）只放两类条目：**固定置顶「总秘」频道**（统筹拆单、跨仓协调、规则沉淀、巡检）+ **按工作区聚合的「直连工位线程（Direct Thread）」**（含运行呼吸点、Worktree `+N/-M` 徽标与一键导入本机 Claude/Codex 历史会话）；
   - 直连工位直接与 Pi / Claude / Codex / ACP 活会话交互，**零总秘传话延迟**，后台依然透明受 Seatbelt / PreToolUse / Deposit / Diff 复核保护。
2. **Paseo 级无阻塞队列与 Rich Composer**：
   - 空闲发送直启 Turn；运行态 `Enter` 走实时插队（`steer`，不支持 mid-turn steer 的驱动诚实回退为 `queue` 并在 UI 明示），`⌘Enter` 走下轮排队（`queue`）；`Esc` / 停止仅中止当前 Turn 且**保留挂起队列**不丢用户输入；
   - 输入台支持 `@` 工作区文件模糊补全、`⌘V`/拖拽图片附件缩略图、`/` 斜杠命令（`/diff`、`/review`、`/handoff`、`/plan`、`/clear`）、`#agent` 快速点名切换/委派与草稿历史持久化。
3. **Paseo 级流式流畅度三件套**：
   - **Paced Text Reveal**：`requestAnimationFrame` 平滑吐字，消除模型 Token 阵发顿挫（目标可见帧 p50 ≤ 33ms）；
   - **Incremental Streaming Markdown Splitter**：已闭合块按 ≤ 2,000 字符分片封存并 `React.memo` 冻结，仅尾片重解析，确保长回复帧耗时 $O(1)$；
   - **Disclosure Hold**：展开/折叠工具卡片、思考块或内联 Diff 时锁定触发元素屏幕 Y 坐标（0px 滚动跳变），向上滚动自动脱离粘底并显示回底胶囊。
4. **按需右栏 Diff 交付 + 借力系统原生工具**：
   - 线程顶栏一键「在 Cursor / VS Code / Zed 打开」「在终端 / Ghostty 打开」，绝不在网页里造劣质编辑器或终端；
   - 点击「审 Diff (`⌘⇧D`)」按需展开右侧 Diff Dock（Split/Unified + 语法高亮 + 词级 Diff + 批量行级批注返工 + `git merge-tree` 冲突预检 / 一键变基 / 合并 / `gh pr create`），所有破坏性操作采用就地两步确认。
5. **只读投影、诚实三态与安静感知**：
   - 所有前端视图与 SQLite `threads` / `thread_items` 均是真源的只读投影；`unmeasured`、`waiting_quota`、驱动能力降级（如 `steer -> queue`）与审批命令参数如实呈现；后台切出标签页时通过动态 `document.title` 与可选桌面通知提醒 `needs_you`。

---

## 二、信息架构与视图职责边界

| 区域 / 视图 | 唯一职责 | 严禁放进去的内容 |
| :--- | :--- | :--- |
| **顶栏（44px）** | 左栏折叠开关（`⌘B`）、当前频道/线程标题与工作区/分支/Harness 徽章、一键外部打开菜单、审 Diff（`⌘⇧D`）、治理入口（`工作流 / 记忆 / 设置`）、`⌘K`、双主题 | 宣传口号、装饰胶囊、重型表单 |
| **可折叠左栏（260px）** | 新建直连线程、导入本机历史（Claude/Codex）、置顶「总秘」频道、按工作区聚合的活跃线程与状态灯/归档过滤 | 完整文件树编辑器、Agent 看板、长预览文本墙 |
| **居中主时间线** | 统一 `ThreadTimelineItem` 流（用户消息+`@file`芯片+图片、流式 Markdown、折叠思考块、结构化工具卡、原地审批卡、交接分隔条）+ 底部吸底待拍板条 + Rich Composer | 原始 `<pre>` 长日志墙、未折叠的大块工具 stdout、异步事件强抢滚动 |
| **右侧按需 Dock（默认收起，可拖宽）** | `Diff 审查`（文件树 + Unified/Split + `hljs` + 词级 Diff + 批量批注 + 冲突预检/变基/合并/PR）、`任务分诊`（总秘后台任务与 WorkItem）、可选折叠迷你像素沙盘 | 内置 Monaco 编辑器、内置 xterm 终端、内置浏览器、模型密钥表单 |
| **治理配置弹窗（`min(960px, 94vw)`）** | `工作流`（Deposit 规则、M0 账本、RSI 提案、飞轮）、`记忆`（M1–M6、Dreamer、`git revert`）、`设置`（模型接口 / 角色路由 / 异构 CLI / 工作区 / 联网检索 / 巡检） | 主对话时间线、长代码 Diff 审阅 |
| **命令面板（`⌘K`）** | 模糊检索全部线程、总秘、工作区、导入历史、活跃任务、待裁决与快捷动作；全键盘 `↑/↓/Enter/Esc` | 仅支持鼠标点击的静态按钮墙 |

---

## 三、冻结设计令牌（Design Tokens）

> 规则：所有前端样式必须引用下方令牌，严禁散落未登记的十六进制色值。严格遵守 CSP `style-src 'self'`：严禁在 HTML 或 JS 中写内联 `style="..."` 属性与 `cssText`；仅允许通过 W3C CSP3 合规的 CSSOM `setProperty` 更新已登记的纯几何自定义属性（`--rail-w`、`--composer-h`）。

```css
:root {
  /* 1. Surfaces（暖宣纸日间，≥85% 中性底，零点阵噪点） */
  --bg-desk: #f3ede2;
  --bg-panel: #ece4d5;
  --bg-sheet: #faf6ee;
  --bg-wash: rgba(74, 52, 40, 0.06);
  --bg-wash-hover: rgba(74, 52, 40, 0.11);

  /* 2. Whisper Hairlines（低对比暖色细线，禁止满屏硬黑框） */
  --line-soft: rgba(74, 52, 40, 0.11);
  --line-mid: rgba(74, 52, 40, 0.20);
  --line-strong: rgba(74, 52, 40, 0.34);

  /* 3. Ink（满足 WCAG AA ≥ 4.5:1） */
  --ink: #241d18;
  --ink-secondary: #574a3f;
  --ink-muted: #847566;

  /* 4. Palette-Locked Accents（直取 38 色像素素材） */
  --brass: #a86b1a;
  --brass-bright: #df9e36;
  --brass-wash: rgba(184, 116, 30, 0.10);
  --brass-line: rgba(184, 116, 30, 0.28);
  --sage: #2e6653;
  --sage-hover: #245343;
  --sage-wash: rgba(46, 102, 83, 0.10);
  --sage-ink: #faf6ee;
  --slate-blue: #34628a;
  --slate-wash: rgba(52, 98, 138, 0.10);
  --rust: #a63a2e;
  --rust-wash: rgba(166, 58, 46, 0.10);

  /* 5. Pixel Maquette Chrome（像素沙盘深胡桃木框专用令牌） */
  --maquette-bg: #201a18;
  --maquette-head: #28201c;
  --maquette-border: rgba(74, 52, 40, 0.45);
  --maquette-ink: #efe3cf;
  --maquette-muted: #b5a28c;
  --maquette-active-bg: rgba(242, 169, 59, 0.22);
  --maquette-active-ink: #f5c368;
  --maquette-tip-bg: rgba(24, 18, 15, 0.92);

  /* 6. Diff & Syntax Highlighting（纯 CSS Class，Calm Atelier 色系） */
  --diff-add-bg: rgba(46, 102, 83, 0.11);
  --diff-add-word: rgba(46, 102, 83, 0.24);
  --diff-del-bg: rgba(166, 58, 46, 0.10);
  --diff-del-word: rgba(166, 58, 46, 0.24);
  --diff-hunk-bg: rgba(52, 98, 138, 0.08);
  --hl-keyword: #8d4332;
  --hl-string: #2e6653;
  --hl-number: #a86b1a;
  --hl-title: #34628a;
  --hl-comment: #847566;
  --hl-attr: #6b4f35;

  /* 7. Typography（≤2 字体族，≤3 正文阶梯，底线 ≥ 12px） */
  --font-ui: "PingFang SC", "SF Pro Text", -apple-system, BlinkMacSystemFont, "Hiragino Sans GB", system-ui, sans-serif;
  --font-mono: "SF Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  --text-heading: 0.9375rem;
  --text-body: 0.9375rem;
  --text-sm: 0.8125rem;
  --text-xs: 0.75rem;

  /* 8. Layout, 4px Grid & Motion（克制微圆角 4px/6px） */
  --rail-w: clamp(360px, 34vw, 460px);
  --sheet-w-gov: min(920px, 94vw);
  --sheet-w-review: min(1380px, 96vw);
  --diff-tree-w: 240px;
  --composer-h: auto;
  --r-sm: 4px;
  --r-md: 6px;
  --ctrl-md: 34px;
  --ctrl-sm: 28px;
  --ease: cubic-bezier(0.22, 1, 0.36, 1);
}

[data-theme="dark"] {
  --bg-desk: #181412;
  --bg-panel: #1f1a17;
  --bg-sheet: #251f1b;
  --bg-wash: rgba(240, 224, 200, 0.055);
  --bg-wash-hover: rgba(240, 224, 200, 0.10);
  --line-soft: rgba(240, 224, 200, 0.09);
  --line-mid: rgba(240, 224, 200, 0.16);
  --line-strong: rgba(240, 224, 200, 0.28);
  --ink: #ece0ce;
  --ink-secondary: #bcae9c;
  --ink-muted: #8a7b6c;
  --brass: #e4a644;
  --brass-bright: #f2bc61;
  --brass-wash: rgba(228, 166, 68, 0.12);
  --brass-line: rgba(228, 166, 68, 0.28);
  --sage: #55a388;
  --sage-hover: #65b398;
  --sage-wash: rgba(85, 163, 136, 0.14);
  --sage-ink: #131916;
  --slate-blue: #7eb3df;
  --slate-wash: rgba(126, 179, 223, 0.13);
  --rust: #de6e62;
  --rust-wash: rgba(222, 110, 98, 0.14);
  --diff-add-bg: rgba(85, 163, 136, 0.14);
  --diff-add-word: rgba(85, 163, 136, 0.30);
  --diff-del-bg: rgba(222, 110, 98, 0.14);
  --diff-del-word: rgba(222, 110, 98, 0.30);
  --diff-hunk-bg: rgba(126, 179, 223, 0.11);
  --hl-keyword: #de8a78;
  --hl-string: #6ec0a3;
  --hl-number: #f2bc61;
  --hl-title: #8ec0ea;
  --hl-comment: #8a7b6c;
  --hl-attr: #d4b896;
}
```

---

## 四、控件分层、微交互与增量 DOM 规范

1. **视觉克制与唯一焦点**：每个视觉区块至多 1 个实心主 CTA（`--sage` 或 `--brass`），其余次级动作与标签默认静默无框（`--bg-wash` 或透明，悬停显轻底）。
2. **行内控件等高与恒定字重**：同行 `<input>` / `<select>` / `<button>` 统一高度（常规 `34px`、紧凑 `28px`），表单标签与输入区保持 `6px` 间隙；Tab 与分段切换锁定字重 `500`，只过渡颜色或下划线，杜绝文字横向抖动；顶栏与短标签锁定 `white-space: nowrap`。
3. **动态数值、对齐双行号与像素锐利度**：所有耗时、计数、Token、费用、Diff 双行号槽（`old` | `new`，含未改动的 context 行）统一启用 `font-variant-numeric: tabular-nums`；所有像素图标与 Canvas 强制 `image-rendering: pixelated` 与整数倍率；沙盘活跃态限频 ≤12fps + 离屏静态层缓存，空闲及 `document.hidden` 停帧。
4. **增量 DOM 与状态保活硬规则**：
   - 严禁在高频 SSE（`chat.delta`、`task.text`、`task.tool`、`task.phase`、`task.usage`、`task.updated`）上整容器 `replaceChildren()`；
   - 聊天记录按 `entry.id` 记忆化追加，仅在 `requestAnimationFrame` 中原地更新当前流式气泡；
   - 侧栏与大窗采用 Keyed DOM 增量补丁（`[data-task-id]` / `[data-file-path]`），1 秒计时器仅原地更新 `[data-live-elapsed]` 文本节点，绝不折起用户已展开的 Diff、不跳滚动条、不打断输入或批注草稿。
5. **键盘一等公民与无死区交互**：所有浮层、Popover 与二次确认支持 `Escape` 关闭并带清晰 `:focus-visible` 环；全局快捷键覆盖 `⌘K`（模糊跳转）、`⌘1..6`（注意力瞬切）、`⌘\`（收放侧栏）、`⌘⇧D`（直达最新待审 Diff）、`F7 / Shift+F7`（Hunk 跳转）、`Enter`（发送 / 回复中实时插队纠偏）、`⌘Enter`（回复中排到下轮 / 表单中提交批注）与 `Shift+Enter`（换行）；所有 CSS 过渡必须具名属性（禁 `transition: all`），尊重 `prefers-reduced-motion`。
6. **前端模块体量纪律（≤ 300 非空行）**：所有新建与重构的 `app/src/**/*.{ts,tsx}` 模块须遵守单文件非空物理行 **≤ 300 行**（按领域拆分为 `lib/`、`hooks/`、`components/sidebar/`、`components/timeline/`、`components/composer/`、`components/dock/`、`components/governance/`）。

---

## 五、本项目反模式清单（Don'ts）

1. 禁止引入 Agent 看板（Kanban）、无限画布、内置代码编辑器（Monaco）、内置 WebGL 终端（xterm）或 Electron 桌面重壳。
2. 禁止满屏高对比硬边框、卡片套边框卡片、正文点阵底纹、装饰性 `ALL CAPS` 标签与多色按钮墙。
3. 禁止把原始 `<pre>` 长日志墙、完整 Token 指标或大块未折叠工具输出平铺污染主聊天流。
4. 禁止在 HTML、JSX 或 JS/TS 中写入内联 `style="..."` / `style={{...}}` 属性或 `element.style.cssText`（CSP `style-src 'self'` 拦截；纯几何动态值仅允许 CSSOM `setProperty('--...', ...)`）。
5. 禁止使用 `window.alert` / `window.confirm`、`transition: all`、`< 12px` 表单/正文文字及 `< 15px` 文字加 `text-shadow`。
6. 禁止在高频 SSE 事件中整块清空重写消息列表、折叠状态或 Diff 容器，禁止展开/折叠工具卡引起视口滚动跳变。
7. 禁止像素沙盘反向写状态，禁止在界面文案中暴露内部工程自白。
