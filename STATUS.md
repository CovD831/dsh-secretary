# STATUS — dsh-secretary v7.9.3 (`v3-pi-core` · Wave 5.1 尾项与 T2 跨层泄露收口)

> 更新日期：2026-12-20 ｜ 当前分支：`v3-pi-core`（`c4b8f09` → `dc5ef39` → `904da4e`；本地 `:4330` 守护进程 PID `42048` 已基于最新构建重启生效）

## 当前基线

- **Dreamer M3→M1/M2 跨层门禁收紧（`904da4e` · `MECH-007` 强化）**：
  - [`src/memory/dreamer.ts`](src/memory/dreamer.ts) 先执行已知工作区解析与未知/`default` M3→`m1` 降级，再调用 [`src/memory/dreamer-helpers.ts`](src/memory/dreamer-helpers.ts) 的 `shouldDropGlobalCrossLayerLeak` 对 `m1/m2` 双层拦截；结合 `directM3` 逐字/双字重叠率与中文项目/规矩词特征，不依赖目录英文别名即可阻断工作区规则与作废陈述逃逸到全局 `m1/` 或 `m2/profile.md`。同步在 [`dreamer-llm.ts`](src/memory/dreamer-llm.ts) 提示词明确 `m1/m3` 边界。
- **Wave 5.1 3 项 UI 人话尾项收敛（`904da4e`）**：
  - 为全部 14 个内置 [`deposits/*/DEPOSIT.md`](deposits/verify-changed-paths/DEPOSIT.md) 补齐中文一级 `# 标题`，简洁模式默认展示中文名，`详情` / 高级模式保留原始 ID。
  - [`RulingDock.tsx`](app/src/components/composer/RulingDock.tsx) 复用 `stripInlineMarkdown` 并清除残余 `**`，消除工作流门禁摘要字面粗体符。
  - [`MemoryTab.tsx`](app/src/components/governance/MemoryTab.tsx)（保持 `<= 295` 非空行红线）新增 `renderStatement` 将 `` `...` `` 渲染为行内 `<code>` 并剥离 `**`。

## 验证真值

- **守卫、构建与全量单测（`904da4e` 同源产物）**：`pnpm check:guards` 通过（`prodFiles=377 / 61315 行`，`test+scripts=54.4%`）；`pnpm build:app && pnpm typecheck && pnpm build` 退出码 `0`；`DSH_HOME=$(mktemp -d) npx vitest run` **112/112 文件、576/576 用例全过（0 失败、0 跳过）**。
- **分诊回写与 `:4330` 线上核验**：`swarm-dogfood-harness.ts record-fix` 已核销 4 项 Wave 5.1 问题簇（`activeBuckets=21`）；`http://127.0.0.1:4330` 运行健康（PID `42048`），`/api/modules` 实测 `14/14` 内置沉淀包全部返回干净中文标题且零加载报错。

## 明确不做项

- `triage` 中 `ohs-report` 外部样本仓环境缺失失败簇不在本仓强改或洗白；未触碰 `~/.dsh` 与远端 `git push`。

## 下一步（≤ 3 条）

1. **按需跑一次轻量真机验证（Dreamer M1 防逃逸 + 治理弹窗三处文案）**或直接进入日常真实使用观察。
2. **确认符合预期后执行远端分支推送（`v3-pi-core`）**。
3. **如需自动化回归历史问题，可在 [`scripts/swarm-dogfood-harness.ts`](scripts/swarm-dogfood-harness.ts) 增补 `--seed-commit=<sha>` 历史盲测播种器**。
