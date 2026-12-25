# STATUS — dsh-secretary (`v3-pi-core` · v8.8 General Spaces, Governed `ego-browser` Bridge & Open A2A Interconnect)

> 更新日期：2026-12-25 ｜ 功能基线提交：`b94222f`（含 `701d61f..b94222f`）｜ 产物：`app/dist/` 与 `lib/` 已最新构建

## 当前基线
- **非 Git 受管通用空间与声明式 MCP `toolRisk`（`[MECH-023]`）**：
  - `src/workspaces/general-space.ts`, `src/runtime/worker-pi-settle.ts`, `src/runtime/workers.ts`, `src/runtime/direct-threads/provision-helper.ts`：Ruling 1 严格路由（仅无工作区时自动进 `<stateDir>/spaces/<id>/artifacts/`，有仓须显式 `workspaceId="general"` 且保留 `'general'` 禁用仓名）；6 个执行器统一拦截 `buildSensitiveStateDenyReadDirs(stateDir)`；`general` 诚实跳过 Git diff-review，非 `general` 真仓缺 `.git` 报 `unmeasured:not-git-repo`；`McpRegistry` 支持声明式 `toolRisk`（拒 `*`、剥离导入、含 `__` 前缀精确匹配、`safe` 不升权 `readonly` 且不绕过 `always-ask`）。
- **宿主受控 `ego-browser` 桥接（`[MECH-024]`）**：
  - `src/runtime/ego-browser/{runner.ts,script-template.ts,tools.ts,index.ts}`, `src/policy.ts`, `src/runtime/capabilities.ts`, `src/runtime/worker-guard.ts`：通过 `spawn(..., { shell: false })` + stdin Base64-JSON 传参禁止 LLM 任意 JS/CDP/fetch 与 bash 逃逸；兼容真机 `ego-browser` v2.3.1（stdout/stderr 合并解析、跳过 SDK 无标签锚点页、`only_within_viewport` 与 `@ref`/`loc=` subtree 检查）；双阶段 SSRF 拦截含 `blockedLocalPorts`（Secretary 与模型代理端口）；`realpathSync`/`lstatSync` 路径死锁；Ruling 3 强制高危点击/不可检元素/上传在含 `full-trust` 内走单次确认（`maxGrantScope: 'once'`）、禁止操作或关闭 `(user)` 标签页；`ego_handoff` 联动暂停/恢复 `InactivityWatchdog`；非 `pi` Harness 挂载 `ego` 显式 400 诚实拒绝；stdout/stderr 立即过 Vault 脱敏、24KB 截断与随机 nonce `<untrusted_web_snapshot>` 包裹。
- **开放 A2A 外交分身与 `AgentPack` 分享（`[MECH-025]`）**：
  - `src/runtime/interconnect/*`, `src/server/{a2a-routes.ts,app-routes.ts,app.ts,relay-hub.ts,mobile-auth.ts,mobile-net.ts,v4-mobile-routes.ts}`, `src/memory/{types.ts,recall.ts}`：Ruling 2 独立开关 `interconnect.enabled`（默认 `false`）放行 `/.well-known/agent-card.json` 与 `/a2a*`（`RelayHub` 同步穿透）；`peer_envoy` 记忆 fail-closed 仅允许 `m1/m4 + public + clean + public:*`；`PeerEnvoyRunner` 以 `noTools: 'builtin'` 仅挂受控工具、`ask_owner_permission` 非阻塞入队 `input-required` + `bus` 异步恢复、原子配额与 Hop/Trace 防环；`AgentPack` 导出硬拒明文/URL/Base64 Vault 密文与 `m0/m2` 泄漏，导入全量资产默认禁用/降权。
- **继承基线**：v8.7 极简设置与 5 类私人凭据库（`[MECH-020]`）、子代理并发调度与递归深度（`[MECH-021]`）、断流重同步与去重准入（`[MECH-022]`）。

## 已证伪 / 明确不做
- 严禁放行 Worker 在 `bash` 直接调用 `ego-browser nodejs -e`、严禁 `ego_*` 操作/关闭 `(user)` 标签页或在 `full-trust` 豁免高危点击/上传审批。
- 严禁 `peer_envoy` 按 `clearance === 'public'` 全量放行未标记 `public:*` 的 `m1/m4` 记忆；严禁暴露主人 `M0/M2/M6`、`ConnectorVault` 或执行非阻塞之外的同步 `requestApproval` 撞毁 Relay 30s 超时。
- 严禁在消费级网站/App 逆向绕过反爬签名或暴露无官方/受控协议的私密账号；严禁触碰 `~/.dsh` 或 `.env`。

## 验证真值（隔离 `DSH_HOME`，未触 `~/.dsh` / `.env`）
- **仓规与全构建**：`pnpm check:guards && pnpm typecheck && pnpm build:app && pnpm build` 退出码 `0`（`prodFiles=470 / 78039 lines | test+scripts=165 / 45395 lines, 58.2%`）。
- **核心单测（`b94222f` 主干实跑）**：`v88-*.spec.ts` **6/6 套件、35/35 用例 PASS**；此前 `40958cf` 主干已全跑 `v87-*` + `v86-*` + `v79-skills-mcp` **9/9 套件、34/34 用例 PASS**。
- **真机实测（隔离 `DSH_HOME`）**：真机 `ego-browser` v2.3.1 实连 `https://creator.douyin.com/creator-micro/home`（SSRF 拦截回环端口、`ego_screenshot` 落盘、真实 `ego_handoff` ↔ `RulingManager` 恢复、退出 0 残留且保留全部 3 个 `(user)` 空间）；真实 3 服务进程 `Alice BackendApp` ↔ `RelayHub` ↔ `Bob BackendApp` 完成 `peer_discover`、`peer_call`（`M2`/`M1` 零泄露仅返 `public:douyin-sop`）、`input-required` 拍板恢复及 `AgentPack` 导入失活。本机 `douyin-open-cli` 1.0.12 当前凭据已过期（`AUTH_REQUIRED`），需重新扫码后方可测官方 OpenAPI。

## 下一步（≤ 2 条）
1. 如需同步测试 `douyin-open-cli` 作品查询，执行一次 `douyin-open-cli auth login` 完成扫码授权，随后即可串联「CLI 查近况 + `ego-browser` 创作者中心草稿填表」完整流程。
2. 如需与外部云端节点联调 A2A，在隔离配置中显式开启 `interconnect.enabled`、创建受限 `PeerEnvoyProfile` 与单次展示的 `dsh_a2a_*` 授权令牌并挂接 `RelayHub` 或 HTTPS 入口。
