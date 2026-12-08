# STATUS — dsh-secretary v3 (`v3-pi-core`)

> 更新日期：2026-12-08 ｜ 当前分支：`v3-pi-core`（回滚基线 `v2-superagent` @ `47d0a0b`；v2 WIP 存档 `v2-pixel-office-archive` @ `2734a72`）

## 当前基线（Plan A 阶段 1–4B + Stage 5A P0 止血加固已全量合入）

- **M1–M5.4 & 阶段 1–4B (`fa0bc97`..`ad7d812`)**：`@earendil-works/pi-coding-agent@1.8.0` 底座、物理零执行秘书、双轨 Worker、`macos-seatbelt` 沙箱、7 层 Git 记忆、M0 事件脊、14 套 `deposits/`、在线 5 指标账本、RSI 提案、Calm Atelier v3.1 单次提炼双端复用与 920px 完整报告弹窗、一等 `WorkItem`（`closeGuard` 409 拦截）+ 持久 `owedBriefing` + 5 款异构 CLI 适配器（含 Orca 风格只读本机配置探测与用完即焚 `0600` `--settings` 进程级覆写）。
- **Stage 5A · P0 安全/正确性/缓存/账本/前端止血加固 (`3f26f14`..`c512440`)**：
  1. **分叉点 Diff 与异步 `observe` 复核（P0-1 / P0-5a）**：新增 [git-diff.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/git-diff.ts)，统一按 `merge-base(branch.<cur>.base, HEAD)` + 工作区 + 未追踪计算变更，修复 [worktree-delivery.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/worktree-delivery.ts)、[isolated-verifier.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/isolated-verifier.ts)、[deposit-runtime.ts](file:///Users/abab/Desktop/dsh-secretary/src/modules/deposit-runtime.ts) 与 [external-worker-exec.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/external-worker-exec.ts) 在 worktree 内 `git commit` 绕过复核的漏洞；按 `(taskId, phase, diffEpoch)` 单飞缓存将 24 次冗余 git 压到 2 次；`observe` 态 `verify.diff-review` 改为结单后异步运行（配合 `shutdownCtrl` 中止与 `timer.unref?.()`），`active`/`enforce` 仍同步阻塞。
  2. **OS 沙箱 `.env*` 禁读、进程组清扫与空闲看门狗（P0-2）**：新增 [process-control.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/process-control.ts)，在 [sandbox.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/sandbox.ts) 与 [sandbox-cli.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/cli-adapters/sandbox-cli.ts) 补齐内核级 `.env` / `.env.*` / `.envrc` 读写禁止（真机 `/usr/bin/sandbox-exec` 实测）；全量切换 `detached: true` + `kill(-pid)` 杜绝孤儿孙进程；Pi `bash` 补 180s 默认超时；Pi 与外部 CLI 统一接通 `90s/180s` 空闲看门狗，并在 [workers.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/workers.ts) 的 `waiting_approval` 与 `agent_before_settle` 期间自动 `pause()` 防误杀。
  3. **秘书 KV 缓存止血与 `SpineFlusher` 防抖（P0-3）**：新增 [secretary-context.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/secretary-context.ts) 并精简 [secretary-host.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/secretary-host.ts)（295 行）；`before_agent_start` 改由 Pi 1.8.0 原生尾注 `{ message: { customType: 'secretary-turn-context', display: false } }` 注入动态记忆与待报任务（≤1,200 字），保持 `role === 'system'` 字节稳定；冻结会话期 `resident` 仅在 `session_compact` / 重置刷新，并移除 [worker-guard.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/worker-guard.ts) 随机 worktree UUID；[flusher.ts](file:///Users/abab/Desktop/dsh-secretary/src/spine/flusher.ts) 增加 1000ms 防抖（`flushNow`/`stop` 仍零延迟）。
  4. **BYOK 模型目录对接、180K 软压缩护栏与 CLI 计费/续聊（P0-4 / P0-5b）**：新增 [model-catalog.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/model-catalog.ts) 对接 `@earendil-works/pi-ai` 43 家模型定价、`compat`（恢复 OpenRouter Anthropic 缓存）与上下文窗口，并以 `180K` 软压缩上限（`196_384` 有效窗）防 200K/272K 2× 计费悬崖；修正 [claude-adapter.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/cli-adapters/claude-adapter.ts) `cacheWrite` 拆分与 [codex-adapter.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/cli-adapters/codex-adapter.ts) 扣重/多轮累加；三款适配器接入首行 `onSessionId` 实时落盘，外部 CLI 无 `sessionId` 时仍诚实执行 `runDiffReview`。
  5. **前端零后端 P0 修补（P0-6）**：[api.js](file:///Users/abab/Desktop/dsh-secretary/web/api.js)、[chat-feed.js](file:///Users/abab/Desktop/dsh-secretary/web/chat-feed.js)、[drawer-tasks.js](file:///Users/abab/Desktop/dsh-secretary/web/drawer-tasks.js)、[app.js](file:///Users/abab/Desktop/dsh-secretary/web/app.js)、[diorama-canvas.js](file:///Users/abab/Desktop/dsh-secretary/web/diorama-canvas.js) 落地全部“丢弃/归档”内联二次确认（零 `window.confirm`）、Diff 展开态与滚动位跨 `task.updated` 持久化、rAF 单气泡增量流、1 秒实时计时器、沙盘空闲停帧 + `visibilitychange` 暂停及 `chat.retry` SSE。

## 验证真值与未提交状态

- **全量类型、单测与构建**：主工作树实跑 `pnpm check` 退出码 `0` — **32/32 测试文件、282/282 用例全绿**（含 5 套新增 `tests/stage5a-*.spec.ts` 共 30 条红绿用例与真实 `/usr/bin/sandbox-exec` 实测），`tsdown` 构建通过（`6 files, 1.21 MB`）。
- **独立验证官复检 PASS**：6 轮定向代码退化变红验证全数确认真 FAIL → 还原 PASS；全部 22 个新增/改动 `src/**/*.ts` 非空物理行 ≤ **295 行**、注释 ≤ **4.5%**（总测试+脚本/产品代码比 **42.94%**）；`src/judgement|rsi|workspaces` 与 `src/server/http-server.ts` 零改动；`web/` 零内联 `style=`、零 `alert/confirm`、零 `transition: all`。
- **未提交状态**：仅保留未追踪 `.DS_Store`（永不提交）。

## 已证伪 / 明确不做项

- **不做多 Session 左侧栏、Agent Kanban、Electron/React/Vite/Monaco/xterm/PixiJS 重壳**：保持零构建 Vanilla ESM + 单焦点冷静工作台。
- **不做多 CLI 常驻守护池（`cli-adapters/pool.ts`）与放宽跨 worktree Seatbelt**：保持单任务独立内核沙箱与零常驻内存。
- **不做全局 Anthropic 1 小时缓存（`2.0×` 写入税）与消费级 OAuth/Cookie 抓额度**：保持 5 分钟缓存策略与官方未改动二进制调用。
- **不做秘书直接读文件（`workspace_peek`）**：坚守物理零执行红线。

## 下一步（≤ 5 条）

1. **Stage 5B/6A（P1 快而省与抗长程执行内核）**：统一 4 段 `diff-review-pipeline.ts`、异步 `provisionWorktree` + 沙箱内 `workspace.prepare` + WS UI 表单、Claude 瘦身参数（`--strict-mcp-config --disable-slash-commands --include-partial-messages`）+ 实时流与轨迹、接通 `slicer.ts` + M3 踩坑胶囊 + `output-filter.ts` + Pi `steer()` + `waiting_quota` 自动续跑 + 规范化 SQLite `tasks` 表 + 60s `/api/harnesses` 缓存。
2. **拍板 `DESIGN.md` v3.2 后推进 Stage 6B（P2 Orca 级工作台）**：拆分前端大文件 + 1380px 任务审查大窗、按文件树实时 Diff + `hljs.js` + 批量行级批注、队列 vs 纠偏输入框、注意力排序 `⌘K`、合并冲突预检/一键变基/门控 `gh pr create`、合规内联 `<6s` 快速只读通道。
3. **Stage 7（P3 独有护城河）**：全 Harness Deposit 飞轮（一键沉淀 Guard）、真实 `bossRejectCount`/`fitTemperatureScaler` 校准、`--precheck` 定时巡检与 Dreamer 一键 Git Revert 撤销。
4. **重启本机常驻守护（`127.0.0.1:4330`）加载 Stage 5A 新构建产物**并做一次真机 UI 冒烟。
5. **多端 IM 适配（微信 / QQ / 飞书，放最后）**。
