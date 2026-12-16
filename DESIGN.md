# DESIGN.md — dsh-secretary 产品设计与视觉规范（v5.0 · Orca Modern ADE 统一规范）

> 定位：面向个人研发老板的**桌面 + 移动一体化工程工作台（Orca Modern ADE）**。
> 审美方向：**Orca Modern Neutral（Studio Zinc Light & Obsidian Carbon Dark）**——≥ 92% 面积保持纯净现代中性底，彻底去除暖黄/厚重框线、卡片套卡片与装饰噪音；无边框对话画布、单行静默工具轨迹与统一悬浮输入台，让视线聚焦于代码变更与工程决策。
> 技术栈：独立 `app/` 目录采用**极薄 Vite + React 19 + TypeScript**，编译为纯静态 `app/dist/` 由同端口 `http-server.ts` 直出，严格遵守 `style-src 'self'` CSP（零内联 `style=`、零运行时 CSS-in-JS、零 Electron / Monaco / xterm）。

---

## 一、桌面与移动一体化信息架构

### 1. 桌面端三区 ADE + 会话内四视图（3-Zone Desktop ADE）
| 区域 / 视图 | 唯一职责 | 严禁放进去的内容 |
| :--- | :--- | :--- |
| **极简会话顶栏（42px）** | 左侧栏开关（`⌘B`）、会话标题与精简分支徽标；居中的会内分段视图条 **`对话 \| 变更 \| 文件 \| 持续验收`**；右侧仅保留 Split Dock 开关、外部打开（Cursor / VS Code / Terminal）与 `⋯` 会话菜单（含沉淀、赛马、蜂群入口与只读 Token/费用摘要） | 重复全局收件箱按钮、8 按钮杂项墙、装饰胶囊 |
| **左侧工位导轨（256px）** | 顶部单行机群切换 + `[+ 新建 ▾]` 分裂按钮（直连工位 / 赛马 / 蜂群 / 导入历史 / 手机配对）；全局置顶 **`总秘统筹`** 与 **`待办与蜂群`**；按工作区可折叠聚合的 1–2 行工位列表（状态点 + 标题 + `+add/-del` 紧凑徽标）；底部单行 `⌘K` + 设置 + 主题切换 | 长预览摘要墙、工位内长 Token/费用明细 |
| **居中主工作台** | 按分段视图切换：**`对话`**（无边框时间线 + 悬浮输入台）、**`变更`**（全宽 Diff 审阅与冲突预检/合并）、**`文件`**（双栏目录搜索/预览/轻量编辑与 `@` 引用回传）、**`持续验收`**（居中持续自驱与休眠等待面板） | 原始 `<pre>` 长日志墙、未折叠大块工具输出 |
| **右侧按需 Split Dock** | 默认收起；开启后与主时间线并排查看实时 Diff 或任务/蜂群/注意力分诊，支持左侧拖宽（守住中间时间线 ≥ 320px） | 内置 Monaco 编辑器、内置 xterm 终端 |
| **治理弹窗 & 命令面板（`⌘K`）** | 工作流配方、M1–M6 记忆、接口/执行器/安全卡设置；`⌘K` 全键盘模糊跳转（`↑/↓/Enter/Esc`） | 仅鼠标点击的静态按钮墙 |

### 2. 移动端单手 PWA（Mobile Orca）
- **数学锁屏与视口锁定**：`useVisualViewportLock` 实时同步 `window.visualViewport` 到 `--vvh` 与 `--vv-top`，`.mob-shell` 与 `.mob-session` 采用固定视口 flex 锁定（`min-height: 0; overflow: hidden`），`.mob-head` / `.mob-session-head` 严格保留 `padding-top: env(safe-area-inset-top)`，确保虚拟键盘弹出或长会话下输入台永不漂移或被裁切。
- **L1 简洁首页与底部快速指令栏**：底部三标签导航（`会话` | `待办与蜂群` | `主机与设置`）；`会话` 页底部常驻快速指令栏（`[+]` 启动菜单 + 快速输入框 + `--cta-bg` 发送键），直发总秘并瞬切会话流。
- **L2 会内三视图**：会话内嵌 **`对话 | 变更 (+N/-M) | 文件`** 分段切换，文件页点「引用到对话」直接附加 `@path` 并切回 `对话`；所有交互触控热区 ≥ 44px（输入框字号 `1rem` 防止 iOS 自动缩放）。

---

## 二、对话画布、工具轨迹与悬浮输入台规范

1. **无边框对话画布（Borderless Chat Canvas）**：
   - `.empty-stage` 去框居中和弦提示，搭配药丸型快捷起点；
   - `.msg-user` 为无边框轻灰圆角气泡（`--bg-subtle`，`--r-lg`），`.msg-assistant` 直接落于 `--bg-desk` 主画布上。
