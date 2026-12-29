# 机制演化账本（Mechanism Ledger）

> **定位**：本仓结构性机制（`Add / Tighten / Simplify / Prune`）的唯一因果账本，对应产品内 RSI 模块账本 [src/eval/ledger.ts](../src/eval/ledger.ts)。
> **准入门槛**：只登记影响系统不变量、状态机、沙箱边界、记忆准入或评测门禁的结构性机制；**严禁**记入排版微调、文案 typo 或常规业务 bugfix 流水账。受 `pnpm check:guards` 机检强制校验。

## [MECH-001] 只读子代理专用 `git_readonly` 工具替代裸读 `.git`
- **状态**: active
- **动作**: Add
- **来源**: commit `672134d` · Wave 3 Slot 1/4（只读 Git 检查耗时 177.6s–343.5s）
- **根因契约**: `run_readonly` 子代理无 `bash` 执行 `git` 命令，退而直接用 `read`/`find` 遍历 `.git/objects` 二进制对象，导致巨额无效上下文消耗与超时。
- **提升了什么**: Wave 4 实测只读 Git 检查耗时从 `177.6s–343.5s` 降至 `14.8s`（`0` 次 `.git/objects` 二进制读取）。
- **损害与代价**: 新增产品文件 `src/runtime/git-readonly-tool.ts`（~89 行）与固定 16KB 截断脱敏开销；只支持 `status/log/show/diff/rev-list` 五个只读子命令，不支持任意 git 参数探测。
- **证伪单测**: `tests/v79-p1-git-readonly-preempt.spec.ts`
- **淘汰条件**: 当未来只读子代理沙箱本身支持安全受限的 `git` 只读命令直通、且无需单独工具封装即可保持同等脱敏与耗时时，执行 `Prune`。

## [MECH-002] 简报期间冻结工具前缀并由运行期 `task_status` 门禁 + 45s 聚合防抢占
- **状态**: active
- **动作**: Simplify
- **来源**: commit `672134d` · Wave 3/4 Slot 1 → Wave 6/7 轨迹前缀审计（`28→27→28` 工具漂移致首轮缓存命中率跌至 `12.9% / 60.2%`）
- **根因契约**: 早先 `BriefingExecutor` 在简报期间通过 `setActiveToolsByName` 从模型侧隐藏并在 `finally` 恢复 `task_status`。实测 Wave 6/7 `trace_provider_req` 显示，工具定义阵列位于 KV-Cache 最前端，增删工具会在每次简报进出击穿整条前缀缓存（单次白烧 3K–6.3K 非缓存 Token）。现撤销动态改表，改为冻结 `tools[]` 前缀，仅靠 `secretary-tools.ts` 的 `isBriefingInFlight()` 运行期拦截 + `buildTaskBriefingPrompt` 强约束 + `45s` 批次聚合防抢占。
- **提升了什么**: 消除简报进出时的 KV-Cache 前缀分叉与无谓重建费，同时保持 `task_status` 零跨任务轮询与简报正文/交付芯片严格对齐。
- **损害与代价**: 若极少数情况下模型在简报轮忽略系统通知执意调用 `task_status`，会被运行期拦截返回 `{ skipped: true }` 并多花一轮短响应延迟（不泄露他任务状态）；批次聚合窗 `45s` 仍使连续完工任务简报存在有界延迟。
- **证伪单测**: `tests/v79-p5-wave4-convergence.spec.ts`, `tests/v79-p1-git-readonly-preempt.spec.ts`, `tests/v79-openhuman-absorption.spec.ts`
- **淘汰条件**: 当简报切换为完全独立会话实例（不复用交互式 `secretarySession` 前缀）时，移除 `isBriefingInFlight()` 拦截胶水（`Prune`）。

## [MECH-003] M2/M3 `topicKey` 改口覆盖与 Dreamer 跨批 M1 播种去重
- **状态**: active
- **动作**: Tighten
- **来源**: commit `672134d` · Wave 4 Slot 1（`ui:memory-project-rule-mind-change-without-topic-key-coexists`, `ui:dreamer-cross-batch-m1-paraphrase-false-conflict`）
- **根因契约**: `memory_write` 对 `m3` 未推导 `topicKey` 导致两轮改口并存；Dreamer 仅单批去重导致跨批次 M1 转述在 `MemoryWriter` 触发 M6 假冲突虚增待办角标。
- **提升了什么**: Wave 4.1 复测实现 M3 改口干净覆盖且连续做梦巩固 `0` 条假 M6 冲突。
- **损害与代价**: `MemoryDreamer` 每次巩固需先扫描持久化 `m1/` 目录做播种计数（增加少量文件 I/O）；强制由 `slug` 推导 `topicKey` 后，同主题分条补充若复用相同 `slug` 会覆盖旧条目而非追加。
- **证伪单测**: `tests/v79-p4-rework-memory-spin.spec.ts`, `tests/v79-p5-wave4-convergence.spec.ts`
- **淘汰条件**: 当 M1/M3 升级为语义向量/摘要聚类覆盖且不再依赖显式 `topicKey` 精确字符串判重时简化此播种器（`Simplify`）。

## [MECH-004] 流式 `Steer` 就地封口与交付芯片快照冻结
- **状态**: active
- **动作**: Add
- **来源**: commit `672134d` · Wave 3/4（直连 `Steer` 加粗断裂、同工作项多轮芯片误合入）
- **根因契约**: 流式中途插入 `Steer` 会拆分跨包 Markdown `**bold**` 标记；旧轮次交付条读取可变 `task` 状态导致过时轮次仍可点击合入。
- **提升了什么**: 直连工位中途 `Steer` 不再断裂 Markdown 加粗或粘连段落；多轮返工后旧芯片明确标记 `已由后续轮次接续` 且禁用误点合入。
- **损害与代价**: 新增 `SecretaryDeliveryBar.tsx`（~246 行）与 `sealActiveAssistant` 状态封口逻辑；交付条占用略多持久化快照字段。
- **证伪单测**: `tests/v79-p2-thread-steer-restart.spec.ts`, `tests/v79-p3-ui-polish-mobile.spec.ts`, `tests/v79-p5-wave4-convergence.spec.ts`
- **淘汰条件**: 若前端主时间线改为服务端全量渲染结构化交付卡片状态机且不再依赖客户端快照冻结，可简化对应前端冻结逻辑（`Simplify`）。

## [MECH-005] RSI 问题簇防公共壳误并桶与脱敏轨迹归档回写闭环
- **状态**: active
- **动作**: Tighten
- **来源**: Wave 5 复盘 · `src/rsi/cluster-ledger.ts` + `scripts/swarm-dogfood-archive.ts` + `scripts/swarm-dogfood-harness.ts`
- **根因契约**: 原 `findTarget()` 按任意 `sharedLoci` 交集并桶，使共享 `App.tsx`/`Topbar.tsx`/`layout.css` 等公共入口壳的不同 `category` 缺陷被旧桶吞没；且 `collect` 清理临时目录前未留存脱敏原始轨迹，修复后也未回写 `recordFixOutcome()`，导致复发升级 `T2` 的机制断路。
- **提升了什么**: 消除跨类别公共壳“假并桶”（Wave 5 新问题不再被旧桶掩盖）；每波保留最近 10 波脱敏 M0/Session/Log/SQLite 快照并闭合 `fixed -> reopened -> T2` 升级链。
- **损害与代价**: `.artifacts/swarm/archives/` 占用局部本地磁盘空间（受 `keepWaves=10` 上限控制）；高度集中在公共入口壳本身的缺陷需通过同 `category` 或主 `locus` 命中才能合并，极端情况下可能拆分出更多单桶。
- **证伪单测**: `tests/v7-cluster-ledger.spec.ts`, `tests/v79-iteration-infra.spec.ts`
- **淘汰条件**: 当 `cluster-ledger` 升级为基于 AST/调用图真根因距离而非文件级 `loci` 集合匹配时，移除静态 `HUB_SHELL_LOCUS_RE` 黑名单（`Simplify`）。

## [MECH-006] Seatbelt 专属隔离 `TMPDIR` 夹具边界与沙箱 `EPERM` 诚实转 `unmeasured`
- **状态**: active
- **动作**: Tighten
- **来源**: Wave 5 Slot 4（`gate-contract:verify-sandbox-env-eperm`）· `src/runtime/process-control.ts` + `src/runtime/acceptance-freeze.ts` + `src/runtime/worker-guard.ts`
- **根因契约**: `SEATBELT_DENY_ENV_RULES` 对全盘路径一刀切禁写 `.env*`，误杀单测在隔离临时目录创建的假 `.env` 夹具；且 `worker-guard` 将沙箱自身 `EPERM` 当作代码错误注入 `verify_failed`，诱使 Worker 越界修改测试文件。
- **提升了什么**: 消除单测临时 `.env` 夹具触发的 `EPERM` 死锁与假返工；撞到沙箱内核权限拒绝时诚实归类 `[unmeasured:sandbox-eperm]`，零诱发改测试。
- **损害与代价**: 仅对严格校验通过的系统临时目录子路径或非工作区/非敏感目录下的单级 `task-tmp/<id>` 放行 `.env` 读写（需保证 `task-tmp/<id>` 不驻留任何真实凭据）；仓库本体、`$HOME` 与公共目录仍维持内核级绝对禁读写。
- **证伪单测**: `tests/v79-w5-seatbelt-verify.spec.ts`, `tests/stage5a-sandbox-watchdog.spec.ts`
- **淘汰条件**: 当测试与执行环境全部迁入独立容器/VM 文件系统隔离（无需宿主级 SBPL regex 特判 `.env`）时执行 `Prune`。

## [MECH-007] Dreamer 已知工作区注入与 M3→M1/M2 跨层硬拦截及无归属降级 `m1`
- **状态**: active
- **动作**: Tighten
- **来源**: Wave 5 Slot 4 · Wave 5.1 Slot 2 复发（`cl-code-locus-src-memory-dreamer.ts-m3-leaks-to-m2-global`）· `src/memory/dreamer-llm.ts` + `src/memory/dreamer-helpers.ts` + `src/memory/dreamer.ts`
- **根因契约**: 总秘跨仓会话未向提炼器传入 `KnownWorkspaces`，`admitBatch` 对缺失或无效 `workspaceKey` 硬写死回退 `'default'` 造出 `m3/default/` 孤岛；且早先 `shouldDropM2CrossLayerLeak` 仅拦截 `m2`、过度依赖英文目录名 `aliases` 命中，并在 `m3->m1` 降级前判定，致使工作区规矩及作废声明逃逸进全局 `m1/`（被已作废旧规则反向污染跨仓 `recall`）。现改为降级后以 `shouldDropGlobalCrossLayerLeak` 对 `m1/m2` 双层统一阻断（结合 `directM3` 逐字/双字重合与中文项目/规矩特征词）。
- **提升了什么**: 跨仓 M3 结论精确归属对应工作区（含别名解析），无法归属的条目降级 `m1` 绝不生成 `m3/default/`，且彻底阻断工作区规矩及作废元陈述逃逸到全局 `m1/` 或 `m2/profile.md`。
- **损害与代价**: Dreamer 每次调用多约 40 tokens 已知工作区清单；对尚未注册进 `workspaces` 列表的新项目经验会先落入 `m1` 全局笔记而非自动新建未知 `m3/<slug>/`；同时对带显著项目规范/强制口吻却错标为 `m1` 的陈述会略微增加误丢概率（纯架构描述与全局 `m2` 偏好放行不受影响）。
- **证伪单测**: `tests/v79-w5-dreamer-scope.spec.ts`
- **淘汰条件**: 若未来废弃静态工作区注册列表并允许任意项目动态建档，且 Dreamer 具备完整 M3↔M1 同一语义覆盖账本时简化此启发式拦截（`Simplify`）。

## [MECH-008] AI 起草工作流默认禁用（`enabled=false`）与老板显式启用门
- **状态**: active
- **动作**: Add
- **来源**: 吸收 OpenHuman `workflows.md` 安全语义 · 消除 `workflow_save` 直接落盘即刻可执行的权限缺口
- **根因契约**: 此前 `workflow_save` 允许总秘草拟含 `coding`/`worktree`/`capabilities` 的多步流水线并立即处于可执行状态，缺乏与 `module_deposit`（宪法 D5）对齐的显式人批启用门。现规定经 Agent 工具落盘的配方强制写入 `enabled: false, draftedBy: 'agent'`，`WorkflowRunner.start` 对未启用配方返回 HTTP `403`，仅当老板在前端「工作流配方」或 `POST /api/workflows/:id/enabled` 显式启用（或 UI 保存）后才允许执行。
- **提升了什么**: 阻断 AI 在对话中自动编排高权限工作流后未经审阅即直接触发执行或诱导斜杠误点；存量磁盘旧配方（无 `enabled` 字段）默认视为已启用，兼容平滑零破坏。
- **损害与代价**: 总秘代拟新配方后老板需在治理弹窗多点一次「启用」（或经编辑保存）方可运行。
- **证伪单测**: `tests/v79-openhuman-absorption.spec.ts`
- **淘汰条件**: 若未来工作流运行本身全部强制过每步静态动作图白名单签名与零副作用预览审批且不再区分草稿态，可合并简化（`Simplify`）。

## [MECH-009] 分层 Skill 注册与只读工作区目录白名单（`SkillRegistry` + `extraReadDirs`）
- **状态**: active
- **动作**: Add
- **来源**: v7.9.5 Skill 能力闭环 · 对标 Orca 分层发现与零盲扫原则，补齐 Worker/直连线程一致性与只读模式读取外部 Skill 的沙箱断链
- **根因契约**: 此前只有托管 Module 与默认扫描挂载 `additionalSkillPaths`，且 `PiDirectDriver` 完全缺失 Skill 注入，且 `readonly` Worker 受工作区路径白名单拦截无法读取外部已导入/托管 `SKILL.md`。现由 `SkillRegistry`（`v4-skill-config`）统一按「工作区 `.agents/skills` / `.claude/skills` > 托管 `<stateDir>/skills` + 模块 Skill > 显式导入目录」优先级发现与开关，严禁启动盲扫 `~/.claude`/`~/.agents`/`~/.codex`（仅通过 `discoverHostSkills` 只读枚举供按需导入），双运行时一致注入且总秘维持 `noSkills: true`；同时将合法 Skill 根目录传入 `worker-guard.ts` -> `checkReadonlyToolGuard(..., extraReadDirs)`，在 `isHardRedline` 绝对生效的前提下允许只读读取已授权 Skill 文件。
- **提升了什么**: 打通 `TaskRunner` 与 `PiDirectDriver` 的 Skill 一致性，解决托管/导入 Skill 在只读调研任务下触发路径沙箱误杀的问题，兼顾零启动扫描泄露风险。
- **损害与代价**: 治理界面与后端新增 `SkillRegistry` 状态存储及 `/api/skills*` 管理端点；若导入超大规模外部 Skill 目录，需依赖 `enabled` 开关按需裁剪提示词上下文体积。
- **证伪单测**: `tests/v79-skills-mcp.spec.ts`
- **淘汰条件**: 若宿主 Pi 引擎原生支持统一 Workspace/Managed Skill 策略文件与细粒度外部只读 Capability 声明，可收敛掉自研 `SkillRegistry` 包装层（`Simplify`）。

## [MECH-010] 零新增依赖原生 MCP（Pi 1.8.0）与 `guardExt` 前置拦截/脱敏
- **状态**: active
- **动作**: Add
- **来源**: v7.9.5 MCP 能力闭环 · 复用已安装的 `@earendil-works/pi-coding-agent@1.8.0` 内置 `createMcpExtension` / `createToolSearchExtension` / `createCodemodeExtension`
- **根因契约**: 为在不引入额外第三方 SDK 且不触碰 `~/.pi` 的前提下支持 stdio / streamable HTTP MCP 工具，由 `McpRegistry` 维护隔离的 `<stateDir>/mcp.json`（`0o600` 权限、密钥掩码展示、拒绝 legacy `sse`、默认 `exposure: 'deferred'` 以防全量 schema 膨胀破坏 KV Cache）；导入本机 `claude`/`cursor`/`codex`/`pi` 配置一律以 `enabled: false, exposure: 'deferred'` 落盘。运行时注入 `credentials: NOOP_CREDS` 并强制将 `guardExt` 置于 `...mcp.extensions` 之前注册，`readonly` 模式按前缀拦截非只读 MCP 工具与 `codemode`，`coding` 模式过 `RulingManager` 审批，并在 `tool_result` 对 `mcp__*`/`read_mcp_resource`/`codemode` 输出执行 `redactValue` 脱敏，会话退出通过 `session_shutdown` 关闭子进程句柄。
- **提升了什么**: 零新依赖复用 Pi 原生 `tool_search`/`codemode` 降低上下文冗余，同时以 `guardExt` 前置排序与结果脱敏守住只读边界与凭据防泄露红线。
- **损害与代价**: MCP 启用数量大于 0 时会话生命周期需在 `bindExtensions` 与 `finally` 阶段等待子进程清理；`doctor.ts` 连通检查及治理弹窗新增 MCP 体检与管理项。
- **证伪单测**: `tests/v79-skills-mcp.spec.ts`
- **淘汰条件**: 若上游 Pi 将 MCP 工具风控、凭据隔离与按需暴露策略完全内建到 `createAgentSession` 配置项中，可移除 `guardExt` 外部包装与部分 `McpRegistry` 胶水（`Simplify`）。

## [MECH-011] 常驻治理化 ACP 长会话驱动（`AcpDirectDriver`）与 `mcode` 原生接入
- **状态**: active
- **动作**: Add
- **来源**: 异构 Harness 协同与 MiniMax Code (`mcode`) 接入 · 消除 ACP 直连工位每轮冷启、权限硬放行与 L2 MCP 失明断层
- **根因契约**: 此前 Direct Thread 的全部 ACP 执行器走 `ExternalDirectDriver` -> `runAcpAdapter`，每轮结束后即强杀子进程，且 `session/request_permission` 硬编码放行（`unmeasured`）、`mcpServers` 硬编码空数组 `[]`、中断只能粗暴杀进程组。现由 `AcpDirectDriver` + `acp-rpc.ts` 常驻暖进程承载 `mcode`/`omp`/`opencode`/`agy`/`gemini`（及显式 `--acp` 的 `dsh`）：首轮完成 `initialize` 能力协商与 `session/new`（或 `loadSession` 续接）后复用同一子进程；`session/request_permission` 经 `evaluateAcpPermission` 强制拦截硬红线与路径穿越并桥接 `RulingManager` 审批（仅在非只读操作上应用工作区写边界，防误杀合法全局依赖只读）；仅向支持 `mcpHttp` 的客户端单向投影 `<stateDir>/mcp.json` 中已启用的 stdio/http MCP；中断优先发 `session/cancel` 并在宽限期满强杀重建防残留 busy 态；`mcode` 槽位放行 `~/.minimax`/`~/.mcode` 且无显式 `providerId` 时零覆写密钥以保留原生 `mcode login` 与夜间闲时折扣。
- **提升了什么**: ACP 直连工位多轮零冷启复用 PID、补齐 `agent_thought_chunk` 推理流与 `cachedReadTokens` 记账，纳入与 Pi/Codex 同级的 `RulingManager` 审批与 L2 MCP 投影治理，并零改写宿主机配置接入 `mcode`。
- **损害与代价**: 新增产品文件 `src/runtime/direct-threads/acp-rpc.ts` 与 `src/runtime/direct-threads/acp-driver.ts`；若某个 ACP 客户端在 `session/request_permission` 之外静默绕过权限请求执行内部工具，应用层无法拦截，仍须依赖最外层 OS Seatbelt 兜底。
- **证伪单测**: `tests/v79-acp-direct-mcode.spec.ts`
- **淘汰条件**: 若未来所有主流外部 CLI 均提供标准化、自带持久化审批回调与统一 MCP 注入的官方 SDK，可简化自研 `acp-rpc.ts` 桥接层（`Simplify`）。

