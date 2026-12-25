# DESIGN.md — dsh-secretary 产品设计与视觉规范（v7.0 · Quiet Atelier 静谧书房）

> **定位**：面向个人研发者的**归一化总秘工作台**——前景只有一扇安静的唯一对话入口，后台并发工位交由右侧常驻微缩像素工坊以余光（Calm Technology）低耗感知。
> **审美方向**：**Quiet Atelier（静谧书房）**——彻底告别 v6 冷蓝死黑（`#0d0f12`）与拼装后台感。采用 **深夜胡桃炭灰（Warm Charcoal Dark，首次打开默认）** 与 **日光宣纸浅色（Atelier Paper Light，一键可切）** 同色温双模，融合 **Muse 的行内轻卡片温度**、**Orca 的利落工程留白**、**DSH Go 的简洁模式克制** 与 **桃木等距像素工坊的活物陪伴感**。
> **技术栈**：独立 `app/` 目录极薄 Vite + React 19 + TypeScript，产物直出 `app/dist/` 由同端口 `http-server.ts` 托管；严格遵守 CSP `style-src 'self'`（零内联 `style=` / `style={{...}}` / `cssText`、零 Electron / Monaco / xterm）。

---

## 一、核心产品哲学与 UX 公理（Invariant Axioms）

1. **入口归一化优先，像素工坊承担余光感知**：
   - 用户的核心交互永远收敛在**唯一的总秘主入口**——会话创建与命名默认由总秘统一派发，不把「手建 Session + 填标题」的表单成本转嫁给用户。
   - 桌面宽屏（`≥ 1024px`）下，右侧 **360px 像素工坊默认常驻展开**，采用 **常驻小队工坊（Fixed Crew Studio）** 形式，像书桌一角的微缩木质生态箱：**不塞入静态项目新建列表**；空闲时安静呈现房间与静坐待命的常驻班底（总秘 + 调研探员 + 研发工程师，零 RAF 轮询耗电）；派发任务或存在活跃工位时就地激活对应席位与真实坐姿敲键盘动画，额外并发协作者从门口迈步入座，刚交卷或待审任务保留余温驻留态与下方「现场动态」统一列表，**点击即可走进现场贴身对话、查看任务详情或看 Diff**，聊完一键返回总秘。
   - 传统左侧多 Session 列表**默认收起折叠**（`⌘B` 随时呼出），照顾旧习惯；点击侧栏 `+ 新建` 或仓库 `+` **一键直接创建并进入空白会话页（零弹窗、免填标题）**，发第一条消息后自动命名，仅在 `+ ▾` 下拉保留「自定义新建…」高级入口。
   - 窄屏（`< 1024px`）与移动端自动退化为纯归一化单栏 + 顶栏轻状态微胶囊，绝不挤压打字区。
2. **默认「简洁模式（Calm Mode）」与渐进式披露**：
   - 参考 DSH Go 简洁模式：蜂群（Swarm）、赛马（Race）、工作流配方、RSI 评估台账、M1–M6 底层表与「远程屏幕」统统收纳进「设置 / 高级工具箱」，**默认关闭不露面**，需要时一键开启，日常视野零压迫。
   - 顶栏严格收口（桌面总秘态 **≤ 4 个交互区**），消灭按钮墙与重复徽标。
3. **Muse 风格行内轻卡片（Inline Safe & Decision Cards）**：
   - 治理能力（4 形态安全卡连接、Deposit 阻断/审批裁决、记忆确认、任务交付摘要）不再靠重型弹窗和后台表格刷存在感，而是在**需要人的那一刻于对话流内自然浮出一张 12px 圆角轻卡片**：1 句人话结论 + 1–2 个明确按钮，点完即收敛。
   - 对话流内彻底隐藏 `taskId`（`tk-xxxx`）、分支前缀（`sec/`）、`acceptanceItems` 与原始报错堆栈，统一折入默认收起的单行「查看详情」。
4. **默认高级暖炭暗色 + 一键可选宣纸浅色**：
   - 首次访问未显式选过主题时默认进入 **深夜胡桃炭灰（Warm Charcoal Dark）**（`#161514` → `#1C1A18` → `#23201D` + 顶缘暖微光 + 柔象牙字 `#EFECE6`），彻底消灭冷蓝黑与脏灰浑浊感，与 `#201a18` 桃木像素工坊色温同频；顶栏一键即可切换到通透温润的 **日光宣纸浅色（Atelier Paper Light）**。
