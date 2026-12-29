# STATUS — dsh-secretary (`feat/command-desk` · v2.1 Phase 1–4 收口)

> 更新日期：2026-12-30 ｜ 分支：`feat/command-desk`（基于 `6285840`，含 Phase 1–4；未 `git push`）

## 当前基线（Phase 1–4 已实现并实证）
- **Phase 1（`36057f6` `[MECH-052]`）**：搜索密钥入 Vault、单端口 `127.0.0.1:0` `LoopbackGatewayServer`（`gw_*` 滑动租约 + `/m` `/c` `/c-prompt`）、`VaultKeyProvider` Keychain `2s` 非交互锁与 `vault_locked` 告警、`GET /api/assets/summary` 及 M0 审计补齐。
- **Phase 2（`75a85b0` `[MECH-053]`）**：未知工具 Fail-Closed（`ask / 0.75`）、POSIX 分词单 URL 回环豁免、`AssetPolicyStore`（`readonly|standard|strict` + 无头禁不可逆写）、请求前 `BudgetGate`（402 硬停与 `unmeasured` 次数保护）、四类 `RulingManager` 与跨重启 `blocked_prereq` 自动唤醒续跑。
- **Phase 3（`c589a11` `[MECH-054]`）**：大脑快答/深谋双会话隔离与 `<=800` 字单向交付、`XDG`/Pi 项目叠层/`agy` 探测/`codex app-server --stdio` + `compact`、`POST /mcp` 按 `gw_*` 角色密级隔离、`GET /api/harnesses/parity`、`asset:<id>` 与标脏及 `dreamer` 禁订阅。
- **Phase 4（`[MECH-055]` · 本次提交）**：
  - **媒体异步生成与隔离素材库**：`MediaBlobStore`（独立 `<stateDir>/media-blobs/blobs/<sha256>.<ext>`，严格零写入 `memory/`）+ 5 协议适配（P0 `openai-images`、`openai-videos` 含 `/v1/video/generations` 404 回退与取消、`openai-audio`；P1 `gemini-image` 仅请求头鉴权、`fal-queue`）+ `AsyncJobRunner`（`AssetPolicy` `readonly`/`headless` + `BudgetGate` `402`）+ `@media:<id>` 血缘引用与安全 GC + Seatbelt 只读禁写 + `/api/media/*` & `/mcp` `generate_media`。
  - **Muse 窄白名单 MCP 与 VPS 持久化边缘信箱**：零外部依赖 `RelayEdgeMailbox`（`139` 行 `≤150` 行，`lib/relay.js` 41.24 kB）直驻 `relay-hub.ts`（Mac 离线返回 `200` 无 `502`，VPS 重启落盘续存），仅放行 `report_to_inbox`/`pull_assigned_tasks`/`ack_task` 3 工具；重连增量同步 `MuseBridge` 后强制 `external_untrusted` M0 + M6 `proposal` 待老板采纳方入 M3；`im-monitor` 显式勾选才解析 `muse`；`parity` 无节点标 `unmeasured`、L4 标 `unmeasured`。
  - **v10.2 前端实时接线**：`api-media-muse.ts` + `usePhase4LiveState` + `'dsh:phase4-event'` SSE 桥；4 栏 `StatusWallBoard` 投影 `mediaJobs`/`museTasks`、`ArtifactsDeliveryTab` 在线生成/预览/置顶/删除/`@media:` 引用、`UsageBudgetTab` 原生 `<progress>` 80%/100% 水位与一键加额、治理页接入 Muse 远端配置/素材安全 GC/预算阈值/`HarnessParityMatrix`。
- **最新实证数字**：`pnpm check:guards`（`OK | prodFiles=596 (98777 lines) | test+scripts=208 (57171 lines, 57.9%)`）、前后端 `tsc --noEmit` 0 错、`pnpm build`、`pnpm build:app`、`DSH_HOME="$(mktemp -d)" npx vitest run --maxWorkers=4` **196/196 文件、971/971 用例全通过**；`ego-browser` 3 视口（`1440×900` 深/浅、`1024×768`、`390×844`）无报错无溢出实测收口。

## 已证伪 / 明确不做项与诚实边界
- 显式排除 `gflow-cli` 与已停服官方 OpenAI Sora；Muse L4 任务强控无官方 API，固定诚实标为 `unmeasured`。
- 本机暂缺原生 `agy` / `gemini` / `opencode` / `muse` 真机二进制，保持回放夹具验证（`fixture_verified`）或 `unmeasured`；`gemini-image` 与 `fal-queue` 经本地契约回放覆盖。

## 下一步（≤ 5 条）
1. 推进 **Phase 5**：将上层 `TaskRunner` 契约统一迁入 `DirectThreadManager` 收编清理，并复核端到端冻结验收清单。
2. 如需上线 VPS 中继与 Muse：部署打包后的 `lib/relay.js` 并设置 `--data-dir` 持久化边缘信箱目录。
