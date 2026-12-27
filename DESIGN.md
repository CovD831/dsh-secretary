# DESIGN.md — dsh-secretary 产品设计与视觉规范（v10.0 · 像素指挥室 · 注意力收束的个人 Agent）

> **定位**：一个入口派活，一眼看清全局在跑什么，只在需要你时打扰你。
> **技术栈与硬边界**：独立 `app/` 目录极薄 Vite + React 19 + TypeScript，产物直出 `app/dist/` 由同端口 `http-server.ts` 托管；严守 CSP `style-src 'self'`（零内联样式、零 Electron / Monaco / xterm、禁止没有状态语义的装饰性角色、零跨工具爬虫）。

---

## 一、核心产品哲学与 6 条 UX 公理

1. **单一真相导航（Single-Source Navigation）**：
   - 桌面宽屏（`≥ 1024px`）默认展开单根 `256px` 左栏，`⌘B` 或窄屏收缩为 `52px` 图标轨；手机端（`< 768px`）同构切换为底部 3-Tab（`简报 / 态势 / 对话`），设置与主题入口全局唯一置于左栏/深层页，彻底消灭双左栏与顶栏重复按钮。
2. **壳框托画布与三阶表面（Shell Frame + Rounded Canvas）**：
   - 左栏与底部 `26px` 状态条共用 `--bg-shell` 外框；右侧主画布以圆角细边（`10px`、`1px solid var(--line-soft)`）浮于外框之上。外框 / 画布 / 悬浮卡片保持清晰明度阶梯，严禁框套框。
3. **雾蓝微染冷中性 + 像素状态签名（Mist Slate + State-Carrying Pixel Roster）**：
   - 文字、按钮与表单保持低彩度 Mist Slate 现代清晰，不搞全像素 UI；语义状态色（绿 / 蓝 / 琥珀 / 红）与像素小人姿态严格承载真实状态，**禁止没有状态语义的装饰性角色**（零娱乐 Live2D / 陪伴桌宠）。
4. **简报首屏与常驻派活（Briefing-First + Inline Dispatch Receipt）**：
   - 默认首页为「简报 + 常驻输入台」。桌面端在简报发话后，输入台上方展开 `≤ 3` 行轻量「总秘派单回执条」，派单落卡后人留在简报不强跳（仅当总秘多轮澄清或用户点击「进入对话」时切往对话页）。仅在全系统零历史数据冷启动时才退化为极简引导；工作台底部常驻可折叠「活跃工位实时条」。
5. **全局实时感知与三态诚实投影（Three-State Honesty）**：
   - 底部 `26px` 状态条常驻展示今日用量、缓存命中率与活跃数（一键直达「态势」）。所有前端状态均为 Session Log / M0–M6 的只读投影，`unmeasured` / `unknown` 原样展示琥珀虚线判局芯片与问号姿态，严禁洗白为运行中、通过或 `$0.00`。
6. **数据驱动显隐、短文案与安静退出（Data-Driven Disclosure）**：
   - 废除蜂群 / 赛马的 `advancedMode` 硬门控，改为**有数据即在「态势」露出，无数据保持安静**；设置、配方、评估台账与高级实景工具收于深层，关键待办与剪枝/记忆事件冒泡至简报。取消 / 返回保持 ghost 安静态，按钮动词开头 2–4 字，副标题 `≤ 16` 字，杜绝 `中文（englishKey）` 黑话。

---

## 二、双对象模型与三个同构一级界面契约

### 2.1 双对象真源映射
- **联合收件流（简报主角，方案 B 零后端契约膨胀）**：合并 `Ruling`（待裁决/提问）+ `WorkItem`（事项/待验收）+ 需介入/待合入 `Thread`（`waiting_approval` / `lastReport.needsBoss` / `error` / 未合入 worktree diff）。有关联 `workItemId/taskIds` 的卡片双向互跳，无 `WorkItem` 的直连工位直接跳对应会话。
- **工作单元投影（态势主角，`app/src/lib/work-unit-projection.ts`）**：从 `fleet-store.ts` 解耦，独立聚合 `project | session | subagent` 三层，统一推导 `running | waiting_you | stuck | done | failed | idle | unknown`（消费 `ruling.queued`、`thread.report_ready`、`patrol.alert`、`stall-diagnostics` 与蜂群熔断）。