5. **只读投影诚实性与安全操作**：
   - 前端一律是真源（Session Log / M0–M6）的只读投影，`unmeasured`、未授权、无连接或能力降级必须原样诚实告知。
   - 严禁 `window.alert` / `window.confirm`；破坏性操作使用就地两步确认。

---

## 二、信息架构与视图职责边界

| 区域 / 视图 | 默认态 | 唯一职责 | 严禁放进去的内容 |
| :--- | :--- | :--- | :--- |
| **极简顶栏（44px）** | 常驻 | 左：`[≡ 侧栏 ⌘B]`；中：极简当前位置标题（工位态居中 3 段 `对话 \| 变更 \| 文件`）；右：`[工坊开关]`、`[待处理铃铛（有事才亮）]`、`[设置/主题]` | 8 按钮杂项墙、空洞副标题、重复状态胶囊、调试指标 |
| **归一化主工作台** | 主角（居中 `max-width: 720px`） | 总秘对话流、Muse 行内轻卡片（安全卡/审批卡/交付卡）、悬浮输入台；空态展示温暖简洁问候与轻起点提示词；进入具体工位时按需切换 `对话 / 变更 / 文件` | “Guard / Playbook / M1–M6”说明书墙、静态手建工位卡片墙、裸露 `tk-xxx` 调试日志、全宽 1200px 散落文本 |
| **右侧常驻「实景视口 / 像素工坊」** | 宽屏默认展开（`360px`，可拖宽 `300–520px`）；窄屏自动收起 | 承载 1.4:1 桃木等距像素房间（`280px` 舞台 + zoom-2 全景），仅在存在活跃工位时展示「工位快捷入口」；开启高级工具箱后可切入「远程屏幕」（L1 只读看屏与浏览器快照） | 静态常驻项目新建列表、后台表单墙、内置 Monaco / xterm、静默后台抓屏 |
| **左侧传统会话栏（`252px`）** | **默认折叠收起**（`⌘B` 随时呼出） | 兼容传统多 Session 习惯：`+ 新建` 一键直达空白新会话（零标题弹窗，首条消息自动命名；`+ ▾` 下拉保留「自定义新建…」）、快速搜索 `⌘K`、历史工位列表与底栏治理入口 | 强制弹窗填标题新建、首屏默认展开空列表制造荒凉感、双行哈希噪音 |
| **高级工具箱 & 治理弹窗** | 默认隐藏 / 按需打开 | 高级模式开关下的蜂群、赛马、工作流配方、Deposit 模块台账、M1–M6 记忆明细、远程配对与模型路由设置 | 泄露到默认首屏或强迫每次对话前先配置 |
| **移动端单手 PWA** | `< 768px` 自动启用 | 纯归一化单栏总秘对话 + 顶部轻状态胶囊 + `visualViewport` 锁屏输入台；点进工位支持 `对话 \| 变更 \| 文件` 与 `≥ 44px` 触控热区 | 在手机屏硬塞左右双栏像素工坊、键盘弹起漂移裁切 |

---

## 三、冻结设计令牌（Design Tokens · 全 7 叠加态 WCAG AA ≥ 4.5:1 实算）

> **铁律**：所有前端样式必须引用 `app/src/styles/tokens.css` 令牌，严禁在组件或样式文件中散落硬编码十六进制色值（仅 `studio/palette.ts` Canvas2D 像素调色板受控例外）。严格遵守 CSP `style-src 'self'`：动态几何仅允许经 CSSOM `document.documentElement.style.setProperty(...)` 更新 `--composer-h`、`--dock-w`、`--vvh`、`--vv-top`。

