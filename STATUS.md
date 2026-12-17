# STATUS — dsh-secretary v6.1 (`v3-pi-core` · 静默总秘焦点 + 暖石令牌 + 单色 Harness 图标 + 桃木像素工作室)

> 更新日期：2026-12-17 ｜ 当前分支：`v3-pi-core`（HEAD 基线 `b0b9ed3`，已完成 Phase 1 + Phase 2 + Opus 5.5 终审 P1/P2 收口；前序 v5 基线 `0b499ec`）

## 当前基线

- **暖石中性令牌与单色 Harness 图标（`app/src/styles/tokens.css`、`app/src/components/HarnessIcon.tsx`、`DESIGN.md`）**：
  - 亮色模式从冷蓝 Slate 调和为 **Warm-Neutral Stone**（`--bg-panel: #f7f6f4`、`--bg-subtle: #f1f0ed`、`--ink: #18181b`、`--ink-secondary: #4b4b53`、`--ink-muted: #616169`、`--rust: #b91c1c`、`--brass: #a3470a`），覆盖 6 种叠加底（含 wash/hover/胶囊 wash）全量实算 WCAG AA ≥ 4.5:1，彻底清除冷蓝阴影与注释色残留；暗色保留 Obsidian Carbon Dark。
  - 新增 `HarnessIcon` 单色 `currentColor` 矢量图标体系，接入左栏工位、顶栏、输入台、时间线、赛马、蜂群与像素工作室底部悬停条。
- **总秘优先减噪壳层与对话流净化（`ThreadSidebar`、`Topbar`、`RichComposer`、`DiffDock`、`NewThreadModal`、`feed-digest.ts`、`SecretaryFeed.tsx`）**：
  - 左栏单机隐藏机群胶囊、弱化 `[+ 新建 ▾]`、工位压成单行（急迫态 `异常/待审批/待拍板` 优先于 diff 徽标）、默认「最近活跃」并支持切换「按仓库分组」（空仓库不占位）、底栏直达「记忆与规则」与「设置」。
  - 修复总秘输入台漏水与静默丢图：总秘态彻底隐藏 `#`/`@`/`@ws` 且禁粘贴/拖拽图片；顶栏去空洞副标、工位默认 3-Tab（`持续验收` 按需浮现）；右侧 Dock 收敛为 2 语境抽屉（工位分屏 Diff / 全局 `待你处理` + `后台动态` 子胶囊）；新建工位 1 步直达并折叠高级引擎/隔离选项。
  - 总秘对话流通过 `feed-digest.ts` 将连续报错聚合为稳定首 `id` 键的可展开摘要条（混合原因自动标「多种原因」），清洗系统播报 SHA 并禁止系统/交付项误挂「逐段批注」。
- **可开关桃木像素工作室（`app/src/components/studio/*` + `app/public/studio/` 30 张 PNG 共 43.5KB）**：
  - 8 模块 Canvas2D 12fps 闲时零耗电引擎（`React.lazy` 独立分包 `34.78 kB`，移动端不加载），支持亮色 `transparent` 透明浮雕于 `--bg-panel` / 暗色 `#201a18` 桃木暗场、224px 紧凑内嵌 + 居中 zoom-2 全景弹窗、前 3 工位实时投影、`dreamerRunning` 巩固动效、与侧栏一致的 `focusBadgeCount` 计数及 CSP 固定底栏悬停提示。
- **Phase 2 护城河对话内自然浮现与治理去黑话（`epoch-injector.ts`、`secretary-context.ts`、`secretary-host.ts`、`FocusMemoryProposalCards.tsx`、`governance/*`）**：
  - 后端只增不改扩展 `TurnDeltaResult.includedEntries`（仅 `triggered`/`retrieved`，上限 5 条 × 80 字，不动真源 M0/M1–M6），由 `replyEntry.meta.recalledMemories` 透传；总秘回复末尾默认折叠 1 行诚实「本轮参考了 N 条记忆」（带二次确认忘掉与错误反馈）。
  - M6（按 `conflict`/`ruling`/`verification`/`deposit-proposal` 分文案，仅 `conflict`/`ruling` 计入侧栏红点）与护栏建议卡（`evidenceCount ≥ 3`、同时 ≤1 张、7 天静默、点 CTA 直达展开试跑预填）统一收敛进「待你处理」；治理弹窗全面去黑话并修复 `MemoryTab` 过滤 `'open'` 漏掉 `'asked'` 的既有 Bug。

## 验证真值与运行态

- **静态红线门**：`src/`（227 文件）+ `app/src/`（119 文件）共 **346/346 产品文件 ≤ 300 非空物理行且 ≤ 15% 注释**；零内联 `style=`/`style={{`/`cssText`；零冷蓝残留；`app/dist/studio/` 30 PNG（43,523 B）。
- **构建与全量回归**：`pnpm typecheck`、`pnpm --dir app exec tsc --noEmit`、`pnpm build:app`（`PixelStudioPane-MY2xZt7M.js` 34.78 kB、`index-DthWXKI2.js` 936.07 kB、`style-hZe8pqbu.css` 89.92 kB）、`pnpm build`（`lib/cli.js` + `lib/relay.js`）全绿；`DSH_HOME=$(mktemp -d) npx vitest run` **83/83 测试文件、446/446 用例全绿（35.86s）**。
- **本机与浏览器实测**：已重启 `node lib/cli.js start`（PID `19393`，`http://127.0.0.1:4330`）；Ego Browser 实测验证亮色透明浮雕（`topLeftCornerAlpha === 0`、`224px` 高、暖石侧栏 `rgb(247, 246, 244)`）、暗色桃木底（`#201a18`）、4 条 503 折叠为 1 条摘要、单行工位与零漏水输入台。注：本次尚未重新同步 `hknew` 公网中继。

## 已证伪 / 明确不做项

- **总秘不设「范围：全部仓库」隐形前缀下拉**：`/api/chat` 仅接收 `{text}`，拼隐形前缀会引入伪协议；总秘态直接隐藏 `#`/`@`/`@ws` 并禁贴图/拖拽。
- **紧凑态不做 196px 或 320px 内嵌展开**：12×8 菱形 + 64px 后墙最小需 224px，320px 内嵌会压垮 720p 对话区；定型为 224px 紧凑条 + 居中弹窗 zoom-2 全景。
- **记忆轻语不写「已沿用」、M6/建议卡不弹进主对话流**：注入不等于模型采用，统一写「本轮参考了 N 条记忆」且默认折叠 1 行；M6 与护栏建议只进「待你处理」收件箱。

## 下一步（≤ 5 条）

1. **本机肉眼体验与微调**：刷新已保留的 `http://127.0.0.1:4330` 标签页，实测亮/暗主题、像素工作室展开弹窗、点击工位小人跳转、单行左栏与「记忆与规则」弹窗。
2. **同步 `hknew` 公网中继（待确认后）**：运行 `bash scripts/deploy-hk-relay.sh hknew` 推送新 `app/dist/`（含 `studio/` 30 PNG）与 `lib/relay.js` 并验证真机 PWA。
3. **清理历史临时分支（待确认后）**：推送 `v3-pi-core` 并清理已合入的 `swarm-*` 临时本地分支。
