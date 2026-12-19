# STATUS — dsh-secretary v7.6 (`v3-pi-core` · 快慢双环 Swarm 2 轮真浏览器打磨收敛)

> 更新日期：2026-12-19 ｜ 当前分支：`v3-pi-core`（最新提交 `b479463`，本机服务 `http://127.0.0.1:4330`，PID `23275`，库 `~/.dsh-secretary-v3`）

## 当前基线

- **Quiet Atelier 前端与双模型自用库（`~/.dsh-secretary-v3`）**：
  - 统一四端角标与 1:1 待办计数（桌面顶栏 / 侧栏 / Dock / 移动端含 M6 待确认与去重 `waiting_approval`）；总秘与直连工位支持 `ask_boss` 多选决策卡、像素工坊点击任务直达详情、返工回执卡独立轮次快照、运行态阶段全中文化，以及移动端 `<768px` 简洁模式收口与 `≥ 44px` 触控热区。
  - 快模型（`secretary` / `fastWorker` / `dreamer`）：`pinhaozhan/deepseek-v4.1-flash`；慢模型（`codingWorker` / 直连工位）：`pinhaozhan/glm-5.3`；已接入 `dsh-secretary` 与 `ohs-report`。
- **快慢双环 × 4 路并行真浏览器 Swarm 收敛（`a144f94` + `b479463`）**：
  - **沙盒与工作流闭环**：macOS Seatbelt 与 `sandbox.ts` 放行根及复合 `.env.<name>.(example|sample|template)` 只读（写与真凭据保持红线拦截），注入 `UV_NO_SYNC=1` + `UV_FROZEN=1` 阻止 `uv` 脏改 `uv.lock`；`run_task` 同 `workItemId`（含 `tk-`/`wi-`）自动续用未合并空闲 worktree；服务重启中断任务自动落 `【中断】` 回执卡。
  - **记忆与简报精度**：`Dreamer` 巩固跳过同源 `user_direct`/`user_ruling` 改口误报冲突并归一化 `topicKey`（`-`/`_`）；`detectHallucinatedDispatch` 补双子句纯人话空承诺拦截；`thread-briefing.ts` 截断自动防断反引号/粗体；`streaming-markdown.ts` 支持中文标点邻接加粗。
  - **测试基建**：`scripts/eval-packs/{regression,exploratory,holdout}.json` 全部清洗为 100% 纯自然语言；新增 `scripts/swarm-dogfood-harness.ts` 驱动多端口沙盒与 M0 + 前端 5 大不变量联合建簇分诊。

## 验证真值

- **构建与全量单测**：`pnpm build:app && pnpm typecheck && pnpm build && DSH_HOME=$(mktemp -d) npx vitest run` → **97/97 测试文件、509/509 用例全绿（34.20s）**；全部修改/新增产品文件 `≤ 298` 非空行（`App.tsx` 290/295）、注释 `≤ 2.7%`、`app/src/` 零内联样式与硬编码色值。
- **纯自然语言封印 `holdout` 留出集**：`node scripts/polish-fast-loop.ts --pack=holdout --out=.artifacts/swarm/holdout-final2.json` → **3/3 场景完成（0 超时、0 工具报错）**、KV Cache 命中率 **80.9%**（总秘 **91.1%**）、花费 **\$0.0280**、校验门 **3/3 `keep`**、**0 新增异常簇**（注：前一次运行 `holdout-final.json` 曾因第 3 场景上游超时触发 1 次瞬态超时）。

## 明确不做 / 观察冻结项

- `ui:secretary-bubble-leaks-internal-task-id`（`deterministic=false`，单样本 LLM 偶发吐词抖动）与 M0 单次只读 `ls`/`grep` 探路噪声保留在 `observing` 观察池，不打脆弱正则补丁。

## 下一步（≤ 3 条）

1. **刷新 `http://127.0.0.1:4330` 实战使用**：用纯自然语言派发 `dsh-secretary` 和 `ohs-report` 真实需求（重点体验像素工坊直达、返工独立回执与多选拍板卡）。
2. **周期性零成本审账**：积攒多轮真实使用轨迹后运行 `node scripts/polish-fast-loop.ts --audit-state=~/.dsh-secretary-v3`，按《根因分诊单》只修跨轮复现共因。
3. **复核待观察 M0 工具探路噪声**：若后续真实任务仍出现特定只读 `ls`/`read` 高频报错，再按需补 `T2` 反实验定向治理。