2. **单行静默工具与思考轨迹（1-Line Borderless Traces）**：
   - `.disclosure-card` 折叠态无外框、无底色（透明），单行 `.disclosure-trigger` 仅展示图标、工具名与摘要；
   - `ToolCallCard` 仅在 `running` 或 `failed` 时显示状态胶囊，已完成步骤保持静默整洁；展开态通过左侧 `2px solid var(--line-soft)` 引导线缩进，严禁盒套盒；
   - 所有展开/折叠与 Turn 折叠均接入 **Disclosure Hold**（触发元素屏幕 Y 坐标零跳变）。
3. **统一悬浮输入台（Orca Unified Composer Pod）**：
   - `.composer-shell` 采用 `12px` 圆角（`--r-lg`）、`1px solid var(--line-mid)`、悬浮阴影 `--shadow-pod`，聚焦时边框加深至 `--line-strong`；
   - 顶部为文件/图片芯片与全宽无边框 `<textarea>`；底部工具栏 `.composer-foot` 无内部分隔线，左侧集成附图、交互式 `#` 执行器切换胶囊、`@` 文件快选、`/` 命令快选与 `@ws` 工作区标；右侧集成端侧语音听写、`■` 停止与 `32px` 单色圆形主发送键（`--cta-bg` / `--cta-ink`）。
4. **流式流畅度与排队状态机**：
   - 保留 **Paced Text Reveal**（`rAF` 平滑吐字）、**Incremental Streaming Markdown Splitter**（≤ 2,000 字符分片 `React.memo` 冻结）与 **Queue/Steer 状态机**（运行中 `Enter` 插队 `steer`、不支持时诚实回退 `queue`、`⌘Enter` 下轮排队、`Esc` 停止并保留队列）。

---

## 三、冻结设计令牌（Design Tokens）

> 规则：所有前端样式必须引用 `app/src/styles/tokens.css` 令牌，严禁散落硬编码十六进制色值。严格遵守 CSP `style-src 'self'`：严禁内联 `style="..."` / `style={{...}}` / `cssText`；动态几何仅允许通过 CSSOM `document.documentElement.style.setProperty(...)` 更新 `--composer-h`、`--vvh`、`--vv-top`。