## [MECH-012] Codex 外层 macOS Seatbelt 去重嵌套并提升 approvalPolicy='untrusted' 保全事前门禁
- **状态**: active
- **动作**: Tighten
- **来源**: 异构 Harness 真实联测（Live S2/S3）· `src/runtime/direct-threads/codex-driver.ts` + `src/runtime/direct-threads/manager.ts`
- **根因契约**: 外层 `spawnSandboxedCli` 已在 macOS `/usr/bin/sandbox-exec` 内启动 `codex app-server`，而 `CodexAppServerDriver` 此前传入 `sandbox: 'workspace-write'` 导致 Codex 每次执行 shell 都触发内层嵌套 `sandbox_apply: Operation not permitted (exit 71)`，使命令行工具全军覆没；同时实证探测证明若仅将内层放宽为 `danger-full-access` 而保持 `approvalPolicy: 'on-request'`，Codex 会静默吞掉命令审批回调从而架空 `PreToolGuardPolicy` 与 `RulingManager`。现规定当 `sandboxMode === 'macos-seatbelt'` 时传 `sandbox: 'danger-full-access'` + `approvalPolicy: 'untrusted'`，既依赖外层 OS Seatbelt 物理锁死 `.env`/`~/.dsh`/工作区外写，又迫使未信任命令全量过 `evaluateCodexApproval`（安全命令在 `smart-auto` 下零弹窗自动 `accept`，硬红线直接 `decline`，外呼与消费命令入 `RulingManager`）。同步修复 `DirectThreadManager.handoff/update` 跨 Harness 切换未清理旧 `provider`/`model`/`profileId` 导致的串台污染。
- **提升了什么**: 消除 Codex 直连工位在 macOS Seatbelt 下的嵌套沙箱崩溃，在真实异构 Handoff 与 Swarm 审查场景恢复 `bash`/`git diff`/`node --test` 执行能力，且不损失半点外层 OS 隔离与事前门禁覆盖。
- **损害与代价**: 外层处于 `macos-seatbelt` 时每个命令行执行会多一次 JSON-RPC `requestApproval` 往返（工作区常见只读/测试命令在 `smart-auto` 下本地秒判放行，额外延迟可忽略）；内层工作区精细写约束完全交由外层 `buildCliSandboxProfile` 与 `PreToolGuardPolicy` 共同承担。
- **证伪单测**: `tests/codex-app-server-driver.spec.ts`, `tests/v4-race-handoff.spec.ts`
- **淘汰条件**: 若未来上游 macOS 支持合法安全的多层嵌套 Seatbelt 或 Codex 原生支持注入外部只读/策略钩子而无需自身 `sandbox-exec`，可恢复单一协调策略（`Simplify`）。

## [MECH-013] `RulingDock` 键盘闭环、五重防误触状态机与驳回理由透传
- **状态**: active
- **动作**: Add
- **来源**: 吸收 `ypyik0669/claude-web` 审批防误触实践 · `app/src/lib/ruling-dock.ts` + `app/src/components/composer/useRulingDockGuard.ts` + `app/src/components/composer/RulingDock.tsx` + `app/src/components/composer/RichComposer.tsx` + `app/src/hooks/useWorkbenchData.ts`
- **根因契约**: 此前 `RulingDock` 仅支持鼠标点击允许/拒绝且 `useWorkbenchData.resolveRuling` 固定向 `api.resolveRuling` 传递 `note: undefined`，无法随手附带驳回理由。现以纯状态机 `decideRulingDockAction` 将主输入框复用于「空白确认 / 后写拒绝理由」闭环，同时落死五重防误触护栏：600ms 弹出冷却（在切回前台、关闭 `.modal-backdrop`/`[aria-modal="true"]` 遮罩及清空发送后重置）、忽略 `e.repeat` 连发、区分卡片弹出前预存草稿（`carried` 仍按普通消息发送不误拒）、WebKit `keyCode===229` IME 组字保护，以及高危 `once`/`workflow.gate`/提问卡禁空回车（须点击或 `⌘/Ctrl+Enter`）。
- **提升了什么**: 老板在主输入框即可一键带理由拒绝越界动作或经 600ms 安全窗口放行低风险 scoped 审批，消除待审批瞬间抢夺回车误批与输入法选词误触发风险。
- **损害与代价**: 新增 `app/src/lib/ruling-dock.ts` 与 `app/src/components/composer/useRulingDockGuard.ts`（`document.body` 挂轻量 `MutationObserver` 监测弹窗遮罩）；高危 `once` 审批及工作流门禁键盘放行需多按一个修饰键（`⌘/Ctrl+Enter`）。
- **证伪单测**: `tests/v79-claudeweb-absorption.spec.ts`
- **淘汰条件**: 若未来 `RulingDock` 与输入台完全解耦为独立非抢焦点决策流且后端支持审批后异步追加理由，可简化 `carried`/遮罩监测胶水（`Simplify`）。

## [MECH-014] `worktree-delivery` Git 进行态 `--git-path` 拦截、条件 `merge --abort` 与非弃用脏检
- **状态**: active
- **动作**: Tighten
- **来源**: 吸收 `ypyik0669/claude-web` Git 现场不毁铁律 · `src/runtime/worktree-delivery.ts`
- **根因契约**: 此前 `mergeWorktreeTask` 仅检查 `status --porcelain` 与分支名，未探测主仓或 linked worktree 内正在进行的 `MERGE_HEAD`/`CHERRY_PICK_HEAD`/`REVERT_HEAD`/`rebase-merge`/`rebase-apply`，且合并失败时无条件调用 `git merge --abort`；同时 `cleanupWorktreeTask` 在 `discardUnmerged=false` 时仍带 `--force` 删除 worktree。现统一通过 `git rev-parse --git-path`（兼容 linked worktree 独立 gitdir）阻断进行中 Git 状态并返回 `409`；仅当合并前不存在 `MERGE_HEAD` 且合并后产生 `MERGE_HEAD` 时才执行 `merge --abort`；非弃用路径清理（`discardUnmerged=false`）发现工作树脏或进行态时拒绝删除（`409`），仅显式弃用（`discardUnmerged=true`）保留强制回收。
- **提升了什么**: 杜绝合并/清理误毁用户手工解到一半的冲突现场、变基现场或未提交临时文件，与原有变基重验和防篡改门禁形成完整现场保护闭环。
- **损害与代价**: 每次合入前增加若干次本地 `git rev-parse --git-path` 只读探针（`<10ms`）；手工改脏 worktree 后非强制清理接口会先被 `409` 拦停，须显式传 `discardUnmerged=true` 或先提交。
- **证伪单测**: `tests/v79-claudeweb-absorption.spec.ts`
- **淘汰条件**: 若未来全量任务运行于独立只读挂载或 ephemeral container 且不再由宿主共享 `.git` 对象库，可移除 `--git-path` 进行态探针（`Prune`）。

## [MECH-015] Provider 密钥迁入共享 `ConnectorVault` 与外部 CLI 零明文回环代理边界
- **状态**: active
- **动作**: Tighten
- **来源**: 自主路由演进 · `src/runtime/provider-store.ts` + `src/runtime/providers.ts` + `src/runtime/provider-role-resolver.ts` + `src/runtime/secretary-host.ts` + `src/server/app.ts`
- **根因契约**: 此前 `byok-providers.json` 在磁盘以明文存储 `apiKey`，且 `resolveExternalCliEnv` 将真实上游 Key 注入 `claude`/`codex`/`gemini` 等外部子进程环境变量；同时 `ConnectorVault` 内存缓存导致双实例会互相覆盖 `vault.enc`。现由 `SecretaryHost` 唯一持有并向 `ProviderManager` 与 `ConnectorGateway` 共享注入同一 `ConnectorVault` 实例，启动时原子验证全部主键与备用密钥写回后方剥离磁盘明文并支持单接口多 Key 加密保管；所有路由异常、状态回执与模型探活错误信息均先经 `scrubSecretsFromText(..., vault.allValues())` 脱敏，消除短密钥及 URL `?token=` 泄露；`fetchModels`/`probeModel`/Anthropic 直连统一按协议规范化 `/v1` 路径并由非变更型 `probeTargetReadiness` 承接体检测通；除不支持自定义 `BASE_URL` 的 `mcode` 外，外部 CLI 一律只获发 `127.0.0.1` 回环代理地址与 32 字节临时会话 Token（`timingSafeEqual` 校验），真实上游 Key 永不出进程边界。
- **提升了什么**: 消除模型明文 Key 落盘、接口报错回显与子进程环境变量泄露面，消除双 `ConnectorVault` 缓存覆写隐患，并让外部 CLI 自动顺带接入 SSH/HTTP 连接器回包脱敏与多中转站无缝切换。
- **损害与代价**: 启动时对旧版明文配置执行一次不可逆原子去明文迁移；`mcode` CLI 因自身不支持环境变量覆盖 `BASE_URL` 仍维持直传或原生登录；独立进程不启动 `startProxy` 的旧单测保留直接构造语义。
- **证伪单测**: `tests/v79-model-vault-routing.spec.ts`, `tests/v79-magpie-router-hardening.spec.ts`, `tests/v79-proxy-holdwriter-hardening.spec.ts`
- **淘汰条件**: 若上游全部外部 CLI 原生支持独立 OS Keyring / 临时 Token 代理且 `mcode` 支持自定义 `BASE_URL` 时，可移除直传例外分支（`Simplify`）。

## [MECH-016] 单协议同构路由池、同模成员过滤、5 角色异组备用与 `holdWriter` SSE 容灾
- **状态**: active
- **动作**: Add
- **来源**: 吸收 `yetone/magpie` `v0.1.50`/`v0.1.200` 轻量骨架与 `ypyik0669/claude-web` 并发退避实践 · `src/runtime/model-router.ts` + `src/runtime/model-routing-rules.ts` + `src/runtime/model-proxy.ts` + `src/runtime/provider-role-resolver.ts` + `src/server/routing-routes.ts`
- **根因契约**: 摆脱对重型外部网关的依赖同时严守模型诚实性：同协议路由池仅在提供所请求模型（或 `modelMap` 映射）的成员接口间调度，绝不将用户或默认角色指定模型静默替换为异名/异族模型（显式指定任务的模型保持 `0%` 代换）；跨协议/跨模型组高可用由 5 角色默认路由（`secretary`/`fastWorker`/`codingWorker`/`reviewer`/`dreamer`）的 `fallback` 槽位仅在主模型或路由池全成员不可用且尚未输出首包前的阶段显式触发。调度器 `ModelRouter` 实施亲和优先（`kept` 不消耗轮转或探测次数）、Magpie `fast`（10% 延迟带宽、1h 测速有效期与每 5 次 `1/5` 冷启动探测）、平滑加权轮转 `rotate`、以 `sentAt` 防并发 429 雪崩与同毫秒清冷却、`401/403` 即停用、`Retry-After`/`ratelimit-reset` 与假 `400/404` 识别、Cache-Aware（`>=1024 tokens` & `5m`）+ `firstWords` 子代理隔离；`ModelProxyServer` 经头尾流用量解析保活 `message_start` 缓存读命中，并在 `text/event-stream` 首内容前 `holdWriter` 捕获流内 `error` 无感切流、客户端早退不惩罚健康上游、已吐正文断流绝不拼接。
- **提升了什么**: 零新依赖解决中转站 429 并发雪崩、假 400/404、假 200 空块流内报错、`fast` 冷启动饿死、大流缓存亲和丢失与 5 角色跨域兜底断链，同时确保用户显式指定的模型绝不被偷换。
- **损害与代价**: 新增 `provider-store.ts` / `model-router.ts` / `model-proxy.ts` / `provider-role-resolver.ts` / `routing-routes.ts` 与设置页 5 角色备用及池管理面板；严格拒绝对 4×4 跨协议隐式互译与消费级 OAuth 爬虫的维护，跨组备用仅作用于尚未产生输出的默认角色。
- **证伪单测**: `tests/v79-model-vault-routing.spec.ts`, `tests/v79-magpie-router-hardening.spec.ts`, `tests/v79-proxy-holdwriter-hardening.spec.ts`
- **淘汰条件**: 若上游模型厂商和中转站全面统一原生无状态多端点路由协议且不再出现假 200 流内错，可简化 `holdWriter` 与协议路径兼容层（`Simplify`）。

## [MECH-017] 双层配置解耦、左栏四分组模糊检索设置台、纪元安全个性化注入与底层焦点隔离
- **状态**: active
- **动作**: Add
- **来源**: v84 设置工作台与外观偏好重构 · `src/policy.ts` + `src/runtime/settings-runtime.ts` + `src/runtime/secretary-context.ts` + `src/runtime/secretary-host.ts` + `src/runtime/worker-pi-exec.ts` + `src/runtime/isolated-verifier.ts` + `app/src/lib/ui-prefs.ts` + `app/src/lib/settings-catalog.ts` + `app/src/components/governance/GovernanceModal.tsx` + `app/src/components/governance/SettingsAppearancePanel.tsx` + `app/src/styles/tokens.css`
- **根因契约**: 此前设置项分散在多层横向子页签且缺少统一检索、外观/交互偏好与后端运行参数边界混淆、全局个性化指令若直接拼入系统提示词或在压实边界丢失会击穿 KV-Cache 前缀缓存、且内置 `verify-diff-review` 处于 `observe` 阶段时会使 `review.deliveryMode='always'` / `advisorMode='pre-delivery'` 成为死开关，同时 `enforce` 阶段又会绕过 `deliveryMode='off'`。现采用严格双层解耦：前端纯视觉/交互偏好（主题、Palette、强调色、字号、密度、发送键、忙时跟进、`meta[name="theme-color"]` 动态 `--bg-desk` 同步）仅存客户端 `localStorage`（`dsh.ui.prefs.v1` -> `document.documentElement.dataset.*`），严禁写入 M0-M6/SQLite/后端真源，且弹窗开启时对主壳 `shellBgRef` 设置 `inert` 隔离底层焦点；后端持久化运行配置（`personalization` / `compaction` / `review`）仅经 `GET/PATCH /api/settings` 落 `KV_SETTINGS`，UTF-8 `Buffer.byteLength` 硬上限校验（16384 / 8192 字节），总秘会话通过 `staticPersonalization` 压实重锚 + 增量 delta 注入并原地调用 `secretaryPiSettings.applyOverrides` 保全 KV-Cache 前缀，Worker 通过 `shouldRunSettleDiffPipeline` 与 `isolated-verifier` `deliveryMode='off'` 短路为诚实 `unavailable -> unmeasured(no-evidence)`（保留 `acceptanceItems` 判定）；UI 收敛为左栏 4 分组 13 节模糊/拼音首字母检索工作台（零敏感值索引、2 秒 `.is-search-hit` 高亮与 2 步 IME 安全 Escape）。
- **提升了什么**: 消除设置项跨页签迷航与弹窗打开时的背景误聚焦；实现全主题/配色/强调色（均过 WCAG AA >= 4.5:1）零刷新即时生效且零内联样式/零硬编码 `#hex`；打通个性化指令、Pi 压实阈值与独立 Diff 复核开关的真实生产调用链并维持 KV-Cache 稳定与三态诚实。
- **损害与代价**: 新增 `src/runtime/settings-runtime.ts`、`app/src/lib/ui-prefs.ts`、`app/src/lib/settings-catalog.ts`、`SettingsAppearancePanel.tsx` / `SettingsPersonalizationPanel.tsx` / `SettingsCompactionPanel.tsx` 等模块化文件；`dsh.ui.prefs.v1` 为浏览器本地状态不随服务端跨设备同步；静态设置检索目录需随新增设置项同步维护 `data-setting-id` 锚点。
- **证伪单测**: `tests/v84-settings-runtime.spec.ts`, `tests/v84-ui-prefs-appearance.spec.ts`, `tests/v84-settings-ia-search.spec.ts`, `tests/v84-settings-panels.spec.ts`
- **淘汰条件**: 若未来全部前端外观与快捷键偏好迁入统一跨端用户偏好同步服务（仍独立于 M0-M6 事件真源），或上游 Pi 原生内建纪元安全个性化 delta 与统一复核门控时简化对应胶水（`Simplify`）。

## [MECH-018] 防虚高流式首包/帧速双层诚实遥测、分层收藏/黑名单可搜索模型选择与低基数分段控件契约
- **状态**: active
- **动作**: Add
- **来源**: v85 遥测与选择控件精修 · `src/runtime/turn-telemetry.ts` + `src/runtime/direct-threads/turn-executor.ts` + `src/runtime/secretary-host.ts` + `app/src/lib/context-telemetry.ts` + `app/src/components/composer/ComposerTelemetryBar.tsx` + `app/src/components/timeline/MessageTelemetryFooter.tsx` + `app/src/components/model-picker/model-picker-menu.ts` + `app/src/components/model-picker/ModelPickerPopover.tsx` + `app/src/components/governance/ProviderModelFilterPicker.tsx` + `app/src/components/governance/SegmentedControl.tsx` + `app/src/components/governance/GovernanceModal.tsx`
- **根因契约**: 此前单回合遥测仅粗略展示总 Token、缺少首包延迟（TTFT）/吐字速度（`tokPerSec`）/缓存命中率且容易被单块突发 CLI 转储、推理块混入或排队分隔符 `'\n\n'` 虚高污染；零 Token 立即失败回合还会覆写会话先前有效的 `lastTelemetry`；模型下拉框缺乏搜索、收藏/最近分组与按供应商黑名单过滤；低基数固定枚举散落为笨重 `<select>`，且 `GovernanceModal` 弹窗关闭时因父级 `App` 异步解除 `inert` 易丢失焦点的回退。现规定：(1) 遥测严格保持派生只读（零反写 M0–M6/SQLite 定义），`createTurnTelemetryClock` 强制执行防突发门槛（`chunkCount >= 2 && decodeMs >= 200 && outTok >= 10`），分离 `onAssistantDelta` / `onReasoningDelta`、过滤 `'\n\n'` 队列分隔符、跳过退出后 `onUsage` 先行的缓冲式转储 `ttftMs`，且零 Token/零块错误回合保留既有 `lastTelemetry`；总秘遇 `sys-reset-*` 重置底部累计条并保留历史消息脚注。(2) `ModelPickerPopover` 与 `ProviderModelFilterPicker` 将 `favoriteModels` / `recentModels`（上限 5）/ `disabledModels`（`<providerId>::<modelId>`）纯存客户端 `localStorage`（`dsh.ui.prefs.v1`，外观重置时保留），保持当前已选模型不孤立，并在 `.mp-popover` 容器拦截 `Escape` 防误关外层弹窗、桌面端对右对齐触发器采用 `right: 0` 防横向裁切。(3) `<= 5` 固定枚举统一使用 `SegmentedControl`（`radiogroup`/`radio` + roving `tabIndex` + 方向键/Home/End），`GovernanceModal` 补齐 `defaultPrevented` 守卫、`contenteditable` 全匹配与卸载 `setTimeout(..., 0)` 焦点恢复兜底。
- **提升了什么**: 消除单块突发/缓冲式 CLI/队列分隔符导致的虚高 `tokPerSec` 与假 `ttftMs`、消除失败回合抹掉历史有效遥测；长模型列表实现秒搜、收藏直达与按供应商去噪；低基数设置项切换更直观且满足完整键盘无障碍与真实浏览器 `inert` 焦点归还。
- **损害与代价**: 新增 `turn-telemetry.ts`、`ComposerTelemetryBar.tsx`、`MessageTelemetryFooter.tsx`、`model-picker-menu.ts`、`ModelPickerPopover.tsx`、`ProviderModelFilterPicker.tsx`、`SegmentedControl.tsx` 与 3 组 `v85-*.spec.ts`；`favoriteModels`/`recentModels`/`disabledModels` 仅留存当前浏览器，不跨设备同步；无流式输出或未达防突发门槛的回合仅诚实省略 `tokPerSec`。
- **证伪单测**: `tests/v85-telemetry.spec.ts`, `tests/v85-model-picker.spec.ts`, `tests/v85-segmented-craft.spec.ts`
- **淘汰条件**: 若未来所有上游 CLI 与模型接口原生返回标准化服务端 `ttftMs`/decode 耗时且不再产生单块缓冲转储，或客户端偏好统一迁入跨端同步服务时，可简化防突发启发式计时与本地偏好胶水（`Simplify`）。

