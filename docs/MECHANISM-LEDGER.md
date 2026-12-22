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
