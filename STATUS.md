# STATUS — dsh-secretary v7.7 (`v3-pi-core` · 总秘输入框上下文升级：设备 / 工作区快挂 / 附件与 @文件)

> 更新日期：2026-12-19 ｜ 当前分支：`v3-pi-core`（本机服务 `http://127.0.0.1:4330`，PID `14685`，库 `~/.dsh-secretary-v3`）

## 当前基线

- **总秘与直连输入框上下文能力（桌面 + 手机全对齐）**：
  - **指定操控设备**：输入框底栏直接露出 Fleet 主机切换胶囊（本机 / 已配对远程主机 / 扫码配对 / 管理设备抽屉），不再藏在折叠侧栏深处。
  - **工作区锁定 + 一键加目录**：总秘输入框默认保持 `自动匹配`，支持锁定指定工作区或通过 `+ 选择本地文件夹为工作区…`（macOS 原生 Finder 弹窗 / 手动路径，`editMode: 'auto'` 自动识别 Git `worktree` 或普通目录 `in-place`）；同时修复 `SettingsWorkspacesPanel` 未读取 `pickDirectory().probe.path` 的旧 Bug。
  - **全量附件（图片 + 文本/代码）与 `@` 文件引用**：`AttachmentStore` 与 `/api/chat` / `SecretaryHost.chat()` 打通工作区提示、`@` 文件引用、图片多模态直传与文本/代码摘要脱敏注入（严格拒收 `.env`/私钥/`.svg`/二进制，下载加 `CSP sandbox` + `nosniff`），总秘保持物理零执行；锁定的工作区由 `run_readonly` / `run_task` / `thread_dispatch` 确定性继承；老板气泡同步展示工作区与附件芯片。
- **双模型与前序收敛基线**：
  - 统一四端角标与 1:1 待办、快慢双环 Swarm 收敛特性（Seatbelt `.env*.(example|sample|template)` / `UV_FROZEN` / worktree 复用 / Dreamer / 简报防幻觉 / `DESIGN.md` Quiet Atelier）均保留且全绿。

## 验证真值

- **构建与全量单测**：`pnpm build:app && pnpm typecheck && pnpm build && DSH_HOME=$(mktemp -d) npx vitest run` → **98/98 测试文件、514/514 用例全绿（38.76s，0 跳过）**；全部改写/新增产品文件 `≤ 298` 非空行（`App.tsx` 287/295、`secretary-host.ts` 293/300、`secretary-tools.ts` 298/300）、`app/src/` 零内联样式与新增硬编码色值。
- **实机浏览器验收（`ego-browser` + `:4330` 与隔离临时后端）**：桌面 Dark/Light（1440×900）与移动端（390×844）零横向溢出；设备切换弹窗、`dsh-secretary` `@` 补全（30 条文件命中）、手动添加普通目录工作区 + `.md` 附件上传发送与气泡芯片回显实测通过。

## 明确不做 / 观察冻结项

- 总秘输入框不放 `#` 执行器切换（遵循确认：执行器选择留在直连工位内部）。
- 设备菜单先收口在现有多机 Fleet（暂不把单机 SSH 连接器直接混入设备下拉）。

## 下一步（≤ 3 条）

1. **刷新 `http://127.0.0.1:4330` 体验新版对话框**：可直接点底栏设备名切主机、点工作区锁定项目或直接选本机普通文件夹，并用 `@` / 拖拽附件发给总秘。
2. **远程或非 macOS 访问加目录**：在非回环访问下弹窗会显示路径输入框，直接粘贴目标主机上的绝对路径即可即时挂载。
3. **跨端补测（可选）**：如已配对第二台远程主机或手机扫码端，可实机切换 `Fleet` 主机验证远端工作区自动清空与重置切换。