## [MECH-019] 三层安全治理正交解耦、MCP 凭据迁入共享 Vault、零依赖 mTLS 与授权全量审计重置
- **状态**: active
- **动作**: Tighten
- **来源**: 对标 Muse 三层安全设置重构 · `src/runtime/mcp-secrets.ts` + `src/runtime/mcp-registry.ts` + `src/runtime/connectors/mtls-fetch.ts` + `src/runtime/connectors/gateway.ts` + `src/runtime/approval-grants.ts` + `app/src/components/governance/SettingsVaultPanel.tsx` + `app/src/components/governance/SettingsPermissionsPanel.tsx`
- **根因契约**: ① 原 `<stateDir>/mcp.json` 明文落盘 `headers`/`env` 留有凭据泄露面；② `kind='tls'` 证书对无 HTTP 执行消费端；③ 连接器与纯凭据混于单一“安全卡”且无引用关系，易重复粘贴密钥或盲删致断链；④ 已记住的 `thread`/`persistent` 授权分散在底栏与收件箱，缺乏按执行面全景审视与带 M0 审计的一键恢复默认能力。
- **提升了什么**: 消除 `mcp.json` 磁盘明文并补齐 MCP 输出对自定义 Vault 密钥的脱敏；零新依赖打通 `node:https`（`agent: false`）mTLS 客户端证书调用；实现 `secretRefId`/`tlsRefId` 动态引用与 `409` 防误删；提供四执行面统一权限中心与 `ruling.grants_reset` 一键归零。
- **损害与代价**: ① 旧版明文 `mcp.json` 启动/保存时执行一次不可逆原子去明文迁移；② 已启动的常驻 stdio MCP 子进程在引用的 Vault Token 轮换后，须待下一轮新建会话或重连时方加载新环境变量；③ 新增 `mcp-secrets.ts`、`mtls-fetch.ts`、`SettingsVaultPanel.tsx`、`SettingsPermissionsPanel.tsx`、`PermissionsSurfaceList.tsx` 5 个模块化文件。
- **证伪单测**: `tests/v86-vault-mtls-mcp.spec.ts`, `tests/v86-grants-reset.spec.ts`, `tests/v86-vault-connectors-ui.spec.ts`, `tests/v86-permissions-panel.spec.ts`
- **淘汰条件**: 若未来上游 Pi 引擎与 MCP 规范统一内建 OS Keychain / 进程外零明文凭据注入代理及原生细粒度 Capability 账本，可移除 `mcp-secrets.ts` 迁移包装层与自研按前缀分组视图（`Simplify`）。

## [MECH-020] 极简设置语法静态门禁、私人凭据库（`human_only`）与外脑记忆真闭环
- **状态**: active
- **动作**: Tighten
- **来源**: v8.7 极简设置、私人凭据库与外脑记忆重构（吸收 Apple HIG / Bitwarden / 1Password / KeePassXC / Basic Memory）
- **根因契约**: ① 设置页采用 Inset Grouped 单列语法、扁平 8 主项+折叠高级区、即改即存与 6 项静态门禁（`GOV_CARD_GRID` / `GOV_DUP_SETTING_ID` / `GOV_EN_PAREN_LABEL` / `GOV_EXPLICIT_SAVE_ALLOWLIST` / `GOV_ROW_PILL_BUDGET` / `GOV_SEARCH_PLACEHOLDER_LEN`）；② `v4-vault-items`（`login`/`note` 固定 `human_only`）与 `ConnectorGateway` 物理零交集、共享 `ConnectorVault` 自动脱敏、`/reveal` 物理回环+`X-DSH-Human-Reveal` 自定义头+M0 零明文审计；③ M6 `proposedStatement` 冲突采纳真替换（含幂等防双击）、双时态纠偏编辑与 `autoMemorize` 双点硬门。
- **提升了什么**: 高频配置/凭据/记忆操作点击降 50%+，消除双真源分裂与切页丢草稿，补齐零依赖私人密码/TOTP/笔记加密箱与记忆真闭环。
- **损害与代价**: 诚实声明 `vault.key` 与 `vault.enc` 同机同用户信任边界（防上下文/工具/日志/公网隧道泄露，不防本机整盘拷贝）、`/reveal` 禁止手机公网隧道远程调取、新增 6 个薄模块文件与静态语法守卫约束。
- **证伪单测**: `tests/v87-memory-crud.spec.ts`, `tests/v87-private-vault.spec.ts`, `tests/v87-vault-memory-ui.spec.ts`, `tests/v87-settings-guards.spec.ts`
- **淘汰条件**: 未来接入 OS Keychain/Touch ID 托管主密钥或全面转向 Schema 声明式设置行渲染器时简化对应胶水与正则门禁（`Simplify`）。

## [MECH-021] 原子多键无死锁子代理并发调度、受限真递归深度树与重启短命崩溃熔断护栏
- **状态**: active
- **动作**: Tighten
- **来源**: v8.8 子代理并发与递归深度重构（吸收 DSH 全局 `maxConcurrentSubagents`/`maxSubagentDepth` 与启动崩环保护） · `src/policy.ts` + `src/runtime/workspace-semaphore.ts` + `src/runtime/subagent-delegation.ts` + `src/runtime/workers.ts` + `src/runtime/worker-pi-exec.ts` + `src/runtime/workitem-wiring.ts` + `src/runtime/secretary-host.ts` + `app/src/components/governance/SubagentRoutingSection.tsx` + `app/src/components/governance/SettingsWorkspacesPanel.tsx`
- **根因契约**: ① 新增全局 `maxConcurrentSubagents`（1–16，默认回落 2）与 `maxSubagentDepth`（0–3，默认 1）覆盖原每仓编码上限 4 的狭窄约束，`WorkspaceSlotCoordinator` 对编码任务原子获取 `__global_coding__` + `repo:<canonical>` 双键（`in-place` 设 `exclusive: true` 独占互斥=1），`readonly` 走独立 `__global_readonly__` 快道，等待队列按三档优先级（`0` 恢复 > `1` 子任务深度优先 > `2` 根任务 FIFO）调度并在 `suspend({ retainExclusive: true })` 挂起让槽防父等子死锁；② 内置 `spawn_subagent`（`executionMode: 'sequential'`）实施深度硬门与单调不放大权限（禁 `readonly` 派生 `coding`、仅 `worktree` 父工蜂可同仓 `in-place` 直写 `coding` 子任务并继承 `capabilities`/`strictIsolation`、单父扇出上限 8、共享剩余非缓存计费 Token 预算 ≥ 2000 且子任务不重跑 `prepare`/`verifyCommands` 防重复开销与 M0 双重记账），`workitem-wiring.ts` 静默子任务 `task.started/completed/failed` 并将子任务审批沿 `resolveRootTaskId` 归并至根 WorkItem；③ `checkBootCrashLoopGuard` 检测连续 `>=2` 次 `<30s` 非正常重启时清空 `v3-owed-briefings` / `v7.8-owed-thread-briefings` 毒队列并向脊追加 `host.crash_loop_guarded`（退出时 `markCleanHostShutdown` 归零）；④ UI 收归「模型」页 `SubagentRoutingSection` 即改即存数字框并去除「工作区」页重复并发胶囊与框套框。
- **提升了什么**: 消除父子嵌套等待的槽位死锁、跨仓编码并发失控、毒待补报队列引发的启动崩环及子任务污染 WorkItem/M0 预算，并将并发/深度治理收口到单一真源设置入口。
- **损害与代价**: 外部 CLI 工位（非内置 Pi 会话）不注入 `spawn_subagent` 递归工具；连续短命崩溃熔断会丢弃当时排队的待补报通知（仅留系统提示与 M0 审计事件）；新增 `subagent-delegation.ts` 与 `SubagentRoutingSection.tsx` 两个薄模块。
- **证伪单测**: `tests/v88-subagent-concurrency-depth.spec.ts`, `tests/v88-subagent-settings-ui.spec.ts`
- **淘汰条件**: 若未来上游 Pi 引擎原生提供跨会话无死锁多键调度、受限递归树与托管崩溃熔断机制，可删除自研 `WorkspaceSlotCoordinator` 挂起胶水与 `checkBootCrashLoopGuard`（`Simplify`）。

## [MECH-022] 实时流断线重启对账重同步、Git 只读命令免盲区与用户直写记忆去重准入
- **状态**: active
- **动作**: Tighten
- **来源**: Wave 11 全功能压测、负向边界审计与老板拍板收敛 · `app/src/lib/sse.ts` + `app/src/hooks/useWorkbenchData.ts` + `app/src/lib/composer-history.ts` + `app/src/components/composer/RichComposer.tsx` + `src/modules/deposit-runtime.ts` + `src/memory/user-crud.ts` + `src/server/memory-routes.ts` + `src/server/v4-routes.ts` + `src/server/http-server.ts` + `app/src/lib/settings-catalog.ts` + `app/src/components/governance/VaultItemModal.tsx` + `app/src/styles/governance.css` + `app/src/components/governance/SettingsTab.tsx`
- **根因契约**: ① 服务端流中重启后新 `EventBus` 序号归零而客户端仍带旧 `lastSeq` 重连且未重拉会话真源，导致工位长卡「输出中…」；现由 `connectSse` 区分首次建连与 `hasOpened` 断线重连（按 `connected.latestSeq < lastSeq` 或事件 `seq` 回退重置游标，WS 首连失败回退 SSE 不误触发）并回调 `onReconnect` 重跑 `bootstrap()` 与 `api.getThread(activeId)` 对账，`!chatInFlight` 时同步清理残留流态。② `SHELL_GIT_STATE_MUTATE_RE` 原把 `git branch`/`git tag` 整词一律判盲，现抽离 `hasMutatingGitRefCommand` 仅对显式只读白名单参数（如 `--show-current`、`-a`/`-l`/`--list`）免盲，任何创建/删除/强更/重命名分支或标签及组合命令仍严格触发 `unmeasured(shell-blind)`。③ `createUserMemoryEntry`/`editUserMemoryEntry` 按 `layer + scope` 规范化语句拦截活跃重复写入（`duplicate-active-statement` 400），保留已墓碑条目撤回重添（Undo 201）与原地改自同文能力；`v4-routes.ts` 委托 `formatHttpError` 归并 `ZodError` 为 400，`http-server.ts`/`memory-routes.ts`/`user-crud.ts` 补齐字符串类型校验防非字符串 `.trim()` 触发 500。④ 落定输入台光标在行首（`selectionStart === 0 && selectionEnd === 0`）按 `↑` 暂存草稿回溯并按 `↓` 原样恢复、`VaultItemModal` 补全 `clearNotes` 清空加密备注、设置检索补全「密码」与全拼关键词（不进子序列避免误匹配）、及 `<768px` 模型选单与执行器预设栏自适应换行防溢出。
- **提升了什么**: 消除服务重启断流卡死与 `git branch --show-current` 误杀 `verify.changed-paths` 导致 `prune_candidate` 误判，堵住 3 组接口 `500` 崩溃点与重复记忆写入，同时解决手机端 390px 横向裁切、凭据备注无法清空、拼音检索缺漏与行首草稿回溯体验断层。
- **损害与代价**: 重连 `onReconnect` 会触发一次全量只读 `bootstrap()` 与当前工位时间线重拉；`settings-catalog` 需同步维护 `pinyinFull` 词表；`hasMutatingGitRefCommand` 白名单以外未列举的新增只读 `git branch/tag` 旗标将保守归入 `shell-blind`（宁严勿漏）。
- **证伪单测**: `tests/w11-sse-composer-fixes.spec.ts`, `tests/w11-gov-mobile-ui.spec.ts`, `tests/w11-backend-fixes.spec.ts`
- **淘汰条件**: 若未来上游引入服务端持久增量流 Epoch 游标与全局 Zod 请求体校验中间件，或只读/写工具在内核层完全物理隔离不再经通用 shell 执行只读 `git` 查询，可简化客户端 `checkSeqRegression`、逐路由类型判断与 `hasMutatingGitRefCommand` 白名单（`Simplify`）。

## [MECH-023] 非 Git 受管通用事务空间、全执行器 `stateDir` 隐私封锁与声明式 MCP `toolRisk`
- **状态**: active
- **动作**: Add
- **来源**: v8.8 支柱 1（Ruling 1 零配置工作区可跑通用任务 + 多端 `stateDir` 防穿透封锁） · `src/workspaces/general-space.ts` + `src/runtime/workers.ts` + `src/runtime/worker-pi-exec.ts` + `src/runtime/worker-pi-settle.ts` + `src/runtime/external-worker-exec.ts` + `src/runtime/direct-threads/manager.ts` + `src/runtime/direct-threads/claude-driver.ts` + `src/runtime/mcp-registry.ts` + `src/runtime/worker-guard.ts`
- **根因契约**: ① 当 `workspaces.length === 0` 或显式指定 `workspaceId: 'general'` 时，由 `provisionGeneralSpace` 在 `<stateDir>/spaces/<id>/artifacts/` 置备非 Git 受管空间（`spaceKind: 'general'`, `editMode: 'in-place'`），全链路（`worker-pi-exec`/`external-worker-exec`）跳过 Git diff-review 与 worktree，同时保护真实 monorepo 子目录与缺 `.git` 代码仓维持三态诚实 `unmeasured:not-git-repo`；② `buildSensitiveStateDenyReadDirs(stateDir)` 在全部 6 个执行器（含 `claude-driver.ts`）统一封锁 `connectors/models/memory/sessions/derived/state.sqlite*/mcp.json/interconnect`，防止 `general` 空间 `bash` 越级穿透宿主隐私；③ `mcp-registry.ts` 支持单服声明式 `toolRisk?: Record<string, 'safe' | 'ask'>`（禁通配符 `*`、导入时剥离、`safe` 不升权 `readonly` 且不绕过 `always-ask`），并由 `worker-guard.ts` 注入已解析风险表。
- **提升了什么**: 零代码仓新用户开箱即可执行非 Git 文档/脚本/调研任务而不误伤真实代码仓，补齐全部 6 条执行链的 `stateDir` 读取封锁漏洞，消除高频只读 MCP 工具误弹窗同时守住安全下界。
- **损害与代价**: 新增 `src/workspaces/general-space.ts`、`src/runtime/worker-pi-settle.ts` 与 `src/server/app-routes.ts`；非 Git 通用空间不产生 Git diff 补丁复核（仅依赖命令/产物核验）。
- **证伪单测**: `tests/v88-general-space-mcp.spec.ts`, `tests/v88-e2e-wiring.spec.ts`
- **淘汰条件**: 若未来所有通用任务均迁移至独立容器/微虚拟机根目录且 MCP 协议原生携带经过密码学签名的只读能力声明，可简化 `buildSensitiveStateDenyReadDirs` 与本地 `toolRisk` 映射表（`Simplify`）。

## [MECH-024] 宿主 stdin 受控 `ego-browser` 桥接与 Ruling 3 高危动作单次闸
- **状态**: active
- **动作**: Add
- **来源**: v8.8 支柱 2（Ruling 3 浏览器高危不可豁免单次审批与防逃逸） · `src/policy.ts` + `src/runtime/capabilities.ts` + `src/runtime/ego-browser/runner.ts` + `src/runtime/ego-browser/tools.ts` + `src/runtime/ego-browser/index.ts` + `src/server/app.ts`
- **根因契约**: ① 严禁在 Worker `bash` 中直放任意 JS 执行（防止借 `ego-lite` 守护进程逃逸 Seatbelt 读取 `~/.dsh`/`.env`），改由 `EgoBrowserRunner` 通过 `stdin` + Base64 注入参数化脚本模板、强制 `dsh:<taskId>:<slug>` TaskSpace 命名空间并隔离/保留 `(user)` 标签页；② 强制双阶段 SSRF 校验并传入动态 `blockedLocalPorts`（覆盖主 HTTP `server.port()` 与模型回环代理端口，防 302 重定向击穿本机服务，违例回退 `about:blank` 并删截图），上传/输出路径死锁 `workDir` 禁软链穿越与敏感文件；③ 输出经 Vault 三变体脱敏 + 24KB 截断 + 随机 nonce `<untrusted_web_snapshot>` 包裹；④ `readonly` 仅注册观察工具，`ego_act` 高危/密码/提交/元数据不可读及 `ego_upload`/`ego_handoff` 经 `RulingManager` 强制单次审批（`maxGrantScope: 'once'`，即使 `full-trust` 亦不可豁免）并联动 `onApprovalWait` 暂停 Watchdog，任务结束自动异步调用 `cleanupEgoTaskSpaces` 清理孤儿空间。
- **提升了什么**: 打通受控真实浏览器交互与人工扫码/滑块接力闭环，同时从进程执行边界、网络 SSRF、本地文件与人工审批四层封死浏览器逃逸与 Prompt Injection 直达真实账号的风险。
- **损害与代价**: 新增 `src/runtime/ego-browser/` 3 个文件；受控脚本模板仅覆盖固定原子操作而非任意 Playwright 脚本，高危网页操作与上传需每次人工确认一次。
- **证伪单测**: `tests/v88-ego-browser-bridge.spec.ts`, `tests/v88-e2e-wiring.spec.ts`
- **淘汰条件**: 若未来浏览器本身运行于独立硬件/VM 沙箱且内置原生能力级权限签发与反注入策略，可简化宿主 stdin 参数化编译层（`Simplify`）。

## [MECH-025] 开放 A2A `PeerEnvoy` 外交分身防火墙、`RelayHub` 穿透、`peer_envoy` 记忆白名单与 `AgentPack` 脱敏分享
- **状态**: active
- **动作**: Add
- **来源**: v8.8 支柱 3（Ruling 2 `interconnect.enabled` 独立公网入站闸 + Mode A/B 互联） · `src/runtime/interconnect/` + `src/server/a2a-routes.ts` + `src/server/mobile-auth.ts` + `src/server/mobile-net.ts` + `src/server/relay-hub.ts` + `src/memory/types.ts` + `src/memory/recall.ts` + `src/server/app-routes.ts`
- **根因契约**: ① Ruling 2：`interconnect.enabled`（默认 `false`）独立于 `mobileEnabled` 控制 `/.well-known/agent-card.json` 与 `/a2a*` 非回环放行（与 `server.listenHost`/`rebind` 联动），不认 `dsh_mob_sid` 且严锁 `/api/*`；② `PeerEnvoy` 仅持有 `recall_public_memory` 与非阻塞 `ask_owner_permission`（防 `RelayHub` 30s 超时死锁，转 `input-required` 后经 `ruling.decided` 异步续跑且拒批不泄批注），记忆召回对 `peer_envoy` fail-closed 仅放行 `m1/m4 + public + clean + public:*` 并跳过 FTS；③ 入站 Bearer SHA-256 `timingSafeEqual` + 原子日配额 `429` + `X-Dsh-A2A-Hop`/`Trace` 环路与跳数拦截 + `tasks/get|cancel` 跨 grant IDOR 防护；④ 出站 `peer_discover`/`peer_call` 走 SSRF 保护与 `ConnectorVault` 零明文注入（封锁本机回环防打自己）；⑤ `AgentPack` 导出全量扫描 Vault 三变体/`redactValue`/M2/`m0|m2` 路径并附 SHA-256 完整性摘要，导入拒代码文件且全资产默认失活/降权（守住 `[MECH-008]`）。
- **提升了什么**: 使本机总秘可在严密防火墙隔离下与外部节点异步协商（`Mode B`）及安全分享能力包（`Mode A`），不暴露主人私人记忆、密钥、终端或内部 `/api/*` 控制面。
- **损害与代价**: 新增 `src/runtime/interconnect/` 与 `src/server/a2a-routes.ts`；远端人工审批依赖 `tasks/get` 轮询而非长挂 HTTP 连接；离线分享包 `sha256` 仅保证完整性摘要而非密码学身份签名。
- **证伪单测**: `tests/v88-a2a-interconnect.spec.ts`, `tests/v88-e2e-wiring.spec.ts`
- **淘汰条件**: 若未来行业 A2A 协议原生标准化双向签发能力令牌、异步审批状态机与签名能力包格式，可收敛自研 `PeerEnvoy` 适配与 `AgentPack` 校验胶水（`Simplify`）。

