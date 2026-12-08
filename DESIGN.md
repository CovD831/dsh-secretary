# DESIGN.md — dsh-secretary 产品设计与视觉规范

> 定位：面向个人研发老板的单主焦私人工程秘书工作台（单条人话对话主线 + 悬浮待拍板条 + 右侧可收起微缩像素工作室与治理抽屉）。
> 审美方向：**静谧胡桃木制图室（Calm Atelier）**——全部色值与图标直取自归档 38 色像素工作室调色板（暖宣纸 / 胡桃夜灯双主题），去重框、去柔焦大圆角 SaaS AI 味；正文与 Diff 保持原生锐利排版，全屏唯一视觉重锚点留给 38 色微缩像素沙盘。
> 技术栈：零构建 Vanilla ESM（`web/` 同端口直出，严格遵守 `style-src 'self'` CSP，零 React/Vite/PixiJS 依赖）。

---

## 一、以用户为核心的交互准则

1. **单主焦零左侧多 Session 栏**：任何时刻只维护唯一一条与总秘的活对话；后台并发 Worker 状态通过右侧微缩像素沙盘的余光感知与对话内 1 行过程条呈现，绝不增加多会话左侧栏逼迫老板做线程调度。
2. **信息单一落点（去重复）**：待拍板审批收口在输入框上方单行「待拍板条」，有项即现、无项隐身；完整 Diff、验单命令输出与无损轨迹收进右侧抽屉，主对话只保留人话回复与精简回执。
3. **窗口内闭环与快捷控制**：模型配置、连通探测、审批模式切换、工作区管理、Worktree 合并/清理、工作流阶段切换与记忆治理均在界面内完成且即时生效，高频项在输入框底栏一键直达。
4. **严格只读投影与诚实状态**：像素沙盘与所有前端视图一律是后端 HTTP/SSE 真源的只读投影；连接状态、运行中工具、任务失败与未测状态如实呈现，破坏性操作采用就地明确反馈，严禁 `window.alert` / `window.confirm`。

---

## 二、信息架构与视图职责边界

| 区域 / 视图 | 唯一职责 | 严禁放进去的内容 |
| :--- | :--- | :--- |
| **顶栏（44px）** | 品牌章、实时连接与活跃工位遥测、`⌘K`、日间/夜灯主题切换、右侧工作室收起开关 | 4 枚常驻后台管理 Tab、宣传口号、装饰徽章 |
| **左侧主制图台** | 老板与总秘单主线对话、1 行运行中任务条、精简交付回执、单行待拍板条、输入台 | 左侧多 Session 列表、大段裸 token/沙箱/全量 Diff 墙、点阵背景噪点 |
| **右侧工作室上槽** | 38 色 Canvas2D 微缩像素沙盘（`1x / 2x / 全园`），只读映射秘书/Worker/待裁/记忆状态 | 业务写逻辑、重型游戏 HUD、独立表单 |
| **右侧抽屉·任务** | 任务筛选、手动派发、Worktree Diff 审查与合并/清理、无损轨迹、黄金回放采集 | 模型密钥配置、记忆编辑 |
| **右侧抽屉·工作流** | Deposit 规则列表、热创建、阶段切换、M0 五指标账本、RSI 提案与回放评估 | 聊天记录、工作区目录配置 |
| **右侧抽屉·记忆** | M1–M6 长期记忆浏览、检索召回、墓碑作废、手动触发 Dreamer | 规则编排、模型设置 |
| **右侧抽屉·设置** | BYOK Provider 管理、模型角色分配、审批模式与工作区增删探测 | 任务轨迹、日志回放 |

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
