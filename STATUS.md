# STATUS — dsh-secretary (`v3-pi-core` · v8.5 Settings, Model Picker, Telemetry & Routing Baseline)

> 更新日期：2026-12-25 ｜ 功能基线提交：`b757014` ｜ 未提交状态：无（工作树干净）｜ 产物：`app/dist/` 与 `lib/` 已最新构建

## 当前基线
- **v85 双层诚实遥测、分层可搜索模型选择与低基数分段控件（`[MECH-018]`）**：
  - 遥测链路（`src/runtime/turn-telemetry.ts`, `turn-executor.ts`, `secretary-host.ts`, `ComposerTelemetryBar.tsx`, `MessageTelemetryFooter.tsx`）：派生只读零反写；防突发门槛 `chunkCount >= 2 && decodeMs >= 200 && outTok >= 10`；过滤 `'\n\n'` 队列分隔符与退出后缓冲转储；零 Token 报错轮保留既有 `lastTelemetry`；总秘 `sys-reset-*` 自动重置当期累计栏。
  - 模型选择与策展（`model-picker-menu.ts`, `ModelPickerPopover.tsx`, `ProviderModelFilterPicker.tsx`, `RoutingProvidersSection.tsx`, `SettingsRoutingPanel.tsx`）：`favoriteModels` / `recentModels`（上限 5）/ `disabledModels` 纯存 `dsh.ui.prefs.v1`（外观重置保留、已绑模型永不孤立）；5 行紧凑角色卡、容器级 `Escape` 阻断冒泡与右边界防裁切。
  - 分段胶囊与焦点闭环（`SegmentedControl.tsx`, `GovernanceModal.tsx`）：`<= 5` 固定枚举统一 `radiogroup`/`radio` + 漫游 `tabIndex` + 方向键切换；按 `/` 聚焦搜索（排除编辑态）与 `inert` 解锁后 `setTimeout(0)` 焦点归还。
- **v84 统一四分组设置工作台（`[MECH-017]`）**：双层配置解耦（`dsh.ui.prefs.v1` vs `KV_SETTINGS`）、13 节模糊/拼音检索、纪元安全个性化注入与独立复核门控。
- **v80–v83 Mira 舞台交互 & v79 Vault 多密钥同协议路由池（`[MECH-015]`, `[MECH-016]`）**：`EmptyStageCards`、并行派发卡、卡顿诊断、顶栏聚焦岛浮层、`ConnectorVault` 零明文回环代理与 `holdWriter` SSE 首包前无感容灾。

## 已证伪 / 明确不做
- 前端视觉与模型策展偏好（`favoriteModels`/`recentModels`/`disabledModels`）严禁写入 M0–M6、SQLite 或后端真源；未达防突发门槛或历史导入消息诚实省略 `tokPerSec` / `TTFT`。
- 拒绝维护 4×4 跨协议隐式互译与消费级 OAuth 爬虫；显式指定的工位/任务模型保持 `0%` 静默代换。

## 验证真值（隔离 `DSH_HOME`，未触 `~/.dsh` / `.env` / `:4330`）
- **仓规与全构建**：`pnpm check:guards && pnpm build:app && pnpm typecheck && pnpm build` 退出码 `0`（`prodFiles=444 / 72740 lines | test+scripts=148 / 41101 lines, 56.5%`）。
- **回归单测与变异证伪**：**19/19 套件、91/91 用例 PASS**（`v85` / `v84` / `v81–v83` / `v79` / `v7` / `v6`），3/3 关键门槛变异证伪真实变红拦截。
- **真机浏览器 E2E**：隔离 `:4399` + 多包 SSE 流式回复 + Chromium 桌面/移动 `390x844` 零溢出及多主题截图逐张核验通过。

## 下一步（≤ 2 条）
1. 按需重启本地运行中的 `:4330` 服务进程以加载最新后端流式单轮遥测落账，真实狗粮验证日常手感。
2. 观察多中转站路由池与模型策展黑名单在长周期日常使用中的摩擦，按 `iteration-discipline` 慢环迭代。
