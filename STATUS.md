# STATUS — dsh-secretary v4 (`v3-pi-core` · Step 3 手机 PWA 与扫码配对收口版)

> 更新日期：2026-12-16 ｜ 当前分支：`v3-pi-core`（合入 `swarm/step3-mobile-backend` @ `6f99c13`、`swarm/step3-mobile-pwa-ui` @ `c942119`；Step 2 基线 `1c52f77`；v2 回滚基线 `v2-superagent` @ `47d0a0b`）

## 当前基线

- **既有 v3/v4 护城河全量保留**：`@earendil-works/pi-coding-agent@1.8.0` 底座、物理零执行总秘、7 层 Git 记忆（M1–M6 + `git revert`）+ M0 事件脊、14 套 Deposit 与飞轮、唯一前端 `app/`（Vite 6 + React 19 + TS，严格 `style-src 'self'` CSP）、Direction A/B 与 Step 2 原生蜂群全量保留。
- **Step 3 移动端远程鉴权与动态绑定后端（`swarm/step3-mobile-backend` @ `6f99c13`）**：
  - 新增 [mobile-auth.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/mobile-auth.ts)、[qr-svg.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/qr-svg.ts)（离线 SVG QR V1–V8）与 [v4-mobile-routes.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/v4-mobile-routes.ts)（7 个 `/api/mobile/*` 接口）。
  - 在 [http-server.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/http-server.ts) 与 [web-static.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/web-static.ts) 实现默认 `127.0.0.1` 闭门、一次性扫码/PIN 配对、原子 `rebind('0.0.0.0')`（失败回滚）、设备吊销/登出即时断开远程 SSE、`manifest.webmanifest` / `icon.svg` / `sw.js` 静态托管（保留 `leak.json` 404 不变式）及严格 `manifest-src 'self'; worker-src 'self'` CSP。
  - 修复 [waist-hardening-v3.spec.ts](file:///Users/abab/Desktop/dsh-secretary/tests/waist-hardening-v3.spec.ts) 中 `parseCliFlags` 对 `--mobile` 开关字段的断言。
- **Step 3 移动端 PWA 与单手拇指工作台 UI（`swarm/step3-mobile-pwa-ui` @ `c942119`）**：
  - 新增 `app/public/{manifest.webmanifest,icon.svg,sw.js}`、[useMobileAccess.ts](file:///Users/abab/Desktop/dsh-secretary/app/src/hooks/useMobileAccess.ts)（兼容 React 19 StrictMode 双挂载的 `?pair=` 自动认领与 URL 擦除）、[MobileLockScreen.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/MobileLockScreen.tsx)、[MobileTabBar.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/MobileTabBar.tsx)、[MobilePairModal.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/governance/MobilePairModal.tsx) 与 [mobile.css](file:///Users/abab/Desktop/dsh-secretary/app/src/styles/mobile.css)（`< 768px` 五页签单手模式）。

## 验证真值与未提交状态

- **全仓 X-Ray 审计**：`src/**`（214）+ `app/src/**`（80）共 **294 个**产品 `.ts`/`.tsx` 文件，**100%（294/294）≤ 300 非空行**（最大 300 行：[online-collector.ts](file:///Users/abab/Desktop/dsh-secretary/src/rsi/online-collector.ts)）、**0 个** `src -> app` 反向导入、**0 个** >15% 注释文件、从入口 `{src/index.ts, src/cli.ts, app/src/main.tsx}` **294/294 可达（0 孤立文件）**、`app/src/**` **0 内联 `style=` / 0 散落 raw hex / 0 `transition: all`**。
- **构建与全仓单测**：`pnpm typecheck`（exit 0）、`pnpm build:app`（exit 0，1710 modules，822ms）、`pnpm build`（exit 0，6 files / 1.85 MB，2682ms）；`npx vitest run --maxWorkers=2` **75/75 测试文件、407/407 用例全绿**（75.27s）。
- **Live 手机配对与 iPhone `390×844` CDP E2E（`4330` · `http://192.168.78.71:4330`）**：
  - PWA 资源：`/manifest.webmanifest`、`icon.svg`、`sw.js` 均 HTTP `200` 且返回合规 MIME 与 CSP。
  - **M1 锁屏门控**：无 Cookie 访问 LAN IP 渲染 `MobileLockScreen`，`/api/threads` 返回 `401`，0 错误。
  - **M2 扫码认领**：访问 `activePairing.pairUrl` 自动完成配对、`?pair=` 从地址栏擦除、`dsh_mob_sid` Cookie 生效并进入移动端工作台。
  - **M3 视口与二维码**：`390×844` 点击全部 5 个底栏页签（`工位`/`对话`/`审码`/`蜂群`/`关注`）均为 `scrollWidth === 390`（0px 横向溢出）；桌面 `1280×800` 打开 `MobilePairModal` 生成二维码 `150×150` 正常渲染，全程 **0 console/CSP/page/request 错误**。
  - **M4 吊销与复锁**：`DELETE /api/mobile/devices/all` 后原手机 Cookie 立即返回 `401`，`POST /api/mobile/toggle` 恢复 `4330` 默认 `enabled: false, bindHost: '127.0.0.1', devices: []`。
- **未提交状态**：已合入并提交至本地 `v3-pi-core`（未推送远端；工作树仅保留未追踪 `.DS_Store`）。

## 已证伪 / 明确不做项

- **不放宽 `.json` 静态托管**：保留 `tests/web-v3.spec.ts` 中 `leak.json -> 404` 安全红线，仅允许 `.webmanifest` 清单静态直出。
- **默认禁止公网/局域网裸奔**：守护进程启动默认 `enabled: false, bindHost: '127.0.0.1'`，仅显式配对/开启时重绑定并受 `dsh_mob_sid` Cookie 门控。

## 下一步（≤ 5 条）

1. **Wave 3 进阶提速（按需）**：`AcpDirectDriver` 15 分钟热守护进程、`GET /api/v4/bootstrap` 合并首屏请求与基线分离树并行。
2. **远程同步与分支清理（待老板确认后）**：推送 `v3-pi-core` 至远端并清理已合入的 `swarm/step3-mobile-*`、`swarm/native-swarm-*` 等本地临时分支。
