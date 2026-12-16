# STATUS — dsh-secretary v4 (`v3-pi-core` · Step 3.5 公网穿透与多机中继全通版)

> 更新日期：2026-12-16 ｜ 当前分支：`v3-pi-core`（合入 `swarm/wan-backend` @ `8461870`、`swarm/fleet-pwa-ui` @ `96a59e2`；Step 3 基线 `33ab224`；v2 回滚基线 `v2-superagent` @ `47d0a0b`）

## 当前基线

- **既有 v3/v4 护城河全量保留**：`@earendil-works/pi-coding-agent@1.8.0` 底座、物理零执行总秘、7 层 Git 记忆（M1–M6 + `git revert`）+ M0 事件脊、14 套 Deposit 与飞轮、唯一前端 `app/`（Vite 6 + React 19 + TS，严格 `style-src 'self'` CSP）、Direction A/B、Step 2 原生蜂群与 Step 3 手机 PWA 配对全量保留。
- **Step 3.5 公网穿透、WebSocket 与多设备 Relay Hub 后端（`swarm/wan-backend` + 收口加固）**：
  - 零依赖 RFC 6455 [ws-codec.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/ws-codec.ts)、事件 WS [events-ws.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/events-ws.ts)、9 头防伪造与双轨鉴权 [mobile-net.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/mobile-net.ts) / [mobile-auth.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/mobile-auth.ts)（CORS 禁设 `Allow-Credentials`）。
  - [cloudflared-tunnel.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/cloudflared-tunnel.ts)（Quick 瞬时 `429` 自动退避重试 3 次 + 脱敏 stderr 诊断 + Vault 托管 Named Tunnel）、[relay-hub.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/relay-hub.ts)、[relay-client.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/relay-client.ts)、[mobile-wan.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/mobile-wan.ts) 及 `secretary relay` CLI；测试 [v4-wan-multidevice.spec.ts](file:///Users/abab/Desktop/dsh-secretary/tests/v4-wan-multidevice.spec.ts)。
- **Step 3.5 Fleet 多机切换与公网连接面板 UI（`swarm/fleet-pwa-ui` + 收口加固）**：
  - [fleet-store.ts](file:///Users/abab/Desktop/dsh-secretary/app/src/lib/fleet-store.ts)、[types-mobile.ts](file:///Users/abab/Desktop/dsh-secretary/app/src/types-mobile.ts)、[MobileFleetDrawer.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/MobileFleetDrawer.tsx)、[MobileFleetAddForm.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/MobileFleetAddForm.tsx)、[MobileWanControls.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/governance/MobileWanControls.tsx)；[sse.ts](file:///Users/abab/Desktop/dsh-secretary/app/src/lib/sse.ts) WebSocket-First 流与 [useMobileAccess.ts](file:///Users/abab/Desktop/dsh-secretary/app/src/hooks/useMobileAccess.ts)（含失败闭锁与 `hashchange` 认领）。

## 验证真值与未提交状态

- **全仓 X-Ray 审计**：`src/**` + `app/src/**` 共 **307 个**产品 `.ts`/`.tsx` 文件，**307/307 ≤ 300 非空行**（`cloudflared-tunnel.ts` 210 行，`useMobileAccess.ts` 210 行，全仓最大 300 行）、**307/307 ≤ 15% 注释**、**0 个** `src -> app` 反向导入、`app/src/**` **0 内联 `style=` / 0 散落 raw hex**。
- **构建与全仓单测**：`pnpm typecheck`、`pnpm build:app`（1714 modules）、`pnpm build`（6 files / 1.91 MB）全绿；`npx vitest run --maxWorkers=2` **76/76 测试文件、413/413 用例全绿**。
- **Live Test A — 真实公网 `https://*.trycloudflare.com` 5G 扫码与 WSS 实测（`4330`）**：
  - `POST /api/mobile/tunnel` 启动公网隧道 `https://composed-match-overview-cookies.trycloudflare.com`；经真实 Cloudflare 边缘请求 `/api/threads` 返 `401 (mobileLocked: true)`，`/api/mobile/status`（配对前后均）返 `403`。
  - Headless Chrome（`390×844`）直连 `https://composed-match-overview-cookies.trycloudflare.com/#pair=...` 自动完成配对并擦除 `#pair=`、`wss://.../api/events/ws` 绿灯连通（`.conn-dot.is-open`）、5 页签 + Fleet 抽屉均 `scrollWidth === 390`，**0 console / page / CSP 错误**。
- **Live Test B — 2 节点 RelayHub + `390×844` 多机切换 E2E**：临时 `RelayHub` 挂载 `4330` 与隔离 `Node-B`（`云端测试节点-B`），完成 `Mac -> 云端测试节点-B -> Mac` 热切换与双机 WS 绿灯（0 错误），并清理全部临时进程。
- **交付态（`4330`）**：测试设备已全部吊销（`devices: []`），`providers: 1, tasks: 22` 保留；公网 Quick Tunnel 保持运行并已刷新 5 分钟配对码，老板打开 `http://127.0.0.1:4330` -> `手机` 即可 4G/5G 扫码接管。

## 已证伪 / 明确不做项

- **不放宽 `.json` 静态托管与 CORS 凭证**：保留 `leak.json -> 404` 不变式，且 CORS 响应永不设 `Access-Control-Allow-Credentials`。
- **禁止远程管理面越权**：携带 Cloudflare/Proxy/Relay 头即使持有有效 Bearer Token 访问 `/api/mobile/*` 等宿主管理接口亦恒返回 `403`。

## 下一步（≤ 5 条）

1. **真机 4G/5G 扫码体验**：打开 `http://127.0.0.1:4330` 点击顶部 `手机` 按钮，用手机 5G 网络直接扫码体验远程工位操控与对话。
2. **远程同步与分支清理（待老板确认后）**：推送 `v3-pi-core` 至远端并清理已合入的 `swarm/wan-*`、`swarm/fleet-*`、`swarm/step3-*` 等本地临时分支。
