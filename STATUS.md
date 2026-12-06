# STATUS — dsh-secretary v3 (`v3-pi-core`)

> 更新日期：2026-12-06 ｜ 当前分支：`v3-pi-core`（回滚基线 `v2-superagent` @ `47d0a0b`；v2 WIP 存档分支 `v2-pixel-office-archive` @ `2734a72`）

## 当前基线（Phase A 后端打磨 + Phase B 极简编辑风前端工作台均已完成真机与 Chromium 闭环验收）

- **M1–M5.4 (`fa0bc97`..`7c75c0f`)**：`@earendil-works/pi-coding-agent@1.8.0` 底座、物理零执行秘书、双轨 Worker、`macos-seatbelt` 隔离沙箱、7 层 Git 记忆、M0 事件脊、三档热插拔模块、在线 5 指标账本、轨迹采集配对回放与零依赖 Vanilla ESM 单入口 Web 雏形。
- **Phase A 后端打磨 (`843ff01`)**：
  - 14 套内置 `deposits/` 自动以安全 `observe` 态挂载并诚实分级（5 套真实可执行拦截/验证 + 9 套 `host_scope_only`）；
  - 零阻力「对话即沉淀」（`module_list` / `module_deposit` / `module_set_stage` + `POST /api/modules/guard`，声明式硬约束经 3/3 红绿+变异自测后原子热加载，软习惯 Playbook 同步生效于 Worker 与秘书）；
  - 会话跨重启自动续接 + `POST /api/chat/reset` + `secretary start|stop|status|logs` 守护 CLI；
  - 记忆治理 API（`/api/memory`、`/tombstone`、`/dream`、`/attention/:id`）+ 闲置做梦闭环；
  - BYOK 厂商预设、嵌套 Git 仓库扫描、安全 `git init`、受治理 Worktree GC、`maxTaskTokens` 预算硬熔断、RSI 摩擦提案（守 D5 宪法只提案不自动安装）及 `sidecar` EPIPE 异常修复。
- **Phase B 前端工作台重设计与全能力接线（本次里程碑）**：
  - **视觉方向（遵循 `gemini-frontend-design`）**：改为「建筑纸面 + 深松石绿 `#0D6E6E`」冷静编辑风工作台，彻底去除通用深灰蓝模板、嵌套卡片套卡片、装饰徽章墙与 `< 13px` 小字；严格 2 字体族 + 3 档正文字号（`17px / 15px / 13px`）、`tabular-nums` 数据对齐、显式属性过渡与 `prefers-reduced-motion` 支持，保持零外部依赖、零 CDN 字体、零 `innerHTML` 与严格 CSP。
  - **全量 Phase A 能力可视化**：
    - 主对话区：去框化开屏引导（3 条一键填入提示词含「对话沉淀规则」）、底部状态栏「新会话」按钮、回复后静默同步新沉淀模块；
    - `工作流` 抽屉（[drawer-modules.js](file:///Users/abab/Desktop/dsh-secretary/web/drawer-modules.js)、[drawer-eval.js](file:///Users/abab/Desktop/dsh-secretary/web/drawer-eval.js)）：默认聚焦「可用」分组（用户自建 + 5 套可执行内置），一键切换「宿主域 9 / 全部」、表单支持新建声明式 Guard（含红绿自测回显）与 Playbook、接入 RSI 摩擦提案卡片（人工审核一键切阶段）及在线 5 指标账本；
    - `记忆` 抽屉（[drawer-memory.js](file:///Users/abab/Desktop/dsh-secretary/web/drawer-memory.js)）：做梦状态与「立即做梦巩固」、M1–M4 分层筛选、原话引证展示、就地二次确认撤销、M6 待确认项处理与即时召回预览；
    - `设置` 抽屉（[drawer-settings.js](file:///Users/abab/Desktop/dsh-secretary/web/drawer-settings.js)、[drawer-workspaces.js](file:///Users/abab/Desktop/dsh-secretary/web/drawer-workspaces.js)）：BYOK 常用厂商预设快速填入、单任务 Token 预算熔断上限、普通目录「一键初始化 Git」、嵌套 Git 仓库扫描填入与「清理已合并 Worktree」。

## 验证真值与未提交状态

- **静态卫生与设计自检**：12 个 `web/` 文件 `WEB_AUDIT_BAD: 0`（全部 `node --check` 通过、JS 非空行 ≤ 292、注释 ≤ 0.8%、零 `innerHTML`、零 `transition: all`、零 em-dash、零 `< 13px` 字体）。
- **编译、单测与构建**：`pnpm check` 退出码 `0` — **19/19 测试文件、198/198 用例全绿**，`tsdown` 构建通过。
- **真实 Chromium（`ego-browser`）桌面端 `1440×900` + 移动端 `390×844` 实机交互与视觉验收**：
  - `overflow: false`（`1440/1440` 与 `390/390` 零水平溢出）、实测最小字号 `minFontPx: 13`、`pageErrors: []`；
  - 全链路交互实测通过：开屏一键填入、Enter 发送与 Markdown 表格渲染、工作流抽屉新建 Guard 3/3+变异自测热挂载、RSI 提案展示、记忆抽屉召回与撤销（`1 -> 0`）、设置抽屉 BYOK 预设/Worktree GC/嵌套仓扫描命中 `billing-svc`、一键「新会话」重置；全部截图经人工目视复核并完成二轮精修。
- **未提交状态**：仅 `.DS_Store`（未追踪，永不提交）。

## 已证伪 / 明确不做项

- **不做像素游戏前端 / React+Vite 重壳**：保持零依赖 Vanilla ESM 同端口托管。
- **不引入外链 Web 字体或前端打包器**：严格守住本地回环 CSP（`default-src 'self'`）与离线秒开。
- **暂缓单一 IM（飞书）接入**：前后端日用稳定后统一规划多 IM 薄通道适配（微信/QQ/飞书）。

## 下一步（≤ 5 条）

1. **直接启动本地守护服务投入日常使用**：运行 `node lib/cli.js start --open`（若旧版 14:38 进程仍在先停掉），开始用真实项目日常对话、派发编码任务并口述沉淀个人工作流。
2. **积累真实 M0 轨迹与黄金回放集**：连续日用若干任务后，在「任务」抽屉一键采集正反样本并在「工作流」抽屉验证配对回放与 RSI 提案。
3. **Phase C（日用顺手后）**：抽象统一薄 IM 通道接口，批量接入微信 / QQ / 飞书消息与审批推送。
