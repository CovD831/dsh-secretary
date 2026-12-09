# STATUS — dsh-secretary v3 (`v3-pi-core`)

> 更新日期：2026-12-09 ｜ 当前分支：`v3-pi-core`（回滚基线 `v2-superagent` @ `47d0a0b`；v2 WIP 存档 `v2-pixel-office-archive` @ `2734a72`）

## 当前基线（Plan A 阶段 1–4B + Stage 5A P0 + Stage 5B P1 已全量合入）

- **M1–M5.4、阶段 1–4B & Stage 5A P0 (`fa0bc97`..`0c5b07e`)**：`@earendil-works/pi-coding-agent@1.8.0` 底座、物理零执行秘书、双轨 Worker、`macos-seatbelt` `.env*` 内核禁读写与 PGID 清理、7 层 Git 记忆、M0 事件脊（1000ms 防抖）、14 套 `deposits/`、Calm Atelier v3.1 单焦点工作台、一等 `WorkItem`、5 款异构 CLI 适配器、分叉点 `git-diff.ts`、秘书尾注 KV 缓存修复、BYOK 目录与 `180K` 软压缩护栏。
- **Stage 5B · P1 快而省与抗长程执行内核 (`4a279f0`..`655087a`)**：
  1. **统一 4 段 Diff 复核管线（P1-1）**：新增 [diff-review-pipeline.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/diff-review-pipeline.ts)，双轨统一执行真实代码行统计、三档 `classifyDiffRiskTier`、外部 CLI 事后确定性 Deposit（`path_rules`/`command_check`）、≤4KB 1-hop 调用方切片、0 工具 20K/30s 快审与 `harnesses.defaults.diffReview` 跨 Harness 路由；同步与 `observe` 异步回调均落盘 `delivery.diffReview` 与 M0 `diff_review.recorded`（`observe` 同步诚实标 `unmeasured/observe-async`）。
  2. **异步 Worktree、沙箱内 `workspace.prepare` 与设置表单（P1-2）**：[workers.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/workers.ts) 改为 `start()` 秒返 `phase: 'provisioning'`、后台执行 `provisionWorktree` + Seatbelt 沙箱内 [runWorkspacePrepare](file:///Users/abab/Desktop/dsh-secretary/src/runtime/long-run-control.ts)（输出脱敏）；[workspace-helper.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/workspace-helper.ts) / [drawer-workspaces.js](file:///Users/abab/Desktop/dsh-secretary/web/drawer-workspaces.js) 放出 `cowPaths` 自动探测（严拒绝对路径/`..`/`.git`/`.env*`）、`verifyCommands`、`prepare` 与 `approvalMode`。
  3. **外部 CLI 瘦身、实时流、全 Harness 轨迹与 60s 缓存（P1-3）**：[claude-adapter.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/cli-adapters/claude-adapter.ts) 接入 `--strict-mcp-config --disable-slash-commands --include-partial-messages`（只读加 `--tools Read,Grep,Glob --no-session-persistence`，纯 BYOK 加 `--bare`，绝不传 `--max-turns` 改为流式回合/非缓存计费 Token 熔断与 `message.id` 去重）；双轨推节流 `task.text` / `task.phase` / `task.usage` SSE；新增 [external-recorder.ts](file:///Users/abab/Desktop/dsh-secretary/src/trace/external-recorder.ts) 落盘外部 CLI 轨迹，Pi 启动即建 `sessionFile`；[registry.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/cli-adapters/registry.ts) 加 60s TTL 缓存，[app.js](file:///Users/abab/Desktop/dsh-secretary/web/app.js) 将 `/api/harnesses` 从首屏解耦。
  4. **Worker Token 瘦身、沉睡胶囊与统一 M0 记账（P1-4）**：新增 [output-filter.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/output-filter.ts)（入模前裁剪 `vitest`/`tsc`/`git` 噪音）与 [worker-context.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/worker-context.ts)（12KB 1-hop + M3 踩坑胶囊、35K/70K 批遮罩、`readonly` 技能隔离）；[sandbox.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/sandbox.ts) 收紧 Pi `read` 上限；[providers.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/providers.ts) 增加辅模型轻量档自动匹配（排除非对话模型）与旗舰回退显式告警；[task-distiller.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/task-distiller.ts) 确定性快路径；[secretary-tools.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/secretary-tools.ts) 严格 ≤4KB 默认返回；全链路统一追加增量 `usage.recorded` M0 事件。
  5. **长程操控与规范化 SQLite 底座（P1-5）**：拆出 [worker-pi-exec.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/worker-pi-exec.ts) 接通 Pi 原生 `steer()`/`followUp()`（`POST /api/tasks/:id/steer`，非流式态拒收 409）与 `waiting_quota` 最多 3 次指数退避自动续跑（仅失败态触发、返工重置计数、Pi 续会话增量计费）；新增规范化 [task-store.ts](file:///Users/abab/Desktop/dsh-secretary/src/storage/task-store.ts)（旧 `v3-tasks` 幂等迁移、O(1) 单行写入）与 `pid + lstart` 身份核验的 PGID 孤儿收割（兼容 `sandbox-exec` execve 后的 `comm` 变更）；`state-store.ts` 切换 `WAL + synchronous=NORMAL`。

## 验证真值与未提交状态

- **全量类型、单测与构建**：主工作树 `@ 655087a` 实跑 `pnpm typecheck`（exit `0`）、`pnpm vitest run --maxWorkers=2`（exit `0`，**39/39 测试文件、327/327 用例全绿**，含 7 套新增 `tests/stage5b-*.spec.ts`）、`pnpm build`（exit `0`，`6 files, 1.31 MB`）。
- **独立验证与 Opus 5.5 里程碑终审 PASS**：全程经 `Neon High` 审查 + 独立验证官 10 轮退化变红验证 + `Claude Opus 5.5 (High)` 两轮红队终审（拦截并闭环 B1–B5、N1 及 M1/M2/M4/M5/M7）；全部 28 个新增/改动 `src/**/*.ts` 非空物理行 ≤ **300 行**、注释 ≤ **3.1%**（全仓 `tests+scripts/src` 比 **56.9%**）；`src/judgement|rsi|workspaces` 与 `src/server/http-server.ts` 零改动；`web/` 零内联 `style=`、零 `alert/confirm`、零 `transition: all`。
- **待老板确认项（B6）**：[state-store.ts](file:///Users/abab/Desktop/dsh-secretary/src/storage/state-store.ts) 当前按原计划采用 `PRAGMA synchronous=NORMAL`（提升 WAL 任务单行写入速度，但断电瞬间可能丢失尚未 flush 至 Git 的 M0 缓冲事件）；若优先真源断电持久性可 1 行切回 `FULL`。
- **未提交状态**：仅保留未追踪 `.DS_Store`（永不提交）。

## 已证伪 / 明确不做项

- **不做多 Session 左侧栏、Agent Kanban、Electron/React/Vite/Monaco/xterm/PixiJS 重壳**：保持零构建 Vanilla ESM + 单焦点冷静工作台。
- **不做多 CLI 常驻守护池（`cli-adapters/pool.ts`）与放宽跨 worktree Seatbelt**：保持单任务独立内核沙箱与零常驻内存。
- **不做全局 Anthropic 1 小时缓存（`2.0×` 写入税）与消费级 OAuth/Cookie 抓额度**：保持 5 分钟缓存策略与官方未改动二进制调用。
- **不做秘书直接读文件（`workspace_peek`）**：坚守物理零执行红线。

## 下一步（≤ 5 条）

1. **拍板 `state-store.ts` 的 `synchronous=NORMAL` vs `FULL`（B6）**，并重启本机常驻守护（`127.0.0.1:4330`）加载 Stage 5B 新构建产物做一次真机 UI 冒烟。
2. **评审并拍板 `DESIGN.md` v3.2 修订**，解锁 Stage 6B（P2 Orca 级工作台：前端大文件拆分 + 1380px 审查大窗 + 文件树实时 Diff / `hljs.js` / 批量行级批注 + 队列 vs 纠偏输入框 + 注意力 `⌘K` + `merge-tree`/变基/`gh pr create` + `<6s` 合规只读快通道）。
3. **Stage 7（P3 独有护城河）**：全 Harness Deposit 飞轮（一键沉淀 Guard）、真实 `bossRejectCount`/`fitTemperatureScaler` 校准、`--precheck` 定时巡检与 Dreamer 一键 Git Revert。
4. **多端 IM 适配（微信 / QQ / 飞书，放最后）**。
