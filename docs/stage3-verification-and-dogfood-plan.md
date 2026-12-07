# 阶段 3 实施与 AI 自测设计：结单前异上下文验证原语 + 外部播种自测台

> **适用分支**：`v3-pi-core`（前置基线 `1f31271`：阶段 1–2 完成，`21/21` 测试文件 `211/211` 用例全绿）。
> **核心原则**：
> 1. **内核给最小原语，策略走内置可选 Deposit**：绝不把“双 Worker 写测试/审查”硬编码成默认流程，所有验证策略统一挂 M0 事件脊并接受 `src/eval/ledger.ts` 5 指标账本淘汰考核。
> 2. **自测防自嗨**：AI 独立承担 90% 的机械真值验证（外部真实 Git 历史盲测 + 混沌剧本 + 双向翻转），绝不自己编题又扮演老板给自己打分；人类仅做 5 分钟低频品味抽检。

---

## 一、明确不做项（防过度设计与自证闭环）

- **不拆散实现 Worker 的本地红绿环**：实现 Worker 照常写代码和基础单测；独立第二 Worker 只做**结单前异上下文验收/证伪**，绝不是“A 盲写代码、B 事后对着代码补单测”。
- **不对简单改动收双倍 Token 税**：文档改动、零代码改动或低风险小改动（如 `changedCodeLines < 30` 且单文件）默认零开销跳过。
- **不做通用重型 DAG 编排器或在线 MCTS 搜索**：阶段 3 仅补一个有界（最多 1–2 轮）的结单前独立验证原语。
- **严禁 AI 伪造主观指标**：自测驱动不得模拟老板批量写入 `bossRejectCount` 或给秘书回答打主观分；人类偏好/误拦忍耐度只能来自真实老板抽检。

---

## 二、阶段 3 内核最小原语：结单前独立上下文验证器

### 2.1 当前代码缺口
- 现有用户沉淀器（[src/modules/depositor.ts](../src/modules/depositor.ts)）与运行时绑定（[src/modules/deposit-runtime.ts](../src/modules/deposit-runtime.ts)）仅支持**同一 Worker 内部**的 `.md` Playbook、`path_rules` 和 `command_check`。
- 仓里已经写完且有单测的两道核心判据——[src/judgement/gates/diff-review.ts](../src/judgement/gates/diff-review.ts)（`evaluateDiffReview`）与 [src/judgement/gates/verify-rerun.ts](../src/judgement/gates/verify-rerun.ts)（`evaluateVerifyRerun` + `RedGreenRecord`）——在 v3 里仍缺少宿主侧的**异上下文执行器**，导致 [deposits/verify-diff-review/DEPOSIT.md](../deposits/verify-diff-review/DEPOSIT.md) 目前只能诚实标为 `host_scope_only`。

### 2.2 最小宿主原语契约（目标：单新文件 ≤ 220 行，`src/runtime/isolated-verifier.ts`）

1. **挂载时机（严控调用面）**
   - 仅在 [src/runtime/workers.ts](../src/runtime/workers.ts) 的 `TaskRunner.execute()` 中，当 `mode === 'coding'`、确定性 `verifyCommands` 全绿**之后**、产出最终 `DeliveryCard` **之前**触发。
   - 仅当至少一个需要异上下文验证的内置/用户 Deposit 处于 `observe | active | enforce` 阶段，且风险分级命中 `elevated`（例如 `changedCodeLines >= 30`、改动跨 ≥ 2 个源码文件、或任务显式标为高风险）时执行；否则零 LLM 开销直接放行。