```css
:root {
  /* Studio Zinc Light（≥92% 现代中性底） */
  --bg-desk: #ffffff;
  --bg-panel: #f6f7f9;
  --bg-sheet: #ffffff;
  --bg-subtle: #f1f3f7;
  --bg-wash: rgba(15, 23, 42, 0.045);
  --bg-wash-hover: rgba(15, 23, 42, 0.08);
  --bg-backdrop: rgba(15, 23, 42, 0.45);
  --line-soft: rgba(15, 23, 42, 0.075);
  --line-mid: rgba(15, 23, 42, 0.13);
  --line-strong: rgba(15, 23, 42, 0.24);
  --ink: #0f172a;
  --ink-secondary: #475569;
  --ink-muted: #5b6b82;
  --cta-bg: #18181b;
  --cta-hover: #27272a;
  --cta-ink: #ffffff;

  /* 语义强调与 Diff / 语法高亮 */
  --sage: #047857;
  --sage-hover: #065f46;
  --sage-wash: rgba(16, 185, 129, 0.10);
  --sage-ink: #ffffff;
  --slate-blue: #2563eb;
  --slate-wash: rgba(37, 99, 235, 0.09);
  --brass: #b45309;
  --brass-bright: #f59e0b;
  --brass-wash: rgba(217, 119, 6, 0.09);
  --brass-line: rgba(217, 119, 6, 0.25);
  --rust: #dc2626;
  --rust-wash: rgba(220, 38, 38, 0.09);
  --diff-add-bg: rgba(16, 185, 129, 0.10);
  --diff-add-word: rgba(16, 185, 129, 0.24);
  --diff-del-bg: rgba(220, 38, 38, 0.09);
  --diff-del-word: rgba(220, 38, 38, 0.22);
  --diff-hunk-bg: rgba(37, 99, 235, 0.07);
  --hl-keyword: #7c3aed;
  --hl-string: #047857;
  --hl-number: #b45309;
  --hl-title: #2563eb;
  --hl-comment: #5b6b82;

  /* 排版、圆角、阴影与视口几何 */
  --font-ui: "Inter", "SF Pro Text", "PingFang SC", -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
  --font-mono: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, Consolas, monospace;
  --text-heading: 0.9375rem;
  --text-body: 0.9375rem;
  --text-sm: 0.8125rem;
  --text-xs: 0.75rem;
  --r-sm: 6px;
  --r-md: 8px;
  --r-lg: 12px;
  --r-pill: 999px;
  --shadow-pod: 0 2px 10px rgba(15, 23, 42, 0.05), 0 1px 2px rgba(15, 23, 42, 0.04);
  --shadow-pop: 0 12px 32px rgba(15, 23, 42, 0.12);
  --sidebar-w: 256px;
  --dock-w: clamp(420px, 40vw, 680px);
  --composer-h: 40px;
  --vvh: 100dvh;
  --vv-top: 0px;
  --ctrl-md: 34px;
  --ctrl-sm: 28px;
  --ease: cubic-bezier(0.22, 1, 0.36, 1);
}

[data-theme="dark"] {
  /* Obsidian Carbon Dark */
  --bg-desk: #0d0f12;
  --bg-panel: #12151a;
  --bg-sheet: #171b22;
  --bg-subtle: #1e232d;
  --bg-wash: rgba(255, 255, 255, 0.05);
  --bg-wash-hover: rgba(255, 255, 255, 0.09);
  --bg-backdrop: rgba(0, 0, 0, 0.62);
  --line-soft: rgba(255, 255, 255, 0.075);
  --line-mid: rgba(255, 255, 255, 0.13);
  --line-strong: rgba(255, 255, 255, 0.24);
  --ink: #f1f5f9;
  --ink-secondary: #94a3b8;
  --ink-muted: #8492a6;
  --cta-bg: #f4f4f5;
  --cta-hover: #e4e4e7;
  --cta-ink: #09090b;
  --sage: #34d399;
  --sage-hover: #10b981;
  --sage-wash: rgba(52, 211, 153, 0.14);
  --sage-ink: #06281e;
  --slate-blue: #60a5fa;
  --slate-wash: rgba(96, 165, 250, 0.14);
  --brass: #fbbf24;
  --brass-bright: #fcd34d;
  --brass-wash: rgba(251, 191, 36, 0.13);
  --brass-line: rgba(251, 191, 36, 0.26);
  --rust: #f87171;
  --rust-wash: rgba(248, 113, 113, 0.14);
  --diff-add-bg: rgba(52, 211, 153, 0.13);
  --diff-add-word: rgba(52, 211, 153, 0.28);
  --diff-del-bg: rgba(248, 113, 113, 0.13);
  --diff-del-word: rgba(248, 113, 113, 0.28);
  --diff-hunk-bg: rgba(96, 165, 250, 0.11);
  --hl-keyword: #c084fc;
  --hl-string: #34d399;
  --hl-number: #fbbf24;
  --hl-title: #60a5fa;
  --hl-comment: #8492a6;
  --shadow-pod: 0 4px 18px rgba(0, 0, 0, 0.36);
  --shadow-pop: 0 16px 40px rgba(0, 0, 0, 0.55);
}
```

---

## 四、控件分层、增量 DOM 与键盘准则

1. **单焦点与无抖动**：每个视觉区块至多 1 个实心主 CTA（`--cta-bg`），次级动作默认静默透明（悬停显 `--bg-wash`）；分段 Tab 锁定字重 `500`，数值与 Diff 行号槽强制 `font-variant-numeric: tabular-nums`；焦点环统一使用 `var(--slate-blue)`。
2. **Keyed 增量 DOM**：严禁在高频 SSE（`chat.delta`、`task.*`、`workitem.updated`）上整容器清空重绘，严禁展开/折叠或定时器刷新打断用户输入、批注草稿或滚动位置。
3. **键盘一等公民**：全浮层支持 `Escape` 关闭，`⌘K` 全局跳转、`⌘B` / `⌘\` 收放左栏、`⌘⇧D` 审 Diff、`F7 / Shift+F7` 跳 Hunk、`Enter` 发送/插队、`⌘Enter` 下轮排队、`Shift+Enter` 换行。

---

## 五、硬约束与反模式清单（Guardrails & Don'ts）

1. **文件体量红线**：所有 `app/src/**/*.{ts,tsx}` 产品代码单文件非空物理行 **≤ 300 行**，注释占比 **≤ 15%**。
2. **CSP 与零内联样式**：严格遵守 `style-src 'self'`，禁止 HTML/TSX 中任何 `style=` / `style={{...}}` / `cssText`。
3. **安全与可访问性底线**：禁止 `window.alert` / `window.confirm`、禁止 `transition: all`、禁止正文/表单字号 `< 12px`（`0.75rem`）。
4. **反重壳与去框线原则**：禁止内置 Monaco / xterm / Electron 重壳、禁止看板式噪点、禁止卡片套卡片与无意义 `ALL CAPS` 标签墙、禁止把原始长日志平铺进主时间线。
5. **只读投影诚实性**：前端视图始终是真源（Session Log / M0–M6）的只读投影，`unmeasured`、`waiting_quota` 与能力降级必须如实呈现。