```css
:root {
  /* 1. Atelier Paper Light（日光宣纸浅色 · 可选亮色，≥ 92% 暖中性表面） */
  --bg-desk: #faf9f6;                    /* 底层柔宣纸画布（去刺眼惨白） */
  --bg-panel: #f3f1ec;                   /* 右侧工坊 / 左侧栏暖石灰底面 */
  --bg-sheet: #ffffff;                   /* 悬浮输入台 / Muse 轻卡片 / 弹层纯白浮面 */
  --bg-subtle: #ece9e2;                  /* 用户气泡 / 轻内槽（无边框） */
  --bg-wash: rgba(31, 30, 28, 0.04);
  --bg-wash-hover: rgba(31, 30, 28, 0.075);
  --bg-backdrop: rgba(24, 22, 20, 0.38);

  /* 2. 极轻游丝边框（表面明度分层为主，线框退居其次） */
  --line-soft: rgba(31, 30, 28, 0.065);
  --line-mid: rgba(31, 30, 28, 0.12);
  --line-strong: rgba(31, 30, 28, 0.22);
  --highlight-top: rgba(255, 255, 255, 0.72);

  /* 3. 暖炭墨字阶（7 叠加态实算 WCAG AA ≥ 4.5:1，muted@hoverSubtle = 4.84:1） */
  --ink: #1f1e1c;
  --ink-secondary: #54514a;
  --ink-muted: #5f5b53;

  /* 4. 唯一克制主 CTA 与源自像素房的三原语义色（禁电蓝/霓虹紫） */
  --cta-bg: #262421;
  --cta-hover: #383530;
  --cta-ink: #faf9f6;

  --sage: #1a684e;                       /* 松针绿：在线 / 通过 / 静稳 */
  --sage-hover: #14533e;
  --sage-wash: rgba(26, 104, 78, 0.10);
  --sage-ink: #faf9f6;
  --slate-blue: #285aa2;                 /* 静墨蓝：仅限焦点环 / 链接 / Diff Hunk */
  --slate-wash: rgba(40, 90, 162, 0.09);
  --brass: #9a4a07;                      /* 暖琥珀：运行中 / 需关注 / 待拍板 */
  --brass-bright: #d9822b;
  --brass-wash: rgba(180, 96, 16, 0.10);
  --brass-line: rgba(180, 96, 16, 0.24);
  --rust: #b33326;                       /* 陶土红：阻断 / 报错 / 危险操作 */
  --rust-wash: rgba(185, 56, 42, 0.10);

  /* 5. Diff 与克制代码高亮 */
  --diff-add-bg: rgba(26, 104, 78, 0.09);
  --diff-add-word: rgba(26, 104, 78, 0.22);
  --diff-del-bg: rgba(185, 56, 42, 0.09);
  --diff-del-word: rgba(185, 56, 42, 0.22);
  --diff-hunk-bg: rgba(40, 90, 162, 0.07);
  --hl-keyword: #6d4c9e;
  --hl-string: #1a684e;
  --hl-number: #9a4a07;
  --hl-title: #285aa2;
  --hl-comment: #5f5b53;

  /* 6. 字体与清晰阶梯（≤ 2 字体族；拉大主问候与正文级差；底线 ≥ 12px） */
  --font-ui: "Inter", "SF Pro Text", "PingFang SC", -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
  --font-mono: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, Consolas, monospace;
  --text-display: 1.375rem;              /* 22px：空态问候 / 主舞台锚点 */
  --text-heading: 0.9375rem;             /* 15px：顶栏与卡片标题 */
  --text-body: 0.90625rem;               /* 14.5px：对话正文（line-height 1.68） */
  --text-sm: 0.8125rem;                  /* 13px：控件与列表项 */
  --text-xs: 0.75rem;                    /* 12px：辅助标签底线（严禁更小） */

  /* 7. 4px 网格、同心圆角（r_inner = max(6px, r_outer - pad)）与柔和漫反射影 */
  --r-sm: 6px;
  --r-md: 10px;
  --r-lg: 16px;
  --r-pill: 999px;
  --shadow-pod: 0 2px 12px rgba(31, 30, 28, 0.055), 0 1px 2px rgba(31, 30, 28, 0.035);
  --shadow-card: 0 1px 3px rgba(31, 30, 28, 0.045), 0 4px 14px rgba(31, 30, 28, 0.03);
  --shadow-pop: 0 14px 36px rgba(31, 30, 28, 0.12), 0 2px 6px rgba(31, 30, 28, 0.05);

  --sidebar-w: 252px;
  --dock-w: clamp(320px, 31vw, 440px);
  --stage-max-w: 720px;
  --composer-h: 44px;
  --vvh: 100dvh;
  --vv-top: 0px;
  --ctrl-md: 34px;
  --ctrl-sm: 28px;
  --ease: cubic-bezier(0.22, 1, 0.36, 1);
}

[data-theme="dark"] {
  /* Warm Charcoal Dark（深夜胡桃炭灰 · 默认首开，彻底去冷蓝死黑，与 #201a18 桃木工坊同频） */
  --bg-desk: #161514;
  --bg-panel: #1c1a18;
  --bg-sheet: #23201d;
  --bg-subtle: #2a2723;
  --bg-wash: rgba(247, 243, 235, 0.045);
  --bg-wash-hover: rgba(247, 243, 235, 0.085);
  --bg-backdrop: rgba(10, 9, 8, 0.64);

  --line-soft: rgba(247, 243, 235, 0.07);
  --line-mid: rgba(247, 243, 235, 0.13);
  --line-strong: rgba(247, 243, 235, 0.24);
  --highlight-top: rgba(255, 248, 236, 0.07);  /* 暗色抬升面顶缘微光，破除一坨黑 */

  /* 柔象牙字阶（7 叠加态实算 WCAG AA ≥ 4.5:1，muted@hoverSubtle = 4.82:1） */
  --ink: #efece6;
  --ink-secondary: #c2bcb2;
  --ink-muted: #aca69b;

  --cta-bg: #efece6;
  --cta-hover: #e2ddd3;
  --cta-ink: #161514;

  --sage: #52c79b;
  --sage-hover: #3db588;
  --sage-wash: rgba(82, 199, 155, 0.13);
  --sage-ink: #0e241c;
  --slate-blue: #7eaeeb;
  --slate-wash: rgba(126, 174, 235, 0.13);
  --brass: #e8ab4f;
  --brass-bright: #f2be6b;
  --brass-wash: rgba(232, 171, 79, 0.13);
  --brass-line: rgba(232, 171, 79, 0.28);
  --rust: #e8786d;
  --rust-wash: rgba(232, 120, 109, 0.13);

  --diff-add-bg: rgba(82, 199, 155, 0.12);
  --diff-add-word: rgba(82, 199, 155, 0.26);
  --diff-del-bg: rgba(232, 120, 109, 0.12);
  --diff-del-word: rgba(232, 120, 109, 0.26);
  --diff-hunk-bg: rgba(126, 174, 235, 0.11);
  --hl-keyword: #bca3e8;
  --hl-string: #52c79b;
  --hl-number: #e8ab4f;
  --hl-title: #7eaeeb;
  --hl-comment: #aca69b;

  --shadow-pod: 0 6px 24px rgba(0, 0, 0, 0.34), inset 0 1px 0 var(--highlight-top);
  --shadow-card: 0 2px 10px rgba(0, 0, 0, 0.24), inset 0 1px 0 var(--highlight-top);
  --shadow-pop: 0 18px 44px rgba(0, 0, 0, 0.52), inset 0 1px 0 var(--highlight-top);
}
```

