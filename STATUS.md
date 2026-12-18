# STATUS — dsh-secretary v7.3 (`v3-pi-core` · M1 持续打磨与反局部最优基建)

> 更新日期：2026-12-18 ｜ 当前分支：`v3-pi-core`（本机服务 `http://127.0.0.1:4330`，库 `~/.dsh-secretary-v3`）

## 当前基线

- **v7.0/v7.1 Quiet Atelier 前端（`78e71e4` / `51a78d0`）**：
  - 默认暗色（`#161514`）+ 可切亮色（`#FAF9F6`），全 7 叠加态 WCAG AA ≥ 4.5:1；总秘归一化入口 + 宽屏安静像素工坊 + 折叠左栏一键零弹窗 `+ 新建`。
- **快慢双模型自用配置（`~/.dsh-secretary-v3`）**：
  - 快模型（`secretary` / `fastWorker` / `dreamer`）：`pinhaozhan/deepseek-v4.1-flash`；慢模型（`codingWorker` / 直连工位）：`pinhaozhan/glm-5.3`；已接入 `dsh-secretary` 与 `ohs-report`。
- **轨迹驱动 P0/P1 调优（`0d953fd` / `805baea` / `3b5d850`）**：
  - 直连工位 M0 证据指针全打通；修复 pnpm v11 沙箱重装 `node_modules`、`work-item-acceptance` 静态检查误判、`verify.changed-paths` 纯验证命令误报、`worker-guard` 拒批空转、遮罩水位 `120K/220K` 护缓存、`.env.example` 只读豁免、总秘去随机 ID。
  - L1–L5 隔离复测：耗时 `-29%`（`8m44s → 6m14s`），总费用 `-61.4%`（`$0.2259 → $0.0873`），L3 KV Cache 命中 `9.7% → 80.9%`。
- **v7.3 M1 持续打磨与反局部最优基建（本里程碑）**：
  - 沙漏窄腰去噪：`src/rsi/clustering-eval.ts` 过滤高扇入 Hub（`maxFanIn=8`）与 `types.*`/`index.*`/`constants.*` 桶文件，防止枢纽爆炸误并。
  - `reopened` 强制升档：`src/rsi/problem-clustering.ts` + `src/rsi/tier-router.ts` 对 `reopenedCount >= 1` 强制直入 `T2_heavy_causal`。
  - 持久化问题簇账本：`src/rsi/cluster-ledger.ts` 实现 `observing → clustered → fixed → reopened` 状态机、首条锚点冻结、多样本提炼 `covers`、下游修复反哺并桶/拆桶与自动写 `excludes`、以及《根因分诊单》渲染。
  - 仓内快环观测器 + 三层场景包：`scripts/polish-fast-loop.ts`（支持 `--audit-state` 零 LLM 只读审账与 `--pack=regression|exploratory|holdout` 隔离真模型压测）+ `scripts/eval-packs/{regression,exploratory,holdout}.json`。

## 验证真值

- 全量测试：`pnpm typecheck && pnpm build && DSH_HOME=$(mktemp -d) npx vitest run` → **88/88 测试文件、470/470 用例全绿（32.23s）**；全部新增/改动 TS 文件 ≤ 293 非空行、注释 ≤ 4.5%。
- 离线审账冒烟：`node scripts/polish-fast-loop.ts --audit-state=/Users/abab/.dsh-secretary-v3 --ledger=/tmp/m1-smoke-ledger.json` 退出码 `0`（纯只读）。

## 明确不做 / 待拍板项

- **未自动修补 Run 2 遗留 2 项**：严格执行快慢双环纪律，先出《首份根因分诊单》等老板拍板后再动业务代码（1. 跨工作区漏传 `workspace` 的确定性兜底路由 [T1]；2. `verify.changed-paths` 在隔离 Git worktree 下是否继续叠 `bash` 白名单正则还是改以 git dirty/untracked 为完备观测面 [T2 / Human Spec]）。
- **暂不把冗长反实验规则写进 LLM System Prompt**：遵循已证伪实验（+56.9% Token 膨胀），用物理脚本门禁与双会话分离替代规则灌水。

## 下一步（≤ 3 条）

1. **拍板《首份根因分诊单》两项裁决**（T1 跨仓库路由兜底 + T2/Spec `verify.changed-paths` 工作树观测面边界），获批后按对应档位执行修复与回归。
2. **跑一轮真实 `exploratory` 探索包**（`node scripts/polish-fast-loop.ts --pack=exploratory`），把真实口语/跨仓问题落进 `.artifacts/polish-ledger.json` 观察池。
3. **按需补 M2 双会话物理门禁脚本**：为 T2 问题落地“假设会话 + 独立反转验证会话 + `repro` 红/绿/撤回反转三态校验”的零提示词灌水执行器。