## [MECH-026] 命名通用事务空间、`WorkItem`（Matter）与 `Watch` 收敛及防膨胀硬闸
- **状态**: active
- **动作**: Add
- **来源**: v8.9 对标收敛（可命名持久化非 Git 空间 + `WorkItem`/`Watch` 长期事务合流，禁绝无上限造空间/造追踪） · `src/workspaces/general-space.ts` + `src/policy.ts` + `src/workspaces/registry.ts` + `src/server/workspace-helper.ts` + `src/server/workspace-extras.ts` + `src/runtime/worker-runner-helpers.ts` + `src/runtime/workers.ts` + `src/runtime/direct-threads/provision-helper.ts` + `src/runtime/work-item-matter.ts` + `src/runtime/work-items.ts` + `src/runtime/watches.ts` + `src/runtime/workitem-wiring.ts` + `src/runtime/space-matter-tools.ts` + `app/src/components/governance/SettingsWorkspacesPanel.tsx` + `app/src/components/dock/FocusMatterSection.tsx`
- **根因契约**: ① 复用 `WorkspaceDef`（新增可选 `kind?: 'git' | 'space'` 与 `description`）承载可命名持久化非 Git 事务空间，统一置备 `<stateDir>/spaces/<id>/artifacts`（保留 `general`/`tk-*`/`th-*` 禁令并封锁指向 `stateDir` 敏感子目录），同时在任务/工位上兼设 `spaceKind: 'general'`（跳过 Git diff-review 与 worktree）与 `workspaceId`（复用 `m3/<id>/` 作用域记忆）；② `space_propose` 强制走 `RulingManager` 决策卡审批后经总线监听才创建目录与落盘设置，严禁秘书静默建空间；③ 将 `WorkItem` 泛化支持 `kind: 'matter'`（`tracking`/`ready_to_close`、有界 12 条去重观察笔记、必填 `doneMeans`、默认 14 天/上限 90 天 TTL 与 `MAX_ACTIVE_MATTERS=30` 上限），并将 `WatchItem`（默认 14 天/上限 90 天 TTL、`MAX_ACTIVE_WATCHES=20`、到期前即熔断免探测并写 M0 `watch.expired`）挂靠至 `workItemId`，触发自动回写笔记与 `needs_you`、事项结项/取消联动关闭关联追踪，彻底保留既有 `'code'` 交付单与 `general` 匿名兜底语义。
- **提升了什么**: 补齐非代码场景的长期领域上下文容器感与跨轮次事务追踪闭环，复用既有工作区、M3 记忆与焦点面板零造第 4 套平行系统，同时从源头封死无人值守僵尸空间与僵尸追踪膨胀。
- **损害与代价**: 新增 `src/runtime/work-item-matter.ts`、`src/runtime/space-matter-tools.ts` 与前端 `FocusMatterSection`/`FocusWatchSection`/`WorkspaceAdvancedEditor`；事项与追踪默认 14 天自动到期（最长 90 天）需到期时显式续期或重新创建；`space_propose` 多一次老板拍板卡片交互。
- **证伪单测**: `tests/v89-named-spaces-matters.spec.ts`
- **淘汰条件**: 若未来所有长期外部目标均迁移为独立声明式工作流引擎并淘汰 `WorkItem`/`WatchManager` 双元存储，可合并 `work-item-matter.ts` 与 `watches.ts` 为单一事项状态机（`Simplify`）。

## [MECH-027] 全链路存储卫生巡检、Worktree 安全回收闭环与外部历史两步确认门禁
- **状态**: active
- **动作**: Tighten
- **来源**: v8.9 存储瘦身与全链路闭环（Wave 1 `wt-lifecycle`/`hygiene-engine`/`repo-slim` + Wave 2 路由/CLI/巡检/UI 接线） · `src/runtime/storage-hygiene.ts` + `src/runtime/storage-hygiene-external.ts` + `src/runtime/direct-threads/thread-cleanup.ts` + `src/workspaces/gc.ts` + `src/server/storage-routes.ts` + `src/cli-clean.ts` + `src/server/app-routes.ts` + `src/server/app.ts` + `src/server/v4-routes.ts` + `app/src/components/governance/SettingsStorageCard.tsx`
- **根因契约**: ① 此前 `app-routes.ts`/`app.ts`/`cli.ts` 传入 `threads.list({ includeArchived: true })` 导致已归档工位的 Worktree 永远被视为活跃而无法 GC，且 `DELETE /api/threads/:id` 缺少 `?discardUnmerged` 显式弃用透传；现统一改为 `includeArchived: false`（仅保护未归档工位与活跃任务），巡检 `runWorktreeGc` 同时挂载 `runSafePatrolStorageHygiene`（严格 `includeExternal: false, confirmExternal: false`）；② 新增 `GET /api/storage/scan` 与 `POST /api/storage/clean` 及 CLI `clean` 子命令（默认只读预览，仅 `--apply` 执行），对 `dryRun: false && includeExternal: true && !confirmExternal` 强制 `400` / 退出码 `1` 硬拦截，复用 `assertNotDshOrEnvPath`、符号链接防逃逸、TOCTOU 窗口与 `MemoryGitLock`；③ 运维页挂载 `SettingsStorageCard`（`data-setting-id="ops-storage"`），内嵌两步确认清理陈旧外部历史。
- **提升了什么**: 打通已归档干净已合并 Worktree 自动回收、状态目录（松散 Git 对象 / SQLite WAL / 过期会话 / 孤立目录 / 未引用附件）受控瘦身及外部 Harness 陈旧历史的可见可控清理闭环，同时守住 `~/.dsh`、`.env`、活跃工位、命名空间与未合并改动零误删底线。
- **损害与代价**: 新增 `src/server/storage-routes.ts`、`src/cli-clean.ts` 与 `SettingsStorageCard.tsx`；巡检周期内多一次轻量只读扫描与受管清理；外部历史删除须显式两步确认（CLI 需双旗标）。
- **证伪单测**: `tests/v89-worktree-lifecycle-gc.spec.ts`, `tests/v89-storage-hygiene.spec.ts`, `tests/v89-repo-slim.spec.ts`, `tests/v89-storage-routes-ui.spec.ts`
- **淘汰条件**: 若未来全量会话、附件与隔离工作树统一迁入具备原生生命周期 TTL 与配额回收的容器/对象存储底座，可收敛自研扫描器与 UI 卡片（`Simplify`）。

## [MECH-028] 跨沙箱外部不可逆写命令补盲与工作流零 Token 脚本门有界打回
- **状态**: active
- **动作**: Tighten
- **来源**: 对标 Tencent/LoopForge 工程长处收敛落地（拒收 DAG 重画布/MySQL/LLM 互审，吸收外部副作用围栏与确定性脚本门打回） · `src/runtime/sandbox-risk.ts` + `src/runtime/sandbox.ts` + `src/runtime/capabilities.ts` + `src/runtime/workflows/{types,check-rework,runner,store,index}.ts` + `app/src/lib/workflow-rail.ts` + `app/src/components/governance/{recipe-validate,WorkflowStageRail,WorkflowStepEditor,WorkflowRecipesTab}.tsx` + `app/src/components/dock/{WorkflowRunPanel,FocusWorkflowCards}.tsx`
- **根因契约**: ① 将风险分类拆分至 `src/runtime/sandbox-risk.ts`，按 Shell 分段（`&&`/`||`/`;`/`|`/`\n`）补齐 `curl -d/-F/-T/-X/--json/--form/--upload-file`（大小写精准区分保住只读 `curl -fsSL`）、`wget --post-*`、`npm/pnpm/yarn/bun/cargo/poetry/vsce/ovsx publish`（仅精确匹配同段 `--dry-run` 放行）、`twine upload`/`gem push`/`docker|podman|helm push`/`kubectl`/`helm`/`terraform|tofu` 外部写 `ask` 审批门，并修复 `classifyCapabilityCommand` 串联命令前段 `readonly` 洗白后段 `spend` 的绕过缺陷；② `WorkflowStepSchema` 新增零 Token `kind: 'check'` 脚本校验步（严禁命令字符串模板插值防注入，走 `isHardRedline` + `classifyToolRisk` + `isUnmeasuredExit` 三态诚实 + Seatbelt 沙箱），并支持 `check`/`gate` 配置指向前置 `agent` 的有界打回 `reworkToStep`（`maxReworks` 硬顶 `1..2`，未测/硬红线禁返工），返工时复用上游同一 `worktree` 与 `taskId` 原地续修、记录 `workflow.rework` M0 事件并注入截断脱敏报错/驳回意见（`{{rework.feedback}}`），前端工作流编辑与焦点收件箱同步支持编排与「打回返工」状态投影。
- **提升了什么**: 堵住包发布/容器推送/HTTP 写请求与复合能力命令的事前审批盲区；在不引入复杂 DAG 与额外模型开销的前提下，让声明式工作流具备确定性测试守门与受控原地自愈返工能力。
- **损害与代价**: 新增 `src/runtime/sandbox-risk.ts` 与 `src/runtime/workflows/check-rework.ts` 两个薄模块；串联命令含非 `--dry-run` 发布/外写词段时统一要求老板拍板一次；工作流返工单步骤触发上限硬锁 2 次以防死循环烧 Token。
- **证伪单测**: `tests/v810-loopforge-guards-workflow-check.spec.ts`, `tests/v80-workflow-stage-rail.spec.ts`
- **淘汰条件**: 若未来底层 Pi 引擎原生统一托管容器级不可逆外部出站拦截与声明式检查点状态机，可收敛自研正则分段分类器与 `check-rework.ts` 胶水（`Simplify`）。

## [MECH-029] 租约级越组子进程与双 Fork 孤儿树精确收割（Process Tree Reaper）
- **状态**: active
- **动作**: Tighten
- **来源**: commit `cdde4af` · 对标 LoopForge 工程收敛（越组 `setsid` / 双 fork `ppid=1` 逃逸进程收割） · `src/runtime/process-reaper.ts` + `src/runtime/process-control.ts` + `src/runtime/sandbox.ts` + `src/runtime/cli-adapters/sandbox-cli.ts` + `src/runtime/long-run-control.ts`
- **根因契约**: ① 此前 `killProcessGroup` 仅向 `-rootPid` 发送信号，一旦子命令内部调用 `setsid`/`detached: true` 或双 fork 脱离原进程组并被托管至 `ppid=1`，超时或中止后仍遗留孤儿进程；② 在 `buildSandboxChildEnv` 注入唯一 `DSH_PROC_LEASE`（`PROC_LEASE_ENV_KEY`）环境变量并贯通 `sandbox.ts`（含 macOS Seatbelt 与 `local-fallback`）、`sandbox-cli.ts` 与 `long-run-control.ts`（`runWorkspacePrepare`）；③ `reapProcessTree` 于发 `SIGTERM` 前先采样 `ps eww -x -o pid=,ppid=,pgid=,command=` 快照并递归收集与 `rootPid` / `DSH_PROC_LEASE` 关联的逃逸 `pid`/`pgid`（`collectEscapedProcessTargets` 构建含 `0/1`、自身 `selfPid` 及全量祖先链的 `protectedPids`/`protectedPgids` 防误杀），经可 `unref` 宽限窗后再采快照对存活及新派生后代补发 `SIGKILL`。
- **提升了什么**: 封死沙箱 bash、外部 CLI 适配器及 `prepare` 钩子内 `setsid`/双 fork 孤儿进程逃逸泄露面，同时保障宿主自身、父进程链及同进程组无关兄弟进程零误杀。
- **损害与代价**: 新增 `src/runtime/process-reaper.ts`（282 非空行）；每次进程终止/收割在 POSIX 宿主触发最多 2 次轻量 `ps eww` 快照采样（超时上限 1.5s），若被控子进程自行清空环境变量且脱离原 `pgid` 后父进程先于首拍退出，则无法按租约匹配；非 POSIX 平台依赖既有 `rootPid` 语义退化。
- **证伪单测**: `tests/v810-process-tree-reaper.spec.ts`, `tests/stage5a-sandbox-watchdog.spec.ts`
- **淘汰条件**: 若未来所有子命令与外部 CLI 统一运行于具备内核级 cgroup/PID namespace 整组原子销毁的容器或微虚拟机内，可移除用户态 `ps eww` 快照收割胶水（`Prune`）。

## [MECH-030] 出站固定 DNS 与握手前 Connected-Socket 远端 IP 校验门禁（Socket SSRF & Anti-DNS-Rebinding）
- **状态**: active
- **动作**: Tighten
- **来源**: commit `d388567` · 对标 LoopForge 工程收敛（出站 HTTP/HTTPS 连接前防 DNS 重绑定与私网/自身端口绕过） · `src/runtime/outbound-http.ts` + `src/runtime/web-ssrf.ts` + `src/runtime/connectors/mtls-fetch.ts` + `src/runtime/connectors/gateway.ts` + `src/runtime/notifications.ts` + `src/runtime/interconnect/a2a-client.ts`
- **根因契约**: ① 此前 `ConnectorGateway` 非 mTLS 路径与 `NotificationDispatcher` 直接调用 `fetch()`、各模块独立封装 `http/https` 请求或仅在建连前做一次性 DNS 检查，无法阻止 TOCTOU DNS 重绑定或在连接建立阶段通过 `::ffff:127.0.0.1` 等映射地址打入私网；② 抽离共享出站原语 `src/runtime/outbound-http.ts`（`outboundHttpRequest` / `createPinnedLookup` / `attachSocketIpGuard`），基于独立非复用连接池（`keepAlive: false`）在 `connectValidatedTcp` 内于任何 HTTP 字节写出及 `tls.connect` TLS 握手启动前校验 `wrapLookup`、socket `'lookup'` / `'connectionAttempt'` / `'connect'` 事件与 `remoteAddress`（支持 `AbortSignal` 与 `redirect: 'manual'`）；③ 统一收口 `web-ssrf.ts`（`pinnedFetch`）、`mtls-fetch.ts`（`mtlsHttpsFetch`）、`ConnectorGateway`（`!deps.fetchImpl` 默认传输）、`NotificationDispatcher`（`!customFetch` 默认传输）与 `a2a-client.ts`（并修补 `allowPrivateHost: true` + `selfPort` 对域名解析到回环/未指定 IP 的越权漏放）。
- **提升了什么**: 全量默认出站链（网页抓取、HTTP/mTLS 连接器、Webhook 通知、A2A 互联）在 TCP 连接就绪即刻、TLS 握手与 HTTP 首字节流出前统一阻断私网 IP 及 DNS 重绑定攻击（零字节漏出），并保持显式 `allowPrivateHost` 内网连通与测试桩 `fetchImpl` 兼容。
- **损害与代价**: 新增 `src/runtime/outbound-http.ts`（255 非空行）；出站默认使用非连接复用 Agent（`keepAlive: false`）以杜绝跨校验边界连接池复用带来的状态污染，高频同域请求略增一次 TCP/TLS 建连开销；外部注入自定义 `fetchImpl` 的纯单测桩仍由调用方声明承担。
- **证伪单测**: `tests/v810-socket-ssrf-rebinding.spec.ts`, `tests/stage7-web-tools.spec.ts`
- **淘汰条件**: 若未来所有出站流量均强制经带策略执行能力的用户态安全透明代理/eBPF 出口网关统一拦截并固定解析，可收敛应用层自定义 `Agent` 与 socket 钩子（`Simplify`）。

## [MECH-031] 三桥截断前 Vault 明文统一脱敏与 M1/M4 记忆默认 `workspace` 收紧
- **状态**: active
- **动作**: Tighten
- **来源**: Wave 15–16（`T2-A` + `T2-B` + `F1/F2/F4/B1`，未提交工作树） · `src/runtime/vault-scrub.ts` + `src/runtime/direct-threads/thread-briefing.ts` + `src/runtime/workflows/check-rework.ts` + `src/runtime/watch-probes.ts` + `src/server/app.ts` + `src/memory/proposal-check.ts` + `src/memory/dreamer-deep.ts` + `src/memory/user-crud.ts` + `src/server/memory-routes.ts` + `src/runtime/process-control.ts` + `src/server/http-server.ts` + `src/storage/thread-store.ts` + `src/runtime/sandbox-risk.ts` + `src/runtime/acceptance-freeze.ts`
- **根因契约**: ① 新增共享脱敏原语 `scrubVaultAndRedact`（`src/runtime/vault-scrub.ts`），强制在**任何长度切片/截断前**先对全量 Vault 明文（含长度 4–5 的原文/URL 编码/Base64 变体）执行擦除并叠加 `redactValue`，`getVaultSecrets` 异常时 fail-closed 返回 `[REDACTED:VAULT_UNAVAILABLE]`；收口工位交接简报（`thread-briefing.ts`）、工作流 `check`/`gate` 返工摘要（`workflows/check-rework.ts`）与外部追踪探测结果（`watch-probes.ts`）三桥并通过 `app.ts` 注入 `connectors.vault.allValues()`；② 记忆 `buildMemoryEntry`（`proposal-check.ts`）与深度整理（`dreamer-deep.ts`）将 M1/M4 默认 `clearance` 由 `'public'` 收紧为 `'workspace'`，杜绝未显式标记公开的个人记忆外泄至 `PeerEnvoy` / `AgentPack`；③ 同步加固 `user-crud.ts` + `memory-routes.ts`（`pin/unpin` 字段契约一致）、`http-server.ts`（非法 URI 编码 / `NaN` 分页与坏 JSON 边界转 `400`、`PUT /api/workspaces` 拒数组防清空）、`sandbox-risk.ts`（`--dry-run=false` 与 `--no-dry-run` 否定旗标拦截）、`thread-store.ts`（重启中断态友好标识）与 `acceptance-freeze.ts` / `process-control.ts`。
- **提升了什么**: 消除长文本截断劈开密钥导致的 Vault 明文漏网及短密钥编码逃逸，阻断私人记忆默认滑入对外 `public` 域，并补齐 HTTP/沙箱/记忆接口的边界防护与三态诚实。
- **损害与代价**: 新增 `src/runtime/vault-scrub.ts`（27 行）；三桥文本在切片前多一次全量 Vault 字符串匹配与正则脱敏开销；需要对外共享的 M1/M4 记忆须显式声明 `clearance: 'public'`。
- **证伪单测**: `tests/w16-t2ab-vault-clearance.spec.ts`, `tests/w15-http-sandbox-hygiene.spec.ts`, `tests/w15-fences-workflow-storage.spec.ts`
- **淘汰条件**: 若未来全链路运行态文本与记忆库统一迁入带字段级密文/访问标签（MAC）的集中秘密代理与零明文内核边界，可移除应用层字符串预擦除胶水（`Simplify`）。