### 2.2 一级界面与空间职责表

| 界面 / 区域 | 核心内容与默认态 | 数据源 | 严禁放进去的内容 |
| :--- | :--- | :--- | :--- |
| **简报（默认首页）** | 置顶「需要我」（1 指拍板审批卡，复用 `once / thread / persistent` 3 档授权、失速告警、待验收与网页图证交付卡）；中部「我不在时」（`daily-digest?since=`）；底部单行「省心度」（`human-tax`，样本不足写“样本不足”）；桌面配常驻输入台与 `≤ 3` 行派单回执条 | `rulings`、`work-items`、`threads`、`daily-digest`、`human-tax` | 多租户甘特图、数字仪表盘墙、三层大框说明墙 |
| **态势** | 顶部全局摘要（`N 项目 · M 会话 · K 在跑 · 等你 · 卡住`）+ 近 1 小时脉冲条；**桌面默认「三项目分区像素指挥室 + Now 实时列表并排」**（活跃会话 `> 8` 自动退化列表）；**手机默认「Now 实时列表 + 顶部迷你像素状态条」**（点状态条展开全景像素房，`≥ 44×44px` 热区） | `WorkUnit` 投影、`threads`、`tasks`、`swarms`、`patrol.alert`、WS 事件 | 无状态语义的装饰动画、挤压手机热区的强制全屏像素图 |
| **对话** | 总秘频道 + 直连工位线程；桌面左栏工位树 + 右侧按需 `DiffDock`（Diff 审阅、**网页速览 Web Peek**；高级工具箱内保留「实景视口（像素工坊 / 远程屏幕）」开关）；手机端 IM 式长会话（语音按住说话、拍照附件） | `threads`、`timeline`、`diff`、WS 事件 | 重复的待处理铃铛/设置图标、默认挤占首屏的右栏、重型 IDE 壳（Monaco/xterm） |
| **底部状态条（`26px`，`--bg-shell`）** | 桌面全局常驻：左「今日用量 · 缓存 · 活跃工位」（点达「态势」）；右「主机在线态 · 轻量体检芯片」 | M0 用量投影、健康探测 | 弹窗警告横幅、多行调试指标 |

- **空间让渡链**：`≥ 1280px` 左栏 `256px` 可与右栏并排；`1024px–1279px` 打开右栏自动将左栏折为 `52px` 图标轨，死保中央主舞台 `≥ 380px`；`< 1024px` 左栏默认 `52px` 且收起右栏；`< 768px` 切换移动端 3-Tab（`简报 / 态势 / 对话`）+ `visualViewport` 锁屏输入台。

---

## 三、关键交互与微契约规范

### 3.1 URL 高亮胶囊、网页速览（Web Peek）与查资料图证
- **URL 高亮胶囊 + 悬停预览条**：`streaming-markdown.ts` 对外链输出 `.md-url-chip` 高亮胶囊，外层事件委托挂载全局单例 `LinkPreviewPopover`（不破坏 `2KB SealedHeadChunk` 冻结缓存，零内联样式）。桌面悬停 `180ms` 在上方浮出完整 URL、`[复制]` 与 `[↗ 外部打开]`；手机端点击弹出底部速览抽屉。
- **右侧「网页速览 Web Peek」（替代易被 `X-Frame-Options` 拦截白屏的跨站 `<iframe>`）**：桌面点击 URL 胶囊时在右侧 `DiffDock` 打开「网页速览」，由后端受控浏览器抓拍**高清视口截图 + 页面标题 + 提炼正文摘要**（同源二进制流，桌面与手机 E2EE 中继同享，带短缓存）；仅本机桌面访问 `http://127.0.0.1:*` / `http://localhost:*` 时额外提供 `[实时交互预览]` 局部切换。一切后端抓拍前置复用 `assertAllowedEgoUrl` 双阶段 SSRF 与受保护本地端口拦截。
- **AI 查资料自动回传同源图证**：打通 `ego_screenshot -> AttachmentStore`（自动写入同源 `/api/attachments/<id>` 并附 `sourceUrl / pageTitle`，严守 `img-src 'self' data: blob:` CSP），每轮查资料硬控 **1–3 张**核心结论页截图防刷屏；前端在简报交付卡与回复底部以紧凑横向「网页图证缩略条」展示，支持点击灯箱放大。

