# STATUS — dsh-secretary v5.0 (`v3-pi-core` · Orca Modern ADE 桌面与移动一体化工作台)

> 更新日期：2026-12-17 ｜ 当前分支：`v3-pi-core`（合入 `swarm-v5-tokens-chat-f8238544`、`swarm-v5-desktop-ade-a5e3f2e9`、`swarm-v5-mobile-orca-29fb54a3`；前序基线 `419f340`）

## 当前基线

- **Orca Modern Neutral 冻结令牌与合规修补（`app/src/styles/tokens.css`、`DESIGN.md`）**：
  - Studio Zinc Light / Obsidian Carbon Dark 双主题（`--bg-desk` `#ffffff` / `#0d0f12`、`--cta-bg` `#18181b` / `#f4f4f5`、`--bg-backdrop`），全量通过 WCAG AA（≥ 4.5:1）对比度（`--ink-muted` `#5b6b82` / `#8492a6`、`--sage` `#047857`、`--brass` `#b45309`）。
  - 彻底清除 `app/` 源码与构建产物中全部旧暖褐/米黄硬编码残留（`grep` 校验 0 命中），全前端严守 `style-src 'self'` CSP（零内联 `style=`）。
- **桌面端 3-Zone ADE + 会内四视图（`app/src/components/DesktopSessionStage.tsx`、`Topbar.tsx`、`ThreadSidebar.tsx`、`WorkspaceFilesPane.tsx`、`RichComposer.tsx`）**：
  - 42px 极简顶栏居中分段切换 **`对话 | 变更 | 文件 | 持续验收`**，256px 左侧导轨集成 `[+ 新建 ▾]` 分裂按钮与工作区折叠，按需右侧 Split Dock 支持左侧拖宽（守住中间 ≥ 320px）。
  - 无边框对话画布、单行静默工具/思考轨迹（Disclosure Hold 防跳变）与统一悬浮输入台（`{harnessLabel} ▾` 执行器快选、`@` 文件、`/` 命令、贴图与语音听写）。
- **移动端 Orca 单手 PWA（`app/src/components/mobile/*`、`useVisualViewportLock.ts`、`app/src/styles/mobile.css`）**：
  - `useVisualViewportLock` 锁定 `--vvh`/`--vv-top`，所有底部弹层（`.mob-sheet-backdrop`）随虚拟键盘顶起；`.mob-ta-grow` 修复长 URL 换行不撑破网格，`.mob-file-editor` 保持 `1rem` 防 iOS 自动缩放。
  - L1 三标签（`会话 | 待办与蜂群 | 主机与设置`）+ 底部快速指令栏；L2 三视图（`对话 | 变更 | 文件`）+ 精简工具栏胶囊（总秘态显示 `'总秘'` 且仅工作区线程显示 `@ 文件`）。
- **既有 v3/v4 护城河全量保留**：`@earendil-works/pi-coding-agent@1.8.0`、物理零执行总秘、7 层 Git 记忆 + M0 事件脊、四形态安全卡与原生蜂群。

## 验证真值与交付态

- **体量与红线审计**：`src/` + `app/src/` 共 **312 个** `.ts`/`.tsx` 产品文件，**312/312 ≤ 300 非空物理行且 ≤ 15% 注释**；`app/` 源码及 `app/dist/` 零旧暖褐残留。
- **类型检查、构建与全量单测**：`pnpm typecheck`、`pnpm --dir app exec tsc --noEmit`、`pnpm build:app`（`style-CAwmojI5.css` + `index-QdmeAWKk.js`）、`pnpm build`（含 `lib/relay.js`）全绿；`npx vitest run` **78/78 测试文件、422/422 用例全绿（31.72s）**。
- **本机与 `hknew` 公网中继同步（`https://43-248-10-39.sslip.io`）**：
  - 本机 `http://127.0.0.1:4330/` 已实时提供新构建 `index.html`（`theme-color: #ffffff`、`index-QdmeAWKk.js`、`style-CAwmojI5.css`），已配对真机设备 `mob_105d68df4d14` 完整保留未吊销。
  - 已通过 `bash scripts/deploy-hk-relay.sh hknew` 同步 `lib/relay.js` 与 `app/dist/` 至 `hknew`（`dsh-relay` 与 `nginx` 均 `active`）；直连 `43.248.10.39` 校验 `https://43-248-10-39.sslip.io/` 与 `/api/relay/info` 返回新资源与 `isRelayHub: true`。
  - 注：当前本机 `dig 43-248-10-39.sslip.io` 被本地 TUN 虚拟网卡（`utun5`）解析为 `198.18.0.21` 且经该代理链路握手断开，故本机 `4330` `relay.state` 暂报 `error`（远端服务本身正常）。

## 已证伪 / 明确不做项

- **单行文本域网格防撑破**：`.mob-ta-grow` 显式锁定 `grid-template-columns: minmax(0, 1fr)` 并配合 `overflow-wrap: anywhere`，避免超长无空格 URL 撑宽网格裁切输入区。
- **截断大文件禁开编辑**：`MobileFilesSheet` 对 >256KB 截断文本隐藏 `编辑` 按钮并拦截保存，防止误写覆盖磁盘大文件。

## 下一步（≤ 5 条）

1. **检查本机代理/TUN 规则**：恢复或直连放行 `43-248-10-39.sslip.io`（避开 `198.18.0.21` 断连节点），确认 `http://127.0.0.1:4330/api/mobile/status` 的 `relay.state` 自动重连回 `connected`。
2. **真机与桌面端验收**：刷新桌面端与手机 PWA（`https://43-248-10-39.sslip.io`），检验 Light/Dark 对比度、桌面会内四视图、Split Dock 与手机键盘弹层表现。
3. **分支清理（待老板确认后）**：推送 `v3-pi-core` 并清理已合入的 `swarm-v5-*` / `swarm/*` 临时分支。
