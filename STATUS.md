# STATUS — dsh-secretary v4 (`v3-pi-core` · Step 3.6 HK 独立中继与 App 扫码一体化版)

> 更新日期：2026-12-16 ｜ 当前分支：`v3-pi-core`（合入 `swarm/hk-relay-core` @ `75387ed`、`swarm/mobile-app-qr` @ `781d8ce`；Step 3.5 基线 `00119a5`；v2 回滚基线 `v2-superagent` @ `47d0a0b`）

## 当前基线

- **既有 v3/v4 护城河全量保留**：`@earendil-works/pi-coding-agent@1.8.0` 底座、物理零执行总秘、7 层 Git 记忆（M1–M6 + `git revert`）+ M0 事件脊、14 套 Deposit 与飞轮、唯一前端 `app/`（Vite 6 + React 19 + TS，严格 `style-src 'self'` CSP）、Direction A/B、Step 2 原生蜂群、Step 3/3.5 手机配对与公网穿透全量保留。
- **Step 3.6 零依赖独立中继 + 一键部署 + Cloudflared 边缘就绪修正（`swarm/hk-relay-core` + 审查加固）**：
  - [cloudflared-tunnel.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/cloudflared-tunnel.ts) 修复 Quick Tunnel 就绪判定：必须同时捕获 `QUICK_URL_RE` 与 `NAMED_READY_RE`（任意顺序）方进入 `running`，超时/早退无边缘注册即判 `error` 并附 UDP/TCP 7844 诊断。
  - [relay-standalone.ts](file:///Users/abab/Desktop/dsh-secretary/src/relay-standalone.ts) + [tsdown.config.ts](file:///Users/abab/Desktop/dsh-secretary/tsdown.config.ts) 打包产出零外部依赖的 `lib/relay.js`（`26.69 kB`，仅导入 7 个 `node:*` 内置模块），支持原生 HTTPS（`tlsCertPath` / `tlsKeyPath`）与同级 `web/` / `app/dist/` 托管；[web-static.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/web-static.ts) 补齐 `img-src 'self' data: blob:` 以放行 iOS/WebView 扫码降级。
  - [deploy-hk-relay.sh](file:///Users/abab/Desktop/dsh-secretary/scripts/deploy-hk-relay.sh)（`bash -n` 退出 0）：单命令流式同步 `lib/relay.js` + `app/dist/` 至 HK VPS、自动装 Node 22 / 生成 `chmod 600` `DSH_RELAY_KEY`、注册 `systemd`（含 `</dev/null` `nohup` 兜底）、配 Caddy `<ip>.sslip.io` HTTPS 并回绑本机 `4330`。
- **Step 3.6 应用内离线扫码 + WebAPK / iOS 主屏 App（`swarm/mobile-app-qr`）**：
  - [qr-decode.ts](file:///Users/abab/Desktop/dsh-secretary/app/src/lib/qr-decode.ts)（`jsqr@1.4.0` + `BarcodeDetector` 双引擎）与 [MobileQrScannerModal.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/MobileQrScannerModal.tsx)（HTTPS 后置摄像头 10fps 实时扫 + HTTP/拒绝权限时拍照/相册识码，退出/切后台即释放全部 `MediaStreamTrack` 与 `ObjectURL`/`ImageBitmap`）。
  - [MobileLockScreen.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/MobileLockScreen.tsx) 与 [MobileFleetDrawer.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/MobileFleetDrawer.tsx) 接入扫码入口；新增 [manifest.webmanifest](file:///Users/abab/Desktop/dsh-secretary/app/public/manifest.webmanifest)、`icon-192.png`、`icon-512.png`、[usePwaInstall.ts](file:///Users/abab/Desktop/dsh-secretary/app/src/hooks/usePwaInstall.ts) 与 [MobileInstallBar.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/MobileInstallBar.tsx)。

## 验证真值与交付态

- **全仓 X-Ray 审计**：`src/**` + `app/src/**` 共 **312 个** `.ts`/`.tsx` 文件，**312/312 ≤ 300 非空行且 ≤ 15% 注释**、**0** `src -> app` 导入、**0** `tokens.css` 外 raw `#hex`、**0** 内联 `style=`；`lib/relay.js` **0** 非 `node:` 外部导入；`bash -n scripts/deploy-hk-relay.sh` 退出 `0`。
- **构建与全仓单测**：`pnpm typecheck`、`pnpm build:app`（1721 modules）、`pnpm build`（`lib/relay.js` 26.69 kB + 6 files 1.92 MB）全绿；`npx vitest run --maxWorkers=2` **76/76 测试文件、415/415 用例全绿**。
- **Live E2E（零 `node_modules` 隔离 `relay.js` + Headless Chrome `390×844` 真实 PNG 扫码切换双机）**：
  - 隔离 `/tmp/dsh-hk-sim-*` 仅含 `relay.js` + `app/dist/`（零 `node_modules`）于 `4397` 挂载 `4330`（`CovDdeMac-mini.local`）与 `Node-HK-2`。
  - `/manifest.webmanifest`、`/icon-192.png`（200 `image/png`，3389 B）、`/icon-512.png`（200 `image/png`，10776 B）正常返回。
  - 首屏点击 `📷 扫一扫电脑二维码配对` 上传 `4330` 真 QR PNG：`jsQR` 浏览器端解码 **12.9ms**（总解锁 **167ms**）自动配对解锁 5 页签移动工作台，`.conn-dot.is-open` 绿灯连通 `ws://127.0.0.1:4397/d/node_0c0625b4f774/api/events/ws`；随后经 `MobileFleetDrawer` -> `📷 扫码添加另一台电脑` 上传 `Node-HK-2` QR PNG 自动配对并热切换至 `Node-HK-2`（`ws://127.0.0.1:4397/d/node_3a15cc61885a/api/events/ws` 绿灯）；5 页签均 `scrollWidth === 390`，**0 console / page / CSP 错误**。
- **交付态（`4330`）**：`4330` 已重启至最新构建（`pid=11919`，`providers: 1, tasks: 22` 完好保留），`bindHost: '127.0.0.1'`、`devices: []`、`relay.enabled: false`，临时目录与 `Node-HK-2` 已全部清理，就绪等待 HK VPS 部署。

## 已证伪 / 明确不做项

- **CSP 放行策略**：仅放行 `img-src 'self' data: blob:` 以支持本地二维码解码降级，不放宽 `style-src 'self'` 或 `script-src 'self'`，`.json` 静态托管与 `Allow-Credentials` 禁令维持不变。
- **不依赖重型原生/第三方运行库**：独立中继 `lib/relay.js` 零 npm 运行时依赖，不引入 `sharp`/`canvas`/C++ 绑定。

## 下一步（≤ 5 条）

1. **一键部署香港中继服务器**：运行 `./scripts/deploy-hk-relay.sh <user@hk-vps-ip>` 自动完成远端服务拉起、Caddy HTTPS 配证与本机 `4330` 中继绑定。
2. **手机安装桌面 App 扫码体验**：手机浏览器打开 HK 中继地址并「添加到主屏幕」，使用内置 `📷 扫一扫电脑二维码配对` 体验真机双机操控。
3. **远端同步与分支清理（待老板确认后）**：推送 `v3-pi-core` 至远端并清理已合入的 `swarm/hk-relay-core`、`swarm/mobile-app-qr` 等临时分支。
