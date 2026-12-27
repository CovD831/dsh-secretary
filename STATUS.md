# STATUS — dsh-secretary (`v3-pi-core` · v8.15 `[MECH-046]` 与 Wave 19–24 双轨浸泡验证收口)

> 更新日期：2026-12-27 ｜ 基线提交：`f7638a4`（`v3-pi-core`，含 `00ee0be` + `f7638a4` `[MECH-046]`）｜ 产物：`lib/` 与 `app/dist/` 已构建

## 当前基线（`[MECH-045]`–`[MECH-046]`）
- **KV-Cache 前缀稳态与网关亲和（`00ee0be`）**：`worker-context.ts` 对 `createContextMaskExtension` 引入有状态 `0.55*softLimit` 迟滞冻结表与固定 80 字符预览宽；`model-catalog.ts` 对远端 BYOK `openai-completions` 网关默认开启 `sendSessionAffinityHeaders`（保留 `127.0.0.1/localhost` 未列表模型 `compat=undefined`）。
- **`client_*` 工具名兼容与后端四项缺陷闭环（`00ee0be`）**：`tool-name-normalizer.ts`（含 `collectDeclaredToolNames` 兼容 `normalizeContext()` 折叠后的 `messages[].toolsAdded/Removed`）与 `worker-pi-exec.ts` 透明剥离白名单前缀并补齐零进展未知工具 `roleFallback`；`response-guard.ts` + `gateway.ts` 拦截 HTTP 200 伪装错页与截断 JSON；`browser-check.ts` 豁免隐式 `/favicon.ico` 404；`rulings.ts` 修正 `workflow.gate` 为 `approve` 推荐；`settings-runtime.ts` 深合并 `models`；`secretary-host.ts` 502 终态失败落盘脱敏回执卡。
- **前端错误脱敏、半包收敛与移动端热区（`f7638a4`）**：`feed-digest.ts` / `TimelineList` / `ThreadErrorRescueBar` / `project-threads` / `SecretaryFeed` / `useSecretarySend` 统一脱敏与 502 卡片防孤儿；`streaming-markdown.ts` 补齐 `**`/反引号闭合且 `turn-executor.ts` 重试原地覆写；`gov-deep-link.ts` 隔离嵌套 Esc；`settings-catalog.ts` 收录 Tailscale/远程接入；`governance.css` / `mobile.css` 收敛窄屏 `44px` 触控热区。

## Wave 24 实测对比与仓门实证（隔离 `DSH_HOME=$(mktemp -d)`）
- **Wave 24 Slot 1（`pinhaozhan` 真国模 + 前缀审计）**：`Doubao-Seed-2.0-Code` / `Doubao-Seed-Code` / `kimi-k2.6` 共 **104 次工具调用 0 次报 `Tool client_* not found`**（4/6 任务 `completed`）；全 11 会话 `toolDrift=0`、`sysDrift=0`，整体缓存命中 **73.6%**（回报缓存的 `glm-5.4`/`deepseek-v4.1-flash*` 5 会话达 **86.0%**，`glm-5.4` 15 轮工位 **86.4%**、尾轮 **97.5%–97.6%**，10 轮总秘 **85.4%**）；后端 4 项确定性回归全绿。
- **Wave 24 Slot 2（Mock 混沌 + `ego-browser` UI）**：桌面 5 项与移动 `390×844` 双主题 **7/7 断言全绿 (`findingsCount=0`)**，关闭钮全 `44×44` 零溢出，`<44px` 唯一控件由 36 降至 15；报告见 `.artifacts/swarm/w24-verification-report.md`。
- **仓规 / 构建 / 全量单测**：`pnpm build`、`pnpm build:app`、`pnpm check:guards`、`pnpm typecheck` 均退出码 `0`；`DSH_HOME="$(mktemp -d)" npx vitest run --maxWorkers=4` 退出码 `0` — **189/189 测试文件、934/934 用例全绿（85.65s）**。
- **未提交工作树保留项**：Wave 17 准备脚本 3 件 + 另一并行会话待提交的 `v8.16` 语音与受控桌面手眼（`[MECH-047]`/`[MECH-048]`）改动。

## 已证伪 / 明确不做项
- 拒绝因 Wave 19–23 单次 `Observing`（如 `qwen3.8-flash` Dreamer 脆性）或正常安全护栏误修 TCB 规则；高耗能/易卡模型按选型指引避开即可。
- 拒绝提交他人并行中的 `v8.16`（`[MECH-047]`/`[MECH-048]`）与 Wave 17 未归口脚手架。

## 下一步（≤ 5 条）
1. 审阅或独立验收提交 worktree 中保留的 `v8.16` 语音与受控桌面手眼改动（`[MECH-047]`/`[MECH-048]`，含 `tests/v816-voice-and-desktop-control.spec.ts`）。
2. 如需远端同步，审阅 `git log -n 3` 后再决定是否推送 `v3-pi-core`。
3. 针对 `glm-5.4` 长会话偶发上游后缀缓存淘汰（`history_rewrite`），优先在主力路由推荐 `kimi-k3.1-pro` 或 `deepseek-v4.1-flash`。
