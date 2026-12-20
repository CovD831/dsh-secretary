# STATUS — dsh-secretary v7.9.5 (`v3-pi-core` · Skill 分层发现与 Pi 1.8.0 原生 MCP)

> 更新日期：2026-12-20 ｜ 当前分支：`v3-pi-core`（`6199276` → `f2dcf91`）｜ 守护进程：`127.0.0.1:4330`（PID `56506`）

## 当前基线
- **v7.9.5 Skill 统一闭环（`MECH-009`，`6199276` + `f2dcf91`）**：`SkillRegistry` 按 `工作区(.agents/.claude) > 托管(<stateDir>/skills+modules) > 显式导入` 发现与开关，零盲扫宿主主目录（仅按需 `discoverHostSkills`）；一致注入 `TaskRunner` 与 `PiDirectDriver`（总秘维持 `noSkills: true`），经 `extraReadDirs` 放行只读读取已授权 Skill 而保留 `isHardRedline`；前端位于治理台「模块」→「技能 (Skills)」。
- **v7.9.5 Pi 1.8.0 原生 MCP（`MECH-010`，`6199276` + `f2dcf91`）**：零新 npm 依赖复用 `createMcpExtension`/`createToolSearchExtension`/`createCodemodeExtension`，隔离于 `<stateDir>/mcp.json`（`0o600`、默认 `deferred` 防前缀膨胀、拒绝 legacy `sse`、显式导入默认 `enabled: false`、视图与回显密钥脱敏）；`guardExt` 置于 MCP 扩展前拦截只读写工具/审批写操作并脱敏 `tool_result`，退出干净关闭子进程；前端位于治理台「连接器」→「MCP 服务」。
- **v7.9.4 基线保留（`66ba078` → `4396197`）**：前缀缓存审计与 `toolsHash`/`systemHash`、沙箱 `spill()` 脱敏、`MECH-008` 工作流草稿门禁与 `workflow.recipes.updated` SSE、`[待审未合并改动]` 去重与 `doctor.ts` 只读体检（新增 `skills/discovered`、`mcp/configured`）。

## 验证真值
- **全仓单测**：`DSH_HOME=$(mktemp -d) npx vitest run` → **114 files / 585 passed（0 failed, 0 skipped）**（含 `tests/v79-skills-mcp.spec.ts` 真 Node JSON-RPC stdio MCP + `tool_search` + `guardExt` 拦截/脱敏/零僵尸回收）。
- **构建与护栏**：`pnpm build:app && pnpm typecheck && pnpm build` 退出码 `0`；`pnpm check:guards` 退出码 `0`（`prodFiles=384 (62624 lines)`，测试脚本比 `54.5%`，`MECH-001`–`MECH-010` 通过）。
- **活体体检（PID `56506`）**：`GET /api/doctor?tier=connect` 返回 `ok: true`（`ok: 10, warn: 0, fail: 0`）；`GET /api/skills` 发现本仓 3 个 Skill；`GET /api/mcp/servers` 隔离返回 `[]`。

## 明确不做项
- 严禁启动盲扫 `~/.claude` / `~/.pi` / `~/.agents`；严禁读写 `~/.dsh` / `~/.pi` 凭据文件；拒绝 legacy SSE MCP；拒绝总秘挂载 Worker Skill 或 MCP。

## 下一步（≤ 3 条）
1. 在浏览器 `:4330`「治理台 → 模块 / 连接器」按需导入真实 Skill 与低风险只读 MCP（如 `context7`），验证 `deferred` 按需检索端到端体验。
2. 推进 `.artifacts/swarm/w8-triage.md` 既有 `T2_heavy_causal` 活跃问题簇或梳理 `v3-pi-core` 合并前验收清单。
3. 合并前复跑全仓单测与 `pnpm check:guards` 终验。
