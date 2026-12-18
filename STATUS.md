# STATUS — dsh-secretary v7.1 (`v3-pi-core` · Quiet Atelier 静谧书房 + 零摩擦新建 + P0/P1 提效)

> 更新日期：2026-12-18 ｜ 当前分支：`v3-pi-core`（含 v7.0 Quiet Atelier `78e71e4` + P1 提效 `5f020e2` + 像素工坊去冗余与一键零弹窗新建）

## 当前基线

- **v7.0/v7.1 Quiet Atelier 归一化前端**：
  - 默认首开 **深夜胡桃炭灰 Dark（`#161514` → `#1C1A18` → `#23201D` + 顶缘暖微光 + 柔象牙字 `#EFECE6`）**，顶栏一键切 **日光宣纸浅色 Light（`#FAF9F6`）**；亮暗双模全 7 叠加态 WCAG AA ≥ 4.5:1。
  - **归一化主入口 + 安静像素工坊**：总秘统一负责派发与命名会话；空闲时右侧像素工坊与主舞台均**零静态项目手建列表**，仅在有活跃工位时展示对应活跃直达行；左栏默认折叠（`⌘B` 呼出），蜂群/赛马/远程屏幕/配方默认收在「简洁模式」开关后。
  - **侧栏一键零弹窗新建**：点击侧栏 `+ 新建` 或仓库 `+` 直接创建并切入空白会话（默认标题 `${ws.id} · 新对话`），发第一条消息自动按内容重命名；高阶参数配置收在 `+ ▾` 下拉的「自定义新建…」。
- **P0 工作区提速与并发配置（`~/.dsh-secretary-v3`）**：
  - 自用库已清脏（备份于 `~/.dsh-secretary-v3-backup-20261218.tar.gz`，`chmod 600`），保留模型供应商（`providers: 1`）、Muse 安全卡与快捷命令。
  - `dsh-secretary`（`cowPaths: ["node_modules", "app/node_modules"]`，`verifyCommands` 跑前后端 `tsc`，`maxConcurrentCoding: 2`）与 `ohs-report`（`cowPaths: ["frontend/node_modules"]`，`maxConcurrentCoding: 2`）。
- **P1 运行时省 Token 与质量提效（`src/runtime/worker-context.ts`、`worker-pi-exec.ts`、`direct-threads/pi-driver.ts`）**：
  - 双水位工具遮罩校准至 `60K/120K`（保留近 6 条、每 6 条批冻结保 KV Cache），双轨复用 `createContextMaskExtension()`。
  - `grep` / `find` 预算限幅（只读 `80 行/8KB`、编码 `120 行/12KB`）；直连线程启动静态注入工作区 M3 踩坑（≤ 1.2KB）；后台 Worker 接入 `resolveAdaptiveThinkingLevel()` 按任务复杂度自适应 `low/medium/high`。

## 验证真值与运行态

- **构建与静态红线**：`pnpm typecheck`、`pnpm --dir app exec tsc --noEmit`、`pnpm build:app`、`pnpm build` 全部退出码 `0`；改动的全部产品文件严格满足 ≤ 300 非空行与零内联样式红线。
- **全量回归**：`DSH_HOME=$(mktemp -d) npx vitest run` **87/87 测试文件、465/465 用例全绿（33.59s）**（含 `tests/v7-quiet-atelier.spec.ts` 新增零标题创建与首条消息自动命名单测）。
- **隔离真浏览器多视口验收**：独立临时端口 + `mktemp` + 本机 Chrome CDP **14/14 断言全绿**，覆盖空闲静默工坊、一键零弹窗 `+ 新建`、亮暗切换、简洁/高级模式与 390px 移动端，并已完成截图人工复检。
- **本机服务**：`node lib/cli.js start` 已重启加载最新构建（PID `30119`，`http://127.0.0.1:4330`，`tasks: 0`，`providers: 1`），Ego Browser 标签页已刷新交还。

## 下一步（≤ 3 条）

1. **在「设置 → 模型与路由」配齐快慢双模型槽位**：把 `fastWorker` / `distiller` 指给极速便宜模型、`codingWorker` / `diffReview` 留给强模型，立刻再降一截日常账单。
2. **启动真实吃狗粮**：直接从总秘主入口下达 `dsh-secretary` / `ohs-report` 的真实需求，拿真实体验摩擦驱动下一轮小步迭代。
3. **远程私网接入（按需）**：切 Tailscale 私网直连 Mac `4330` 后可下线 `hknew` 公网中继。
