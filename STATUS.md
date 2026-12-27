# STATUS — dsh-secretary (`v3-pi-core` · v8.16 `[MECH-047]`–`[MECH-050]` 全量吸收与全局验收收口)

> 更新日期：2026-12-27 ｜ 基线提交：`4ff73a4`（`v3-pi-core`，含 `[MECH-046]`–`[MECH-050]`）｜ 产物：`lib/` 与 `app/dist/` 已构建

## 当前基线（`[MECH-046]`–`[MECH-050]`）
- **KV-Cache 稳态与前后端收口（`00ee0be` / `f7638a4`，`[MECH-046]`）**：迟滞 `createContextMaskExtension`、`client_*` 工具名兼容、远端亲和头、前端错误脱敏、半包 Markdown 修复、嵌套 `Esc` 隔离与移动端 `44px` 热区。
- **应用内双模语音与受控桌面手眼（`f535cb9`，`[MECH-047]`–`[MECH-048]`）**：`useVoiceDictation` + `voice-asr.ts` 云/本地双模转写与工作区术语纠偏，及「抓拍屏幕并口述」闭环；新增默认关闭的 `desktop` 能力包（macOS AX 优先、敏感窗口/危险热键黑名单、28px 鼠移熔断、首次接管 `RulingManager` 审批与 `nonce` 隔离）。
- **VisibleReader & Orca 精细机制吸收（`f1d181c`，`[MECH-049]`）**：`browser-check-settle.ts` 无 `<style>` 注入 CSP 兼容稳帧、中文凭据/助记词/正反向 4–8 位验证码防误伤脱敏、`computeHumanInterventionTax` 人类介入税三态统计、`im-monitor` 双向指派识别（`assign_in`/`assign_out`/`sync`）、探测型活跃追踪关闭阻断（豁免日历 `reminder` 保留 `[MECH-026]` 联动关闭，支持 `force+note` 强关）与物理回环隔离的 `GET /api/eval/daily-digest`。
- **蜂群协调挂起、静默防重播与 HTTP 幂等（`1ee562d` / `4ff73a4`，`[MECH-050]` + Harness）**：蜂群 `Coordinator Hold` 与零唤醒 `[status]` 帖、`NO_REPLY` 自启动回合静默收口不覆盖 `needsBoss`、通知 `dedupKeys` 持久化进 `KV_NOTIFICATION_DEDUP`、`OperationIdempotencyGate` 按主体隔离合并并发并仅缓存 `2xx`，以及 Wave 17 国内模型矩阵脚手架与 harness 纯子模块导入修复。

## 实证基线（隔离 `DSH_HOME=$(mktemp -d)`）
- **全量单测**：`DSH_HOME="$(mktemp -d)" npx vitest run --maxWorkers=4` 退出码 `0` — **191/191 测试文件、942/942 用例全绿（86.50s）**。
- **静态与构建**：`pnpm typecheck`、`pnpm build`、`pnpm build:app`、`pnpm check:guards` 均退出码 `0`；`[check-repo-guards] OK | prodFiles=549 (92290 lines) | test+scripts=203 (54971 lines, 59.6%)`。
- **工作树**：功能分批提交已收口，`docs/MECHANISM-LEDGER.md` 与本文件随收口提交归档。

## 已证伪 / 明确不做项
- 拒绝将单次 `Observing`（如部分模型长会话偶发脆性）误修进 TCB 规则；严格按选型指引路由模型。
- 拒绝引入 `VisibleReader` 式后台全屏持续 OCR / 键鼠录屏员工监控守护进程，或全局静默自动执行 IM 信号（全部外呼/接管均受回环权限或 `Ruling` 约束）。
- 拒绝在 `browser-check` 目标页注入 `<style>`（会在严格 `CSP default-src 'self'` 下触发控制台报错），改用 CDP `Emulation.setEmulatedMedia` 与 Web Animations API。

## 下一步（≤ 5 条）
1. 用 `scripts/swarm-dogfood-harness.ts` 搭配 `scripts/eval-packs/w17-domestic-matrix.json` 跑一轮真实多角色 Dogfood Wave，观测实网下 `humanInterventionTax`（`autonomousSettleRate` 与审批耗时 P50/P95）、`Coordinator Hold` 与 `daily-digest` 表现。
2. 如需前端入口，可在治理页或总秘简报区挂载 `GET /api/eval/daily-digest` 与 `GET /api/eval/human-tax` 一键日报卡片。
3. 如需同步远端，先复核 `git log -n 6` 再显式决定是否推送 `v3-pi-core`。