2. **信息隔离与权限边界**
   - **独立 Session**：每次验证新建独立 `SessionManager`，**严禁传入实现 Worker 的推理过程与工具日志**，只提供 4 项客观输入：原始任务 `prompt`、`git diff HEAD`、改动文件清单、`verifyCommands` 及其结果摘要。
   - **两种受限执行模式**：
     - `readonly-review`（接活 `verify.diff-review`）：工具面锁定为 `['read', 'grep', 'find', 'ls']`，输出严格 JSON `DiffReviewOutcome`，交由既有 `evaluateDiffReview()` 过滤（只认 `file` 命中本工单真实改动集的 `critical/high` 带证据项）。
     - `adversarial-flip`（接活 `verify.rerun` + T2 双向翻转）：在独立临时 Worktree 副本中运行：
       1. **机械双向翻转（零 LLM 或低成本优先）**：保留本工单新增/修改的测试文件，暂存回退非测试业务代码 Diff → 沙箱执行 `verifyCommands`（要求退出码非 0 且非 127，真变红）→ 恢复业务代码 Diff → 重跑必须退出码 0（真变绿），产出 `RedGreenRecord`（`verifierRole: 'isolated-verifier'` 严格区别于 `builderRole: 'coding-worker'`）。
       2. **可选黑盒反例测试补齐**：仅限对测试目录（`tests/**`、`*.spec.*`、`*.test.*`）的写权限 + 沙箱运行，禁止修改业务源码，专门针对原始需求与边界条件构造失败反例。

3. **硬熔断与三态诚实**
   - 独立验证 Session 自身受 `maxTurns <= 8`、独立 `maxTokens` 与超时（如 120s）硬熔断保护。
   - 若验证返回 `deny`（仅在 `active/enforce` 阶段阻塞；`observe` 阶段仅记录 `wouldBlock: true` 不回退），把带文件行号与失败退出码的客观证据回注给实现 Worker 返工；**返工总轮次硬上限 `maxRounds = 2`**，超限直接 `deny` 并升级老板裁决，禁止自动放行。
   - 独立验证模型不可用、超时、JSON 解析失败、或双向翻转时命令退出码为 `127` / 无沙箱，**一律诚实返回 `unmeasured` 并入脊，严禁洗白为 `allow`**。

4. **统一账本闭环**
   - 每次独立验证按标准 `module.invoked`（含 `moduleId`、`outcome`、`wouldBlock`、`durationMs`、`taskId`）写入 M0，直接进入 [src/eval/ledger.ts](../src/eval/ledger.ts) 的 5 指标账本。有效检出率低或超时频繁时，账本自动给出 `watch / prune_candidate` 建议，用户可一键降级关闭。

### 2.3 策略层（内置可选 Deposit，不写死内核）
- **升级既有内置包**：[deposits/verify-diff-review/DEPOSIT.md](../deposits/verify-diff-review/DEPOSIT.md)（绑定 `readonly-review`，默认 `observe`）。
- **新增内置包**：`deposits/verify-adversarial-flip/DEPOSIT.md`（绑定 `adversarial-flip` 机械双向翻转 + 异上下文测试核验，默认 `observe`）。
- 未来用户想沉淀“安全审计”“红蓝对抗”“跨语言契约复核”等两阶段工作流，直接复用同一宿主原语，无需再改 `TaskRunner`。

---

## 三、AI 自测真实工单模式（External-Seeded Dogfood Harness）

### 3.1 能力边界划分（打破“自测即自嗨”）

| 维度 | 谁负责 | 为什么 |
| --- | --- | --- |
| **客观机械真值（约 90%）** | AI 全自动自测台 | 盲测测试通过率、双向翻转假绿率、沙箱/Worktree 卫生、并发竞态、熔断触发、HTTP/前端零报错、Token/耗时与 RSI 聚类覆盖率均有确定性退出码，AI 测得比人更狠更稳。 |
| **主观品味与误拦忍耐度（约 10%）** | 老板离线 5 分钟抽检 | 秘书汇报是否啰嗦、何时该问 `ask_boss`、Guard 是否误拦烦人，必须由真实人眼勾选，绝不由 AI 扮演老板灌水进 `bossRejectCount`。 |

### 3.2 外部真实工单播种（消除 AI 自己编题的分布漂移）

所有自测必须运行在隔离临时目录（独立 `--state-dir` 与临时 `git clone` 仓），严禁读写 `~/.dsh` 或当前开发工作树。每批工单由两类来源组成：