### 3.2 全覆盖设置页（`.gov-page-shell`）
- 从左栏或 `⌘,` 打开默认落点必为「通用」（严禁误跳模型路由）；唯一退出路径为左栏置顶 `← 返回工作台` 与 `Esc`（移除右栏重复 `×`）。
- 左栏 `236px` 排布 4 组（基础 / 模型与工作区 / 连接与安全 / 默认折叠的高级）；右区页头标题与正文列共用居中限宽容器（常规 `max-width: 720px`；宽表 `1040px`），组外标题 + 组内 `1px` 分隔，即改即存。

---

## 四、冻结设计令牌 v10.0（实算 WCAG AA ≥ 4.5:1）

> **铁律**：所有样式必须引用 `app/src/styles/tokens.css` 令牌，严禁组件或 CSS 散落十六进制硬编码（仅 `studio/palette.ts` Canvas2D 像素调色板受控例外）。严格遵守 CSP `style-src 'self'`：动态几何仅允许经 CSSOM 更新 `--composer-h`、`--dock-w`、`--vvh`、`--vv-top`。

```css
:root {
  /* Mist Slate Light（默认雾蓝冷中性浅色） */
  --bg-shell: #edf0f7;
  --bg-desk: #fafbfe;
  --bg-panel: #f3f5fa;
  --bg-sheet: #ffffff;
  --bg-subtle: #e5e9f2;
  --bg-wash: rgba(24, 28, 36, 0.04);
  --bg-wash-hover: rgba(24, 28, 36, 0.075);
  --bg-backdrop: rgba(18, 22, 30, 0.38);

  --line-soft: rgba(24, 28, 36, 0.08);
  --line-mid: rgba(24, 28, 36, 0.14);
  --line-strong: rgba(24, 28, 36, 0.24);
  --highlight-top: rgba(255, 255, 255, 0.78);

  --ink: #181c24;
  --ink-secondary: #475063;
  --ink-muted: #525b70;

  --cta-bg: #4661ad;
  --cta-hover: #3b5397;
  --cta-ink: #ffffff;

  --sage: #18634a;
  --slate-blue: #245499;
  --brass: #924606;
  --rust: #ae3023;

  --rail-w: 52px;
  --sidebar-w: 256px;
  --statusbar-h: 26px;
  --shell-inset: 6px;
  --dock-w: clamp(320px, 31vw, 440px);
  --stage-max-w: 720px;
}

[data-theme="dark"] {
  /* Mist Slate Dark（默认雾蓝冷中性深色） */
  --bg-shell: #13161e;
  --bg-desk: #1a1e28;
  --bg-panel: #202532;
  --bg-sheet: #232836;
  --bg-subtle: #2b3142;
  --bg-wash: rgba(238, 241, 247, 0.05);
  --bg-wash-hover: rgba(238, 241, 247, 0.09);
  --bg-backdrop: rgba(8, 10, 14, 0.66);

  --line-soft: rgba(238, 241, 247, 0.08);
  --line-mid: rgba(238, 241, 247, 0.14);
  --line-strong: rgba(238, 241, 247, 0.25);
  --highlight-top: rgba(238, 241, 247, 0.07);

  --ink: #eef1f7;
  --ink-secondary: #b5bfd4;
  --ink-muted: #a4afc6;

  --cta-bg: #8faaf0;
  --cta-hover: #a6bdf4;
  --cta-ink: #111827;

  --sage: #56cfa0;
  --slate-blue: #85b2f2;
  --brass: #edb255;
  --rust: #f08078;
}
```

### 受控个性化投影表（`document.documentElement.dataset.*`）

