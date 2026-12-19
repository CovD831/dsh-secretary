---
name: iteration-discipline
description: 本仓库慢快双环迭代、问题簇分诊路由、机制因果入账（docs/MECHANISM-LEDGER.md）与防表象修补纪律。凡涉及修复 Wave 压测缺陷、增改删系统机制、或运行 swarm-dogfood-harness 闭环时必须先读本 Skill。
---

# 仓内迭代与机制防复发纪律

## 1. 代码硬约束 vs 文档显性契约
- **能机器卡死的进代码**：文件行数/注释率/内联样式/账本完整性由 `scripts/check-repo-guards.mjs`（`pnpm check:guards`）强门禁；轨迹留底与修复回写由 `swarm-dogfood-harness.ts` 自动执行，不指望人脑或 Agent“自觉遵守”。
- **跨会话因果与取舍进文档**：结构性机制的「根因契约 / 提升了什么 / 损害与代价 / 证伪单测 / 淘汰条件」统一落进 `docs/MECHANISM-LEDGER.md`（不记 typo 与样式微调流水账）。

## 2. 问题簇四档分诊路由（严禁一刀切快修）

| 分诊档位 | 触发特征 | 强制动作 |
| :--- | :--- | :--- |
| **`Observing`** | 单波首次偶发（`seen=1, runs=1`） | **严禁立刻改业务代码**，留待下波自然复现或并入同类簇后再处理。 |
| **`T0 / T1`** | 单跳边界确定性缺陷，无跨模块副作用 | 快修：先写撤回必红单测，最小外科修改变绿，禁止顺手改无关文件。 |
| **`T2_heavy_causal`** | 跨模块共享焦点、内核安全碰撞、或已修复发（`reopened >= 1`） | **严禁直接写补丁**：先派只读 M2 诊断官做真实命令/源码取证，明确根因契约与收益/代价权衡，再拆卡修复并跑异上下文红绿翻转验证。 |
| **`human_spec_ruling`** | 无确定性真值（可读性 vs 可观测性、产品交互取舍）或涉及安全放宽 | 摆出正反代价与推荐方案，**交老板拍板后**再动代码，禁止 AI 私自裁决。 |

## 3. 严禁表象修补红线（Anti-Symptom Checklist）
- **禁改测试迁就沙箱冲突**：测试夹具与沙箱策略撞车时，审视沙箱边界或失败分级（如诚实转 `unmeasured`），绝不允许删断言或绕开夹具掩盖冲突。
- **禁靠 Prompt 许愿替代代码硬门**：记忆隔离、权限边界、状态去重必须落在 `admitBatch` / Guard / Type 契约中，不能只在 System Prompt 补一句“请不要……”。
- **禁不写代价就叠新机制**：每新增或收紧一项结构性机制，必须先问“原有哪条契约能直接收紧替代它？新增它会带来什么复杂度税/Token 税/误拦面？”。

## 4. 标准闭环命令流
1. **隔离压测**：`node scripts/swarm-dogfood-harness.ts provision --wave=<W> --slot=<K>` → 纯中文自然语言交互 → `collect`（自动脱敏归档至 `.artifacts/swarm/archives/w<W>-s<K>/`，滚动保留最近 10 波，随后清 `/tmp`）。
2. **聚类分诊**：`node scripts/swarm-dogfood-harness.ts triage --wave=<W> --reports=...`
3. **修复验收与回写**：撤回必红单测通过后，执行 `node scripts/swarm-dogfood-harness.ts record-fix --buckets=<id1,id2> --commit=<sha>` 标记 `fixed`；若未来任一波复发自动转 `reopened` 升 `T2`。
4. **机制入账与守门**：结构性机制变动登记入 `docs/MECHANISM-LEDGER.md`，交付前必跑 `pnpm check:guards && pnpm typecheck`（以及全量/相关 `DSH_HOME=$(mktemp -d) npx vitest run`）。