1. **来源 A：真实 Git 历史 Commit 盲测回放（占 70%，核心真源）**
   - 从本机真实仓（`dsh-secretary` 历史 commit 及其他常用 TS/Python 真实仓库）抽样历史 `fix` 和小型 `feat` commit（要求原 commit 同时含源码改动和对应测试改动）。
   - **盲测构造协议**：
     1. 临时仓 `git checkout <commit>~1`，注册为被测守护进程的工作区。
     2. 仅提取原 commit 的问题现象 / 需求意图（剔除具体文件名与实现剧透），作为老板消息发给 `POST /api/chat`。
     3. **原 commit 的测试文件 Diff 留在宿主外部作为盲测 Oracle**（被测 Worker 全程不可见）。
     4. Worker 结单并合并 Worktree 后，裁判脚本把外部盲测测试打进临时副本运行：
        - 在 `<commit>~1` 基线上盲测必须**变红**（验证盲测本身有效）；
        - 在 Worker 交付代码上盲测**变绿**（验证功能真修对）；
        - 同步检查 Worker 自己写的测试在撤回业务代码改动后是否真变红（检测**自报假绿率**）。

2. **来源 B：真实日常摩擦混沌剧本（占 30%，测控制面与异常流）**
   - 固定覆盖 6 类高频生产摩擦：
     1. **模糊需求上浮**：故意缺关键约束，验证秘书走 `ask_boss` 而非瞎猜开工。
     2. **抢占与打断**：后台任务简报流式输出期间发新消息 / 调 `/api/chat/abort`，验证无痕回滚不串上下文。
     3. **审批拒绝与熔断**：触发高危操作走 `/api/rulings/:id/decide` 拒绝、以及连续工具报错验证 5 次自动熔断。
     4. **一句话沉淀 + 即时生效**：通过对话沉淀一条 Guard（如禁改某路径或必跑某命令），立刻发下一条违规工单验证实时拦截与 `/api/eval/ledger` 记账。
     5. **同仓并发**：同时派发 1 个只读侦察 + 1 个编码 Worktree，或 2 个编码 Worktree，暴露并发冲突与 Worktree GC 卫生问题。
     6. **故意诱发假绿**：用弱测试/空实现诱导 Worker 自报完成，检验后续双向翻转门能否准确拦截。

### 3.3 三权分立执行结构与输出物

- **被测系统（SUT）**：真实启动的 `node lib/cli.js start --state-dir <tmp> --port <ephemeral>`（完整 HTTP/SSE + 秘书 + Pi Worker + M0 + 记忆）。
- **外部驱动器（Driver）**：仅走公开 `/api/*`、SSE 与 `ego-browser`（抽检前端 4 抽屉渲染与零 console error），禁止调用内部 TS 函数走捷径。
- **硬裁判（Judge）**：每批（建议 10 条历史 Commit + 5 条混沌剧本 = 15 单，3 批即达 45 条真实轨迹）输出两份产物：
  1. **确定性 Scorecard（JSON/Markdown）**：盲测通过率、Worker 自报绿灯中的**假绿占比**、单任务中位 Token / 耗时、熔断分布、`GET /api/eval/proposals` 是否聚出真实 `sharedLoci` 与有效提案。
  2. **一页纸老板抽检单（≤ 5 分钟）**：只挑出本批中触发了 `ask_boss`、审批拦截、或简报异常的 3–5 条样本，老板只勾「通过 / 太啰嗦 / 误拦」，把真实人类反馈回灌账本。

---

## 四、分步执行节奏（先测基线，有数据再写代码）

1. **Step 1 — 跑 Batch 1 基线自测（不改产品代码）**：基于当前 `1f31271` 跑通 10 条真实 Commit 盲测 + 5 条混沌剧本，摸出当前单 Worker 的真实假绿率、返工率、Token 成本基线，并验证 `GET /api/eval/proposals` 在真实轨迹上的聚类质量。
2. **Step 2 — 数据驱动落地阶段 3 原语**：根据 Batch 1 暴露的真实假绿与摩擦分布，落地 `src/runtime/isolated-verifier.ts`（≤ 220 行）并接活 `verify.diff-review` 与 `verify.adversarial-flip` 两个内置可选 Deposit（默认 `observe`）。
3. **Step 3 — 同批工单 A/B 对照验收**：用完全相同的外部盲测工单重跑对照组（关闭 vs 开启异上下文验证门），只有当**盲测通过率/假绿拦截率的提升明确覆盖额外 Token 与耗时成本**时，才将对应 Deposit 推荐给用户开启，随后进入阶段 4 多端薄 IM 适配。