| 属性 (`dataset.*`) | 允许取值 | 默认 | 作用域 / 令牌映射 |
| :--- | :--- | :--- | :--- |
| `data-theme` | `dark` / `light`（偏好支持 `system`） | `dark` | 暗/亮双模基底与 `color-scheme` |
| `data-palette` | 未设(`mist` 雾蓝冷中性) / `graphite` / `atelier` / `terracotta` | `mist` | 外壳、圆角画布、文字与默认 CTA |
| `data-accent` | 未设(`mist` / 色板默认) / `ink` / `sage` / `slate` / `brass` / `rust` | 色板默认 | 仅覆盖 `--cta-bg` / `--cta-hover` / `--cta-ink` |
| `data-ui-size` | `sm` / `md` / `lg` | `md` | `--text-body` / `--text-sm` / `--text-heading` |
| `data-code-size` | `sm` / `md` / `lg` | `md` | `--text-code`（作用于 `.code-pre` / `.tool-pre`） |
| `data-density` | `comfortable` / `compact` | `comfortable` | `--ctrl-md`（34→30px）/ `--ctrl-sm`（28→26px） |
| `data-chat-width` | `standard` / `wide` | `standard` | `--stage-max-w`（720→900px） |

---

## 五、微工艺、遥测诚实性与反模式禁令

1. **视觉与交互微工艺**：同排控件等高（桌面 `34px` / `28px`，手机端热区 `≥ 44×44px`），数字、百分比与耗时强制 `tabular-nums`，标签页切换锁死恒定字重；交互动效遵守 `70ms` / `160ms var(--ease)` 与 `prefers-reduced-motion`，严禁 `transition: all`；保留 Paced Text Reveal、Incremental Markdown Splitter、Queue / Steer 及热保活焦点隔离。
2. **遥测与模型策划**：`ComposerTelemetryBar` 展示会话累计用量与首字 / 帧速（`tokPerSec` 受 `chunkCount >= 2 && decodeMs >= 200 && outTok >= 10` 约束）；`MessageTelemetryFooter` 仅在有真实遥测时渲染；`<= 5` 项枚举用 `SegmentedControl`，长列表模型用 `ModelPickerPopover`。
3. **设置语义与机检约束**：`data-setting-id` 唯一；单行 `.gov-row-title` 默认徽标（`.pill`）≤ 2 个、行尾常驻动作 ≤ 2 个；禁止 `conn-quick-grid` / `conn-quick-card`；搜索框占位词 ≤ 8 字（`搜索设置`）。
4. **反模式禁令**：
   - 严禁模板冷蓝死黑 `#0d0f12` / `#12151a`、电蓝 `#3b82f6`、荧光紫 `#c084fc`；
   - 严禁顶栏与左栏重复导航/设置/主题图标、首屏大框墙与跨站全网 `<iframe>`；
   - 严禁 `< 12px` 字号、`< 15px` 文字加 `text-shadow`、`window.alert` / `window.confirm`；
   - 严禁产品 TS/TSX 单文件超过 **300 非空物理行**或注释占比超过 **15%**。

---

## 六、v10 分阶段实施与多端只读安全边界

- **P0 地基（已完成）**：`v3-pi-core` 基线落盘 + `feat/command-desk` 分支切出；补齐 `sse.ts` 白名单、`patrol.alert` / `thread.report_ready` / `providers.updated` 消费及跨端拍板冲突提示；输出 §8.1 安全影响面审批卡。
- **P1 静态原型**：基于沙盒真实 JSON 构建 `390px` 手机优先与 `1280px` 桌面原型，经 `ego-browser` 实图验收。
- **P2 简报 + `WorkUnit` 投影 + URL 胶囊 + §8.1 只读放开**：以手机为先落地简报页与态势 `Now` 实时列表，上线 `.md-url-chip` 悬停预览；在获批三要素判据（有效可吊销配对设备 + 物理回环 / Tailscale `100.64.0.0/10` / 本机进程内密钥验真 `relay-e2e` + 精确 `GET` 只读白名单）后放开「收到」档跨端摘要与信号。
- **P3 像素指挥室三分区 + 网页速览 Web Peek + 查资料图证**：改造 `studio/` 为三项目分区与子代理跟班（`> 8` 切列表），打通 `ego_screenshot -> AttachmentStore` 1–3 张图证卡与右侧网页速览。
- **P4 打磨与终审**：`unslop` + `make-interfaces-feel-better` 审计打磨，全量单测与守卫门禁全绿收口。
