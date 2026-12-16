# STATUS — dsh-secretary v4 (`v3-pi-core` · Step 4 多形态安全卡与 hknew 公网 HTTPS 中继上线)

> 更新日期：2026-12-16 ｜ 当前分支：`v3-pi-core`（合入 `swarm/vault-cards-backend` @ `04da437`、`swarm/vault-cards-ui` @ `7aafa53`；前序基线 `851f2f6`；v2 回滚基线 `v2-superagent` @ `47d0a0b`）

## 当前基线

- **既有 v3/v4 护城河全量保留**：`@earendil-works/pi-coding-agent@1.8.0` 底座、物理零执行总秘、7 层 Git 记忆（M1–M6 + `git revert`）+ M0 事件脊、14 套 Deposit 与飞轮、唯一前端 `app/`（Vite 6 + React 19 + TS，严格 `style-src 'self'` CSP）、原生蜂群、应用内扫码与 PWA 全量保留。
- **Step 4 四形态安全卡（`http | ssh | token | tls`）全链路落地**：
  - 后端（[presets.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/connectors/presets.ts)、[ssh-exec.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/connectors/ssh-exec.ts)、[gateway.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/connectors/gateway.ts)、[tools.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/connectors/tools.ts)、[tools-exec.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/connectors/tools-exec.ts)、[worker-guard.ts](file:///Users/abab/Desktop/dsh-secretary/src/runtime/worker-guard.ts)、[connector-routes.ts](file:///Users/abab/Desktop/dsh-secretary/src/server/connector-routes.ts)）：AES-256-GCM 加密保管 + 模型零明文；总秘仅暴露 `connector_list` / HTTP GET-HEAD `connector_read` / 4 形态 `connector_prompt_connect`；Worker 暴露 `connector_ssh` / `connector_exec_env`，内置 `isReadonlySshCommand` 白名单锁与 `RulingManager` 审批 + `scrubSecretsFromText` 脱敏。
  - 前端（[ConnectorConnectModal.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/governance/ConnectorConnectModal.tsx)、[ConnectorShapeFields.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/governance/ConnectorShapeFields.tsx)、[ConnectorsTab.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/governance/ConnectorsTab.tsx)、[ConnectorPromptCard.tsx](file:///Users/abab/Desktop/dsh-secretary/app/src/components/timeline/ConnectorPromptCard.tsx)）：4 形态共享极简弹窗、本地 `FileReader` 文件导入与指纹脱敏卡片。
- **`hknew` 公网 HTTPS 中继上线（`https://43-248-10-39.sslip.io`）**：
  - [deploy-hk-relay.sh](file:///Users/abab/Desktop/dsh-secretary/scripts/deploy-hk-relay.sh) 支持 SSH 别名直连、`--webroot` Certbot 签发与 Nginx 隔离反代（仅增 `/etc/nginx/sites-available/dsh-relay` 与 `sites-enabled/dsh-relay`，零改动既有站点，`dsh-relay` 仅监听 `127.0.0.1:8780`）及 `--uninstall` 无残留卸载。

## 验证真值与交付态

- **全仓 X-Ray 审计**：`src/**`（225）+ `app/src/**`（92）共 **317 个** `.ts`/`.tsx` 文件，**317/317 ≤ 300 非空行且 ≤ 15% 注释**、**0** `src -> app` 导入、**0** `tokens.css` 外 raw `#hex`、**0** 内联 `style=`；`bash -n scripts/deploy-hk-relay.sh` 退出 `0`。
- **构建与全量单测**：`pnpm typecheck`、`pnpm build:app`（1723 modules）、`pnpm build` 全绿；`npx vitest run --maxWorkers=2` **77/77 测试文件、419/419 用例全绿**。
- **Live `hknew` 公网 HTTPS + 国内 `en1` 直连实测**：
  - `hknew` 上 `dsh-relay` 严格监听 `127.0.0.1:8780`，`certbot certificates` 显示 `43-248-10-39.sslip.io` Let's Encrypt 证书有效（89 天），既有 `pinhaozhan.vip` / `yibian.xin` 等 Nginx 配置零改动。
  - `curl --interface en1 --resolve 43-248-10-39.sslip.io:443:43.248.10.39` 访问 `/api/relay/info` 与 `/api/relay/nodes` 均返回 **HTTP 200**（`nodesOnline: 1`，`CovDdeMac-mini.local` 在线）。
- **Headless Chrome E2E（`390×844` 公网手机端 + `1280×860` 安全卡 UI）**：
  - `https://43-248-10-39.sslip.io` 锁屏展示 `📷 扫一扫电脑二维码配对` 与 iOS 主屏安装条；上传真 QR PNG 自动解锁并通过 `wss://43-248-10-39.sslip.io/d/node_0c0625b4f774/api/events/ws` 绿灯连通（`.conn-dot.is-open`）。
  - 本机 `http://127.0.0.1:4330` `GovernanceModal -> 连接器` 4 形态安全卡页签（`API 接口` / `SSH 服务器密钥` / `网站 Token` / `TLS 证书对`）全部渲染正常，**0 console / page / CSP 错误**。
- **交付态（`4330`）**：`pid=86303` 运行最新构建（保留 `~/.dsh-secretary-v3`），`bindHost: "127.0.0.1"`、`tunnel: off`、`relay.state: "connected"`（`https://43-248-10-39.sslip.io`）、`devicesCount: 0`（已吊销临时 E2E 设备）并已开启全新公网配对会话。

## 已证伪 / 明确不做项

- **SSH 只读判定禁用纯黑名单**：改为 fail-closed 白名单 `isReadonlySshCommand`（封禁 `;`/`&`/`&&`/`||`/`>`/`<`/反引号/`$(` 及写/执行参数如 `sort -o`、`rg --pre`、`git -c`、`sed`），防止绕过 `readOnly` 锁与审批闸。
- **Certbot 仅依赖 `webroot` 插件**：不假定目标主机预装 `python3-certbot-nginx`，通过独立 `/var/www/dsh-relay-acme` 签发与自动续期证书。

## 下一步（≤ 5 条）

1. **真机扫码接入**：在 Android / iPhone 浏览器打开 `https://43-248-10-39.sslip.io` 安装到桌面，点击 `📷 扫一扫电脑二维码配对` 扫描电脑端配对二维码即可公网操控 `CovDdeMac-mini.local`。
2. **安全卡实兵建卡**：在电脑端「连接器」尝试录入 `hknew` SSH 密钥或 API/Token/TLS 凭据，验证总秘零明文代巡检流程。
3. **远端同步与分支清理（待老板确认后）**：推送 `v3-pi-core` 至远端并清理已合入的 `swarm/vault-cards-backend`、`swarm/vault-cards-ui` 临时分支。
