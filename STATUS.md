# STATUS — dsh-secretary (`v3-pi-core` · v8.16 Wave 25 全真压测与 `T1` 闭环收口)

> 更新日期：2026-12-27 ｜ 基线提交：`61008e2`（`v3-pi-core`，含 `[MECH-046]`–`[MECH-050]` 及 Wave 25 两项 `T1` 修复）｜ 产物：`lib/` 与 `app/dist/` 已构建

## 当前基线（`[MECH-046]`–`[MECH-050]` & Wave 25）
- **`v8.16` 吸收与协同主干（`f1d181c` / `f535cb9` / `1ee562d` / `4ff73a4`）**：双模语音（`voice-asr.ts` + `useVoiceDictation`）、受控桌面手眼四重安全闸（`src/runtime/desktop/*`）、CSP 兼容稳帧（`browser-check-settle.ts`）、中文凭据/助记词/正反向动态码 M0 脱敏、`computeHumanInterventionTax`、`im-monitor` 双向指派、`WorkItem` 探测追踪阻断（豁免 `reminder`）、回环 `/api/eval/daily-digest`、蜂群 `Coordinator Hold` & 零唤醒 `[status]`、`NO_REPLY` 防重播、通知 `KV` 去重与 `OperationIdempotencyGate`。
- **Wave 25 实测捕获并修复的两项 `T1` 缺陷（`7f0a71f` / `61008e2`）**：
  - `SwarmOrchestrator`（`7f0a71f`）：`updateStatus('complete')` 与 `killMember` 先落盘 `completed` / `killed` 终态再调用 `threads.abort`，根除未读提及在 abort 收尾期间误重唤醒已清 worktree 成员的竞态。
  - `MobileComposer.tsx`（`61008e2`）：补齐从旧版 `SpeechRecognition` 迁至 `useVoiceDictation`（`MediaRecorder -> /api/voice/transcribe`）与手机 `+` 抽屉「抓拍屏幕并口述」。

## Wave 25 沙盒与实机实测基线（隔离 `DSH_HOME=$(mktemp -d)`）
- **Slot 1（`w25-s1`，真国模 + 局部桩 + 重启，报告 `.artifacts/swarm/w25-verification-report.md`）**：9/9 项全绿（`findings=0`）；严格 CSP 动画页 `browser-check` 0 控制台报错；M0 全分片 86 条事件 0 中文密钥泄漏且 5/5 安全数值保留；`deepseek-v4.1-flash` + `glm-5.4` 蜂群完成 `[status]` 零唤醒、`Coordinator Hold` 与 `hidden-blind-oracle` 红转绿（`BLIND_ORACLE_PASS`）；稳态人类介入税 `autonomousSettleRate=0.667, medianWait=1251ms, falseBlockCount=1`；服务 `restart` 前后 Webhook `2 -> 2` 零重播；全 6 会话 `toolDriftCount=0, systemDriftCount=0`（`glm-5.4` 最高命中 `94.9%`，全波总费用 `$0.0323`）。
- **Slot 2（`w25-s2`，`ego-browser` 桌面 `1280×840` & 移动 `390×844`）**：8/8 项全绿（`findings=0`）；移动端 `docScrollW=390` 零溢出且关键按钮全 `44×44`，双端控制台/CSP/页面/5xx 报错全为 `0`。
- **全量单测与构建**：`DSH_HOME="$(mktemp -d)" npx vitest run --maxWorkers=4` 退出码 `0` — **191/191 测试文件、944/944 用例全绿（103.71s）**；`pnpm typecheck`、`pnpm check:guards`（`prodFiles=549`, `test+scripts 59.7%`）、`pnpm build`、`pnpm build:app` 均退出码 `0`。

## 已证伪 / 明确不做项
- 拒绝因 `Doubao-Seed-2.0-Code` 上游参数缺陷（`edit` 漏传 `edits.0.oldText`）去放松工具校验或 TCB；编码主路由优先 `glm-5.4` / `kimi-k3.1-pro`。
- 拒绝在 `browser-check` 目标页注入 `<style>`（触发严格 CSP 报错），保持 CDP `Emulation.setEmulatedMedia` + Web Animations API 方案。

## 下一步（≤ 5 条）
1. 审阅 `git log -n 8` 后由老板拍板是否推送 `v3-pi-core` 至远端（本轮全程未 `git push`）。
2. 若希望在界面直接看板查看日常收口指标，可在治理页或总秘简报区增加 `GET /api/eval/daily-digest` 与 `GET /api/eval/human-tax` 展示卡片。
3. 针对 `w19-soak-ledger.json` 历史累计簇中的 `client_*` 旧条目，确认 W24–W25 已实测清零后可在下轮治理核对中执行 `record-fix` 归档。
