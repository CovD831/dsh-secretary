# STATUS — dsh-secretary v7.9.7 (`v3-pi-core` · `mcode`/ACP + Phase 1 主链路融合)

> 更新日期：2026-12-21 ｜ 当前分支：`v3-pi-core`（工作区将随本轮收口提交）｜ 旧常驻进程：`127.0.0.1:4330`（PID `56506`，未重启）

## 当前基线（`v7.9.6` + Phase 1 已验收）
- **`mcode`/ACP 与执行器体验（`MECH-011` / `MECH-012` / `v7.9.6`）**：`AcpDirectDriver` 暖进程复用、Codex Seatbelt 去嵌套、跨 Harness 交接清旧模型路由、执行器三态与秒级握手测通（`POST /api/harnesses/:id/test`）及桌面 `ComposerHarnessMenu` 快切。
- **Phase 1 前端主链路融合**：
  - Calm Mode 升级为「零态隐身、活跃即现」（`calm-surface.ts`），总秘流新增 `WorkflowDraftBanner`（一键启用 / 跳转编辑器）。
  - 接入 `GET /api/doctor`：总秘冷启动/异常轻条 `DoctorHealthStrip`、设置页「体检 · 联网 · 巡检」`SettingsDoctorCard`，以及桌面工位报错行内自救条 `ThreadErrorRescueBar`。
  - 工位「待验收」标记与已阅追踪（`useThreadReviewState`）、像素工坊点击直达变更、非对话页保留 `LiveActivityBar` 及 Diff 批注返工横幅。

## 验证真值（隔离目录与独立端口，未触 `~/.dsh` 与 `.env`）
- **自动化全量门禁**：`DSH_HOME=$(mktemp -d) npx vitest run --maxWorkers=4` → **117 files / 600 passed (0 failed)**；`pnpm build:app && pnpm typecheck && pnpm build && pnpm check:guards` 退出码 `0`。
- **真实浏览器实机验收**（`ego-browser` + 隔离服务端 `127.0.0.1:4399`）：桌面 `1440×900` 深浅双主题 + 移动 `390×844` 零横向溢出、零 JS 报错/CSP 拦截；仅非对话页运行中 `LiveActivityBar` 因隔离环境未配真实密钥由单测覆盖。

## 下一步（≤ 3 条）
1. 推进 **Phase 2（把高频能力搬到指尖）**：工位底栏能力/审批与 Grants 胶囊、Skill `/` 补全、桌面快捷指令及上下文缓存水位。
2. 在工位「变更」页接入 `POST /api/browser-check`（截图与报错一键回传修复）。
3. 补齐后台任务 Diff 全宽审阅弹窗与全能 `⌘K` 直达（待审批 / Doctor / Skill / MCP）。
