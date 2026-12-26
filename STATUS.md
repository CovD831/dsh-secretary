# STATUS — dsh-secretary (`v3-pi-core` · v8.13 `[MECH-042]`–`[MECH-044]` 已验证)

> 更新日期：2026-12-27 ｜ 基线提交：`031d315`（`v3-pi-core`，含待提交 v8.13 改动）｜ 产物：`app/dist/` 与 `lib/` 已构建

## 当前基线（`[MECH-042]`–`[MECH-044]`）
- **`[MECH-042]` Tailscale 生态感知与跨机一键联动**：只读 `GET /api/mobile/tailscale`（`src/server/tailscale-probe.ts`）物理回环门控执行 `tailscale status --json`（严禁写命令/密钥透传/自动下载）；`TailscaleGuideCard.tsx` 在未安装/未登录态提供场景科普、防冲突避坑与官网/Homebrew 引导，运行态支持在线同网设备一键写入 `SSH` 连接器或 `A2A` 出站节点。
- **`[MECH-043]` Gitee/禅道预设、工单配方与 R0 防假绿沉淀**：`connectors/presets.ts` 扩充 `gitee` 与 `zentao`（默认 `Token` 请求头与 `/api.php/v1` 自动推导）；`src/runtime/workflows/builtin-recipes.ts` 新增 `ticket-to-pr` 通用交付配方（停在 H2 人工终审）；`deposits/verify-r0-anti-false-green/` 与 `isolated-verifier.ts` 落地 R0/防假绿门禁。
- **`[MECH-044]` `browser-check` 可视化红框验收图**：`src/runtime/browser-check-annotate.ts` 于隔离 `about:blank` Canvas 合成真彩 RGBA PNG（`#E11D48` DOM 红框、编号胶囊、`ENV + SHA + 异常计数` 深色底栏），`POST /api/browser-check` 支持按 `workspaceId` 自动解析 Git 短 SHA，`BrowserCheckBar.tsx` 默认勾选红框图证与自定义选择器。

## 未提交状态与实证真值（隔离 `DSH_HOME=$(mktemp -d)`）
- **工作树状态**：v8.13 改动、测试、`docs/MECHANISM-LEDGER.md` 与本文件尚未执行 `git commit`（留待老板核验提交）。
- **仓规 / 类型 / 构建**：`pnpm check:guards && pnpm typecheck && pnpm build && pnpm build:app` 退出码 `0`（`prodFiles=536 (90139 lines) | test+scripts=195 (52746 lines, 58.5%)`；`vite build` `1855 modules` `1.34s`）。
- **全量 Vitest**：`DSH_HOME=$(mktemp -d) npx vitest run` 退出码 `0` — **Test Files 184 passed (184) / Tests 910 passed (910)**（69.25s，零失败、零跳过）。

## 已证伪 / 明确不做项
- 拒绝内置 Tailscale 安装包下载器、代管 `tailscaled` 或接管 Exit Node 系统路由（避免 Gatekeeper/双 TUN 冲突与供应链责任）；拒绝自动合并主干、代点“测试通过”或自动关单。

## 下一步（≤ 3 条）
1. 在桌面 UI 打开「远程接入 → 局域网 / Tailscale」与工位「网页验真」条实机体验效果，并配置项目工作区专属 Gitee / 禅道只读连接器。
2. 审阅变更后按模块提交 v8.13 改动（`git commit -m "..." -- <显式路径>`）。