## [MECH-032] 死进程精确接管状态目录锁、总秘动态日期注入、离线 CLI 快探与异步存储扫描
- **状态**: active
- **动作**: Tighten
- **来源**: Wave 15–16（`T2-C` + `T2-D` + `T2-E` + `T2-F` + 325-msg INP，未提交工作树） · `src/runtime/host-lock.ts` + `src/runtime/secretary-host.ts` + `src/runtime/subagent-delegation.ts` + `src/runtime/secretary-context.ts` + `src/runtime/direct-threads/claude-driver.ts` + `src/runtime/storage-hygiene-external.ts` + `src/runtime/storage-hygiene.ts` + `src/server/storage-routes.ts` + `app/src/components/composer/RichComposer.tsx` + `app/src/components/timeline/TurnCollapseGroup.tsx`
- **根因契约**: ① 新增 `acquireStateDirLock`（`src/runtime/host-lock.ts`），在 `proper-lockfile`（`stale: 30s`）之上写入含 `pid`/`lstart` 的 `owner.json` 并 `utimesSync` 恢复锁目录 `mtime` 保住 15s 心跳；遇到 `ELOCKED`/`ENOTEMPTY` 时仅在 `ESRCH` 或 `capturePgidIdentity(pid).lstart !== owner.lstart` 确证属主已死时清理并精确接管，既解除崩溃循环重启卡锁又杜绝误抢活锁；② `secretary-context.ts` 在相对时间词触发时动态注入本地日期/星期上下文，消除总秘日期盲区导致的无效子代理派发，并协同 `subagent-delegation.ts` 收紧委托边界；③ `claude-driver.ts` 冷启动前增加 2.5s `probeClaudeHttpEndpoint` 快探（脱敏报错）快速识别离线/鉴权异常端点；④ `storage-hygiene-external.ts` / `storage-hygiene.ts` 改为异步遍历扫描并在 `storage-routes.ts` 引入 `inFlightScans` 同参去重，消除同步盘扫阻塞 `/api/health` 事件循环；⑤ 前端 `RichComposer.tsx` 折叠粘贴原始 ANSI 转义长块，`TurnCollapseGroup.tsx` 优化长会话渲染降低 325-msg INP 抖动。
- **提升了什么**: 消除崩溃重启 30s 假死锁、总秘日期盲派浪费、离线 Claude 端点盲等与大目录盘扫拖垮主事件循环问题，同时显著改善长会话输入与折叠渲染响应度。
- **损害与代价**: 新增 `src/runtime/host-lock.ts`（77 行）；`acquireStateDirLock` 抢锁失败路径多一次 `ps` 身份核验；冷启动 Claude 直连多一次 ≤2.5s 探测请求（离线时反而缩短等待）；`storage-routes.ts` 并发同参扫描复用同一在途 Promise（瞬时并发读写可能略滞后于最后毫秒变动）。
- **证伪单测**: `tests/w16-t2cef-lock-date-claude.spec.ts`, `tests/w16-t2d-async-storage-scan.spec.ts`, `tests/w15-frontend-inp-ansi.spec.ts`
- **淘汰条件**: 若未来状态目录锁统一迁入操作系统 `flock`/内核租约服务、存储扫描交由独立 worker 进程维护增量索引，可收敛 `host-lock.ts` 与 `inFlightScans` 内存去重层（`Simplify`）。

## [MECH-033] 物理回环门控 A2A 外交控制面、两步预览 `AgentPack` 与移动/工作流返工交互一致性
- **状态**: active
- **动作**: Add
- **来源**: Wave 15–16（`H1-A/B` + `H2-1..4` + `w15-fix-4`，未提交工作树） · `src/server/interconnect-control-routes.ts` + `src/server/app-routes.ts` + `src/runtime/interconnect/index.ts` + `app/src/lib/api-interconnect.ts` + `app/src/components/governance/SettingsInterconnectCard.tsx` + `app/src/components/governance/GovernanceModal.tsx` + `app/src/components/timeline/ThreadErrorRescueBar.tsx` + `app/src/components/composer/RulingDock.tsx` + `app/src/components/dock/FocusWatchSection.tsx` + `src/runtime/workflows/runner.ts` + `src/runtime/rulings.ts`
- **根因契约**: ① 新增 `src/server/interconnect-control-routes.ts` 并挂载至 `app-routes.ts`，所有 `/api/interconnect/*` 控制面端点强制 `isPhysicalLoopback` 拦截非本机访问；启停总开关联动 `server.rebind` 切换监听地址；签发 Bearer 令牌强制 `X-DSH-Human-Reveal` 头且明文仅一次性返回；`AgentPack` 导入强校验体积上限、`CODE_EXT_RE` 拒代码文件与 `timingSafeEqual` 完整性摘要，并落实 `dryRun: true` 预览与 `dryRun: false, confirm: true` 二次确认两步流；② 同步补齐 `interconnect/index.ts` 工具提示、`api-interconnect.ts` 与 `SettingsInterconnectCard.tsx`（挂入「设置 → 高级 → 运维与通知 → 外部智能体互联与能力包」）；③ `rulings.ts` 与 `workflows/runner.ts` 为可返工审批门透传 `canRework: true`，协同 `RulingDock.tsx`（准确呈现「打回返工」而非误导「取消」及拒批批注输入）、`ThreadErrorRescueBar.tsx`、`GovernanceModal.tsx`、`FocusWatchSection.tsx` 与移动样式完成 `>=44px` 触控热区、桌面起始卡片宽度、高级工具开关语义及狭屏标题防重叠一致性收口。
- **提升了什么**: 闭环打通 `[MECH-025]` A2A 入站授权签发与 `AgentPack` 导入导出可视化控制面且守死物理回环安全边界；消除移动端触控过小、桌面空态卡片挤压、高级开关文案反转及可返工门提示失真等高频体验缺陷。
- **损害与代价**: 新增 `src/server/interconnect-control-routes.ts`（254 行）、`app/src/lib/api-interconnect.ts` 与 `SettingsInterconnectCard.tsx`；`AgentPack` 导入操作需两次显式确认（预览→确认）；令牌签发仅限本机物理回环且明文只显示一次，丢失须吊销重签。
- **证伪单测**: `tests/w16-h1-interconnect-agentpack-routes.spec.ts`, `tests/w16-h1h2-interconnect-ui-ux.spec.ts`, `tests/w15-frontend-parity-a11y-mobile.spec.ts`
- **淘汰条件**: 若未来多机互联与能力分发改由带 OS Keychain/Passkey 签名与独立管理代理的统一控制面板承载，可收敛 `interconnect-control-routes.ts` 与 `SettingsInterconnectCard.tsx`（`Simplify`）。

## [MECH-034] 物理回环门控群聊情报入站网关、`untrusted` 污点隔离与 `im-gateway` 双轨桥接
- **状态**: active
- **动作**: Add
- **来源**: 方案 A（群聊情报闭环：`Downloads/监控` `im-gateway` 拉/推双轨接入，隔离外部群消息防提示注入） · `src/runtime/inbound-signals.ts` + `src/runtime/inbound-signal-parse.ts` + `src/server/inbound-signal-routes.ts` + `src/server/{mobile-net,mobile-auth,v4-mobile-routes,relay-hub,app,app-routes}.ts` + `src/runtime/{notification-types,notifications}.ts` + `app/src/lib/{api-inbound-signals,settings-catalog}.ts` + `app/src/components/governance/{SettingsInboundSignalsCard,GovernanceModal,McpServersPanel,SettingsNotificationsPanel}.tsx` + `app/src/components/timeline/{InboundSignalCard,DeliveryReceiptCard,SecretaryFeed}.tsx`
- **根因契约**: ① `InboundSignalManager`（`inbound-signals.ts`）+ `parseInboundEnvelope`（`inbound-signal-parse.ts`）为外部群聊（微信/QQ/Telegram）入站提供独立数据面通道：SHA-256 `timingSafeEqual` 校验且库内零明文令牌、跨通道 IDOR 拦截、`signal_id`/`digest_id` 幂等去重、单日配额限流（`429`）、`test: true` 探针零污染旁路、先调 `scrubVaultAndRedact` 再切片防截断漏秘、所有 M0 `inbound.*` 事件强制标 `taint: 'untrusted'`，且仅通过带随机 `nonce` 的 `<untrusted_inbound_signals>` 边界（转义伪造闭合标签）注入总秘上下文并可单向回写关联长期事项 `matter` 笔记；② 控制面 `/api/inbound-signals/*` 强制 `isPhysicalLoopback`，签发/轮换令牌强制 `X-DSH-Human-Reveal: 1`，数据面 `/inbound/signals*`（限 `64KB` JSON）受 `allowRemote` 独立开关与 `mobileEnabled || a2aEnabled || allowRemote` 三路联动 `server.rebind` 保护；③ 内置 `im-gateway` `:8765/api/health` 连通探测（含本机受保护端口 SSRF 拦截）与一键 `McpRegistry` 挂载（`deferred` + `trigger_digest_now: 'ask'`），前端设置页与对话流分别提供闭环配置卡与带「外部不可信源」标记的 `InboundSignalCard`（支持一键交给总秘查证与 `P0` 可选推送）。
- **提升了什么**: 在不把 Python `im-gateway` 采集器重造一遍、不破环 `Quiet Atelier` 单入口前提下，打通多群监控“拉（MCP 按需查）+ 推（Webhook 秒级告警与摘要）”双轨闭环，并封死群内恶意文本通过入站渠道穿透成系统指令的风险面。
- **损害与代价**: 新增 `inbound-signals.ts`/`inbound-signal-parse.ts`/`inbound-signal-routes.ts` 及前端卡组件；开启 `allowRemote` 接收局域网小号推送时服务器会绑定至 `0.0.0.0`（其余 `/api/*` 与控制面仍受原有物理回环/移动端鉴权保护）；入站数据面单包限 `64KB`、单通道日配额默认 `200` 条。
- **证伪单测**: `tests/v811-inbound-signals-gateway.spec.ts`, `tests/v811-inbound-signals-ui.spec.ts`
- **淘汰条件**: 若未来多平台 IM 采集器统一收编为宿主机本地只读事件插件且内建原生信封签名，可简化 `inbound-signal-routes.ts` 局域网 Bearer 网关层（`Simplify`）。

## [MECH-035] 内置原生群聊监控引擎（usernoted + OneBot 11 + trigram FTS5 直连）
- **状态**: active
- **动作**: Add
- **来源**: 老板要求将 `/Users/abab/Downloads/监控` (`im-gateway`) 原生融入 `dsh-secretary`，消除双进程双击启动与多跳 MCP/HTTP 桥接复杂度。
- **根因契约**: 原独立 Python 进程导致老板需维护第二个终端脚本且高优群消息多绕一层本地桥。现用 Node.js 26 内置 `node:sqlite` (`fts5 tokenize='trigram'`) 与纯 TS `bplist00` 解析器原生集成至主进程（`src/runtime/im-monitor/*` + `/api/im-monitor/*`），首次轮询以 `cursor = MAX(rec_id)` 防历史洪峰，复用 `[MECH-034]` `InboundSignalManager.ingestDirect` 直推入 M0 (`taint: 'untrusted'`) 与对话流。
- **提升了什么**: 实现了「零额外进程 / 零双击启动」的本机微信/QQ/Telegram 群聊实时监控、0-Token 规则与脉冲突发降噪、中文子串 FTS5 归档检索，以及设置一级入口（「连接器与运营 → 群聊监控」）内免终端一键生成 macOS `总秘工作台.app` 桌面启动器、直达完全磁盘访问权限面板与界面内自动重连重启生效。
- **损害与代价**: 新增 `src/runtime/im-monitor/*`、`src/runtime/mac-desktop-host.ts`、`/api/im-monitor/*` 与 `im_*` 4 个只读探员工具；`im-monitor.sqlite` 为可重建衍生投影（写入前强过 `scrubVaultAndRedact`），`usernoted` 仅通过复制 `-wal/-shm` 临时只读快照读取，在未授权「完全磁盘访问权限」时显式降级报错 `needsFda` 并引导界面三步闭环；`.app` 安装与自重启接口强制物理回环且校验 `X-DSH-Human-Reveal: 1`。
- **证伪单测**: `tests/v811-native-im-monitor.spec.ts`, `tests/v811-ops-workbench-ui.spec.ts`, `tests/v811-zero-terminal-host.spec.ts`
- **淘汰条件**: 若苹果后续版本彻底移除本地 `usernoted` SQLite 或即时通讯客户端提供官方本机订阅 API，可插拔替换 `UsernotedCollector` 保留规则引擎与检索库（`Replace`）。

## [MECH-036] 持久浏览器账号工位与上架前预览拍板闸（ego_stage_publish）
- **状态**: active
- **动作**: Add
- **来源**: `[MECH-024]` 后老板推进方案 B：将一次性浏览器工具升级为自媒体/运营可持续复用的持久账号空间与可视化发布确认流。
- **根因契约**: 原 `ego-browser` 绑定一次性任务空间 (`dsh:<taskId>:<slug>`) 并在任务终态销毁，导致小红书/抖音/闲鱼/Muse 每次重登；同时点击发布前缺乏可视化实景核对。现新增 `EgoAccountRegistry` 维护命名持久空间 `dsh:acct:<id>` 与单账号内存互斥租约（`409` 防并发抢号，任务销毁只清理非 `acct` 空间并自动释放租约），并新增 `ego_stage_publish` 在发布前抓拍 `ops-*.png` 推送 `OpsDraftCard` 强制走单次 `'once'` 审批（批即自动点发布，拒并含 `"微调"` 即移交真浏览器人工调整）。
- **提升了什么**: 平台登录态跨任务持久免重复扫码，并发多任务不会互相顶号触发平台风控；老板在工作台时间线即可结合标题、文案、素材列表与页面实景截图一目了然拍板。
- **损害与代价**: 新增 `accounts.ts`、`stage-publish.ts`、`ego-account-routes.ts`、`EgoAccountsPanel.tsx` 与 `OpsDraftCard.tsx`；占用少量 `KV` 状态与 `<stateDir>/browser-checks/ops-*.png` 截图磁盘空间，且坚持发布动作强制 `'once'` 单次审批不可记忆跳过。
- **证伪单测**: `tests/v811-ego-accounts-publish.spec.ts`, `tests/v811-ops-workbench-ui.spec.ts`, `tests/v88-ego-browser-bridge.spec.ts`
- **淘汰条件**: 若后续 `ego-browser` 宿主原生支持服务端账号容器及发布沙盒回放协议，可收敛本地 `KV` 租约状态至宿主原生 API（`Simplify`）。

## [MECH-037] 群聊情报三级注意力分流、同群滚动连发聚合与分群盯防状态机
- **状态**: active
- **动作**: Tighten
- **来源**: `[MECH-035]` 联调通过后按 Calm Technology 优化信息过载 · `src/runtime/im-monitor/{rule-engine,store,aggregator,service}.ts` + `src/runtime/inbound-signals.ts` + `src/server/{app,ops-wiring,im-monitor-routes}.ts` + `app/src/hooks/useImInbox.ts` + `app/src/lib/{focus-count,topbar-island,api-inbound-signals}.ts` + `app/src/components/dock/{FocusInboxPanel,FocusImSignalsSection}.tsx` + `app/src/components/governance/{SettingsInboundSignalsCard,ImMonitorChatsSection,ImMonitorRulesSection}.tsx`
- **根因契约**: 此前命中规则或时段摘要一律直接调用 `appendFeed` 插入总秘主对话流并注入 `consumePendingPrompt`，在老板专注处理其他工作时会打断心流、污染模型上下文且无法销账；单条命中即推卡在群内连续发言场景下易碎片刷屏，且全群共用一套词表。现改为三级注意力分流：① 默认 `deliveryMode='inbox'` 跳过 `appendFeed`/`enqueuePending`（保留 M0 `taint: 'untrusted'` 事件、事项笔记与 Bus 事件），归集进 SQLite `signals.read_at IS NULL` 待阅收件箱与顶栏铃铛未读角标（`TopbarFocusPopover` / `FocusImSignalsSection` 支持「交给总秘跟进 / 稍后提醒我 / 归入事项 / 已读忽略」闭环），`inbox_notify` 仅在 `P0` 时经参数化 `osascript` argv（零命令拼接）配合每群冷却发系统横幅，同时在总秘工具表挂载只读 `im_*` 查群工具支持随问随答；② `ImIncidentAggregator` 在 `mergeWindowSeconds`（默认 12s）内将同群连发上下文与媒体/截断标记就地合并至同一未读 `signal_id`（`message_count++`、升级高优先级与多行摘录）；③ 规则引擎新增 `selfAliases`（`@我` 直提）与时间/DDL `action_cue` 正则提权，以及 `chatTiers` 按群覆盖 `watch / digest_only / ignore`（`digest_only` 静默留库汇总进摘要而不弹单条告警）。
- **提升了什么**: 消除主聊天框刷屏与无关上下文污染，同群连发收拢为单张完整事件卡并可按群定级与一键销账/转追踪/归档事项，同时诚实标注 `usernoted` ~190B 截断与图片占位边界。
- **损害与代价**: 新增 `src/runtime/im-monitor/aggregator.ts`、`app/src/hooks/useImInbox.ts`、`FocusImSignalsSection.tsx` 与 `ImMonitorChatsSection.tsx`；旧版 `signals`/`digests` SQLite 表通过 `PRAGMA table_info` 自动追加 `read_at`/`updated_at` 等衍生列（依然保持可删可重建只读投影）；需用户习惯在右上角铃铛/「待处理」而非主聊天流查收群信号（可随时一键切回 `直推对话流`）。
- **证伪单测**: `tests/v811-im-attention-routing.spec.ts`, `tests/v811-native-im-monitor.spec.ts`
- **淘汰条件**: 若未来平台官方提供完整会话级消息订阅接口并由统一桌面通知中心原生承载已读同步与线程聚合，可简化 `ImIncidentAggregator` 本地时间窗合并与 `usernoted` 截断提示胶水（`Simplify`）。

## [MECH-038] 前端快照-实时流单调对账账本（WorkbenchStateLedger）
- **状态**: active
- **动作**: Add
- **来源**: 吸收 Alma `threadStateLedger` · `app/src/lib/state-ledger.ts` + `app/src/hooks/{useWorkbenchData,workbench-bus-events,useSecretarySend}.ts` + `app/src/App.tsx`
- **根因契约**: 此前 `bootstrap()` 与断线重连 `handleReconnect()` 在 HTTP 请求返回后对 `threads`/`feed`/`timeline` 直接执行整表 `setState` 覆盖；手机弱网高延迟下重连成功后，新连接先推入的 `thread.delta`、`thread.item`、`feed.appended`、乐观发送及 `thread.deleted` 会在毫秒级后被迟到的 HTTP 快照冲掉或复活。现以 `WorkbenchStateLedger` 记录每条 `feed`/`timeline`/`thread` 实体的最后实时写入与墓碑时间戳：仅当某条目未在请求发出后被实时流更新、或处于显式墓碑后发起的新权威拉取，才允许由快照替换或移除，否则严格走单调合并。
- **提升了什么**: 消除弱网/中继重连瞬间流式回复闪退丢失、乐观消息闪烁与已删工位短暂复活问题，且在 `resetSecretaryChat` 等权威清空时仍能正确收敛。
- **损害与代价**: 新增 `app/src/lib/state-ledger.ts`（约 127 行）及按 `MAX_ENTRIES=1024` 截断的内存时间戳映射；对依赖后端时间同步的极端时钟回拨无影响（完全基于客户端单次会话 `Date.now()` 相对序比较）。
- **证伪单测**: `tests/v812-state-ledger-and-framer.spec.ts`
- **淘汰条件**: 若未来前端全面改为基于服务端统一单调游标（如全体状态单一事务版本号）的增量 Patch 状态机而不再存在全量 HTTP 快照覆盖路径，可收敛此合并账本（`Simplify`）。

