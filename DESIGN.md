# DESIGN.md — dsh-secretary 产品设计与视觉规范（v6.1 · Warm-Neutral Stone & 桃木工作室）

> 定位：面向个人研发老板的**桌面 + 移动一体化工程工作台**。
> 审美方向：**Warm-Neutral Stone Light & Obsidian Carbon Dark**——≥ 92% 面积保持纯净暖石中性底（亮色去冷蓝 Slate 偏色，全叠加态实算 WCAG AA ≥ 4.5:1），去除厚重框线、卡片套卡片与装饰噪音；以**总秘对话**为唯一视觉主角，搭配单色 `HarnessIcon` 与可开关的透明浮雕/暗场桃木像素工作室，让视线聚焦于代码变更与工程决策。
> 技术栈：独立 `app/` 目录采用**极薄 Vite + React 19 + TypeScript**，编译为纯静态 `app/dist/` 由同端口 `http-server.ts` 直出，严格遵守 `style-src 'self'` CSP（零内联 `style=`、零运行时 CSS-in-JS、零 Electron / Monaco / xterm）。

---

## 一、桌面与移动一体化信息架构

### 1. 桌面端三区 ADE + 总秘主角与按需视图（3-Zone Desktop ADE）
| 区域 / 视图 | 唯一职责 | 严禁放进去的内容 |
| :--- | :--- | :--- |
| **极简会话顶栏（42px）** | 左侧栏开关（`⌘B`）、会话标题与精简分支徽标（移除总秘空洞副标）；工位居中默认 3 段 **`对话 \| 变更 \| 文件`**（`持续验收` 仅在启用持久化/休眠或当前激活时按需浮现）；右侧保留 **「实景视口」** 开关（全视图可用，唤醒右侧「像素工作室 \| 远程屏幕」）、Split Dock 开关、外部打开与 `⋯` 菜单 | 重复待拍板胶囊、8 按钮杂项墙、装饰胶囊 |
| **左侧工位导轨（256px）** | 仅多机或非回环时展示机群切换（单机隐藏顶部机群胶囊，仅底栏保留低调连接点）；弱化 `[+ 新建 ▾]` 次级描边按钮；全局置顶 **`总秘`** 与 **`待处理`**（0 待办彻底静默）；单行工位列表（`[状态点] [HarnessIcon] 标题` + `+add/-del`，默认「最近活跃」，一键切「按仓库分组」，空仓库不占位）；底栏 `⌘K` + 记忆与规则 + 设置 + 主题切换 | 双行哈希分支噪音、空仓库占位墙、长 Token 明细 |
| **居中主工作台** | 默认居中**总秘对话**为唯一主角（100% 垂直高度，零顶部横幅占用）；工位按分段视图切换 `对话` / `变更` / `文件` / 按需 `持续验收` | 原始 `<pre>` 长日志墙、未折叠大块工具输出 |
| **右侧按需 Split Dock** | 默认收起；三语境极简收敛：工位分屏 Diff 态只留 `变更审阅 (N 文件)` + 刷新/切回/关闭；实景视口态收敛为 **`像素工作室`**（`280px` 等轴舞台 + 工位快捷入口 + zoom-2 全景弹窗）与 **`远程屏幕`**（L1 只读桌面看屏与 Agent 浏览器快照）+ 铃铛快捷切回待处理；全局指挥态收敛为 **`待你处理 (N)`** 与 **`后台动态`**（内嵌 4 个轻量过滤胶囊），支持左侧拖宽（守住中间时间线 ≥ 320px） | 冗余「全部」聚合墙、内置 Monaco / xterm |
| **治理弹窗 & 命令面板（`⌘K`）** | 记忆与规则、护栏、工作流配方、模型与仓库；`⌘K` 全键盘模糊跳转（`↑/↓/Enter/Esc`） | 仅鼠标点击的静态按钮墙 |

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
3. **统一悬浮输入台（零漏水双态 Composer Pod）**：
   - `.composer-shell` 采用 `12px` 圆角（`--r-lg`）、`1px solid var(--line-mid)`、悬浮阴影 `--shadow-pod`，聚焦时边框加深至 `--line-strong`；
   - 顶部为文件/图片芯片与全宽无边框 `<textarea>`；底部工具栏 `.composer-foot` 无内部分隔线，工位模式下集成附图、单色 `HarnessIcon` + `#` 执行器切换胶囊、`@` 文件快选、`/` 命令快选与 `@ws` 工作区标；**总秘模式下严格隐藏 `#` 执行器、`@` 文件与 `@ws` 胶囊（防止 `/api/chat` 静默丢弃上下文造成漏水）**；右侧集成端侧语音听写、`■` 停止与 `32px` 单色圆形主发送键（`--cta-bg` / `--cta-ink`）。
4. **流式流畅度与排队状态机**：
   - 保留 **Paced Text Reveal**（`rAF` 平滑吐字）、**Incremental Streaming Markdown Splitter**（≤ 2,000 字符分片 `React.memo` 冻结）与 **Queue/Steer 状态机**（运行中 `Enter` 插队 `steer`、不支持时诚实回退 `queue`、`⌘Enter` 下轮排队、`Esc` 停止并保留队列）。

---

## 三、冻结设计令牌（Design Tokens）

> 规则：所有前端样式必须引用 `app/src/styles/tokens.css` 令牌，严禁散落硬编码十六进制色值（仅 `studio/palette.ts` Canvas2D 调色板受控例外）。严格遵守 CSP `style-src 'self'`：严禁内联 `style="..."` / `style={{...}}` / `cssText`；动态几何仅允许通过 CSSOM `document.documentElement.style.setProperty(...)` 更新 `--composer-h`、`--dock-w`、`--vvh`、`--vv-top`。

```css
:root {
  /* Warm-Neutral Stone Light（≥92% 暖石中性底，六叠加态 WCAG AA ≥ 4.5:1） */
  --bg-desk: #ffffff;
  --bg-panel: #f7f6f4;
  --bg-sheet: #ffffff;
  --bg-subtle: #f1f0ed;
  --bg-wash: rgba(24, 24, 27, 0.045);
  --bg-wash-hover: rgba(24, 24, 27, 0.08);
  --bg-backdrop: rgba(24, 24, 27, 0.45);
  --line-soft: rgba(24, 24, 27, 0.075);
  --line-mid: rgba(24, 24, 27, 0.13);
  --line-strong: rgba(24, 24, 27, 0.24);
  --ink: #18181b;
  --ink-secondary: #4b4b53;
  --ink-muted: #616169;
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
  --brass: #a3470a;
  --brass-bright: #f59e0b;
  --brass-wash: rgba(217, 119, 6, 0.09);
  --brass-line: rgba(217, 119, 6, 0.25);
  --rust: #b91c1c;
  --rust-wash: rgba(220, 38, 38, 0.09);
  --diff-add-bg: rgba(16, 185, 129, 0.10);
  --diff-add-word: rgba(16, 185, 129, 0.24);
  --diff-del-bg: rgba(220, 38, 38, 0.09);
  --diff-del-word: rgba(220, 38, 38, 0.22);
  --diff-hunk-bg: rgba(37, 99, 235, 0.07);
  --hl-keyword: #7c3aed;
  --hl-string: #047857;
  --hl-number: #a3470a;
  --hl-title: #2563eb;
  --hl-comment: #616169;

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
  --shadow-pod: 0 2px 10px rgba(24, 24, 27, 0.05), 0 1px 2px rgba(24, 24, 27, 0.04);
  --shadow-pop: 0 12px 32px rgba(24, 24, 27, 0.12);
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