---

## 四、高级简洁的 6 条精细微工艺规范

1. **表面分层先于线框（Surface-First, Hairline-Second）**：
   - 主工作台（`--bg-desk`）、右侧工坊/侧栏（`--bg-panel`）与悬浮输入台/Muse 卡片（`--bg-sheet`）优先靠**明度阶梯 + 漫反射阴影（暗色叠加 `inset 0 1px 0 var(--highlight-top)`）**区分层次，削减全屏到处画 `1px` 硬边框的后台感；严禁边框卡片套边框卡片。
2. **悬浮输入台 = 整屏唯一重心（Claude / Muse 手感）**：
   - 采用 `16px` 外圆角（`--r-lg`）与同心 `10px` 内部控件圆角（`--r-md`），搭配 `--shadow-pod`；聚焦时柔和加深边缘至 `--line-strong` 而无刺眼蓝框外溢。
   - 底部动作栏保持克制（总秘态显式呈现设备主机、工作区/快速加目录胶囊，以及附件 `📎`、`@` 文件引用、`/` 快捷指令、语音与 `32px` 圆形主发送键 `--cta-bg`；仅将 `#` 执行器切换收口在直连工位内）。
3. **无边框对话流与单行静默轨迹**：
   - 用户消息使用无边框 `--bg-subtle` 圆角气泡；总秘回复直接落在 `--bg-desk` 纸面上（居中 `max-width: 720px`，`line-height: 1.68`），营造书籍与书桌般的阅读呼吸感。
   - 工具调用折叠态透明无框，仅在 `running` / `failed` 时亮状态微点；展开态以左侧 `2px solid var(--line-soft)` 引导线缩进，严禁盒套盒；全展开/折叠走 **Disclosure Hold** 零跳变。
