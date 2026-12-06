# STATUS — dsh-secretary v3 (`v3-pi-core`)

> 更新日期：2026-12-06 ｜ 当前分支：`v3-pi-core`（回滚基线 `v2-superagent` @ `47d0a0b`；v2 WIP 存档分支 `v2-pixel-office-archive` @ `2734a72`）

## 当前基线（Phase A 后端打磨 + 14 套沉淀包审计与对话沉淀工作流已闭环）

- **M1–M5.4 (`fa0bc97`..`7c75c0f`)**：以 `@earendil-works/pi-coding-agent@1.8.0` 为底座完成物理零执行秘书主进程、双轨 Worker、`macos-seatbelt` 隔离沙箱、7 层 Git 记忆、M0 事件脊、在线 5 指标账本、轨迹采集配对回放与零依赖 Vanilla ESM 前端，并完成真机 V1–V5 实测修复。
- **Phase A 后端打磨与工作流沉淀闭环（本次里程碑）**：
  - **14 套内置 `deposits/` 真实挂载与诚实能力分类**：`createBackendApp` 自动以安全 `observe` 态挂载仓库 `deposits/`（用户自建模块同 ID 优先覆盖）；`src/modules/deposit-runtime.ts` 真实接通 Pi Worker `before_agent_start` / `tool_call` / `tool_result` / `agent_before_settle` 钩子与 M0 遥测。实测 **14/14 零报错加载**：**5 套真实可执行**（`verify.secret-path-guard`、`verify.command-contract`、`verify.change-test-coverage`、`verify.changed-paths`、`verify.rerun`），**9 套诚实标注 `host_scope_only`**（外部 Issue/PR/巡逻/离线评测作用域，不洗白为可用）。
  - **零阻力「对话即沉淀」工作流**：新增 `src/modules/depositor.ts` 与秘书专用工具 `module_list` / `module_deposit` / `module_set_stage`（`src/modules/secretary-module-tools.ts`）+ `POST /api/modules/guard`。老板口述需求即可自动拆分硬约束（声明式 `path_rules` / `command_check`，自动生成 `DEPOSIT.md` + `cases/cases.json` 并过红绿+变异自测后原子热加载）与软习惯（`.md` Playbook，同时生效于 Worker 与秘书）。
  - **会话跨重启续接 + 后台守护进程**：`SecretaryHost` 持久化 Pi `sessionFile` 重启自动 `SessionManager.open` 续接，新增 `POST /api/chat/reset` 显式开新上下文；新增 `secretary start | stop | status | logs` 零外部依赖守护管理（`src/cli-daemon.ts`）。
  - **记忆治理与自动做梦接通**：`MemoryDreamer` 接入闲置自动巩固与 `close()` 优雅关闭；新增 `GET /api/memory`、`POST /api/memory/tombstone`、`POST /api/memory/dream`、`POST /api/memory/attention/:id`（`src/server/memory-routes.ts`）。
  - **工作区增强、预算熔断、RSI 提案与 Sidecar 修复**：新增 `POST /api/workspaces/discover`、`POST /api/workspaces/init-git`（禁系统/主目录）、`POST /api/workspaces/gc`（复用 `workspace.gc` 硬闸仅回收已合并干净树）、`GET /api/providers/presets`（`src/server/workspace-extras.ts`）；Worker 新增 `maxTokens` 预算硬熔断；新增 `GET /api/eval/proposals`（只提案不自动安装，守 D5 宪法）；修复 `src/modules/sidecar.ts` 子进程快退时的 `stdin EPIPE` 未捕获流异常。

## 验证真值与未提交状态

- **单测与构建**：`pnpm check`（`tsc --noEmit && vitest run && tsdown`）退出码 `0` — **19/19 测试文件、198/198 用例全绿**（含新增 `tests/backend-polish-v3.spec.ts`），零未捕获异常。
- **真实大模型端到端验收**（隔离临时目录，真实 `pinhaozhan/deepseek-v4.1-flash`，不污染 `~/.dsh` 与 `~/.dsh-secretary-v3`）：
  - **内置 14 套沉淀包**：14/14 零报错加载，5 套可执行模块在真实编码任务中全部触发并记入 M0 账本。
  - **一句话对话沉淀 + 真实编码对抗拦阻**：一句自然中文 28.7s 内一次沉淀出 `verify.no-pkg-lock-edit`（3/3+变异绿）、`verify.must-run-node-test`（3/3+变异绿）与 `impact-line-report` Playbook；对抗实测强制 Worker 修改 `package.json` 并运行 `node --test || true` 时，**运行时物理拦截 2 次（`edit` + `bash`）**，`package.json` 保持 `1.0.0`、`src/calc.mjs` 修复并通过 `node --test`、M0 账本准确记录 `denyCount: 1 + 1`。
  - **重启续接 + 真实做梦 + 守护 CLI**：重启后 `sessionId` 不变并准确回答「青鸾七号」；真实 `POST /api/memory/dream` 提炼并准入 6 条记忆；`node lib/cli.js start|status|logs|stop` 全通。
- **卫生审计**：全部 20 个触及/新建 `src/` TS 文件非空物理行均 **≤ 288**（硬限 ≤ 300）、注释占比 **≤ 2.6%**（硬限 ≤ 15%）。
- **未提交状态**：仅 `.DS_Store`（未追踪，永不提交）。

## 已证伪 / 明确不做项

- **不做像素游戏前端 / React+Vite 重壳**：保持零依赖 Vanilla ESM 同端口托管。
- **不把 9 套外部/编排作用域 `deposits/` 伪装为 Worker 可执行模块**：诚实标 `host_scope_only`。
- **暂缓单一 IM（飞书）接入**：待前端界面收口后再批量规划多 IM 通道适配（飞书/微信/QQ）。

## 下一步（≤ 5 条）

1. **Phase B 前端工作台全面升级（零依赖 Vanilla ESM）**：将本次已打通的后端新能力全部可视化接入 Web 界面——对话页「新会话」按钮、设置抽屉 BYOK 预设一键填充 & 嵌套目录探测/`git init`/Worktree GC、记忆治理面板（查看/撤销/立即做梦）、工作流模块面板（区分内置可执行 5 套 / 宿主作用域 9 套 / 对话沉淀 Guard 与阶段切换、RSI 提案卡片）。
2. **用真实日用项目连续跑 3–5 轮沉淀自己的真实工作流**：验证 M0 账本与 `/api/eval/proposals` 在真实摩擦下的提案质量。
3. **Phase C（前后端日用稳定后）**：设计统一薄 IM 通道抽象，批量接入微信/QQ/飞书。
