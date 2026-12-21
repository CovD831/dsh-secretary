# STATUS — dsh-secretary v7.9.8 (`v3-pi-core` · Phase 2 指尖能力与网页验真闭环)

> 更新日期：2026-12-21 ｜ 当前分支：`v3-pi-core`（基于 `0903f1e`，工作区含未提交 Phase 2 改动）｜ 旧常驻进程：`127.0.0.1:4330`（PID `56506`，未重启）

## 当前基线与未提交状态
- **已提交基线（`0903f1e`）**：`mcode`/ACP 驱动与三态测通 + Phase 1 主链路融合（经隔离 Chromium 与全量单测验收）。
- **未提交 Phase 2（纯前端闭环，未改后端契约）**：
  - **工位指尖能力与水印**：`ComposerCapabilityMenu`（切换 `smart-auto/always-ask/full-trust`、撤销 Grants、启停 Skills/MCP 并深链治理弹窗）、`composer-commands` 已启用 Skills `/skill:<name>` 补全、`DesktopQuickCommandsPopover` 桌面快捷指令与只读命令直跑、`ContextTelemetryChip` 累计/缓存命中率水印与 80% 预警。
  - **变更页网页验真**：`BrowserCheckBar` 接入 `POST /api/browser-check`（记住各工作区预览地址、截图灯箱与 `pass/fail/unmeasured` 诊断，一键带报错发回工位修复）。
  - **后台任务全宽 Diff & 全能 `⌘K`**：`TaskDetailPanel` 支持「全宽审阅」大弹窗（`Esc` 收回，单实例不重拉）；`CmdKModal` 纳入待审批、Doctor、Skills、MCP 并经 `gov-deep-link` 直达子页签。

## 验证真值（隔离目录与临时服务，未触 `~/.dsh` 与 `.env`）
- **构建与守卫**：`pnpm build:app && pnpm typecheck && pnpm build && pnpm check:guards` 退出码 `0`（`prodFiles=401 (65355 lines)`, `test+scripts=128 (35871 lines, 54.9%)`）。
- **全仓单测**：`DSH_HOME=$(mktemp -d) npx vitest run --maxWorkers=4` → **118 files / 607 passed (0 failed)**（含 `tests/v79-phase2-fingertip-ux.spec.ts` 7 条及全部行上限/守卫用例）。
- **真实浏览器实机验收**（`ego-browser` + 隔离 `127.0.0.1:4399` & 预览桩 `4398`）：深浅双主题验证能力微胶囊、`/skill:qa-demo-skill` 补全、桌面快捷指令直跑与引用、无头 Chrome `BrowserCheckBar` 截图与报错回传及 `⌘K` 深链直达（`0` JS/CSP 报错，并顺手修掉快捷指令浮层嵌套滚动/裁切）；`TaskDetailPanel` 全宽 Diff、Grants 撤销与 `ContextTelemetryChip` 高占用分支由 JSDOM 单测覆盖。

## 下一步（≤ 3 条）
1. 按显式路径收口提交当前 **Phase 2** 改动到 `v3-pi-core`。
2. 决定是否继续推进 **Phase 3（像素工坊原地轻量审批/合并与蜂群大屏总览、`MemoryWhisper` 加锁与 Diff 单文件已阅 `✓`）**，或先重启本地服务体验前两批全部成果。
