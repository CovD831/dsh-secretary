# STATUS — dsh-secretary v6.2 (`v3-pi-core` · 静默总秘焦点 + 右侧统一实景视口 + L1 只读远程看屏)

> 更新日期：2026-12-17 ｜ 当前分支：`v3-pi-core`（含 v6.1 暖石令牌/单色 Harness 图标/对话流净化/护城河浮现 + v6.2 方案 1 右侧实景视口 + L1 只读看屏；前序基线 `9b3752f`）

## 当前基线

- **右侧可拖宽统一「实景视口」（方案 1：`DiffDock.tsx`、`Topbar.tsx`、`PixelStudioPane.tsx`、`RemoteScreenPane.tsx`）**：
  - 彻底撤掉顶部 `5.3:1` 通栏，还总秘对话流 **100% 垂直高度**（`DesktopSessionStage.tsx` 零顶部占高）；顶栏右侧提供全频道统一的 **`实景视口`** 开关（持久化 `dsh.viewport.mode`: `'studio' | 'screen'`）。
  - **`像素工作室`（`studio`）**：迁入右侧可拖宽 Dock（`280px` 近方形视口匹配 1.4:1 等距桃木房间，亮色透明浮雕于 `--bg-panel` / 暗色 `#201a18` 桃木暗场，`React.lazy` 独立分包 `35.79 kB` + 30 张 PNG 共 43.5KB），下方附带「工位快捷入口」（前 6 活跃工位带 `HarnessIcon` 一键直达）与 zoom-2 全景弹窗。
  - **`远程屏幕`（`screen` · L1 只读看屏）**：隐私优先默认待机（挂载仅查 `/api/screen/status`，绝不私自抓屏），显式点击「开始看屏 / 单次抓拍」才按序拉帧（`1 fps` / `0.5 fps`、`visibilitychange` 切后台自动暂停、`URL.revokeObjectURL` 即时防泄漏），支持 16:9 拖宽 + 全屏弹窗，并可切换查看 `Agent 浏览器快照`。
- **L1 只读远程屏幕后端（`src/server/screen-routes.ts`、`src/server/app.ts`）**：
  - 自动继承 `SecretaryHttpServer` 全量回环/`MobileAuth` 鉴权（未授权远端 401）；`GET /api/screen/status` 返回平台支持态与最多 8 条最新 `bc-*.png`；`GET /api/screen/frame` 450ms 单飞限流（≤2fps）、临时目录即用即删、无权限诚实返回 `403 permission_required`（非 macOS 返回 `501 unsupported`）。
- **既有 v6.1 成果全量保留**：Warm-Neutral Stone 全叠加态 WCAG AA 令牌、单色 `HarnessIcon`、左栏单行工位与最近/分组切换、零漏水总秘输入台、错误聚合 `feed-digest`、诚实记忆轻语（`meta.recalledMemories`）、M6 四类分诊与治理弹窗去黑话。

## 验证真值与运行态

- **静态红线门**：`src/` + `app/src/` 共 **348/348 产品文件 ≤ 300 非空物理行且 ≤ 15% 注释**，零内联 `style=`/`cssText`，零冷蓝残留。
- **构建与全量回归**：`pnpm typecheck`、`pnpm --dir app exec tsc --noEmit`、`pnpm build:app`（`PixelStudioPane-DqTRFqmR.js` 35.79 kB、`style-Dhsc53tS.css` 92.64 kB、`index-nhtqdbNA.js` 945.15 kB）、`pnpm build` 全绿；`DSH_HOME=$(mktemp -d) npx vitest run` **85/85 测试文件、455/455 用例全绿（30.91s）**。
- **本机与浏览器实测**：已重启 `node lib/cli.js start`（PID `88993`，`http://127.0.0.1:4330`）；Ego Browser 实测验证：① 总秘顶部零通栏（时间线高度 `741px`）；② 右侧 `实景视口` 切出 `550×280` 桃木工作室 + 工位快跳；③ `远程屏幕` 默认待机零抓拍，点「单次抓拍」诚实返回 macOS 屏幕录制权限指引与浏览器快照切换按钮。注：尚未同步 `hknew` 公网中继。

## 已证伪 / 明确不做项

- **不在顶部通栏放斜视角像素房间或单块 16:9 屏幕**：5.3:1 矮通栏会让 1.4:1 等距菱形与 16:9 桌面画面左右大面积浪费并挤压对话高度，已统一迁至右侧可拖宽视口。
- **默认不后台静默抓屏**：看屏必须由用户显式开启，切标签页/关闭视口自动停帧，临时截图即用即删。

## 下一步（≤ 5 条）

1. **体验右侧实景视口与授权实测**：在已打开的 `http://127.0.0.1:4330` 点右上角「实景视口」按钮切换「像素工作室 / 远程屏幕」；若要在当前 Mac 开启桌面看屏，在「系统设置 → 隐私与安全性 → 屏幕录制」勾选运行服务的终端/Node 后点「重试」即可出实时画面。
2. **同步 `hknew` 公网中继（待确认后）**：执行 `bash scripts/deploy-hk-relay.sh hknew` 推送新 `app/dist/` 与 `lib/relay.js`，验证手机远程看屏与中继鉴权。
3. **清理历史临时分支（待确认后）**：推送 `v3-pi-core` 并清理本地已合入的 `swarm-*` 临时分支。
