# STATUS — dsh-secretary v7.9.1 (`v3-pi-core` · 慢循环收敛与真实浏览器复测通关)

> 更新日期：2026-12-20 ｜ 当前分支：`v3-pi-core`（v7.9.1 收敛基线已固化提交；本地 `:4330` 守护进程已基于最新 `lib/` 与 `app/dist/` 重新拉起生效）

## 当前基线

- **只读 Git 零壳工具与流式防抢占**（`git-readonly-tool.ts`, `worker-pi-exec.ts`, `briefing-executor.ts`, `secretary-host.ts`, `useWorkbenchData.ts`, `workbench-bus-events.ts`, `useSecretarySend.ts`, `feed-reducer.ts`, `sse.ts`）：
  - `run_readonly` Pi 子代理装配专用只读 `git_readonly`（支持 `status`/`log`/`show`/`diff`/`rev-list`，严格拦截 `.env`/密钥路径并脱敏 16KB 截断），消除直接翻 `.git/objects` 二进制对象。
  - `BriefingExecutor` 简报期间从 `AgentSession` 模型侧隐藏 `task_status`（结束/`finally` 自动恢复），批次聚合窗 `45s`，`TaskBriefingScheduler` 线程侧补 `sessionEpoch` 隔离，老板抢占流式简报时保留被抢占 `chat.aborted(source='briefing')` 语义并清零 409/跨任务轮询。
- **直连工位线程可靠性与 CJK 续流**（`pi-driver.ts`, `pi-driver-helpers.ts`, `turn-executor.ts`, `manager.ts`, `thread-store.ts`, `worktree-delivery.ts`, `app.ts`）：
  - 修复流式中途 `Steer` 拆分 `**bold**` Markdown 或粘连段落（`sealActiveAssistant` 就地 seal + 段落分隔）；重启自愈为意外中断的直连线程写入可见系统提示并通知秘书。
  - 主干前进合并冲突经 `formatGitConflictError` 清洗为人话（隐藏原始 git 堆栈噪声）。
- **前端多端交互与无闪烁收敛**（`App.tsx`, `DiffDock.tsx`, `TaskDetailPanel.tsx`, `SecretaryDeliveryBar.tsx`, `LiveActivityBar.tsx`, `SecretaryFeed.tsx`, `feed-digest.ts`, `summary-cleaner.ts`, `GovernanceModal.tsx`, `mobile.css`）：
  - `SecretaryDeliveryBar` 冻结每轮快照（`已由后续轮次接续` 禁用旧芯片误合入，主芯片合入后多轮同源芯片统一同步 `已合入`），补齐 `存在未测项` / `未完成验证` 标签与 `canMergeTaskWorktree`（仅允许 `unmeasured` 停机由老板显式两步合入）。
  - `[审阅变更]` 在桌面与 390px 移动端直达 `代码变更` Diff 页签且支持 1 键返聊；`LiveActivityBar` 封顶 2 胶囊 + `+N 项并行` 并脱敏临时工作目录；窗口 `<1024px <-> 1440px` 自动恢复右栏；`digestSecretaryFeed` 折叠紧邻简报前的重复 `kind='ruling'` 气泡；`GovernanceModal` 支持 `Escape` 关闭。
- **返工续枝与记忆防撞收敛**（`secretary-tools.ts`, `work-items.ts`, `secretary-context.ts`, `briefing-prompts.ts`, `dreamer.ts`, `dreamer-helpers.ts`）：
  - `run_task` 续改未合入 `workItemId` 自动清除无受保护路径的陈旧验收单；`memory_write` 统一对 `m2`/`m3` 强制校验或从 `slug` 推导 `topicKey` 并在改口时覆盖旧条目。
  - `MemoryDreamer` 从持久化 M1 活跃页播种跨批次 `topicCounts`（跳过带 `topicKey` 的完全重复 M1 句并顺延重名后缀），消除跨批次 M1 转述触发 M6 假冲突。

## 验证真值

- **红线与全量单测**：自动化扫描确认所有修改/新增产品 `.ts`/`.tsx` 均 `<= 293` 非空行（`App.tsx` 284、`DiffDock.tsx` 293、`MemoryTab.tsx` 287、`secretary-tools.ts` 279、`dreamer.ts` 280）、注释占比 `<= 1.6%`、`app/src/` 零内联样式与新增硬编码色值、`app/public/studio` 30 PNG 保持 `< 60 KB`；`pnpm build:app && pnpm typecheck && pnpm build` 退出码 `0`；`DSH_HOME=$(mktemp -d) npx vitest run` **107/107 文件、556/556 用例全过（0 失败、0 跳过）**。
- **真实模型 + `ego-browser` 收敛复测（Wave 3 → Wave 4 / Wave 4.1）**：
  - Wave 3（4 路探索，632 M0 / Cache 82% / `$0.5169`）暴露的 24 项问题集中修复后，Wave 4（3 路复测累计 412 M0 / Cache 83.5% / `$0.2278`，0 残留沙盒进程、`__dshProbe` 0 错误）实测验证：只读 Git 检查耗时由 **177.6s–343.5s 降至 14.8s（0 次 `.git/objects` 读取）**；简报抢占 **0 个 409**；并发任务 `<=2` 胶囊+`+1 项并行`且 0 临时路径泄露；M3 两轮改口干净覆盖且 Dreamer **0 假 M6 冲突**；文档改写 + `已由后续轮次接续` + 两步合入 + 390px 移动端直达 Diff + 直连 `Steer` 加粗不断裂全部通过，Wave 4.1 复测 `uiFindings=0`。

## 明确不做项

- `triage` 中历史跨波次 `ohs-report` 测试环境缺失导致的外部失败簇（如缺失 `.venv` 或 `data/raw_projects/` 样本）属外部样本仓自身条件，不在本仓强改或放行假绿灯。
- 仅完成本地 `v3-pi-core` 分支提交，未执行 `git push`，未触碰 `~/.dsh`。

## 下一步（≤ 3 条）

1. **启动 Wave 5 深水区 `/swarm` 并行压测**：聚焦前四波未深测的主干前进合并冲突人话提示、高阶工作流/连接器与多端并发混沌。
2. **按需补齐外部历史 Commit 盲测播种器**：在 `scripts/swarm-dogfood-harness.ts` 扩充 `--seed-commit=<sha>` 以自动化跑历史真实 `fix` commit 盲测 Oracle。
3. **持续日常使用观察（Observing 池）与按需推送**：在最新 `:4330` 日常使用中积累真实摩擦样本，确认无回归后按老板指令推送远端分支。
