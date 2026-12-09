# DESIGN.md — dsh-secretary 产品设计与视觉规范（v3.2）

> 定位：面向个人研发老板的单主焦私人工程秘书与代码交付工作台（单条纯净人话对话主线 + Muse 式思考期实时插队纠偏 + 多队列待拍板条 + 右侧可拖宽/可折叠沙盘的注意力分诊台 + 双档居中专注浮层：920px 治理配置页 & 1380px 按需任务审查大窗）。
> 审美方向：**静谧胡桃木制图室（Calm Atelier v3.2）**——全部色值与图标直取自归档 38 色像素工作室调色板（暖宣纸 / 胡桃夜灯双主题），≥ 85% 面积保持暖中性底，去重框与柔焦 SaaS AI 味；正文、Diff 与语法高亮采用原生锐利排版，全屏唯一视觉重锚点留给可独立折叠的 38 色微缩像素沙盘。
> 技术栈：零构建 Vanilla ESM（`web/` 同端口直出，严格遵守 `style-src 'self'` CSP，零 React / Vite / Monaco / xterm / PixiJS 依赖；仅允许 `web/vendor/` 存放经审计的极小零构建纯 CSS-class ESM，本期仅 `web/vendor/hljs.js`）。

---

## 一、以用户为核心的交互准则

1. **单主焦零左侧多 Session 栏**：任何时刻只维护唯一一条与总秘的活对话；后台并发子进程绝不游走插入聊天记录流，统一停靠在右侧注意力分诊台（右侧收起时则在输入框上方固定停靠 1 行状态胶囊）。
2. **Muse 式无阻塞思考期插队纠偏与零往返派发**：秘书思考、调用工具或流式输出期间**绝不 409 锁死输入框**——按 `Enter` 默认**实时插队补充/纠偏**（直连 `session.steer()`，老板可在 AI 思考或刚派发任务的间隙继续追加想法与纠偏，聊天流 `0ms` 乐观回显并标「插队补充」，支持连续多条追加）；按 `⌘Enter`（或点击次按钮「排到下轮」）走**下轮排队**（`session.followUp()`）；`Shift+Enter` 换行，`↑/↓` 翻阅草稿历史，文本框 `36px–180px` 自动增高并持久草稿。目标工作区、执行器（Harness）、模型与思考强度（Effort）全部在输入台底栏以轻量浮层原地切换。
3. **单次提炼双端复用 + 按需 1380px 深度审查**：后台子进程完工后绝不往左侧主对话刷长文；无状态提炼器产出的唯一精炼简报 `delivery.brief` 同时服务右侧卡片与主秘书下轮静默上下文。右侧卡片保持克制（已完成仅留 `审 Diff / 完整报告`、`已阅` 及未合并态的合并/两步确认丢弃；失败/限流态允许 `重试 / 换执行器重试`）。点开任务按需进入 `1380px` 审查大窗，直达 `Diff 审查 / 实时流 / 完整报告 / 无损轨迹`，`Esc` 秒回主对话。
4. **批注一次送达与交付安全闭环**：代码评审支持跨文件收集多条行级批注草稿后一次性派返工，并持久化批注线程与 `resolved` 状态；合并前提供分叉点状态与 `git merge-tree` 冲突预检，冲突可一键派原 Worker 在 Seatbelt 下变基解冲突；所有破坏性动作（丢弃未合并分支、单文件回滚、归档会话、检查点回退）强制采用**就地两步确认**，严禁 `window.alert` / `window.confirm`。
5. **只读投影、诚实三态与安静感知**：像素沙盘与所有前端视图一律是后端 HTTP/SSE 真源的只读投影；`unmeasured`、`waiting_quota`、审批命令参数与失败原因如实呈现；后台切出标签页时通过动态 `document.title` 与可选桌面通知提醒 `needs_you`，绝不滥用弹窗打扰。

---

## 二、信息架构与视图职责边界

