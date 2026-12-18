# STATUS — dsh-secretary v7.2 (`v3-pi-core` · Quiet Atelier + 轨迹驱动 P0/P1 闭环提效)

> 更新日期：2026-12-18 ｜ 当前分支：`v3-pi-core`（最新提交 `805baea`，本机服务 PID `77141`）

## 当前基线

- **v7.0/v7.1 Quiet Atelier 归一化前端（`78e71e4` / `51a78d0`）**：
  - 默认 **深夜胡桃炭灰 Dark（`#161514`）**，一键切 **日光宣纸浅色 Light（`#FAF9F6`）**，全 7 叠加态 WCAG AA ≥ 4.5:1。
  - 总秘归一化主入口 + 宽屏右侧安静像素工坊（空闲零静态手建列表）+ 折叠左栏一键零弹窗 `+ 新建`（首条消息自动命名）。
- **本机快慢双模型与干净自用库（`~/.dsh-secretary-v3`）**：
  - `secretary` / `fastWorker` / `dreamer` → `pinhaozhan/deepseek-v4.1-flash`；`codingWorker` / 直连工位 → `pinhaozhan/glm-5.3`（双模型均探活 HTTP 200）。
  - 已配置 `dsh-secretary` 与 `ohs-report` 真实工作区（含 `cowPaths`、`verifyCommands`、`maxConcurrentCoding: 2`）；保留安全卡与模型配置。
- **直连工位 M0 证据指针 + P0/P1 真实轨迹调优（`0d953fd` / `805baea`）**：
  - `thread.turn_ended` / `usage.recorded` 挂载 `session:<id>` 证据指针，`sop-miner` 与 `/api/eval/capture` 全面兼容直连工位与后台任务。
  - 修复 `pnpm` v11 在 Seatbelt worktree 沙箱重建 `node_modules`（`pnpm_config_verify_deps_before_run=false`）。
  - 修复 `work-item-acceptance` 对静态类型检查（`tsc`/`typecheck`/`lint`/`build`）误判 `non_discriminative`、`verify.changed-paths` 对纯验证 `bash` 误判 `shell-blind`、以及 RSI 账本/聚类把 `verify.diff-review` 的 `observe` 跳过误算故障。
  - 修复老板拒绝审批后 `worker-guard` 继续空转与无改动跑验证命令；遮罩软/硬水位回校至 `120K/220K` 保护 KV Cache；只读放行 `.env.example`/`.env.sample`/`.env.template` 并附总行数提示；总秘回复去内部随机 ID。

## 验证真值与实测前后对比

- **全量回归**：`pnpm typecheck && pnpm build && DSH_HOME=$(mktemp -d) npx vitest run` **87/87 测试文件、467/467 用例全绿（34.31s）**；全部修改文件 ≤ 298 非空行。
- **隔离 L1–L5 真实用户链路复测（`0d953fd` → `805baea`）**：
  - 全套耗时 `8m44s → 6m14s`（**-29%**），总费用 `$0.2259 → $0.0873`（**-61.4%**）。
  - L3 编码任务（`glm-5.3`）从 `failed` 转 `completed`，KV Cache 命中率 **`9.7% → 80.9%`**，单次费用 **`$0.1388 → $0.0325`（-76.6%）**。
  - L4 直连工位缓存命中 **`34.1% → 74.0%`**，M0 证据指针 `ticket 4/4` + `thread 1/1` 全覆盖，RSI 账本 `verify.diff-review` 转 `keep` 并提炼 2 份 SOP 草案，总秘内部 ID 泄露归零。

## 下一步（≤ 3 条）

1. **补齐第二轮复测抓出的 2 个小微调**：在总秘系统上下文显式列出已注册工作区 ID（防跨仓库漏传 `workspace` 被 Dreamer 误记假踩坑），以及在 `verify.changed-paths` 纯验证命令白名单支持安全 `cd <subdir>` 前缀。
2. **启动日常真实吃狗粮**：直接刷新 `http://127.0.0.1:4330` 用这套快慢双模型工作台推进 `dsh-secretary` 与 `ohs-report` 的真实需求。
3. **远程私网接入（按需）**：切 Tailscale 私网直连 Mac `4330` 后可下线公网中继。
