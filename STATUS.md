# STATUS — dsh-secretary v7.5 (`v3-pi-core` · Muse 极简人话 + 真浏览器狗粮 2 轮收敛)

> 更新日期：2026-12-18 ｜ 当前分支：`v3-pi-core`（本机服务 `http://127.0.0.1:4330`，库 `~/.dsh-secretary-v3`）

## 当前基线

- **Quiet Atelier 前端与双模型自用库（`~/.dsh-secretary-v3`）**：
  - 默认暗色 `#161514` + 可切亮色 `#FAF9F6`；总秘归一化入口 + 像素工坊实时在岗 + 左栏一键零弹窗 `+ 新建`（带建树加载态）。
  - 快模型（`secretary` / `fastWorker` / `dreamer`）：`pinhaozhan/deepseek-v4.1-flash`；慢模型（`codingWorker` / 直连工位）：`pinhaozhan/glm-5.3`；已接入 `dsh-secretary` 与 `ohs-report`。
- **M1 反局部最优闭环基建（`65764bf` / `2e63b97` / `04075ec`）**：
  - 1-Hop 高扇入 Hub 过滤、`reopened` 强制升 T2、持久化问题簇账本（含 `runId` 幂等与 `observe_guardrail` 安全门独立分档）、跨仓确定性路由、`verify.changed-paths` 收窄 `shell-blind` 至真盲区、硬红线防重撞熔断。
- **Muse 极简人话 + 2 轮真浏览器狗粮全量收口（`004437f` + 本次提交）**：
  - **人话总秘与中文项目简称识别**：接活只回 1 句自然短话（≤ 25 字，藏起 `worktree`/文件名/内部黑话），`readWorkspaceBrief` 自动提取 `package.json` / `pyproject.toml` 简介（说“职业卫生那个项目”直认 `ohs-report`）。
  - **前后端 6+2 项真实体验断点清零**：默认 `receipt` 模式主时间线必落精简结论回执卡；`PixelStudioPane` 接入后台 `tasks` 实时显示在岗小人；`待处理` 角标与 `待你处理` 首屏失败/限流任务 1:1 对齐；流式胶囊去重并转中文；顶栏与侧栏不再重复设置/主题图标；`+ 新建` 增建树加载态。
  - **只读宽泛排查与摘要清洗增强**：`read(offset 越界)` 返回非错误总行数提示防熔断与伪簇污染；只读轮次上限放宽至 `15`（第 12 轮收口提醒）；只读 `find` 自动附 `(NL)` 行数（跳过 `.env*` 与二进制）；`extractL1Conclusion` 滤除模板开场废话并优先抓 `结论：`。

## 验证真值

- **构建与全量单测**：`pnpm build:app && pnpm typecheck && pnpm build && DSH_HOME=$(mktemp -d) npx vitest run` → **88/88 测试文件、473/473 用例全绿（32.84s）**；全部修改文件 ≤ 298 非空行、注释 ≤ 2.8%。
- **第 2 轮全自然语言真浏览器狗粮（`004437f`）**：零文件名/函数名/英文仓 ID 输入，6 会话 / 221 M0 事件 / 0 JS 报错 / 0 重复图标 / 全局缓存命中 **73.9%** / 总花费 **\$0.0552** / 账本 **0 异常簇**（较第 1 轮 38 簇降至 0 异常）。

## 下一步（≤ 3 条）

1. **刷新 `http://127.0.0.1:4330` 真实日用**：直接用自然语言派发 `dsh-secretary` 和 `ohs-report` 的真实需求，随时挑人话语气或交互刺。
2. **周期性零成本审账**：攒够几轮真实使用后执行 `node scripts/polish-fast-loop.ts --audit-state=~/.dsh-secretary-v3`，按《根因分诊单》只修多样本共因。
3. **按需接入远程私网**：Tailscale 私网直连 Mac `4330` 并按需补充跨设备网络配置。