## [MECH-039] 同构 WebCrypto 零知识端到端加密中继隧道（RelayE2E）
- **状态**: active
- **动作**: Add
- **来源**: 吸收 Alma `relayE2E` 与 CodexHost `Relay v2` · `src/server/{relay-e2e,relay-hub,relay-client,mobile-wan,mobile-auth,v4-mobile-routes}.ts` + `app/src/lib/{relay-e2e,fleet-store,sse,api*}.ts` + `app/src/hooks/useMobileAccess.ts` + `app/src/components/{MobileFleetDrawer,MobileFleetAddForm}.tsx` + `app/src/components/governance/MobileWanControls.tsx`
- **根因契约**: 此前公网 `RelayHub`（`/d/<nodeId>/`）在中继节点明文终结 HTTP 与 WebSocket 业务流，第三方/自建公网中继可直接窥见代码 Diff、对话正文与 `sessionToken`。现由桌面宿主在 `ConnectorVault` 托管 256-bit 随机主密钥 `mobile:relay-e2e-key`，仅通过扫码链接 `#fragment`（`&e2e=...`，浏览器绝不发送给中继服务端）下发给客户端；客户端与宿主经 `RelayHub` 透传 `/api/e2e/ws` 完成临时 P-256 ECDH + HKDF-SHA256 + 双向 HMAC 确认，建立严格递增序号防重放的 AES-256-GCM 密文复用隧道（支持 256KB 分片大载荷与实时事件流订阅），同时提供 `e2eOnly` 开关以 `426` 阻断明文访问；宿主向 `127.0.0.1` 回环转发继续硬注入 `x-dsh-relay-hop: 1`，守死本机回环高危控制面 `403` 防线不降级。
- **提升了什么**: 零第三方依赖使中继服务器退化为零知识盲转发管道，兼具前向安全性、抗中继主动 MITM 与免装手机 App 的 PWA 体验，同时保持对未携带 `e2eKey` 的局域网/Cloudflare 隧道与旧版通道零破坏兼容。
- **损害与代价**: 新增 `src/server/relay-e2e.ts` 与 `app/src/lib/relay-e2e.ts`；首次切换至中继加密通道多一次 1-RTT ECDH+HMAC 握手开销；若桌面端轮换 `e2eKey`（`rotateE2eKey`）或启用 `e2eOnly`，旧手机端必须重新扫码同步新密钥（明确报 `E2E_AUTH_FAILED` 而非静默降级）。
- **证伪单测**: `tests/v812-relay-e2e-and-sidechat.spec.ts`, `tests/v4-wan-multidevice.spec.ts`
- **淘汰条件**: 若未来多设备传输全部迁移至具备端到端内建身份密钥的 P2P Mesh（如 WireGuard/QUIC 直连）且废除中心化 WebSocket 中继，可整体淘汰 `relay-e2e`（`Prune`）。

## [MECH-040] 直连工位旁路只读快问（Side Chat）
- **状态**: active
- **动作**: Add
- **来源**: 吸收 CodexHost `external-thread-side-chats` · `src/runtime/direct-threads/side-chat.ts` + `src/server/{v4-side-chat-routes,app-routes,app}.ts` + `app/src/lib/api.ts` + `app/src/components/dock/{ThreadSideChatBox,DiffDockThreadPane}.tsx` + `app/src/components/mobile/MobileSourceSheet.tsx`
- **根因契约**: 用户在直连工位（尤其代码变更审阅态）想就某个改动文件或细节快速核实疑问时，此前只能发消息给主工位执行器（打断执行流并永久污染主线程历史及上下文预算）。现新增 `POST /api/threads/:id/side-chat` 挂载 `runThreadSideChat`：复用 `handoff-pack.ts` 采集的 Live Diff 与工位上下文经 `scrubVaultAndRedact` 脱敏后，使用 `SessionManager.inMemory` 拉起仅含只读工具（`read/grep/find/ls/git_readonly` + `checkReadonlyToolGuard`）的瞬时只读问答会话，受 45s/6 轮/60K Token 硬上限约束，零写入 `ThreadStore` 也不触碰主线程 Driver，仅将实际消耗记入 `usage.recorded`（`role: 'side_chat'`）。
- **提升了什么**: 桌面 Diff 审阅栏与移动端「变更」页均支持随时折叠展开就地核实改动原因，不打断正在运行的后台任务也不膨胀主线程上下文。
- **损害与代价**: 新增 `side-chat.ts`、`v4-side-chat-routes.ts` 与 `ThreadSideChatBox.tsx`；旁路快问的短期多轮上下文仅保存在前端内存（切出刷新后不持久化），且每次提问消耗独立一次性只读模型预算（受硬上限保护）。
- **证伪单测**: `tests/v812-relay-e2e-and-sidechat.spec.ts`
- **淘汰条件**: 若未来底层直连 Driver 普遍原生支持无副作用临时分支只读快问且无需独立上下文组装胶水，可将执行内核切换为 Driver 原生 ephemeral fork（`Simplify`）。

## [MECH-041] 活跃任务宿主机防休眠（`caffeinate` 租约）与分块零重扫有界 UTF-8 行帧器
- **状态**: active
- **动作**: Add
- **来源**: 吸收 Alma `PM-520` 活跃唤醒锁与 CodexHost `jsonl.ts` 帧切分 · `src/runtime/host-wakelock.ts` + `src/runtime/cli-adapters/line-reader.ts` + `src/runtime/cli-adapters/sandbox-cli.ts` + `src/server/{ops-wiring,app}.ts`
- **根因契约**: ① macOS 离席远程派活场景下，后台运行长耗时任务或直连工位期间宿主机进入空闲休眠会直接挂起进程并掐断 Relay 连接；现新增 `HostWakeLockManager` 监听 Bus 忙态与临时租约（如旁路快问），仅在 `darwin` 活跃期间按需派生 `/usr/bin/caffeinate -i -w <pid>`（借内核 `-w` 绑定宿主 PID 防强杀遗留孤儿），归零防抖 1.5s 自动退出；② 原 `sandbox-cli.ts` `attachLineReader` 在每次 `data` 事件对 `Buffer` 切片提前 `toString('utf8')` 并整串正则 `split`，存在跨 chunk 截断 3 字节中文 UTF-8 乱码、$O(N^2)$ 重扫以及超大无换行输出撑爆 V8 内存的风险；现替换为 `attachBoundedLineReader`，仅在当前新块用 `Buffer.indexOf(0x0a)` 切分并在 `maxLineBytes`（默认 64MB）溢出时安全丢弃至下一换行恢复。
- **提升了什么**: 保障离席手机控电脑长跑任务不因 Mac 休眠断联，同时消灭子进程管道跨块中文乱码与大帧扫描性能/内存隐患。
- **损害与代价**: 新增 `host-wakelock.ts` 与 `line-reader.ts`；活跃期间在 macOS 多 1 个极轻量 `caffeinate -i -w` 系统子进程；超过 64MB 的单行畸形输出会被丢弃并触发 `onOverflow` 保护内存。
- **证伪单测**: `tests/v812-state-ledger-and-framer.spec.ts`
- **淘汰条件**: 当后端常驻宿主转为独立服务端守护模式（如 macOS LaunchDaemon 原生 Power Assertion API 绑进系统级壳）或节点升级提供原生有界行流转换器时可替换或简化对应模块（`Simplify`）。

## [MECH-042] Tailscale 只读跨网感知、避坑引导与 SSH/A2A 节点一键联动
- **状态**: active
- **动作**: Add
- **来源**: 吸收多机 Tailscale 跨网协同经验，避免自建下载器与双 TUN 出口节点路由冲突 · `src/server/{tailscale-probe,mobile-net,v4-mobile-routes}.ts` + `app/src/components/governance/{TailscaleGuideCard,MobileWanControls}.tsx` + `app/src/{types-mobile,styles/mobile.css}` + `app/src/lib/{api-p1,api-interconnect}.ts`
- **根因契约**: 此前桌面端仅有基于网卡前缀 `100.64.0.0/10` 的被动 IP 下拉探测，用户既不了解 Tailscale 适合跨机 SSH / A2A 而非替代手机单槽 VPN，也无法从本机已连 Tailnet 发现其他在线机器。现新增物理回环门控的只读 `GET /api/mobile/tailscale`（`probeTailscaleStatus` 仅执行 `tailscale status --json` 并严格裁剪公钥/NodeKey，严禁任何写子命令或自动下载安装二进制）；未安装/未登录时在 `TailscaleGuideCard` 展示生态科普、官网外链与 Homebrew 命令复制；运行态列出在线同网设备并支持就地展开一键写入加密 `SSH` 连接器或 `A2A` 出站节点（默认开启 `allowPrivateHost: true` 适配私网 `100.x`）。
- **提升了什么**: 零供应链风险与零路由越权下消除用户使用跨机私网组网的信息差，同网机器可两步接入 SSH 与 A2A 多机协同，且保持对未安装或离线状态的诚实降级展示。
- **损害与代价**: 新增 `tailscale-probe.ts`（213 行）与 `TailscaleGuideCard.tsx`（234 行）；依赖用户自行通过官网或 Homebrew 安装并登录 Tailscale，写入 SSH/A2A 后仍需人工前往「连接器/互联」补全私钥或对方授权令牌。
- **证伪单测**: `tests/v813-tailscale-and-delivery.spec.ts`, `tests/v813-tailscale-ui.spec.ts`
- **淘汰条件**: 若未来多机互联全面改为原生零配置加密 Mesh 协议而无需用户侧运维 Tailscale 节点，可下线 `TailscaleGuideCard` 及其只读探测路由（`Prune`）。

## [MECH-043] Gitee/禅道连接器预设、通用 `ticket-to-pr` 配方与 `verify.r0-anti-false-green` 沉淀包
- **状态**: active
- **动作**: Add
- **来源**: 吸收通用研发交付 SOP（禅道全生命周期 × Gitee PR 对抗审批 × R0/防假绿门禁） · `src/runtime/connectors/{presets,tools}.ts` + `src/server/connector-routes.ts` + `app/src/{types-connector,lib/connector-*,components/governance/ConnectorConnectModal.tsx}` + `src/runtime/workflows/{builtin-recipes,store}.ts` + `src/runtime/isolated-verifier.ts` + `deposits/verify-r0-anti-false-green/`
- **根因契约**: 此前连接器预设仅覆盖海外 GitHub/Cloudflare/Vercel，内置工作流缺少对应「显式入列工单 → H1 定界 → 隔离 Worktree 研发与 R0 自检 → 独立对抗审阅 → H2 人工拍板」的标准配方，且未把 SOP 中的 R0/防假绿禁令沉淀为机检 Deposit。现扩展 `gitee` 与 `zentao`（默认 `authKind='header'`、`authHeaderName='Token'` 与 `/api.php/v1` URL 自动推导）预设；拆分 `builtin-recipes.ts` 并新增 `ticket-to-pr` 配方（显式停在 H2 人工拍板门，严禁 AI 自合主干或关单）；沉淀 `deposits/verify-r0-anti-false-green/`（`command_check` 拦截 `--no-verify`、`git push --force`、`|| true`、`--passWithNoTests` 与非零退出码并附带 `elevated` Playbook），同步在 `isolated-verifier.ts` 补齐 R0 与历史回归审计锚点。
- **提升了什么**: 原生兼容国内 Gitee 与禅道私有部署接单生态，为研发团队提供开箱即用的人机边界分明交付流水线与可灰度启用（`observe → enforce`）的反假绿机检包。
- **损害与代价**: 新增 `builtin-recipes.ts` 与 `deposits/verify-r0-anti-false-green/`（共 1 个内置配方与 1 个默认 `observe` 沉淀包）；内置 `ticket-to-pr` 不强绑具体禅道插件字段，由用户按项目提示词或自定义连接器适配。
- **证伪单测**: `tests/v813-tailscale-and-delivery.spec.ts`, `tests/v4-workflows.spec.ts`
- **淘汰条件**: 若后续引入通用插件市场承载全部第三方研发平台适配器与团队级 SOP 包，可将 `gitee`/`zentao` 预设与 `ticket-to-pr` 迁出核心仓按需加载（`Prune`）。

## [MECH-044] 无头浏览器 `browser-check` 可视化红框与环境/SHA 验收图证
- **状态**: active
- **动作**: Tighten
- **来源**: 吸收 SOP 范式 C「精确 DOM 坐标红框 + 底部深色中文说明栏 + 无损真彩 PNG」 · `src/runtime/{browser-check,browser-check-types,browser-check-annotate}.ts` + `src/server/browser-check-routes.ts` + `app/src/{types-focus,types-gov,lib/api-gov,lib/context-telemetry,components/dock/BrowserCheckBar.tsx,styles/dock.css}`
- **根因契约**: 此前 `browser-check` 仅保存裸网页截图，审阅者无法从图片一眼核对“实际测了哪个元素、属于哪次提交/环境、是否命中旧构建”。现于目标页收集断言及显式 `highlights` 元素的真实 `getBoundingClientRect()` 坐标并捕获原图后，立即停止 CDP 错误采集并切换至零 CSP 限制的隔离 `about:blank` Canvas 合成无损 RGBA PNG（绘制白底外描边 `#E11D48` 红框、`#1/#2` 编号胶囊与底部深色 `PASS/FAIL + ENV + SHA + 异常计数 + 折行图例` 说明条）；后端路由 `POST /api/browser-check` 支持根据 `workspaceId` 只读解析当前 Git 短 `HEAD` SHA 自动绑定图证。
- **提升了什么**: 零新增原生图像库依赖即可在桌面与移动端（含 `390×844` 窄屏）直接产出强绑定代码版本的红框图证，合成失败诚实降级保留原裸图且 `annotated=false`，彻底隔离空白页操作防止污染原页报错与 HTTP 状态。
- **损害与代价**: 新增 `browser-check-annotate.ts`（286 行）；开启 `annotate` 时每次截图多一次轻量 `about:blank` Canvas 合成往返（通常 < 100ms）；`annotatedBoxes` 依赖 CSS 选择器在视口内可见，跨帧隐藏元素会诚实跳过标注而不虚构坐标。
- **证伪单测**: `tests/v813-browser-check-annotate.spec.ts`, `tests/v4-s4-browser-check.spec.ts`
- **淘汰条件**: 若未来接入服务端原生无头截图合成管线或标准视觉测试报告组件，可替换 `about:blank` Canvas 合成步骤并简化 CDP 切换逻辑（`Replace`）。

## [MECH-045] 结单前模型错早退、拒批零改动诚实失败、直连流式错拦截与工作流评审角色路由收敛
- **状态**: active
- **动作**: Tighten
- **来源**: Wave 17 纯国模全链路实测（Slots 1, 2, 4, 6）· `src/runtime/{worker-guard,worker-pi-exec,profiles}.ts` + `src/runtime/workflows/runner.ts` + `src/runtime/direct-threads/{pi-driver-helpers,pi-driver}.ts`
- **根因契约**: ① `worker-guard.ts` 的 `agent_before_settle` 在上游返回 `stopReason === 'error'` 时仍照常执行 `verifyCommands`，导致每轮 429 后立即无退避补发一次请求并将 `turns` 推高至 `2`，破坏 `worker-pi-exec.ts` 的退避窗与 `turns <= 1` 备用触发条件；② `WorkflowRunner.runAgentBranch` 将默认解析模型作为显式 `initial.model` 传给 `tasks.start` 且 `profiles.ts` 未把 `reviewer` 预设映射至 `settings.models.reviewer`，导致未锁模工作流步骤无法触发 `[MECH-016]` `roleCfg.fallback` 且对抗评审误用 `fastWorker`；③ `PiDirectDriver` 忽略 `message_end` `stopReason === 'error'`/`errorMessage`，使流式 429 静默结单为 `idle / completed`；④ 老板拒绝 `tool_approval` 后模型若遵守指令停手零改码，`worker-pi-exec.ts` 仍调用 `finalizePiTaskDelivery` 结算为绿色 `completed`。现收敛四处边界：模型异常终止时跳过 `agent_before_settle` 校验；`ResolvedProfile` 区分显式 `pinnedModel` 以放行未锁模工作流按角色触发备用并令 `reviewer` 预设对齐 `settings.models.reviewer`；`attachPiTurnSubscription` 统一捕获 `stopReason === 'error'/'aborted'` 与 `auto_retry_end` 失败并返回给 `PiDirectDriver`；老板拒批且零文件补丁落盘时跳过无意义 Diff 复核并以 `finishFailed` 诚实结单。
- **提升了什么**: 消除 429 并发翻倍雪崩、修复工作流评审角色错配与未锁模步骤备用失效、杜绝直连 Pi 与审批拒批任务的假绿 `completed` 幻觉。
- **损害与代价**: `ResolvedProfile` 新增可选 `pinnedModel` 标记（向后兼容，对显式锁模预设保持 `0%` 代换）；编码任务在某次工具被拒后若未改任何代码则明确落为 `failed`（待老板看清原因后决定重派），仅当改用安全编辑产出补丁时才继续验收完成。
- **证伪单测**: `tests/v814-w17-quota-and-profile-routing.spec.ts`, `tests/v814-w17-tristate-settle-honesty.spec.ts`
- **淘汰条件**: 若未来 Pi 运行时在底层原生统一封装 `stopReason='error'` 异常抛出、审批中断终态码及角色备用调度，可简化对应扩展胶水（`Simplify`）。

## [MECH-046] 有状态迟滞 KV-Cache 遮罩、远端网关会话亲和与 Wave 19–23 浸泡缺陷收敛
- **状态**: active
- **动作**: Tighten
- **来源**: Wave 19–23 无人值守双轨长时浸泡与 KV-Cache 前缀稳定性调研 · `src/runtime/{worker-context,model-catalog,tool-name-normalizer,providers,worker-pi-exec,browser-check,rulings,settings-runtime,secretary-chat-context,secretary-host}.ts` + `src/runtime/connectors/{gateway,response-guard}.ts` + `src/runtime/direct-threads/{types,pi-driver-helpers,turn-executor}.ts` + `app/src/**`
- **根因契约**: ① `createContextMaskExtension` 每轮无状态前推滑窗并在超 `hardLimit` 时把旧遮罩摘要由 `80` 改写为 `40` 字符，破坏前缀 KV-Cache 锚定；自定义远端 `openai-completions` BYOK 网关亦未默认开启 `sendSessionAffinityHeaders`；② 上游 `openai-responses` 路由注入 `client_*` 工具名前缀时在 `@earendil-works/pi-agent-core` 查找工具即报错且不触发零进展角色 `fallback`；③ HTTP 200 返回 HTML/XML 错页或残损 JSON 时 `ConnectorGateway` 误判 `ok: true`，`browser-check` 因隐式 `/favicon.ico` 404 判整页失败，`workflow.gate` 审批推荐「拒绝」，`PATCH /api/settings` 浅覆盖误清未传角色，`SecretaryHost.chat` 与前端 4 处报错通道泄露裸 JSON/IP/密钥及重复半包气泡、嵌套模态框 `Escape` 穿透、设置搜索漏收 `Tailscale/远程`、窄屏 `< 44px` 触控控件。现通过有状态 `targetChars=0.55*softLimit` 迟滞冻结表与远端亲和头保住 KV 前缀，并在 `ModelRuntime` 流入口透明还原白名单内 `client_*` 前缀 + 零进展未知工具回退；连接器校验正文语义、`browser-check` 精确豁免隐式 `/favicon.ico` 404、`workflow.gate` 正向推荐拍板、`PATCH /api/settings` 深度合并；前后端统一异常脱敏、半包重传原地覆写及断尾闭合、嵌套 Esc 捕获隔离与窄屏 `44px` 热区收敛。
- **提升了什么**: 消除长会话超软水位后的滑窗缓存抖动并与多节点网关黏性对齐，彻底封堵 `client_*` 前缀死锁、假绿 HTTP 200 错页、`favicon` 误杀、裸 JSON/内网 IP 泄露、SSE 断流重复气泡及移动端触控短板。
- **损害与代价**: 新增 `tool-name-normalizer.ts`（97 行，同步兼容 `TranscriptContext.messages[].toolsAdded/Removed` 与 `context.tools`）与 `connectors/response-guard.ts`（46 行）；流式事件转发包装在声明工具时增加一层极轻 `AssistantMessageEventStream` 异步迭代封装；非 `workflow.gate` 高危工具审批与本机 `127.0.0.1` 未知模型 `compat=undefined` 原契约 100% 保持不变。
- **证伪单测**: `tests/v815-w19-w23-kv-cache-and-runtime.spec.ts`, `tests/v815-w19-w23-ui-soak-fixes.spec.ts`
- **淘汰条件**: 若未来 `@earendil-works/pi-ai` / `pi-coding-agent` 原生支持自定义网关亲和头、工具名别名映射与有状态迟滞上下文裁剪，可渐进下线外围包装胶水（`Simplify`）。