| 区域 / 视图 | 唯一职责 | 严禁放进去的内容 |
| :--- | :--- | :--- |
| **顶栏（44px）** | 品牌章、连接态与真实计数徽标、`工作流 / 记忆 / 设置` 浮层入口（含真实 M6/RSI 待办微点）、`⌘K`、主题切换、工作室收起开关 | 宣传口号、装饰类别胶囊、重型表单 |
| **左侧主制图台** | 老板与总秘 100% 纯净同步对话（含 `<6s` 合规快速只读回执与 Muse 式思考期插队补充回显）、收起态 1 行子进程 Dock、多队列待拍板条（`< 1/N >` + 完整脱敏命令/路径）、无阻塞插队/排队输入台与底栏内联选择器 | 左侧多 Session 树、Agent Kanban、游走在消息间的活子进程条、未请求的后台长汇报墙、异步事件强抢滚动 |
| **右侧工作室上槽** | 38 色 Canvas2D 微缩像素沙盘（默认展开，`1x / 2x / 全园` + 一键「**收起沙盘**」为 30px 顶栏状态条并持久化），只读映射秘书/Worker/客户端/待裁/记忆状态 | 业务写逻辑、重型游戏 HUD、独立表单、空闲 60fps 空转动画 |
| **右侧工作室下槽·注意力分诊台** | 可拖宽（`340px–640px`），按紧迫度单一分区：**`需你处理`**（全部待拍板 + 失败/限流恢复）→ **`待审与待合并`**（未读简报 + 未合并 worktree `+N/-M`）→ **`推进中`**（按 WorkItem 分组、1s 实时计时 + 阶段胶囊）→ **`历史归档`**（工作区/状态筛选）；WorkItem 展开显示关联任务/裁决与可点击 409 直达按钮 | 原始大表格/长 Diff 墙、4 套重复的任务列表、模型密钥表单、记忆编辑、工作流配置 |
| **治理配置弹窗（`min(920px, 94vw)`）** | `工作流`（Deposit 规则、M0 账本、RSI 提案与回放）、`记忆`（M1–M6 与 Dreamer）、`设置`（子页签：模型接口 / 角色路由含 Effort / 异构 CLI 探测与覆写 / 工作区管理含 `cowPaths`·`verifyCommands`·`prepare`·`approvalMode`） | 聊天消息流、长代码 Diff 审阅、实时任务控制台 |
| **任务审查大窗（`min(1380px, 96vw) × 92vh`）** | 按需呼出的 4 页签工程审阅台：**`Diff 审查`**（240px 文件树 + Unified/Split + `hljs` 高亮 + 词级 Diff + `F7` 跳 Hunk + 批量行级批注与 `resolved` + 单文件回滚 + 冲突预检/变基/显式 `gh pr create`/检查点回退）、**`实时流`**（阶段胶囊 + 流式输出 + Token/费用表 + `steer` 纠偏框 + 重试/换 Harness/复制 CLI 续聊命令）、**`完整报告`**（Markdown 原文 + 校验输出 + 历史批注）、**`无损轨迹`**（全 Harness 轨迹事件） | 全局模型配置表单、聊天主时间线、无确认删除动作 |
| **命令面板（`⌘K`）** | 模糊检索全部活跃任务、WorkItem、工作区、待裁决与常用动作；全键盘 `↑/↓/Enter/Esc`，打开期间冻结注意力排序；配合 `⌘1..6` 注意力瞬切、`⌘\` 收放侧栏、`⌘⇧D` 直达最新 Diff | 仅支持鼠标点击的静态按钮墙 |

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
6. **前端模块体量纪律（≤ 300 非空行）**：所有新建与重构的 `web/*.js` 模块须遵守单文件非空物理行 **≤ 300 行**（将 `drawer-tasks.js` 与 `app.js` 拆分为 `store.js`、`dom.js`、`composer.js`、`rail-triage.js`、`task-inspector.js`、`diff-parser.js`、`diff-viewer.js`、`cmdk.js` 等职责单一 ESM）。

---

## 五、本项目反模式清单（Don'ts）

1. 禁止重新引入左侧多 Session / 多 Worktree / 多 Bot 树，或引入 Agent 看板（Kanban），破坏单主焦心智。
2. 禁止满屏高对比硬边框、卡片套边框卡片、正文点阵底纹、装饰性 `ALL CAPS` 标签与多色按钮墙。
3. 禁止把完整 Token 指标、沙箱字段或长 Diff 墙平铺在主聊天时间线中，或把同一任务在右侧栏重复渲染 3–4 遍。
4. 禁止在 HTML 或 JS 中写入内联 `style="..."` 属性或 `element.style.cssText`（CSP `style-src 'self'` 拦截；纯几何动态值仅允许 CSSOM `setProperty('--...', ...)`）。
5. 禁止使用 `window.alert` / `window.confirm`、`transition: all`、`< 12px` 表单/正文文字及 `< 15px` 文字加 `text-shadow`。
6. 禁止在高频 SSE 事件中整块清空重写聊天列表、任务列表或 Diff 视图容器。
7. 禁止像素沙盘反向写状态，禁止在界面文案中暴露内部工程自白，禁止重新引入 React / Vite / Monaco / xterm / PixiJS 重型构建链。