4. **字阶、对齐与零抖动微交互**：
   - 同行 `<input>` / `<select>` / `<button>` 严格等高（`34px` / `28px`）；分段 Tab 切换锁定恒定字重 `500`（靠背景滑块与颜色区分，严禁粗细跳动）；所有计数器、耗时与 Diff 行号启用 `tabular-nums`；短导航标签一律 `white-space: nowrap`。
   - 视图切换采用非对称动效（快隐 `70ms` / 慢现 `160ms var(--ease)`）；显式写明过渡属性，严禁 `transition: all`；点击/开关给 `0ms` 乐观反馈，并遵守 `prefers-reduced-motion`。
5. **像素工坊无缝融入与点击即走进现场**：
   - 亮色下桃木等距房以透明底自然浮雕于 `--bg-panel`（`#f3f1ec`）暖石灰面之上；暗色下桃木暗场（`#201a18`）与 `--bg-panel`（`#1c1a18`）色温同频、无冷暖割裂。
   - 工坊只保留精炼的常驻小队房间，不放静态项目新建按钮；空闲时班底安静待命且零空转耗电；一旦总秘或用户拉起活跃工位或后台任务，对应席位即时活跃、刚交卷保留 25 秒余温驻留，并在下方统一浮出现场动态行（`Threads + Tasks`），点击画布小人或行项即切入现场或打开详情，顶栏一键「返回总秘」。
6. **流式性能、Keyed 增量 DOM 与键盘一等公民**：
   - 保留 Paced Text Reveal、Incremental Streaming Markdown Splitter 与 Queue/Steer 状态机；高频 SSE 严禁整容器重写导致选区、草稿或滚动位置丢失。
   - 全浮层支持 `Escape` 关闭，`⌘K` 全局跳转、`⌘B` 收放传统侧栏、`⌘⇧D` 审 Diff、`F7 / Shift+F7` 跳 Hunk、`Enter` 发送/插队、`⌘Enter` 下轮排队、`Shift+Enter` 换行。

---

## 五、硬约束与反模式清单（Guardrails & Don'ts）

1. **禁止冷蓝死黑回归**：严禁在暗色或亮色中使用 `#0d0f12`、`#12151a`、`rgba(15, 23, 42, ...)`、`#3b82f6` 电蓝或 `#c084fc` 荧光紫等通用 AI 模板色。
2. **禁止首屏倒置**：严禁默认敞开空的左侧 Session 栏而把像素工坊藏进角落；严禁在空态首屏堆砌 `Guard / Playbook / M1–M6` 等工程说明书文案。
3. **禁止调试黑话与后台表单泄露**：严禁把 `tk-xxxx`、`sec/`、原始报错 JSON 栈平铺进主对话流；高级工具（蜂群、赛马、远程屏幕、配方、RSI 台账）默认退居折叠开关后，严禁铺满主顶栏。
4. **文件体量与 CSP 红线**：所有 `app/src/**/*.{ts,tsx}` 产品代码单文件非空物理行 **≤ 300 行**，注释占比 **≤ 15%**；严格遵守 `style-src 'self'`，禁止任何内联 `style=` / `style={{...}}` / `cssText`。
5. **交互与可访问性底线**：禁止 `window.alert` / `window.confirm`、禁止 `transition: all`、禁止 `< 12px` 文字、禁止 `< 15px` 文字加 `text-shadow`、禁止框套框、禁止内置 Monaco / xterm / Electron 重壳。
6. **只读投影诚实性**：绝不把 `unmeasured`、缺失权限或未连通状态伪装成绿灯；任何后台静默抓屏一律禁止。

---

## 六、受控个性化与四组设置工作台（v84 · Controlled Customization & Settings IA）

> **边界**：所有外观与交互偏好仅通过 `document.documentElement.dataset.*` 投影到 `app/src/styles/tokens.css` 预审核令牌，**严禁任意自定义色值输入或内联样式**；每套色板与强调色双模均须实算 WCAG AA `≥ 4.5:1`。

| 属性 (`dataset.*`) | 允许取值 | 默认 | 作用域 / 令牌映射 |
| :--- | :--- | :--- | :--- |
| `data-theme` | `dark` / `light`（偏好支持 `system`） | `dark` | 暗/亮双模基底与 `color-scheme` |
| `data-palette` | 未设(`atelier`) / `graphite` / `terracotta` | `atelier` | 中性表面、边框、文字与基础 CTA |
| `data-accent` | 未设(`ink`) / `sage` / `slate` / `brass` / `rust` | `ink` | 仅覆盖 `--cta-bg` / `--cta-hover` / `--cta-ink` |
| `data-ui-size` | `sm` / `md` / `lg` | `md` | `--text-body` / `--text-sm` / `--text-heading` |
| `data-code-size` | `sm` / `md` / `lg` | `md` | `--text-code`（作用于 `.code-pre` / `.tool-pre`） |
| `data-density` | `comfortable` / `compact` | `comfortable` | `--ctrl-md`（34→30px）/ `--ctrl-sm`（28→26px） |
| `data-chat-width` | `standard` / `wide` | `standard` | `--stage-max-w`（720→900px） |

