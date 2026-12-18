# STATUS — dsh-secretary v7.0 (`v3-pi-core` · Quiet Atelier 静谧书房 + 入口归一化 + 默认暖炭暗色)

> 更新日期：2026-12-18 ｜ 当前分支：`v3-pi-core`（含未提交的 v7.0 Quiet Atelier 前端重塑与守卫测试；前序基线 `9a4dc57`）

## 当前基线

- **视觉与双模令牌（`DESIGN.md`、`app/index.html`、`app/src/styles/tokens.css`）**：
  - 彻底清除冷蓝死黑（`#0d0f12` / `#12151a` / `#c084fc`），首开默认 **深夜胡桃炭灰（Warm Charcoal Dark：`#161514` → `#1C1A18` → `#23201D` + 顶缘暖微光 `--highlight-top` + 柔象牙字 `#EFECE6`）**，与 `#201a18` 桃木像素工坊色温同频；顶栏一键切 **日光宣纸浅色（Atelier Paper Light：`#FAF9F6` / `#F3F1EC` / `#FFFFFF`）**。
  - 全 7 种叠加态经脚本与单测验证 **亮暗双模均满足 WCAG AA ≥ 4.5:1**（暗色 `muted@hoverSubtle = 4.82:1`，亮色 `4.84:1`）。
- **入口归一化与像素工坊余光感知（`App.tsx`、`Topbar.tsx`、`DiffDock.tsx`、`PixelStudioPane.tsx`、`DesktopSessionStage.tsx`、`TimelineList.tsx`）**：
  - 左栏传统 Session 列表**默认折叠**（`dsh.sidebar.collapsed` 默认 `true`，`⌘B` 随呼随隐），右侧 **像素工坊** 宽屏（`≥ 1024px`）默认展开，窄屏自动收起并在中屏补出项目卡片。
  - 空态中屏与悬浮输入台整体光学居中（`is-empty-home`，间距 `18px` 消灭 380px 空洞），移除 `Guard / Playbook / M1–M6` 说明书墙；像素工坊下方常驻你的真实项目直达行（`dsh-secretary`、`ohs-report`）。
  - **默认「简洁模式（Calm Mode）」**（`dsh.ui.advanced` 默认 `false`）：顶栏收口 ≤ 4 控件（工坊 / 待办铃铛 / 主题 / 设置），蜂群、赛马、远程屏幕与工作流配方退居治理弹窗右上角「简洁模式 / 高级工具已开」一键开关后。
- **自用库已清脏**：`~/.dsh-secretary-v3` 已打包备份（`~/.dsh-secretary-v3-backup-20261218.tar.gz`，`chmod 600`）并清空历史 E2E 垃圾，仅保留模型供应商（`providers: 1`）、Muse 安全卡与快捷命令，挂入 `dsh-secretary` + `ohs-report`。

## 验证真值与运行态

- **构建与类型检查**：`pnpm typecheck`、`pnpm --dir app exec tsc --noEmit`、`pnpm build:app`（`style-CTm7JwaW.css` 94.99 kB、`PixelStudioPane` 36.67 kB、`index` 948.11 kB）全部退出码 0。
- **全量回归**：`DSH_HOME=$(mktemp -d) npx vitest run` **86/86 测试文件、459/459 用例全绿（33.30s）**（含新增 `tests/v7-quiet-atelier.spec.ts` 4 项双模 WCAG/反模式/默认态守卫）。
- **隔离真浏览器多视口验收**：自研零污染隔离脚本（临时端口 + `mktemp` 状态目录 + 本机 Chrome CDP）**13/13 断言全绿**，覆盖 `1440×900` 暗/亮双模、展开侧栏、治理弹窗简洁/高级切换、`900×720` 窄屏自动折叠、`390×844` 移动端与零控制台错误，并完成 5 张真实截图逐张目视精修。
- **本机运行态**：`node lib/cli.js start` 已重启（PID `33231`，`http://127.0.0.1:4330`，`tasks: 0`，`providers: 1`），Ego Browser 标签页已刷新并交还。

## 下一步（≤ 3 条）

1. **现场体验 v7.0 并拍板提交**：切到已刷新的 `http://127.0.0.1:4330` 试一下暗/亮双模、右侧像素工坊点进 `dsh-secretary` / `ohs-report` 和右上角「设置 → 简洁模式/高级工具」；确认顺眼后提交这批 v7.0 改动。
2. **开始 7 天真实吃狗粮**：直接用这个干净工作台跑 `dsh-secretary` 与 `ohs-report` 的真实任务，记录哪一步交互卡手再针对性微调。
3. **远程接入收口（按需）**：若决定切 Tailscale 私网直连 Mac `4330`，可下线 `hknew` 公网中继维护。
