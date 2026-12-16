# STATUS — dsh-secretary v4 (`v3-pi-core` · Step 5 Orca 级双层移动指挥台与实时工作区探索)

> 更新日期：2026-12-17 ｜ 当前分支：`v3-pi-core`（合入 `swarm/orca-mob-backend` @ `a336251`、`swarm/orca-mob-ui` @ `31a35c3`；前序基线 `0124249`；v2 回滚基线 `v2-superagent` @ `47d0a0b`）

## 当前基线

- **既有 v3/v4 护城河全量保留**：`@earendil-works/pi-coding-agent@1.8.0` 底座、物理零执行总秘、7 层 Git 记忆 + M0 事件脊、14 套 Deposit 与飞轮、四形态安全卡（`http | ssh | token | tls`）、唯一前端 `app/`（Vite 6 + React 19 + TS，严格 `style-src 'self'` CSP）、原生蜂群、应用内扫码与 PWA 全量保留。
- **Step 5A 后端工作区浏览器 / Git 提交 / 双向快捷指令（`src/runtime/workspace-explorer.ts`、`src/server/v4-mobile-workspace-routes.ts`）**：
  - `resolveSafeWorkspacePath` 严格 `realpathSync` 根隔离，拦截 `..`/`\0`/前导 `-`/`.git*`/敏感凭据文件及读写符号链接逃逸（`403`）；`?raw=1` 强制 `nosniff` + `Content-Security-Policy: default-src 'none'; media-src 'self'; img-src 'self'; sandbox`。
  - `/api/workspaces/:wsId/{tree,file,git-status,git-stage,git-commit}`（`threadId` 严格校对 `th.workspaceId === wsId`，写入记录 M0 `workspace.file_saved` / `workspace.git_committed`）。
  - `/api/quick-commands{,/:id,/:id/run}` 持久化于 `v4-quick-commands`（预置 4 条），直跑严格复用 `isReadonlySshCommand` fail-closed 白名单与 `runSandboxedPrecheck`。
- **Step 5B Orca 级双层移动 UI（`app/src/components/mobile/`、`app/src/styles/mobile.css`）**：
  - Level 1 4-Tab（`会话 | 待办 | 蜂群 | 主机`）：`总秘频道` 置顶、3 桶会话分诊（`需我拍板 / 运行中 / 空闲与已完成`）、精简卡片无桌面底部栏泄漏，桌面端 `> 768px` 三栏完整不变。
  - Level 2 全屏会话（隐藏底部 TabBar）：紧凑顶栏（`←` / `Diff` / `文件` / `⋯`）、`MobileComposer`（`🎛` 模型与推理强度切换、`⚡ 快捷指令`、`@ 选文件`、`[+]` 工具盘、`[🎙]` 端侧语音听写与卸载清理、`[↑]` 发送）、`MobileSourceSheet`（Git 暂存提交 + 单栏手风琴 Diff + 单文件返工）与 `MobileFilesSheet`（目录树、Blob 媒体预览、代码查看与限截断保护编辑）。

## 验证真值与交付态

- **全仓 X-Ray 审计**：`src/`（227）+ `app/src/`（102）共 **329 个** `.ts`/`.tsx` 文件，**329/329 ≤ 300 非空行且 ≤ 15% 注释**、**0** `src -> app` TS 导入、**0** `tokens.css` 外 raw `#hex`、**0** JSX 内联 `style=`。
- **构建与全量单测**：`pnpm build:app`（1732 modules，`index-BR3AUmpb.js` + `style-COS4iWDU.css`）、`pnpm typecheck`、`pnpm build` 全绿；`npx vitest run --maxWorkers=2` **78/78 测试文件、422/422 用例全绿**。
- **Headless Chrome `390×844` + `1280×860` 实机渲染巡检**：全部 6 视图 `scrollWidth === 390`（桌面 `1280`），0 console errors、0 page exceptions、0 CSP 错误。
- **Live `hknew` 公网 HTTPS 中继同步（`https://43-248-10-39.sslip.io`）**：
  - 已运行 `bash scripts/deploy-hk-relay.sh hknew` 更新 `/opt/dsh-relay/`；`en1` 直连校验 `CovDdeMac-mini.local` `online: true`，首页精准引用新构建 `index-BR3AUmpb.js` / `style-COS4iWDU.css`。
  - 本机 `4330`（`pid=93482`）已重启并保持 `relay.state: "connected"`，**完整保留老板已配对真机设备（`mob_105d68df4d14`），未吊销**。

## 已证伪 / 明确不做项

- **截断文件禁开编辑**：`MobileFilesSheet` 对 >256KB 截断文本隐藏 `编辑` 按钮并拦截保存，杜绝误截断覆盖磁盘大文件。
- **手风琴折叠防回弹**：`MobileSourceSheet` 仅首次加载自动展开首个 Diff 文件，不因 `expandedPath` 变化重拉接口。

## 下一步（≤ 5 条）

1. **真机直连验收**：老板手机无需重新扫码，直接刷新或重开桌面 PWA `https://43-248-10-39.sslip.io` 即可体验 Orca 双层移动 UI、语音口述、快捷指令与代码/Diff 浏览。
2. **远端同步与分支清理（待老板确认后）**：推送 `v3-pi-core` 至远端，并清理已合入的 `swarm/*` 临时分支。
