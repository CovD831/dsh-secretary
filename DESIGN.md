# DESIGN.md — dsh-secretary 产品设计与视觉规范

> 定位：面向个人研发老板的单主焦私人工程秘书工作台（单条人话对话主线 + 悬浮待拍板条 + 右侧可收起纯净「像素工作室 & 子进程事项台」+ 顶栏呼出的宽幅「工作流 / 记忆 / 设置」专注浮层）。
> 审美方向：**静谧胡桃木制图室（Calm Atelier v3.1）**——全部色值与图标直取自归档 38 色像素工作室调色板（暖宣纸 / 胡桃夜灯双主题），去重框、去柔焦大圆角 SaaS AI 味；正文与 Diff 保持原生锐利排版，全屏唯一视觉重锚点留给 38 色微缩像素沙盘。
> 技术栈：零构建 Vanilla ESM（`web/` 同端口直出，严格遵守 `style-src 'self'` CSP，零 React/Vite/PixiJS 依赖）。

---

## 一、以用户为核心的交互准则

1. **单主焦零左侧多 Session 栏**：任何时刻只维护唯一一条与总秘的活对话；后台并发子进程绝不游走插入聊天记录流，统一固定停靠在右侧「工作室 → 运行中子进程」顶部（右侧收起时则在输入框上方固定停靠 1 行状态胶囊）。
2. **高频现场 vs 低频配置空间解耦**：右侧常驻栏彻底纯化为「微缩像素沙盘 + 子进程与事项台」（去 4-Tab 杂糅）；「工作流」「记忆」「设置」作为低频宽表单/治理面板，从顶栏呼出居中宽幅工作页（`min(920px, 94vw)`，`Esc` 秒回主对话）。
3. **单次提炼双端复用 + 宽幅完整报告（零打断主对话）**：后台子进程完工后，默认**绝不往左侧主对话插入异步卡片或自动长文刷屏**；而是由后台无状态提炼器围绕原任务目标产出唯一精炼简报 `delivery.brief`（150–260 字、禁宽表与大代码块），**同时服务右侧汇报卡与主秘书下轮静默上下文**。右侧卡片零截断展示这份简报，只保留「`完整报告` + `已阅`」（外加编码未合并态的合并/清理）；点「`完整报告`」在居中 920px 宽弹窗舒展阅读完整原始表格、交互式 Diff 与无损轨迹；秘书被追问细节时按 `taskId` 调 `task_status` 查完整底稿。
4. **严格只读投影与诚实状态**：像素沙盘与所有前端视图一律是后端 HTTP/SSE 真源的只读投影；连接状态、运行中工具、任务失败与未测状态如实呈现，破坏性操作采用就地明确反馈，严禁 `window.alert` / `window.confirm`。

---

## 二、信息架构与视图职责边界

| 区域 / 视图 | 唯一职责 | 严禁放进去的内容 |
| :--- | :--- | :--- |
| **顶栏（44px）** | 品牌章、连接态与活跃/新汇报计数、`工作流 / 记忆 / 设置` 轻量浮层入口、`⌘K`、主题切换、工作室收起开关 | 宣传口号、装饰徽章、重型表单 |
| **左侧主制图台** | 老板与总秘 100% 纯净同步对话、收起态 1 行子进程 Dock、单行待拍板条、输入台 | 左侧多 Session 列表、游走在消息间的活子进程条、未请求的后台汇报卡片、异步事件强抢滚动 |
| **右侧工作室上槽** | 38 色 Canvas2D 微缩像素沙盘（`1x / 2x / 全园`），只读映射秘书/Worker/客户端标签/待裁/记忆状态 | 业务写逻辑、重型游戏 HUD、独立表单 |
| **右侧工作室下槽·子进程与汇报台** | 固定置顶「运行中子进程」、零截断展示唯一提炼简报 `delivery.brief` 的「最新汇报（待阅）」卡（仅留 `完整报告` + `已阅`）、活跃事项看板（`doneMeans` + 409 关单闸）、历史任务记录与手动派发 | 原始大表格/长代码块、多余的「接着聊/再提炼」按钮、模型密钥表单、记忆编辑、工作流配置 |
| **居中宽幅弹窗（工作流 / 记忆 / 设置 / 完整报告）** | `工作流`（Deposit 规则、M0 账本、RSI 提案与回放）、`记忆`（M1–M6 与 Dreamer）、`设置`（BYOK 接口、角色路由、回报模式、Orca 式异构 CLI 探测与进程级覆写、工作区管理）、以及任务 **`完整报告`**（原始 Markdown 大表、交互式行评 Diff、验证输出与无损轨迹） | 聊天消息流、运行中子进程实时监控 |

---

## 三、冻结设计令牌（Design Tokens）

> 规则：所有前端样式必须引用下方令牌，严格遵守 CSP `style-src 'self'`（严禁在 HTML/JS 中写内联 `style="..."`），禁止散落未登记的色值与大圆角柔焦阴影。

```css
:root {
  /* 1. Surfaces（暖宣纸日间，零点阵噪点） */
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

  /* 5. Typography（≤2 字体族，底线 ≥ 12px） */
  --font-ui: "PingFang SC", "SF Pro Text", -apple-system, BlinkMacSystemFont, "Hiragino Sans GB", system-ui, sans-serif;
  --font-mono: "SF Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  --text-heading: 0.9375rem;
  --text-body: 0.9375rem;
  --text-sm: 0.8125rem;
  --text-xs: 0.75rem;

  /* 6. Geometry & Motion（4px 栅格，克制微圆角 4px/6px） */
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
}
```

---

## 四、控件分层与精细微交互规范

1. **视觉克制与唯一焦点**：每个视觉区块至多 1 个实心主 CTA（`--sage` 或 `--brass`），其余次级动作与标签默认静默无框（`--bg-wash` 或透明，悬停显轻底）。
2. **行内控件等高与恒定字重**：同行 `<input>` / `<select>` / `<button>` 统一高度（常规 `34px`、紧凑 `28px`）；Tab 与分段切换锁定字重 `500`，只过渡颜色或下划线，杜绝文字横向抖动。
3. **动态数值与像素图像清晰度**：所有耗时、计数、费用、行号统一启用 `font-variant-numeric: tabular-nums`；所有归档像素图标、立绘与 Canvas 强制 `image-rendering: pixelated` 与整数倍率。
4. **显式动效与焦点保活**：所有 CSS 过渡必须具名属性（禁 `transition: all`），尊重 `prefers-reduced-motion`；SSE 增量刷新不得打断正在编辑的输入框或抽屉焦点，所有浮层支持 `Escape` 关闭。

---

## 五、本项目反模式清单（Don'ts）

1. 禁止重新引入左侧多 Session / 多 Bot 侧边栏，破坏单主焦心智。
2. 禁止满屏高对比硬边框、卡片套边框卡片、正文点阵底纹与 2px 厚投影按钮墙。
3. 禁止把完整 token 指标、沙箱字段或长 Diff 墙平铺在主聊天时间线中，或把同一条待拍板状态重复铺成多块卡片。
4. 禁止在 HTML 或 JS 中写入内联 `style="..."`（会触碰 `web-static.ts` 的 `style-src 'self'` CSP 拦截）。
5. 禁止使用 `window.alert` / `window.confirm`、`transition: all`、`< 12px` 文字及 `< 15px` 文字加 `text-shadow`。
6. 禁止像素沙盘反向写状态，或重新引入 React / Vite / PixiJS 重型构建链。
