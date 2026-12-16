# STATUS — dsh-secretary v4 (`v3-pi-core` · Step 3.5 公网穿透与多机中继合入版)

> 更新日期：2026-12-16 ｜ 当前分支：`v3-pi-core`（合入 `swarm/wan-backend` @ `8461870`、`swarm/fleet-pwa-ui` @ `96a59e2`；Step 3 基线 `33ab224`；v2 回滚基线 `v2-superagent` @ `47d0a0b`）

## 当前基线

- **既有 v3/v4 护城河全量保留**：`@earendil-works/pi-coding-agent@1.8.0` 底座、物理零执行总秘、7 层 Git 记忆（M1–M6 + `git revert`）+ M0 事件脊、14 套 Deposit 与飞轮、唯一前端 `app/`（Vite 6 + React 19 + TS，严格 `style-src 'self'` CSP）、Direction A/B、Step 2 原生蜂群与 Step 3 手机 PWA 配对全量保留。
- **Step 3.5 公网穿透、WebSocket 与多设备 Relay Hub 后端（`swarm/wan-backend` @ `8461870`）**：
  - 新增零依赖 RFC 6455 [ws-codec.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/ws-codec.ts)、实时事件 WebSocket [events-ws.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/events-ws.ts)、代理头防伪造与双轨鉴权 [mobile-net.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/mobile-net.ts) / [mobile-auth.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/mobile-auth.ts)（拒绝 9 种代理/隧道/中继头伪造回环；Bearer + 同源 Cookie 双轨，CORS 禁设 `Allow-Credentials`）。
  - 新增 [cloudflared-tunnel.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/cloudflared-tunnel.ts)（Quick + Vault 托管 Named Tunnel）、[relay-hub.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/relay-hub.ts)、[relay-client.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/relay-client.ts)、[mobile-wan.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/mobile-wan.ts) 及 `secretary relay` CLI；新增 [v4-wan-multidevice.spec.ts](file:///Users/abab/Desktop/dsh-secretary/tests/v4-wan-multidevice.spec.ts)。
- **Step 3.5 Fleet 多机切换与公网连接面板 UI（`swarm/fleet-pwa-ui` @ `96a59e2`）**：
  - 新增 [fleet-store.ts](file:///Users/abab/Desktop/dsh-secretary/app/src/lib/fleet-store.ts)、[types-mobile.ts](file:///Users/abab/Desktop/dsh-secretary/app/src/types-mobile.ts)、[MobileFleetDrawer.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/MobileFleetDrawer.tsx)、[MobileFleetAddForm.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/MobileFleetAddForm.tsx)、[MobileWanControls.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/governance/MobileWanControls.tsx)；升级 [sse.ts](file:///Users/abab/Desktop/dsh-secretary/app/src/lib/sse.ts) 为 WebSocket-First 流与 [useMobileAccess.ts](file:///Users/abab/Desktop/dsh-secretary/app/src/hooks/useMobileAccess.ts) 失败闭锁保护。

## 验证真值与未提交状态

- **全仓 X-Ray 审计**：`src/**` + `app/src/**` 共 **307 个**产品 `.ts`/`.tsx` 文件，**307/307 ≤ 300 非空行**（最大 300 行：[online-collector.ts](file:///Users/abab/Desktop/dsh-secretary/src/rsi/online-collector.ts)）、**307/307 ≤ 15% 注释**（最大 8.82%）、**0 个** `src -> app` 反向导入、`app/src/**` **0 内联 `style=` / 0 散落 raw hex**。
- **构建与全仓单测**：`pnpm typecheck`（exit 0）、`pnpm build:app`（exit 0，1714 modules，883ms）、`pnpm build`（exit 0，6 files / 1.91 MB，2764ms）；`npx vitest run --maxWorkers=2` **76/76 测试文件、412/412 用例全绿**（86.39s）。
- **Live 2 节点 RelayHub + iPhone `390×844` Headless Chrome CDP E2E**：
  - 代理头防伪造：携带 `cf-connecting-ip` 访问 `4330` 与经 Relay `/d/<nodeId>/api/*` 未鉴权均返回 `401`（`/api/threads`）与 `403`（`/api/mobile/status`）。
  - 双机在线与切换：临时 `RelayHub`（`4399`）同时挂载本地 `4330`（`CovDdeMac-mini.local`）与隔离 `Node-B`（`云端测试节点-B`），Headless Chrome 扫码直链自动认领、擦除 `#pair=`、5 页签 + 抽屉均 `scrollWidth === 390`、`ws://.../api/events/ws` 双向绿灯（`.conn-dot.is-open`），并在抽屉内完成 `Mac -> 云端测试节点-B -> Mac` 热切换，**0 console / page / CSP 错误**。
  - 守护进程收口：`4330` 已重启并保留原有 `providers: 1, tasks: 22`，测试设备与临时 Relay 已清理回 `127.0.0.1` 默认闭门状态。
- **Live Cloudflare 公网隧道实测受阻（外部限流）**：本机当前出口调用 `/opt/homebrew/bin/cloudflared tunnel --url http://127.0.0.1:4330` 被 Cloudflare `api.trycloudflare.com` 返回 `429: [10000] Tunnelstore request failed`，故真实公网 `https://*.trycloudflare.com` 端到端实测与隧道常驻交付未通过（代码级 Quick/Named Tunnel 与 WSS 在 `v4-wan-multidevice.spec.ts` 已由本地/Mock 覆盖）。
- **未提交状态**：待本轮提交 `STATUS.md` 至本地 `v3-pi-core`（未推送远端；工作树仅留未追踪 `.DS_Store`）。

## 已证伪 / 明确不做项

- **不放宽 `.json` 静态托管与 CORS 凭证**：保留 `leak.json -> 404` 不变式，且 CORS 响应永不设 `Access-Control-Allow-Credentials`。
- **同源哈希二次导航不重触发自动认领**：已观察到在已打开的页面同源仅改 `#node=...&pair=` 不会触发 `useMobileAccess` 模块级 `pendingInitialToken`（需新开页/刷新或使用抽屉内粘贴链接，实际扫码为新开页不受影响）。

## 下一步（≤ 5 条）

1. **补跑真实公网 `trycloudflare.com` 实测**：在关闭本地代理/VPN（`utun5`）或更换出口 IP 后，或配置 Cloudflare Named Tunnel Token，重新执行 `POST /api/mobile/tunnel` 验证公网 `https://*.trycloudflare.com` 扫码与 `wss://` 断流重连。
2. **（可选）支持同源 hashchange 认领**：若需支持同一标签页内 JS 跳转 `#pair=`，可在 `useMobileAccess.ts` 监听 `hashchange` 补充提取 `pair=`。
3. **远程同步与分支清理（待老板确认后）**：推送 `v3-pi-core` 至远端并清理已合入的 `swarm/wan-*`、`swarm/fleet-*`、`swarm/step3-*` 等本地临时分支。