- **设置工作台导航结构（v8.7 扁平 8 主项 + 折叠高级区）**：主栏默认去分组头，仅呈现扁平 8 个高频主项（`通用 / 个性化 / 模型 / 工作区 / 连接器 / 安全存储 / 权限 / 记忆`，其中「通用」合并原外观与对话并兼容旧深链别名）；低频治理项（技能 / 护栏 / 配方 / 运维）收纳于左栏底部折叠「高级」区（待审配方草稿或高级模式自动展开），右上角仅保留关闭键 `×`。
- **模态焦点隔离**：设置弹窗打开期间（`govTab !== null`），主背景壳容器挂 `inert` 与 `aria-hidden="true"`，防止后台裁决条抢占焦点；卸载时同步并经 `setTimeout(0)` 兜底归还触发元素焦点。

## 七、v85 遥测诚实性、分层模型选择器与低基数分段控件
- **低基数 vs 长列表控件边界**：`<= 5` 项固定枚举一律采用可访问 `SegmentedControl`（`role="radiogroup"` / `radio`、roving `tabIndex`、方向键/`Home`/`End` 导航）；动态或长列表（模型、路由池、供应商过滤）统一采用 `ModelPickerPopover`（搜索直达、分组折叠、`.mp-popover` 容器级 `Escape` 阻断冒泡、桌面右对齐触发器 `right: 0` 防横向裁切）。
- **双层诚实遥测**：输入台底栏 `ComposerTelemetryBar` 展示会话/线程累计 Token、首包延迟、帧速与缓存命中率（含详情浮层）；回复底栏 `MessageTelemetryFooter` 仅在存在真实遥测快照时展示 Mira 风格单行脚注，历史无遥测消息只留复制按钮。流式 `tokPerSec` 严格受防突发门槛（`chunkCount >= 2 && decodeMs >= 200 && outTok >= 10`）约束，缓冲式转储不伪造 `ttftMs`，零 Token 错误回合不覆写既有 `lastTelemetry`。
- **模型策划偏好（`disabledModels` / 收藏 / 最近）**：`favoriteModels`、`recentModels`（上限 5）与按 `<providerId>::<modelId>` 隔离的 `disabledModels` 仅存于 `dsh.ui.prefs.v1`（重置外观时保留）；当前生效或已选中的模型永不因黑名单而失联成为孤儿。

## 八、设置工作台极简硬约束（Settings Grammar & Anti-Clutter Rules · v8.7）
1. **单列内嵌分组律（Inset Grouped Only）**：设置与凭据/记忆列表统一采用单列内嵌行分组，**严禁**顶部多列说明大卡片墙（机检拦截 `conn-quick-grid` / `conn-quick-card`）。
2. **单行信息熵硬上限**：单行 `.gov-row-title` 默认态徽标（`.pill`）**≤ 2 个**、行尾常驻动作 **≤ 2 个**；**严禁**同一页或跨面板重复渲染同一列表或配置项（机检跨 `governance/*.tsx` 强制 `data-setting-id` 唯一）。
3. **即改即存律（Auto-Save & Single Source）**：开关、分段选择、模型选型与数字失焦（`onBlur`/`Enter`）**0 额外点击即时生效**并配失败乐观回滚与非法值 `role="alert"` 阻断；每项配置唯一主归属页，禁止退化回手动 `>保存` / `-dirty-pill` 按钮墙。
4. **渐进式表单披露**：新建凭据/连接器弹窗首屏仅展示 **2–3 个必填框**，协议、匹配规则与校验等进阶细节一律折叠进「更多选项」抽屉。
5. **去说明书黑话律**：默认 UI 标题与标签**严禁**出现 `中文（englishKey）` 工程标识符黑话（保留搜索索引 `keywords` 供直达）；左栏搜索框占位词 **≤ 8 字**（如「搜索设置」），严禁截断。
