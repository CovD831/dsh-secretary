# STATUS — dsh-secretary (`feat/command-desk` · v2.1 Phase 1–3 收口)

> 更新日期：2026-12-30 ｜ 当前提交：`c589a11`（`feat/command-desk`，含 Phase 1 `36057f6` · Phase 2 `75a85b0` `[MECH-053]` · Phase 3 `c589a11` `[MECH-054]`）

## 当前基线（Phase 1–3 已合入并验证）
- **Phase 1（`36057f6` · 资产平面与统一回环网关）**：搜索配置密钥迁入 Vault、单端口 `127.0.0.1:0` `LoopbackGatewayServer`（`gw_*` 滑动租约 + `/m` `/c` `/c-prompt`）、`VaultKeyProvider` Keychain `2s` 非交互与 `vault_locked` 告警、`GET /api/assets/summary`（≤120 行）及 3 处 M0 审计补齐。
- **Phase 2（`75a85b0` · `[MECH-053]` 信任平面与裁决升级）**：未知工具 Fail-Closed（`ask / 0.75`）、POSIX 分词单 URL 回环豁免、`AssetPolicyStore`（`readonly|standard|strict` + 无头禁不可逆写）、请求前 `BudgetGate`（402 硬停与 `unmeasured` 次数保护）、四类 `RulingManager` 队列及跨重启 `blocked_prereq` 自动唤醒续跑。
- **Phase 3（`c589a11` · `[MECH-054]` 双会话大脑、零阉割与 M3 闭环）**：
  - 大脑双会话：`PlannerBrainController` 独立 `plan` 只读会话（首选 `agy readOnly` / 预留 `claude` → 无缝落 Pi 旗舰 `thinkingLevel: high` + 5 只读工具 + `memory_recall/skill_read/ask_boss`），快答保留 `150ms` 进程内工具不绕桥、`escalate_to_planner` 无 `409` 异步升档、深谋单向交付 `<=800` 字结论并暂缓主动简报、不可 steer 自动降级 `followUp`。
  - 零阉割 P0 与 `/mcp` 桥：`buildSandboxChildEnv` 默认保留宿主 `XDG_CONFIG_HOME`/`XDG_DATA_HOME`、Pi 默认保留项目叠加（`skillsOverride` 仅过滤未导入 `~/.agents/skills`）、`agy` 独立配置探测、`codex app-server --stdio` JSON-RPC 2.0 + `POST /api/threads/:id/compact`、`GET /api/harnesses/parity`（`verified | fixture_verified | unmeasured`）、统一 `POST /mcp` 按 `gw_*` 角色隔离与密级锁死。
  - M3 闭环：`asset:<id>` 范围写入/读取、`ConnectorGateway`/`ProviderManager` 删除与换绑标脏回调、`dreamer` 禁用订阅通道、外部工位非中止问答异步入 Dreamer（无工作区禁写 M3）。
- **验证基线**：`pnpm check:guards`（OK，`prodFiles=575`，`test+scripts=59.1%`）、前后端 `tsc --noEmit`、`pnpm build`、`pnpm build:app` 与 `DSH_HOME="$(mktemp -d)" npx vitest run --maxWorkers=4` **195/195 文件、967/967 用例全绿**（未 `git push`）。

## 已证伪 / 明确不做项
- 禁止为复用 MCP 桥而将秘书快答进程内 `ToolDefinition` 绕走 HTTP `/mcp`，快答继续保零绕桥低首字延迟。
- 禁止 `worker` 或 `dreamer` 越权读取 `private`/M2 或通过消费级订阅模型跑后台整理。
- 上层 `TaskRunner` 合并与冻结验收迁移延后至 Phase 5；本机未装真机 `agy`/`gemini`/`opencode`/`muse` 二进制，保持回放夹具或 `unmeasured` 诚实标记。

## 下一步（≤ 5 条）
1. 等待老板拍板进入 **Phase 4**（媒体生成 `AsyncJobRunner` + `media-blobs` 谱系、Muse 远端窄白名单 MCP 与 `relay-standalone.ts` 持久化边缘信箱、前端 4 栏状态墙与下线像素工坊/GitHub Tracker）。
2. Phase 5 再推进 `TaskRunner` 上层契约迁入 `DirectThreadManager` 收编。
