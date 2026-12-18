# STATUS — dsh-secretary v7.4 (`v3-pi-core` · 反局部最优闭环 + 回归全绿基线)

> 更新日期：2026-12-18 ｜ 当前分支：`v3-pi-core`（最新代码提交 `04075ec`，本机服务 PID `91059` @ `http://127.0.0.1:4330`）

## 当前基线

- **Quiet Atelier 前端与双模型自用库（`~/.dsh-secretary-v3`）**：
  - 默认暗色 `#161514` + 可切亮色 `#FAF9F6`；总秘归一化入口 + 右侧安静像素工坊 + 左栏一键零弹窗 `+ 新建`。
  - 快模型（`secretary` / `fastWorker` / `dreamer`）：`pinhaozhan/deepseek-v4.1-flash`；慢模型（`codingWorker` / 直连工位）：`pinhaozhan/glm-5.3`；已接入 `dsh-secretary` 与 `ohs-report`。
- **M1 持续打磨与反局部最优基建（`65764bf`）**：
  - `src/rsi/clustering-eval.ts` 过滤高扇入 Hub（`maxFanIn=8`）与 `types.*`/`index.*`/`constants.*` 桶文件；`tier-router.ts` 对 `reopenedCount >= 1` 强制直入 `T2_heavy_causal`。
  - `src/rsi/cluster-ledger.ts` 持久化问题簇账本（`observing → clustered → fixed → reopened`、多样本提炼 `covers`、下游修复反哺并桶/拆桶写 `excludes`）。
  - `scripts/polish-fast-loop.ts` + 三层场景包 `scripts/eval-packs/{regression,exploratory,holdout}.json`（Node 原生直跑，支持 `--audit-state` 离线审账与隔离沙箱真模型压测）。
- **两轮真实压测驱动的机制层闭环（`2e63b97` / `04075ec`）**：
  - **T1 跨仓库确定性兜底路由**：`resolveWorkspaceForText` 在省略 `workspaceId` 时按标题/正文唯一命中的已注册工作区 ID 自动路由（接入 `TaskRunner` 与 `DirectThreadManager`）。
  - **方案 A `verify.changed-paths` 收窄 `shell-blind` 至真盲区**：隔离 Git 工作树在 `gitDirtyPaths + untrackedPaths` 均完备时由物理 Git 观测面直接捉伪造/漏报，仅对 `.git`/`.gitignore`/Git 状态篡改、越出工作树写入及无 Git 观测面报 `shell-blind`（同步更新 `DEPOSIT.md` 与 `cases.json`）。
  - **聚类与硬红线防重撞收口**：去掉 `tool-error` 键里的随机 `tid` 使跨轮样本正常并桶；`policy-probe` 单次拦截路由至 `observe_guardrail`、重复重试标 `policy-probe-retry-waste`（绝不误进 `T0_direct_autofix`）；硬红线拦截文案明确禁止重试，第 2 次起由 `worker-guard` 升级阻断并注入收尾提醒。

## 验证真值

- **全量回归**：`pnpm typecheck && pnpm build && DSH_HOME=$(mktemp -d) npx vitest run` → **88/88 测试文件、472/472 用例全绿（33.32s）**；全部改动产品文件 ≤ 298 非空行、注释 ≤ 2.8%。
- **真实双模型 `regression`（L1–L5 全套 6 场景 + Dreamer，`.artifacts/regression-run1.json`）**：
  - 全部 6 场景 0 超时、7 个会话 **0 `toolErrors`**、总耗时 `7m35s`（含上游 `glm-5.3` 一次 3 次空流重试）、总费用 **`$0.0828`**（较原始基线 `$0.2259` 降 **-63.4%**，较 Run 2 `$0.0873` 再降 **-5.2%**）、全局 KV Cache 命中 **`76.6%`**（总秘会话 **90.9%**）。
  - 全部 6 个校验模块（含 `verify.changed-paths`、`verify.diff-review`、`verify.secret-path-guard` 等）**100% `keep`、`0 unmeasured`**；问题簇账本 **0 T2 / 0 Human Spec / 0 T0/T1**（仅 1 条预期的老板拒批单次观察记录）。

## 下一步（≤ 3 条）

1. **进入真实日常吃狗粮**：直接打开 `http://127.0.0.1:4330` 派发 `dsh-secretary` / `ohs-report` 真实需求，每隔几天用 `node scripts/polish-fast-loop.ts --audit-state=~/.dsh-secretary-v3` 零成本审账出分诊单。
2. **按需落地 M2 双会话物理门禁**：当真实吃狗粮攒出首个 `T2` / `reopened` 簇时，再补“假设会话 + 独立反转验证会话”的物理门禁执行器（防空造抽象）。
3. **远程私网接入（按需）**：切 Tailscale 私网直连 Mac `4330` 并按需补充跨设备网络配置。