## [MECH-047] 应用内双模语音转写、工作区术语对齐与截屏口述联动
- **状态**: active
- **动作**: Add
- **来源**: 吸收 `Blurt`（`AGIHunt/blurt`）多模态口述+截图派单工作流并规避纯浏览器 `webkitSpeechRecognition` 国内断网/PWA 失效缺陷 · `src/runtime/voice/voice-asr.ts` + `src/server/voice-routes.ts` + `app/src/hooks/useVoiceDictation.ts` + `app/src/components/composer/{RichComposer,ComposerPlusMenu}.tsx` + `app/src/components/mobile/MobileComposer.tsx` + `app/src/lib/api-ext.ts`
- **根因契约**: ① 原 `RichComposer` 仅依赖浏览器 `SpeechRecognition / webkitSpeechRecognition`，在 Chrome 强连不可达远端服务、在 Safari/移动端断句差且在局域网 HTTP 非安全上下文下静默失效；现改为 `useVoiceDictation` 通过 `MediaRecorder` 采集音频并提交 `POST /api/voice/transcribe`，对非 HTTPS 局域网与缺失录音权限给出明确引导而非假可用；② 后端 `voice-asr.ts` 支持复用 Vault BYOK 云端 `/audio/transcriptions`（自动优先 SiliconFlow `SenseVoiceSmall` / Groq / OpenAI 兼容接口）与本地离线 `sherpa-onnx-offline` / `whisper-cli` 双模路由（敏感配置路径直接 400 硬拦截，未配置诚实返回 503），并深度扫描活跃工作区目录词表注入 `prompt` 且对转写结果执行驼峰/连字符术语纠偏与 Vault 密钥脱敏；③ `+` 菜单新增「抓拍屏幕并口述」直接联动只读 `GET /api/screen/frame` 附件上传与即时录音，补齐「截图吐槽派活」闭环且零引入 Electron 或全局键鼠钩子。
- **提升了什么**: 桌面 Web 与手机 HTTPS PWA 均具备可控可配的高精度应用内语音输入与代码术语纠偏，并可一键抓拍桌面画面同步口述派单，保持总秘入口归一化且 `RichComposer` 体量回落至 274 行以内。
- **损害与代价**: 新增 `voice-asr.ts`、`voice-routes.ts` 与 `useVoiceDictation.ts`；单段音频上限 12MB（HTTP JSON 限制 18MB）；局域网裸 HTTP 访问受浏览器安全上下文物理限制仍需切换 HTTPS Tunnel/Relay 或使用系统键盘语音。
- **证伪单测**: `tests/v816-voice-and-desktop-control.spec.ts`
- **淘汰条件**: 若未来所有主流内置宿主均转为自带统一低延迟原生语音流协议或系统壳提供标准化输入通道，可将应用内录音与转写胶水简化为宿主桥接（`Simplify`）。

## [MECH-048] 受控桌面手眼（`desktop` 能力包）AX 优先路由与四重物理安全闸
- **状态**: active
- **动作**: Add
- **来源**: 吸收 `DeskDive`（`lymvista/DeskDive`）物理接管熔断与本地硬门思想，弥补 `ego-browser` 无法操作非网页原生桌面应用的盲区 · `src/runtime/desktop/{safety,driver,tools,index}.ts` + `src/runtime/{capabilities,sandbox-risk,worker-guard}.ts` + `src/policy.ts` + `src/server/{app,app-routes}.ts`
- **根因契约**: ① `ego-browser` 仅覆盖隔离浏览器标签页，面对微信/飞书桌面端、系统弹窗与原生桌面软件缺乏受控手眼；现新增默认关闭的 `desktop` 能力包（仅受控 `pi` Worker 与编程态 `desktop_act` 可挂载，总秘保持物理零执行且外部 CLI harness 与 `bash` 直接调用 `deskdive`/`cliclick` 一律硬拦截或返回 `unmeasured`）；② 优先调用 macOS `System Events` AX 控件树 + `CoreGraphics` 精确坐标定位并辅以可选受限截图，非 macOS 或缺失辅助功能权限时诚实返回 `unmeasured` 而不伪装绿灯（同时兼容检测 `deskdive` MCP 预设）；③ 建立四重硬安全闸：敏感窗口黑名单（钥匙串 / 1Password / 系统权限框 / 支付 / `.env` 标题）硬拒绝读写、危险系统热键与越界/破坏性终端键入硬拒绝、基于 `desktop_observe` 鼠标锚点的人手 28px Deadband 偏移物理熔断，以及首次接管/通讯终端/高危关键词前挂起 `RulingManager` 单次人工审批，桌面观测输出经脱敏与随机 `nonce` 标签包裹防注入。
- **提升了什么**: 为原生非网页桌面软件提供低延迟 AX 优先的可审计操控通路，同时与 `ego-browser` 严格分轨（网页任务继续走隔离标签页并发），并以代码级物理熔断与窗口黑名单兜底防止抢鼠标或误操作敏感凭据。
- **损害与代价**: 新增 `src/runtime/desktop/*` 四个模块及对应 UI 能力枚举同步；原生驱动当前仅实作 macOS（`darwin`），Windows/Linux 诚实降级为 `unmeasured` 并引导通过 MCP 接入跨平台 `deskdive`；全系统物理键鼠独占导致含 `desktop` 能力的多工位无法真正无干扰并发操控同一前台桌面。
- **证伪单测**: `tests/v816-voice-and-desktop-control.spec.ts`
- **淘汰条件**: 若未来全平台统一采用内置跨平台 `DeskDive` MCP 守护进程且提供虚拟桌面/显示隔离，可淘汰原生 JXA 驱动并保留四重安全闸（`Replace`）。

## [MECH-049] 浏览器稳帧去动画验真、中文凭据/动态码防误伤脱敏、人类介入税与日终多源对账
- **状态**: active
- **动作**: Tighten
- **来源**: 吸收 `Terry1321/visible-reader` 与 `stablyai/orca` 精细机制 · `src/runtime/{browser-check,browser-check-types,browser-check-settle}.ts` + `src/spine/redact.ts` + `src/eval/{human-intervention,daily-digest,routes,index}.ts` + `src/runtime/im-monitor/{rule-engine,index}.ts` + `src/runtime/{work-item-matter,work-items}.ts` + `src/server/app-routes.ts` + `scripts/swarm-dogfood-harness.ts`
- **根因契约**: ① 原 `browser-check` 仅依赖 `loadEventFired` + 固定 `waitMs`，在 CSS 过渡未落定、WebFont/图片未就绪时易出现截图残影或框选漂移；现拆出 `browser-check-settle.ts` 注入 CDP `prefers-reduced-motion: reduce`、用 Web Animations API 完结动画并等待 `document.fonts.ready`/视口图片/双 `rAF`（全程零 `<style>` 注入以兼容严格 CSP）；② `src/spine/redact.ts` 原仅覆盖英文键名与前缀令牌，中文口令/助记词/动态验证码可明文落入 SQLite 与 M0；现补齐中文凭据键值对、助记词与正向/反向 4–8 位验证码规则并严密放行日期/分辨率/金额/工单号及计数类安全键名；③ 从既有 M0 `ruling.queued`/`ruling.decided`/steer/结单事件纯只读派生 `HumanInterventionReport`（含 `null` 三态诚实自闭环率），并接入 `swarm-dogfood-harness` 与 `/api/eval/human-tax`；④ `im-monitor` 识别 `assign_in` / `assign_out` / `sync` 双向责任线索、`WorkItemManager.close` 阻断未完结的探测型 `active`/`triggered` 追踪（`thread`/`url`/`command`，豁免日历 `reminder` 以保留 `[MECH-026]` 联动关闭体验，并支持带必填 `note` 的 `force` 强制关闭），并新增零截屏 `/api/eval/daily-digest`（物理回环内合并 `imSignals`，非回环 `imIncluded: false`）。
- **提升了什么**: 消除网页验收动画抖动与 CSP 误报错、堵住中文凭据与短信验证码入脊泄露面、量化真实“人类介入税”并补齐群聊双向跟进与日终多源复盘闭环，同时保持全部文件严守 `<= 300` 行与零额外守护进程。
- **损害与代价**: 新增 `browser-check-settle.ts`、`human-intervention.ts` 与 `daily-digest.ts` 三个薄模块；`browser-check` 默认增加有界稳帧等待（`settleTimeoutMs=1200ms`，可配 `keepAnimations` 关闭）；带有 `force: true` 强关事项须显式填写原因 `note`；非物理回环调用 `/api/eval/daily-digest` 时有意隐藏群聊敏感摘要（`imIncluded: false`）。
- **证伪单测**: `tests/v815-visible-orca-absorption.spec.ts`, `tests/v813-browser-check-annotate.spec.ts`, `tests/spine.spec.ts`, `tests/work-items-v3.spec.ts`
- **淘汰条件**: 若未来上游 CDP 原生提供单指令页面稳帧抓拍、服务端 M0 脱敏迁入统一 DLP 引擎或日终摘要由独立离线归档索引承载，可对应简化 `browser-check-settle.ts` 与应用层聚合胶水（`Simplify`）。

## [MECH-050] 蜂群总控问人挂起（Coordinator Hold）与零唤醒状态帖、自启动回合 NO_REPLY 静默防重播及弱网写操作幂等门
- **状态**: active
- **动作**: Tighten
- **来源**: 吸收 `stablyai/orca` 最新协调与抗重放细节（`#85905` Coordinator Hold、`Status never wakes`、`#85824` 静默哨兵与按回复 ID 持久化去重、`#85816` 写操作幂等） · `src/runtime/swarms/{types,helpers,orchestrator,tools}.ts` + `src/runtime/{briefing-prompts,briefing-executor,notifications}.ts` + `src/runtime/direct-threads/thread-briefing.ts` + `src/server/{idempotency,mobile-net,http-server,stage4-routes,app-routes}.ts`
- **根因契约**: ① 此前蜂群成员向 `@coordinator`/`@boss` 请示或底层线程处于 `waiting_approval` 等待老板拍板时，`evaluateStallCandidate` 仍可能在 `stallThresholdMs` 后误判停滞并向兄弟成员发 `[stall]` 或暂停蜂群；同时工蜂发同步状态贴也会不必要地唤醒目标成员并消耗 `autoTurnsSinceHuman` 配额。现为 `SwarmPost` 增设 `isStatus`（`[status]` 或 `post_message(kind='status')`）跳过唤醒、进流卡片与无人值守计数，并在成员向总控/老板请示或任意成员线程处于 `waiting_approval` 时由停滞巡检主动挂起等待（`Coordinator Hold`），同时在 `complete` / `killMember` 终止前先落盘 `completed` / `killed` 终态再 `threads.abort` 以防未读提及在 abort 收尾期间误重唤醒已清理工作树成员；② 新增 `isSilentNoReply` 识别 `NO_REPLY` 哨兵：跟进回合静默收口并改发 `chat.silent_done`、自启动 `persistent`/`swarm` 空回合跳过 `upsertPending` 防止冲掉未处理 `needsBoss` 状态，并将 `NotificationDispatcher` `dedupKeys` 持久化进 `KV_NOTIFICATION_DEDUP` 杜绝服务重启后对已播报 `turnId` 重复推卡；③ 新增 `OperationIdempotencyGate`（`X-DSH-Operation-Id` / `Idempotency-Key`）按 `principal + method + pathname + opId` 隔离（`loopback` 与 `dev:<id>` 互不串扰），合并并发在途写请求并只缓存 `2xx` 成果供弱网重连幂等回放（返回 `X-DSH-Idempotent-Replay: 1`），同步接通 `POST /api/work-items/:id/close` 的 `watches` 活跃探测追踪阻断（豁免 `reminder`）与 `force + note` 强关契约。
- **提升了什么**: 消除蜂群等待总控/人批期间的假停滞噪音与无效唤醒烧 Token，彻底封堵自启动空回合与重启导致手机端收到重复旧通知的问题，并在弱网或移动端中继丢包重试时防止重复创建事项/任务/外发操作。
- **损害与代价**: 新增 `src/server/idempotency.ts`（109 非空行，内存缓存上限 512 条 / TTL 15 分钟，不跨服务端进程重启持久化）；`NotificationDispatcher` 每次新 `dedupKey` 触发一次轻量 `KV` 写入；HTTP 写接口携带非法幂等键时直接返回 `400`。
- **证伪单测**: `tests/v816-orca-coordination-idempotency.spec.ts`, `tests/v4-native-swarm.spec.ts`, `tests/v4-p1-notifications.spec.ts`, `tests/v4-thread-supervisor-bridge.spec.ts`, `tests/v78-proactive-briefing.spec.ts`
- **淘汰条件**: 若未来多代理总线全面迁入带原生持久化幂等键、状态信令信道与端到端事件序号游标的分布式消息层，可简化应用层 `OperationIdempotencyGate` 与 `KV_NOTIFICATION_DEDUP` 持久化胶水（`Simplify`）。

## [MECH-051] 原生能力直通松绑与本机回环连接器凭据代签网关（`/c/:id/*` + `/c-prompt`）
- **状态**: active
- **动作**: Add
- **来源**: 解决“保护 URL/Key 安全卡不泄密”与“零阉割发挥 Claude/Codex/ACP/Pi 原生 CLI 与脚本能力”之间的架构矛盾 · `src/runtime/{process-control,sandbox,outbound-http}.ts` + `src/runtime/connectors/{presets,proxy-helpers,proxy,gateway,tools-exec,tools,index}.ts` + `src/runtime/direct-threads/{types,turn-executor,manager,pi-driver,claude-driver,codex-driver,acp-driver,external-driver}.ts` + `src/server/{app,app-routes,connector-routes}.ts` + `app/src/{types,types-connector}.ts` + `app/src/components/timeline/TimelineList.tsx`
- **根因契约**: ① 此前 `buildSandboxChildEnv` 在未勾选特种能力包时一并覆盖 `XDG_CONFIG_HOME`/`XDG_DATA_HOME` 至空的 `pm-cache/config`，导致直连工位内原生工具链找不到用户 `~/.config` 配置而变相失能；现收窄为始终将 `XDG_CACHE_HOME` 重定向至 `pm-cache`，而在非 `strictIsolation` 直连工位保留宿主机只读 `XDG_CONFIG_HOME`/`XDG_DATA_HOME`；② 此前仅总秘与内置 Pi 拥有静态 JSON 封装的连接器工具，外部原生 CLI 既无法零明文调用已存网站 API/中转站，也无法在工位内弹出安全卡；现新增 `ConnectorProxyServer`（仅绑定 `127.0.0.1:0`），按线程签发短效 `cp_` 令牌并注入 `DSH_CONNECTOR_PROXY` + `DSH_CONNECTOR_TOKEN` 与静态提示，出站复归 `ConnectorGateway.prepareHttpCall`（共享域名锁定、DNS 固定 SSRF 拦截、`readOnly` 锁、`RulingManager` 审批、`3xx` 拒跟与 M0 `connector.called` 审计），文本/SSE 响应经跨 TCP 分包滑动窗口流式脱敏（`createSecretScrubStream`）、二进制响应无损直传，并支持工位内 `POST /c-prompt` 与 Pi `connector_prompt_connect` 即席发卡、工位 `dispose`/`delete` 即刻吊销令牌，同时将代理端口纳入 `collectBlockedLocalPorts` 防 `ego-browser` 探测。
- **提升了什么**: Claude Code、Codex、ACP 与 Pi 直连工位无需再把真密钥写入子进程环境变量，即可用原生 `curl`、Python/Node 脚本及 SDK（含流式 SSE、二进制上传下载）调用任意网站 API 与 `relay` 中转站安全卡，并在缺少凭据时于当前工位时间线就地弹出加密填写卡；同时恢复本机非敏感 `XDG_CONFIG_HOME` 工具配置可见性，彻底消除包裹层隐性阉割。
- **损害与代价**: 新增 `proxy-helpers.ts`（236 非空行）与 `proxy.ts`（237 非空行）及本机回环 HTTP 监听端口；所有经代理出站的文本响应强制 `accept-encoding: identity` 以便流式脱敏；大请求体上限默认 20MB。
- **证伪单测**: `tests/v817-connector-loopback-proxy.spec.ts`, `tests/stage5b-e2e-fixes.spec.ts`, `tests/v4-profiles-gateways.spec.ts`, `tests/v4-phase3-connectors.spec.ts`, `tests/v88-e2e-wiring.spec.ts`
- **淘汰条件**: 若未来所有受管外部 CLI 均原生支持标准化的宿主零明文凭据代签协议或统一的只读受控 MCP 传输层且不再需要本地 HTTP 代签通道，可将 `ConnectorProxyServer` 简化下线（`Simplify`）。



## [MECH-052] 统一单端口回环代签网关、滑动租约令牌、金库密钥防降级锁与三处 M0 审计闭环
- **状态**: active
- **动作**: Tighten
- **来源**: 架构定稿 v2.1 Phase 1（资产止血与统一网关） · `src/runtime/connectors/{vault-key-provider,vault,gateway,proxy,proxy-helpers,vault-items}.ts` + `src/runtime/{web-search-store,web-tools,loopback-gateway-leases,loopback-gateway,model-proxy,model-proxy-http,providers,provider-store,mcp-secrets,mcp-registry,assets-summary}.ts` + `src/runtime/ego-browser/{tools,stage-publish}.ts` + `src/server/{app,app-routes,connector-routes}.ts`
- **根因契约**: ① 此前 `models/web-search.json` 明文存放检索 `apiKey`，`ModelProxyServer` 与 `ConnectorProxyServer` 各自监听独立端口且存在静态 `mp_*` 令牌、`providers.ts` 无代理明文环境变量回退、以及 `proxy.ts:76` 内存 `rawByHash` 明文表；② 合并为单端口 `127.0.0.1:0` `LoopbackGatewayServer`（`/m` 兼容 `/r` 超时放宽至 `300s` + `/c` 单卡流式脱敏 + `/c-prompt`），改用仅存 SHA-256 摘要的滑动租约令牌 `gw_*`（活跃顺延 1h、24h 硬上限、归档/删除/释放即吊销，内部 Pi 令牌禁访 `/c*`），移除含密接口明文环境变量回退；③ 新增 `VaultKeyProvider`（macOS Keychain `2s` 非交互超时 + `keyFingerprint` + 不可达即锁 `vault_locked` 禁跨源降级毁库，保留迁入备份开关）；④ 补齐 `model.proxied`、`ego.high_risk_action`、`mcp.called` 三处 M0 审计，并新增 `≤120` 行只读聚合视图 `GET /api/assets/summary`。
- **提升了什么**: 消除 `web-search.json` 与子进程明文密钥泄漏通道，打通 60m+ 长会话滑动续租而不断流且降低单线程全库脱敏开销，堵住无头重启 Keychain 不可达降级毁库风险，实现模型/浏览器/MCP 全链路 M0 可审计。
- **损害与代价**: 含密外部 CLI（除无密钥本地网关外）未启动回环网关时直接拒绝注入明文密钥（`GATEWAY_UNAVAILABLE`），且 `mcode` 含密 BYOK 直接报错提示改用原生登录；新增 `5` 个小模块以严守单文件 `≤300` 行红线。
- **证伪单测**: `tests/v9-phase1-assets-gateway.spec.ts`, `tests/v817-connector-loopback-proxy.spec.ts`, `tests/v79-model-vault-routing.spec.ts`, `tests/v79-proxy-holdwriter-hardening.spec.ts`, `tests/stage7-web-tools.spec.ts`, `tests/cli-adapters-v3.spec.ts`
- **淘汰条件**: 若未来所有受管外部执行器均原生支持标准化宿主零明文凭据代签协议且无需本地 HTTP 回环网关，可将 `LoopbackGatewayServer` 与相关兼容路由简化下线（`Simplify`）。

