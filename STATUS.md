# STATUS — dsh-secretary v3 (`v3-pi-core`)

> 更新日期：2026-12-09 ｜ 当前分支：`v3-pi-core`（回滚基线 `v2-superagent` @ `47d0a0b`；v2 WIP 存档 `v2-pixel-office-archive` @ `2734a72`）

## 当前基线（Plan A 1–4B + Stage 5A P0 + Stage 5B P1 + Stage 6B P2 已全量合入）

- **M1–M5.4、阶段 1–4B、Stage 5A P0 & Stage 5B P1 (`fa0bc97`..`57875d6`)**：`@earendil-works/pi-coding-agent@1.8.0` 底座、物理零执行秘书、双轨 Worker、`macos-seatbelt` `.env*` 内核禁读写 + `pm-cache` 重定向 + PGID `pid+lstart` 孤儿收割、7 层 Git 记忆、M0 事件脊（1000ms 防抖）、14 套 `deposits/`、统一 4 段 Diff 复核管线、异步 Worktree + 沙箱 `prepare`、Claude 瘦身流式守卫 + 外部轨迹 + 60s 探测缓存、Token 瘦身/胶囊/输出裁剪、`waiting_quota` 自动续跑与规范化 SQLite `tasks` 表（`WAL + synchronous=NORMAL`）。
- **Stage 6B · P2 Orca 级工作台与 Muse 式实时插队纠偏 (`4b7bbc1`..`25fe16d`)**：
  1. **设计契约升级（`DESIGN.md` v3.2）**：补齐 `--maquette-*`/`--diff-*`/`--hl-*`/`--rail-w`/`--sheet-w-gov`/`--sheet-w-review`/`--diff-tree-w`/`--composer-h` 全部冻结令牌；严格遵守 `style-src 'self'` CSP（零内联 `style=`，纯几何动态值仅 CSSOM `setProperty`）。
  2. **Muse 式思考期实时插队纠偏 + `<6s` 合规快读通道**：[secretary-host.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/secretary-host.ts)、[briefing-prompts.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/briefing-prompts.ts)、[stage6b-routes.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/stage6b-routes.ts) 与 [composer.js](file:///Users/abab/Desktop/dsh-secretary/web/composer.js) 实现回复期无阻塞 `Enter` 实时插队（`POST /api/chat/steer` → Pi `steer()`，支持连续追加与尾部队列消化）、`⌘Enter` 排到下轮（`followUp()`）、`↑/↓` 历史与 `42–180px` 自增高、底栏内联 Popover（Workspace/Harness/Model/Effort）与 `chat.tool` 实时工具胶囊；[secretary-tools.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/secretary-tools.ts) 支持 `run_readonly(waitInline: true)` `<6s` 合规快读通道（仍在独立只读子会话执行、不重复汇报、超时无缝转后台）。
  3. **Orca 级 1380px 任务审查与 Git 交付闭环**：新增 [git-delivery-ops.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/git-delivery-ops.ts)、[diff-parser.js](file:///Users/abab/Desktop/dsh-secretary/web/diff-parser.js)、[diff-viewer.js](file:///Users/abab/Desktop/dsh-secretary/web/diff-viewer.js)、[task-inspector.js](file:///Users/abab/Desktop/dsh-secretary/web/task-inspector.js) 与零构建 [hljs.js](file:///Users/abab/Desktop/dsh-secretary/web/vendor/hljs.js)——240px 文件树（`A/M/D/R`、`+N/-M`、单文件回滚防 glob 注入 `GIT_LITERAL_PATHSPECS=1`）、Unified/Split 对齐双行号、词级 Diff、`F7` Hunk 跳转、批量行级批注 + `resolved` 持久线程、`git merge-tree` 脏工作树冲突预检、一键变基解冲突（并发占位锁 + 失败自动 `rebase --abort`）、显式 `gh pr create`、返工前轻量 `refs/dsh-checkpoints/` 检查点与一键回退、1380px 四页签大窗（`Diff 审查 / 实时流 / 完整报告 / 无损轨迹` + `steer` + 重试/切 Harness + L2 CLI 续聊逃生舱）。
  4. **注意力分诊台、可折叠沙盘、多裁决队列与真 `⌘K`**：重构拆分 `web/app.js`（296 行）并新增 [store.js](file:///Users/abab/Desktop/dsh-secretary/web/store.js)、[dom.js](file:///Users/abab/Desktop/dsh-secretary/web/dom.js)、[rail-triage.js](file:///Users/abab/Desktop/dsh-secretary/web/rail-triage.js)、[cmdk.js](file:///Users/abab/Desktop/dsh-secretary/web/cmdk.js)——4 区注意力分诊、可点击 WorkItem 409 直达按钮、可拖宽分割线（`--rail-w`）、独立「收起沙盘」30px 状态条 + 离屏缓存 ≤12fps、[ruling-strip.js](file:///Users/abab/Desktop/dsh-secretary/web/ruling-strip.js) `< 1/N >` 多队列与脱敏 `inputSummary` 预览、打开期冻结排序 `⌘K` + `⌘1..6`/`⌘\`/`⌘⇧D`/`F7` 热键、动态标题 + 可选桌面通知与 `/api/governance/badges` 顶栏微标。

## 验证真值与未提交状态

- **全量类型、单测与构建**：主工作树 `@ 060e250` + 视觉修补 `@ 25fe16d` 实跑 `pnpm typecheck`（exit `0`）、`pnpm vitest run --maxWorkers=2`（exit `0`，**47/47 测试文件、381/381 用例全绿**，含 7 套新增 `tests/stage6b-*.spec.ts`）、`pnpm build`（exit `0`，`6 files, 1.36 MB`）。
- **独立验证与 Opus 5.5 里程碑终审 PASS**：经 `Neon High` 审查 + 独立验证官多轮退化变红验证 + `Claude Opus 5.5 (High)` 两轮红队终审（拦截闭环 B1–B3 及 7 项 Minor，终审 **PASS**）；全部 Stage 6B 新增/改动 `src/**/*.ts`（10 文件）与新建/重构 `web/*.js`（15 文件）非空物理行均 **≤ 300 行**；`src/judgement|rsi|workspaces` 与 `src/server/http-server.ts` 零改动；`web/` 零内联 `style=`（仅 `<html>` 2 个白名单 CSSOM 几何变量）、零 `alert/confirm`、零 `transition: all`。
- **真机浏览器实测 PASS（`ego-browser` @ `http://127.0.0.1:4330`, `pid: 27366`）**：暖宣纸/胡桃夜灯双主题、1380px Diff 大窗（240px 文件树 + Split 对齐双行号 + `hljs` + 词级 Diff + 持久批注线程）、沙盘收起（+224px）、底部 Popover、`⌘K` 检索全部零 Console/CSP 报错，并完成 3 处截图视觉打磨复检（零横向溢出、零 placeholder 裁切、零重复顶栏）。
- **未提交状态**：仅保留未追踪 `.DS_Store`（永不提交）。

## 已证伪 / 明确不做项

- **不做多 Session 左侧栏、Agent Kanban、Electron/React/Vite/Monaco/xterm/PixiJS 重壳**：保持零构建 Vanilla ESM + 单焦点冷静工作台。
- **不做多 CLI 常驻守护池（`cli-adapters/pool.ts`）与放宽跨 worktree Seatbelt**：保持单任务独立内核沙箱与零常驻内存。
- **不做全局 Anthropic 1 小时缓存（`2.0×` 写入税）与消费级 OAuth/Cookie 抓额度**：保持 5 分钟缓存策略与官方未改动二进制调用。
- **不做秘书直接读文件（`workspace_peek`）**：坚守物理零执行红线。

## 下一步（≤ 5 条）

1. **Stage 7（P3 独有护城河）**：全 Harness Deposit 飞轮（RSI 候选卡与 Diff 批注一键沉淀 Guard、`run_task` 补 `declaredPaths` 激活 `verify.changed-paths`）、真实 `bossRejectCount`/`fitTemperatureScaler` 校准、`--precheck` 零 Token 定时巡检调度器与 Dreamer 记忆一键 `git revert` 撤销。
2. **启动本机 Claude 代理（`127.0.0.1:3425`）后补跑一次 `claude` CLI 全链路实测**（可选）。
3. **多端 IM 适配（微信 / QQ / 飞书，放最后）**。
