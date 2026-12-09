# STATUS — dsh-secretary v3 (`v3-pi-core`)

> 更新日期：2026-12-09 ｜ 当前分支：`v3-pi-core`（回滚基线 `v2-superagent` @ `47d0a0b`；v2 WIP 存档 `v2-pixel-office-archive` @ `2734a72`）

## 当前基线（Plan A 1–4B + Stage 5A P0 + Stage 5B P1 + Stage 6B P2 + Stage 7 P3 & 联网检索 已全量合入）

- **M1–M5.4、阶段 1–4B、Stage 5A P0 & Stage 5B P1 (`fa0bc97`..`57875d6`)**：`@earendil-works/pi-coding-agent@1.8.0` 底座、物理零执行秘书、双轨 Worker、`macos-seatbelt` `.env*` 内核禁读写 + `pm-cache` 重定向 + PGID `pid+lstart` 孤儿收割、7 层 Git 记忆、M0 事件脊（1000ms 防抖）、14 套 `deposits/`、统一 4 段 Diff 复核管线、异步 Worktree + 沙箱 `prepare`、Claude 瘦身流式守卫 + 外部轨迹 + 60s 探测缓存、Token 瘦身/胶囊/输出裁剪、`waiting_quota` 自动续跑与规范化 SQLite `tasks` 表（`WAL + synchronous=NORMAL`）。
- **Stage 6B · P2 Orca 级工作台与 Muse 式实时插队纠偏 (`4b7bbc1`..`25fe16d`)**：`DESIGN.md` v3.2 冻结令牌与严格 CSP、Muse 式 `POST /api/chat/steer` 回复期实时插队与 `<6s` 合规只读快路径、1380px 4 页签任务检查器（240px 文件树 + Unified/Split + `hljs` + 词级 Diff + 批量批注 + `git merge-tree` 脏工作树冲突预检 + 一键变基解冲突 + `gh pr create` + `refs/dsh-checkpoints/` 检查点回退）、4 段注意力分诊栏、可折叠离屏沙盘、多裁决队列与真 `⌘K`。
- **Stage 7 · P3 独有护城河与安全只读联网检索 (`715a095`..`fbe4472`)**：
  1. **安全只读联网检索与抓取（`web_search` / `web_fetch`）**：新增 [web-ssrf.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/web-ssrf.ts) 与 [web-tools.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/web-tools.ts)——DNS 固定传输（`createPinnedLookup` + `node:http/https` SNI 保真，防 DNS 重绑定；支持本机 Clash/Surge TUN Fake-IP `198.18.0.0/15` 公共域名解析，严拒字面量内网 IP、非 200–599 状态码与单标签内网名）、逐跳重定向复验与 512KB 流式字节封顶、随机 Nonce `[UNTRUSTED_WEB_DATA nonce=...]` 边界、防外泄 URL 来源门禁（仅放行 `web_search` 返回 URL、老板原话 URL 或 `wttr.in`/`open-meteo` 气象参考主机，且 Worker 绑定 `lastBossText` 阻断二跳偷渡）、默认免密钥 `bing-rss`（`cn.bing.com` RSS → `cn.bing.com` HTML → `www.bing.com` RSS 兜底）+ 可选 BYOK（Tavily / Brave / Bocha / SearXNG，密钥 `0o600` 落盘脱敏），同步接入秘书与 Pi Worker 并记录 M0 `web.queried`。
  2. **全 Harness Deposit 飞轮 + Claude `0500` `PreToolUse` 钩子**：新增 [flywheel.ts](file:///Users/abab/Desktop/dsh-secretary/src/modules/flywheel.ts) 与 [claude-pretool-hook.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/cli-adapters/claude-pretool-hook.ts)——`run_task` 补齐 `declaredPaths` 并持久化于 `TaskRecord`（激活 `verify.changed-paths` 且重试/返工不丢失）；RSI 候选卡与 Diff 批注支持一键「预填沉淀 Guard」（保留 `mustAllowSamples`/`mustBlockSamples`/`repairHint`，默认 `observe` 严禁自动安装）；Claude coding 任务自动生成只读 `0o500` 外部目录 `PreToolUse` 钩子（拦截 `.env*`/敏感目录/Grep glob/禁用命令/吞退出码/`allowedPrefixSets` 交集与 `declaredPaths` glob），异常 JSON 失败闭锁（exit `2`），`delivery.preToolGuardStatus` 如实晋级为 `'enforced'`。
  3. **自校准信任、治理 ROI 与记忆一键 `git revert`**：新增 [governance-roi.ts](file:///Users/abab/Desktop/dsh-secretary/src/eval/governance-roi.ts) 与 [git-revert.ts](file:///Users/abab/Desktop/dsh-secretary/src/memory/git-revert.ts)——补齐 `falseBlock` 与 `module.override_rejected` 真实埋点贯通 `bossRejectCount`；实现 `fitTemperatureScaler()` 温度缩放拟合与 ECE 评估闭环（`<6` 样本诚实 `unmeasured`，拟合后写入 `KV.governance.temperatureScaler` 并实时生效于 `RuleDecisionOracle`）；接入 `mineWorkflowSopDrafts()` 流程草案、`computeMemoryBelievabilityMetrics()` 3 项可信指标、`dreamer` 编码工单结束轻量增量触发（`ticket_end` 不跑全量深度巩固且游标封顶 50 条）与仅限 `m1–m6`（`--no-renames` 严禁触碰 `m0/`、冲突自动 `revert --abort`）的记忆页一键 `git revert` 撤销。
  4. **零 Token `--precheck` 常驻巡检调度器 + CSRF 加固**：新增 [patrol-scheduler.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/patrol-scheduler.ts) 与 [stage7-routes.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/stage7-routes.ts)——受 `settings.paused` 总闸硬控，分钟级运行 `stale-ticket-patrol`、`dreamer-scheduled`、`worktree-gc` 及自定义 `--precheck`（专用断网只读 Seatbelt + 最小化环境 + 无沙箱失败闭锁），空闲零 Token 消耗；[http-server.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/http-server.ts) 补齐非回环 `Origin` 403 与非 JSON 写请求 415 CSRF 防护；前端 [drawer-eval.js](file:///Users/abab/Desktop/dsh-secretary/web/drawer-eval.js)、[drawer-modules.js](file:///Users/abab/Desktop/dsh-secretary/web/drawer-modules.js)、[drawer-memory.js](file:///Users/abab/Desktop/dsh-secretary/web/drawer-memory.js)、[drawer-settings-p3.js](file:///Users/abab/Desktop/dsh-secretary/web/drawer-settings-p3.js) 全量接线。

## 验证真值与未提交状态

- **全量类型、单测与构建（`HEAD @ fbe4472`）**：`pnpm typecheck`（exit `0`）、`pnpm vitest run --maxWorkers=2`（exit `0`，**53/53 测试文件、431/431 用例全绿**，含 6 套新增 `tests/stage7-*.spec.ts`）、`pnpm build`（exit `0`，`6 files, 1.47 MB`）。
- **两轮审核 + Claude Opus 5.5 里程碑终审 PASS**：Wave 1 经 `Neon High` 两轮审查关闭全部高危项后合入；全量 Stage 7 经 `Claude Opus 5.5 (High)` 三轮红队审计拦截闭环 B1–B4、R2-B1 及 M1–M11 后终审 **PASS**；全部新建/改动 `src/**/*.ts` 与 `web/*.js`（历史遗留 `drawer-settings.js` 除外）非空物理行均 **≤ 300 行**，注释占比 ≤ 3.1%，`web/` 零内联 `style=`、零 `alert/confirm`、零 `transition: all`。
- **8 大真实用户链路全栈浏览器 E2E 闭环 PASS（隔离沙箱 `4339` 实测 → 9 项真实 Bug 全部修复并复测全绿 → 正式常驻服务 `http://127.0.0.1:4330`, `pid: 34413`）**：覆盖设置（角色路由/联网配置/工作区）、真实联网天气与版本查询、Muse 思考期 `Enter` 实时插队与 Popover、真实 Git 仓库编码任务（默认 `pi` + Worktree + 1380px 4 页签检查器 + Split Diff/`F7` + 批量批注返工 + 检查器热刷新 + `resolved` 持久化 + 一键合并 + WorkItem 结单）、Diff 批注 & RSI 提案一键沉淀 Guard 红绿自测、裁决条 `falseBlock` + 账本「记误拦」+ 温度校准 + SOP 预填、记忆 M2 写入/做梦/即时召回/Tombstone/`git revert` 回滚与召回热刷新、零 Token `--precheck` 巡检（红线 403 / 冷却去重 / 总闸暂停开关）与 `⌘K`/拖宽/双主题；全程 0 Console/CSP/5xx 报错。
- **未提交状态**：仅保留未追踪 `.DS_Store`（永不提交）。

## 已证伪 / 明确不做项

- **不做多 Session 左侧栏、Agent Kanban、Electron/React/Vite/Monaco/xterm/PixiJS 重壳**：保持零构建 Vanilla ESM + 单焦点冷静工作台。
- **不做多 CLI 常驻守护池（`cli-adapters/pool.ts`）与放宽跨 worktree Seatbelt**：保持单任务独立内核沙箱与零常驻内存。
- **不做秘书直接读文件（`workspace_peek`）与无约束任意 URL `web_fetch`**：坚守物理零执行与防外泄 URL 门禁红线。

## 下一步（≤ 5 条）

1. **可选配置高质量联网搜索 Key（Tavily / Brave / Bocha）**：免密钥 `bing-rss` 对天气 API 与英文/短查询有效，但在「设置 → 联网检索」填入一个 Tavily / Bocha Key 后，复杂中文资讯（如门票实时动态价）命中率会大幅跃升。
2. **多端 IM 适配（飞书 / 微信 / QQ）**：在现有 `http://127.0.0.1:4330` 控制面外挂薄适配器（收发消息 + 裁决卡片 + 汇报推送）。
3. **技术债小整理（按需）**：`secretary-host.ts` / `workers.ts` / `worker-guard.ts` / `http-server.ts` 均处于 300 非空行边界，下次功能扩展前先各拆 1 个薄辅助模块留出余量。
