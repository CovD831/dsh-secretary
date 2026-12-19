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

## [MECH-002] 简报期间模型侧隐藏 `task_status` 与 45s 聚合防抢占
- **状态**: active
- **动作**: Tighten
- **来源**: commit `672134d` · Wave 3/4 Slot 1（`ui:briefing-still-exposes-task-status-and-mismatches-chips`）
- **根因契约**: 自动简报共用 `secretarySession`，此前仅在工具 `execute()` 返回 `{skipped: true}` 而未在请求侧隐藏 `task_status` 声明，导致模型在抢占重放期误调 `task_status` 并输出与交付芯片错位的安抚语。
- **提升了什么**: Wave 4 复测简报抢占实现 `0` 次 HTTP 409，简报正文与交付芯片恢复严格对齐。
- **损害与代价**: 简报执行器需在 `finally` 恢复会话工具列表（耦合 `BriefingExecutor` 与工具可见性）；批次聚合窗 `45s` 使多任务连续完工时的主动简报存在有界延迟。
- **证伪单测**: `tests/v79-p5-wave4-convergence.spec.ts`, `tests/v79-p1-git-readonly-preempt.spec.ts`
- **淘汰条件**: 当简报切换为完全独立的无工具只读合成通道（不再复用交互式 `secretarySession`）时，移除该隐藏恢复胶水（`Prune`）。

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
