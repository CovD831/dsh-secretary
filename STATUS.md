# STATUS — dsh-secretary v7.1 (`v3-pi-core` · Quiet Atelier 静谧书房 + P0/P1 运行时省 Token 提效)

> 更新日期：2026-12-18 ｜ 当前分支：`v3-pi-core`（含 v7.0 Quiet Atelier 提交 `78e71e4` + P0 工作区提速配置 + P1 运行时提效改造）

## 当前基线

- **v7.0 Quiet Atelier 前端重塑（`78e71e4`）**：
  - 默认首开 **深夜胡桃炭灰 Dark（`#161514` → `#1C1A18` → `#23201D` + 顶缘暖微光 + 柔象牙字 `#EFECE6`）**，顶栏一键切 **日光宣纸浅色 Light（`#FAF9F6`）**；亮暗双模全 7 叠加态 WCAG AA ≥ 4.5:1。
  - **入口归一化 + 默认简洁模式（Calm Mode）**：左栏传统 Session 列表默认折叠（`⌘B` 随呼随隐），右侧 **像素工坊** 宽屏默认常驻并直达 `dsh-secretary` / `ohs-report`；空态光学居中（间距 `18px`）；蜂群、赛马、远程屏幕与工作流配方收纳于治理弹窗右上角「简洁模式 / 高级工具已开」。
- **P0 工作区提速与并发配置（`~/.dsh-secretary-v3`）**：
  - 自用库已清脏（备份于 `~/.dsh-secretary-v3-backup-20261218.tar.gz`，`chmod 600`），保留模型供应商（`providers: 1`）、Muse 安全卡与快捷命令。
  - `dsh-secretary`：`cowPaths: ["node_modules", "app/node_modules"]`、`verifyCommands: ["pnpm typecheck", "pnpm --dir app exec tsc --noEmit"]`、`maxConcurrentCoding: 2`。
  - `ohs-report`：`cowPaths: ["frontend/node_modules"]`、`verifyCommands: ["PYTHONPATH=src /Users/abab/Desktop/ohs-report/.venv/bin/python -m unittest discover -s tests"]`、`maxConcurrentCoding: 2`。
- **P1 运行时省 Token 与质量提效（`src/runtime/worker-context.ts`、`worker-pi-exec.ts`、`direct-threads/pi-driver.ts`）**：
  - 双水位旧工具输出遮罩由 `180K/260K` 校准至 `60K/120K` 字符（保留最近 6 条消息、按 6 条批量冻结以保护 KV Cache），并抽为共享 `createContextMaskExtension()` 同时接入后台 Worker 与直连 `PiDirectDriver`。
  - 新增 `createBudgetedSearchToolDefinitions()` 给 `grep` / `find` 加上预算上限（只读 `80 行 / 8KB`、编码 `120 行 / 12KB`），双轨全面接入，防宽泛搜索灌爆上下文。
  - 直连 `PiDirectDriver` 会话创建时静态注入该工作区 M3 踩坑提醒（`buildWorkspacePitfallAppend`，≤ 1.2KB，零缓存失效率）。
  - 后台 Worker 接入 `resolveAdaptiveThinkingLevel()`：显式 `effort` > 角色配置 > 只读 `low` / 单文件小修 `low` / 默认编码 `medium` / 跨模块重构与并发安全 `high`，减少浅思考返工。

## 验证真值与运行态

- **构建与静态红线**：`pnpm typecheck`、`pnpm --dir app exec tsc --noEmit`、`pnpm build:app`、`pnpm build` 全部退出码 `0`；P1 三个改动文件均 ≤ 294 非空行、注释 ≤ 2.5%。
- **全量回归**：`DSH_HOME=$(mktemp -d) npx vitest run` **87/87 测试文件、464/464 用例全绿（35.90s）**（含 `tests/v7-quiet-atelier.spec.ts` 与 `tests/v7-runtime-efficiency.spec.ts`）。
- **隔离真浏览器多视口验收**：自研零污染隔离脚本（临时端口 + `mktemp` + 本机 Chrome CDP）**13/13 断言全绿**。
- **本机服务**：`node lib/cli.js start` 已重启加载最新构建（PID `70442`，`http://127.0.0.1:4330`，`tasks: 0`，`providers: 1`），Ego Browser 标签页已刷新并交还。

## 下一步（≤ 3 条）

1. **在「设置 → 模型与路由」配齐快慢双模型槽位**：把 `fastWorker` 和 `distiller` 指给极速便宜模型、`codingWorker` 和 `diffReview` 留给强模型，立刻把日常任务账单再砍一半。
2. **启动 7 天真实吃狗粮**：直接用这个干净工作台推进 `dsh-secretary` 与 `ohs-report` 的真实需求，拿真实摩擦驱动下一次迭代。
3. **远程私网接入（按需）**：切 Tailscale 私网直连 Mac `4330` 后可下线 `hknew` 公网中继。