## [MECH-053] 信任平面 Fail-Closed 兜底、高风险资产三档策略、请求前预算硬停闸与跨重启缺件续跑
- **状态**: active
- **动作**: Tighten
- **来源**: 架构定稿 v2.1 Phase 2（信任平面与裁决升级） · `src/runtime/{curl-loopback-lexer,sandbox-risk,sandbox,asset-policy,budget-gate,ruling-helpers,rulings,prereq-resume,worker-guard,worker-types,worker-runner-helpers,workers,worker-pi-exec,model-proxy-http,model-proxy,providers}.ts` + `src/runtime/connectors/{preflight,gateway,ssh-exec,proxy}.ts` + `src/runtime/direct-threads/{types,provision-helper,acp-rpc,codex-rpc,acp-driver,codex-driver,pi-driver,turn-executor,manager}.ts` + `src/storage/thread-store.ts` + `src/eval/human-intervention.ts` + `src/server/{trust-routes,app,app-routes,v4-routes}.ts` + `app/src/{types,lib/api-assets,components/observability/UsageBudgetTab}.ts`
- **根因契约**: ① 此前 `classifyToolRisk` 末尾对未知工具硬兜底 `safe(0.2)` 导致 ACP/Worker 对第三方 MCP 写工具静默 `allow_once`，且裸 `curl` 写命令在回环放行缺口下可能被多 URL/命令替换/`-K`/`--next`/`DSH_*=`/换行绕过；现将未知工具兜底改为 Fail-Closed `{ risk: 'ask', rawScore: 0.75 }`，并由 `isSafeLoopbackGatewayCurl` 实施严格 POSIX 分词与单 URL 回环网关 `/(c|m|r)/` 及 `/c-prompt` 白名单；② 新增 `AssetPolicyStore` 将 `readonly | standard | strict` 三档预设（默认 `standard`）绑定至 `connector / model / mcp` 三类高风险资产，并硬禁无头模式（`headless: true`）执行不可逆写动作（命中即挂起生成 `headlessSuspended` 待裁卡）；③ 新增请求前 `BudgetGate`（单工位 `$1.6/$2.0` + 按本地 `00:00` 切日资产日上限 `$10` 文本 / `$5` 媒体；80% 去重软告警、100% 在下游拨号前 `402` 硬停生成 `blocked_prereq` 而不掐半截流），缺单价或无账单调用诚实标记 `unmeasured`（严禁洗白 `$0`）并自动转次数熔断（媒体单任务 10/日 50、Paid Web API 日 200）附「费用未计量，按次数保护」；④ 升级 `RulingManager` 为 `tool_approval | secretary_ask | blocked_prereq | proposal` 四类一等裁决、同类 `resolveBatch`、`falseBlock` 闭环，并将 `/c-prompt` 与 `ThreadRecord.blockedPrereq` 持久化联动：`reconcileStaleOnBoot`/`reconcileRunningOnBoot` 保留 `blocked_prereq`，进程内唤醒 HTTP waiter、跨重启补齐凭据或追加预算后自动发送 `[系统] 缺件已就绪，请继续`（`origin: 'system'`）续跑，同步更新 `computeHumanInterventionTax` 统计口径。
- **提升了什么**: 消除未知与 MCP 写工具静默破防及壳层绕过隐患，让连接器/模型/MCP 具备统一细粒度与无头安全护栏，防止死循环与未计量接口失控烧费而不损伤半截流响应，且服务重启后补齐安全卡密钥或预算可直接续跑中断工位。
- **损害与代价**: 新增 `curl-loopback-lexer.ts`、`asset-policy.ts`、`budget-gate.ts`、`ruling-helpers.ts`、`prereq-resume.ts`、`connectors/preflight.ts` 与 `trust-routes.ts`；未匹配内置目录单价的模型不再按 `$0` 放行而是受未计量次数阈值约束；第三方未知工具在 `smart-auto` 下默认弹窗待裁可能轻微增加首次接入交互次数。
- **证伪单测**: `tests/v9-phase2-trust-rulings.spec.ts`, `tests/v817-connector-loopback-proxy.spec.ts`, `tests/v815-visible-orca-absorption.spec.ts`, `tests/v4-native-swarm.spec.ts`, `tests/v4-wave2-token-slim.spec.ts`
- **淘汰条件**: 若未来上游所有执行器原生内置标准策略引擎、真钱实时计费回传与跨进程挂载唤醒协议，可将应用层词法豁免、本地预算估值账本及唤醒胶水迁移简化（`Simplify`）。

## [MECH-054] 大脑双会话隔离、外部执行器零阉割与 M3 资产闭环
- **状态**: active
- **动作**: Tighten
- **来源**: 架构定稿 v2.1 Phase 3（双会话、零阉割与记忆闭环） · `src/memory/{types,policy,proposal-check,recall,asset-memory,index}.ts` + `src/policy.ts` + `src/runtime/{provider-role-resolver,loopback-gateway-leases,loopback-gateway,skill-registry,planner-readonly-tools,local-mcp-bridge,process-control,worker-pi-exec,external-worker-exec,assets-summary,planner-brain-helpers,planner-brain,secretary-tool-format,secretary-tools,secretary-chat-context,secretary-context,secretary-host}.ts` + `src/runtime/cli-adapters/{types,local-config,registry,acp-adapter,codex-adapter,parity-matrix}.ts` + `src/runtime/direct-threads/{types,codex-rpc,acp-rpc,acp-driver,codex-driver,claude-driver,pi-driver,turn-executor,manager}.ts` + `src/runtime/connectors/gateway.ts` + `src/runtime/providers.ts` + `src/server/{brain-routes,http-server,app-routes,app}.ts` + `app/src/{App,lib/api,hooks/useWorkbenchData,hooks/workbench-bus-events,components/governance/HarnessParityMatrix}.ts`
- **根因契约**: ① 此前秘书单会话混跑快答（150ms 限流预算）与重度多轮推理、缺乏独立 `planner` 角色与 `thinkingLevel: high` 只读隔离；现将大脑拆分为 Fast 主会话（150ms 召回 + 路由/轻工具 + `escalate_to_planner`）与独立深谋会话（`PlannerBrainController`，首选 `agy` `readOnly` 或 `claude` 预留只读槽，失败无感回退 Pi 旗舰 `1200ms/2400字` 召回 + 仅 5 只读工具 + `memory_recall`/`skill_read`/`ask_boss`），深谋仅向快答单向交付 `<=800` 字确定性结论摘要，且深谋态或交棒期间暂缓后台主动简报并在非可 Steer 驱动下自动降级为 `followUp` 排队；② P0 解除外部执行器阉割：`buildSandboxChildEnv` 默认保留宿主 `XDG_CONFIG_HOME`/`XDG_DATA_HOME`（仅 `XDG_CACHE_HOME` 映入 `pm-cache`）、Pi Worker 仅 `strictIsolation=true` 时关闭扩展/技能/项目 `AGENTS.md`、`agy` 独立探测 `~/.gemini/antigravity-cli` 配置、Codex 统一切至 `app-server --stdio` JSON-RPC 2.0 并开放 `POST /api/threads/:id/compact`，同时以三态诚实 `GET /api/harnesses/parity`（`verified | fixture_verified | unmeasured`）区分实测与回放夹具；③ 建立统一本机 Streamable HTTP MCP 桥 `POST /mcp`（基于 `gw_*` 租约区分 `planner` 与 `worker`，强制工位 `memory_recall` 锁死 `workspace` 密级与秘密脱敏、禁递归派发、`generate_media` 诚实返回 `unmeasured` 并记 `mcp.called` M0 审计）与 ACP `readOnly` 协议层硬拒写（仅放行 `READONLY_ACP_KINDS` 与 `PLANNER_HOST_MCP_ALLOWLIST` + 屏蔽全局写 MCP）；④ 闭合 M3 长期记忆与 `asset:<id>` 范围：`ConnectorGateway`/`ProviderManager` 删除/换绑回调驱动 `markAssetMemoriesStale` 墓碑旧事实或建 M6 核验卡，外部工位非中止问答单轮 `ingestExternalTurnToDreamer` 仅写 `inferred`（缺工作区禁写 M3），`dreamer` 角色硬禁 `subscription` 订阅通道。
- **提升了什么**: 兼顾日常快答零污染与复杂议题深思熟虑（防止深度推理污染快答 KV Cache 与后台简报节奏），让外部 CLI 完整保留用户原生配置、插件、技能与认证态而不失控，并打通外部工位记忆读取、资产变更自动淘汰旧记忆与经验反向回流闭环。
- **损害与代价**: 新增 `asset-memory.ts`、`planner-readonly-tools.ts`、`local-mcp-bridge.ts`、`parity-matrix.ts`、`planner-brain-helpers.ts`、`planner-brain.ts`、`brain-routes.ts` 7 个模块以维持全仓单文件 `<=300` 行红线；无原生 `agy` 二进制时深谋默认通过回放夹具契约验证并落 Pi 旗舰执行；`dreamer` 禁用订阅模型后仅允许 API Key / 本地接口后台整理。
- **证伪单测**: `tests/v9-phase3-brain-parity-memory.spec.ts`, `tests/cli-adapters-v3.spec.ts`, `tests/codex-app-server-driver.spec.ts`, `tests/stage5a-catalog-adapters.spec.ts`, `tests/stage5b-cli-stream.spec.ts`, `tests/v79-acp-direct-mcode.spec.ts`, `tests/v817-connector-loopback-proxy.spec.ts`, `tests/memory.spec.ts`
- **淘汰条件**: 若未来所有外部 CLI 均原生暴露统一的无状态只读规划会话协议、跨工具只读策略协议及宿主记忆回流钩子，可逐步下线 `local-mcp-bridge.ts` 投影桥与 `acp-rpc.ts` 只读适配胶水（`Simplify`）。

## [MECH-055] 媒体异步生成器、media-blobs 隔离血缘与 Muse 持久化 VPS 边缘信箱及 v10.2 实时控制台
- **状态**: active
- **动作**: Add
- **来源**: 架构定稿 v2.1 Phase 4（生成资产、Muse 窄出口与 v10.2 实态面板对齐） · `src/runtime/media/{types,media-store,provider-resolve,async-job-runner,ref-resolver,index,mappers/*}.ts` + `src/server/{media-routes,relay-edge-mailbox,muse-routes,phase4-wiring,relay-hub,relay-client,mobile-auth,mobile-net,app,app-routes,brain-routes,connector-routes,ops-wiring}.ts` + `src/runtime/{providers,local-mcp-bridge,assets-summary,secretary-chat-context,secretary-host,inbound-signal-parse}.ts` + `src/runtime/direct-threads/{pi-driver,manager}.ts` + `src/runtime/im-monitor/{parsers,collectors,aggregator}.ts` + `src/runtime/cli-adapters/parity-matrix.ts` + `src/runtime/muse/muse-bridge.ts` + `app/src/{lib/api-media-muse,hooks/usePhase4LiveState,hooks/workbench-bus-events}.ts` + `app/src/components/observability/{status-wall-model,ObservabilityPage,ArtifactsDeliveryTab,UsageBudgetTab}.tsx` + `app/src/components/governance/{MuseRemoteSection,BudgetWatermarksSection,ConnectorsTab,SettingsRemotePanel,SettingsWorkspacesPanel,SettingsPermissionsPanel,HarnessParityMatrix}.tsx`
- **根因契约**: ① 新增 `AsyncJobRunner` 与 `MediaBlobStore`（独立存盘 `<stateDir>/media-blobs/blobs/<sha256>.<ext>`，严禁写入 `<stateDir>/memory/` Git 仓），覆盖 5 套协议（P0 `openai-images`、`openai-videos` 含 `/v1/video/generations` 回退与取消、`openai-audio`；P1 `gemini-image` 严格 `x-goog-api-key` 请求头、`fal-queue`；显式禁 `gflow-cli` 与已停服官方 Sora），请求前走 `AssetPolicyStore`（`readonly` 拒写、`headless` 挂起）与 `BudgetGate`（402 硬停与无单价次数保护），支持 `@media:<id>` 血缘引用于总秘/直连工位、置顶/活跃引用豁免安全 GC 及 Seatbelt 只读禁写；② 新增零外部依赖 `RelayEdgeMailbox`（`139` 行 `≤150` 行）直接嵌入 `relay-hub.ts` / `lib/relay.js` 并持久化至 `dataDir/edge-mailbox.json`，在 Mac 合盖离线时由 VPS 直接响应 `/mcp/muse` 与 `/d/:nodeId/mcp/muse`（返回 `200`，绝不返回 `502`）并严格限制仅 `report_to_inbox` / `pull_assigned_tasks` / `ack_task` 3 工具；重连增量回传 `MuseBridge` 后强制写 `untrusted` M0 与 M6 `external_untrusted` `proposal` 裁决，未经老板确认严禁污染 M1-M3；`im-monitor` 仅在显式配置时才启用 `'muse'`，`parity-matrix` 对未配对标 `unmeasured` 并固定注明 `L4 unmeasured`；③ 完成 v10.2 前端实时接线：`StatusWallBoard` 四栏纳入 `mediaJobs`/`museTasks`，`ArtifactsDeliveryTab` 实装生成与 `@media:` 预览引用，`UsageBudgetTab` 实装原生 `<progress>` 水位与一键加额，`Governance` 接入 live Muse、素材安全 GC、预算配置与对等矩阵。
- **提升了什么**: 打通 BYOK/中转/本地音频图像视频的受控持久化生成与 `@media:` 跨工位引用（不污染记忆 Git 仓），让外部代理 Muse 即使在 Mac 睡眠/断连与 VPS 重启后仍可不丢状态双向协同且不破防长期记忆，并将 Phase 1–4 后端真实状态彻底穿透至工作台与治理界面。
- **损害与代价**: 为严守单文件 `<=300` 行及无外部依赖打包约束，拆出 `phase4-wiring.ts`、`api-media-muse.ts`、`MuseRemoteSection.tsx`、`BudgetWatermarksSection.tsx` 与独立媒体协议适配模块；Gemini 生图与 `fal.ai` 在本机以模拟契约与回放测试覆盖，外部物理 SaaS 端到端账单与 Muse L4 控制仍诚实保留 `unmeasured` 边界。
- **证伪单测**: `tests/v9-phase4-media-muse.spec.ts`, `tests/v102-frontend-alignment.spec.ts`, `tests/v9-phase3-brain-parity-memory.spec.ts`, `tests/v9-phase2-trust-rulings.spec.ts`
- **淘汰条件**: 若未来所有模型中转与外部代理均原生遵循标准化异步媒体任务协议、可信来源签名及离线持久化边缘收发协议，可将本地 `mappers/*` 兼容层与 `RelayEdgeMailbox` 同步协议简化迁移（`Simplify`）。




## [MECH-056] DirectThread 交付动作对齐、跨栈统一工作区信号量与 Claude Code 双向控制 P1
- **状态**: active
- **动作**: Tighten
- **来源**: 架构定稿 v2.1 Phase 5A（零破坏渐进合栈 + Claude Code P1） · `src/runtime/direct-threads/{types,delivery-ops,slot-helper,manager,claude-control,claude-driver,turn-executor,index}.ts` + `src/runtime/cli-adapters/{claude-adapter,parity-matrix}.ts` + `src/runtime/{worker-runner-helpers,workers,secretary-host,planner-brain}.ts` + `src/server/{v4-thread-delivery-routes,app-routes,app}.ts` + `app/src/{types,lib/api,components/dock/DiffDockThreadPane}.tsx`
- **根因契约**: ① 为 `DirectThread` 补齐原本仅 `TaskRunner` 具备的行内 Diff 批量批注返工、单条批注解决切换、检查点快照与安全回滚、`activeRebase` 变基解冲突及 `finalizeThreadRebaseAfterTurn` 回合收尾闭环（同时完整保留 `host.tasks` 与 `/api/tasks/*` 向后兼容 43 组既有单测）；② 将 `WorkspaceSlotCoordinator` 提升至 `SecretaryHost.slots` 并共同注入 `TaskRunner`（加 `ownsSlots` 守卫）与 `DirectThreadManager`（于 `runPromise` 内等待并在 `.finally()` 先释槽再 `drainNextQueued`，`spaceKind='general'` 豁免，`abort`/`interrupt`/`delete` 即刻撤槽，HTTP `202` 永不阻塞）；③ 解除 `claude-adapter.ts` BYOK 自动 `--bare` 误杀并尊重显式 `--permission-mode`；在 `claude-control.ts` 与 `ClaudeDirectDriver` 实现双向 `stream-json` 控制协议——编码默认 `--permission-mode default --permission-prompt-tool stdio` 替换 `acceptEdits` 硬锁，事前执行路径红线/越界/`readOnly` 硬拒写/`AssetPolicy`/`ToolRiskOracle`/`RulingManager` 审批，并以 `control_request(interrupt)` 宽限保活常驻子进程（仅无响应时降级 `terminate`）。
- **提升了什么**: 消除 `TaskRunner` 与 `DirectThread` 对同仓库并改无锁竞态与交付功能落差，解除 Claude Code 在 BYOK 场景被 `--bare` 剥夺原生 MCP/插件与编码 `acceptEdits` 权限盲区，并将全部批注/返工/回滚/变基控制闭合穿透至前端 `DiffDockThreadPane`。
- **损害与代价**: 为零破坏保留 43 组 `TaskRunner` 遗留单测，本阶段暂保持 `TaskRunner` 与 `DirectThreadManager` 双轨共存；独立无 `rulings` 直连驱动调用保留 `acceptEdits` 兼容兜底；`claude-adapter` 单次非交互 `-p` 模式仍依赖 `PreToolUse` hook 而非 `stdio` 控制面。
- **证伪单测**: `tests/v9-phase5-thread-delivery-claude.spec.ts`, `tests/v102-frontend-alignment.spec.ts`, `tests/stage5b-cli-stream.spec.ts`, `tests/direct-thread-boundary-hardening.spec.ts`
- **淘汰条件**: 待后续全量工作流与测试迁离 `TaskRunner` 至 `DirectThreadManager` 后，可下线 `TaskRunner`、`worker-pi-exec.ts` 及 `/api/tasks/*` 旧交付路径（`Delete`）。

## [MECH-057] 务实双引擎边界定型、TaskRunner Claude `/mcp` 桥接与移动端 Diff 交付齐平
- **状态**: active
- **动作**: Tighten
- **来源**: 架构定稿 v2.1 Phase 5B（路线 B1 务实收口） · `src/runtime/{local-mcp-bridge,external-worker-exec}.ts` + `src/runtime/cli-adapters/claude-adapter.ts` + `app/src/components/mobile/MobileSourceSheet.tsx`
- **根因契约**: ① 经量化依赖盘点（`TaskRunner` 关联模块 4,971 行、覆盖 43 组测试并专职无头 S1 验收/工作流/巡检/子代理树），显式确立双引擎边界——`DirectThreadManager` 专管交互式长会话工位，`TaskRunner` 专管无头后台一次性任务池，双方通过 `SecretaryHost.slots` 共享工作区信号量并共用 `git-delivery-ops.ts`；② 补齐 `external-worker-exec.ts` + `claude-adapter.ts` 中 `TaskRunner` 派发非严格 `claude` 任务的 `--mcp-config` 宿主 `/mcp` 桥接注入，同时收紧 `local-mcp-bridge.ts` 对 `readOnlyOnly` 租约的工具裁剪（仅放行 `ask_boss`/`asset_list`/`memory_recall`/`skill_read`，屏蔽写媒体/浏览器）；③ 升级移动端 `MobileSourceSheet.tsx` 与桌面 `DiffDockThreadPane.tsx` 交付动作完全齐平：持久化行级批注返工与检查点、状态胶囊（返工/批注/变基/落后/冲突）、行内 `ExistingComments` 解决切换、`变基并解冲突` 与两步 `回滚检查点`。
- **提升了什么**: 消除强行合栈导致的长会话与无头验收状态机耦合并发复杂性；让工作流/后台派发的 Claude 子任务同样受控调用宿主只读 `/mcp` 记忆/技能/决策卡且在 `readOnly` 下最小权限收窄；手机端与桌面端获得完全一致的安全交付闭环。
- **损害与代价**: 保留 `TaskRunner` 与 `/api/tasks/*` 及 43 组测试共存在维护期需注意两套任务模型的边界清晰；外部任务池单次 `-p` Claude 仍沿用 `PreToolUse` hook 而非 `DirectThread` 双向 `stdio` 控制协议。
- **证伪单测**: `tests/v9-phase5-thread-delivery-claude.spec.ts`, `tests/v102-frontend-alignment.spec.ts`, `tests/stage5b-cli-stream.spec.ts`, `tests/stage7-flywheel-hooks.spec.ts`
- **淘汰条件**: 若未来多步工作流与 S1 冻结验收原生构建在无头 DirectThread 之上且旧测试完成迁移，再启动 `TaskRunner` 下线（`Delete`）。
