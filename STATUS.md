# STATUS — dsh-secretary (`v3-pi-core` · v8.12 `[MECH-031]`–`[MECH-041]` 已落盘)

> 更新日期：2026-12-27 ｜ 基线代码提交：`031d315`（`v3-pi-core`）｜ 产物：`app/dist/` 与 `lib/` 已构建

## 当前基线（`[MECH-031]`–`[MECH-041]`）
- **v8.11 运行面加固与原生长驻运营（`[MECH-031]`–`[MECH-037]`）**：
  - **`[MECH-031]`/`[MECH-032]`/`[MECH-033]`**：三桥截断前 `scrubVaultAndRedact` 统一脱敏 + M1/M4 默认 `workspace` 隔离；`pid/lstart` 状态目录精确接管锁、动态日期注入、2.5s Claude 快探与异步存储扫描去重；物理回环 A2A 外交控制面（`X-DSH-Human-Reveal`）+ 两步确认 `AgentPack` 导入 + 可返工门与移动端/桌面排版一致化收口。
  - **`[MECH-034]`/`[MECH-035]`/`[MECH-036]`/`[MECH-037]`**：物理回环门控入站情报网关（`taint: 'untrusted'`）+ 内置原生 `usernoted` / OneBot 11 群聊监控引擎（`trigram` FTS5 检索与 macOS `.app` 一键启动器）+ 三级注意力分流（Inbox 收件箱/铃铛角标、12s 连发聚合、`chatTiers` 分群盯防）；持久浏览器账号租约空间与 `ego_stage_publish` 截图预览单次拍板闸。
- **v8.12 吸收机制（对标 `yetone/alma` & `BytePioneer-AI/codex-host` 落地，`[MECH-038]`–`[MECH-041]`）**：
  - **`[MECH-038]`**：`WorkbenchStateLedger`（`app/src/lib/state-ledger.ts`）以实时写入与墓碑时间戳单调保护重连与快照合并，防慢快照回写抹除流式 Delta、乐观发送或复活已删工位。
  - **`[MECH-039]`**：同构 WebCrypto 零知识 E2EE 中继隧道（`src/server/relay-e2e.ts` + `app/src/lib/relay-e2e*.ts`）：`#fragment` `&e2e=` 下发密钥、P-256 ECDH + HKDF + 双向 HMAC + 递增 `seq` AES-256-GCM 复用信道、`ev_ready` 订阅确认、`e2eOnly`（`426`）在线热切换，回环代理硬注入 `x-dsh-relay-hop: 1` 保持高危控制面 `403`。
  - **`[MECH-040]`**：直连工位旁路只读快问（`POST /api/threads/:id/side-chat`、`ThreadSideChatBox.tsx`），基于脱敏 Diff 快照在内存 `SessionManager.inMemory` 执行只读问答（45s/6 轮/60K Token 上限），零污染 `ThreadStore`/`TaskRunner` 且真实用量记入 M0 `usage.recorded`。
  - **`[MECH-041]`**：`HostWakeLockManager`（`caffeinate -i -w <pid>` 活跃期防休眠、归零 1.5s 防抖释放）与分块零重扫 `attachBoundedLineReader`（`Buffer.indexOf(0x0a)` 合并跨块字节防中文 UTF-8 乱码及 64MB 单行 OOM）。

## 未提交状态与实证真值（隔离 `DSH_HOME=$(mktemp -d)`）
- **代码提交状态**：功能、脚本与测试改动已落盘至 `031d315`；本文件与 `docs/MECHANISM-LEDGER.md` 紧随提交后工作树归零。
- **仓规 / 类型 / 构建**：`pnpm check:guards && pnpm typecheck && pnpm build:app` 退出码 `0`（`prodFiles=532 (89158 lines) | test+scripts=192 (52311 lines, 58.7%)`；`vite build` `1854 modules` `1.32s`）；`pnpm build`（`tsdown`）于 `src/` 末次修改后通过（`lib/relay.js` `27.00 kB` + `lib/cli.js` + `lib/index.js`）。
- **全量 Vitest**：精简 `app/src/components/timeline/SecretaryFeed.tsx` 行数上限后全仓复跑 **Test Files 181 passed (181) / Tests 899 passed (899)**（60.10s，零失败、零跳过）。

## 已证伪 / 明确不做项
- **拒收重壳与重复造轮子**：不引入 Electron / xterm.js / Monaco（保持极薄 Vite + React 静态构建，遵循 `DESIGN.md`）；零复制 `codex-host` LGPL 代码，全部清白室 MIT 自研；中继不引入中心化云账号锁定。

## 下一步（≤ 3 条）
1. 在真机 macOS + 手机 4G/5G 下实测自建 `RelayHub` E2EE 扫码配对与 `e2eOnly` 模式全链路手感。
2. 按需启动 Wave 17 隔离 Swarm dogfooding 压测，并酌情清理 `.artifacts/swarm/` 历史归档。
