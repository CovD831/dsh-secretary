---
{
  "id": "verify.r0-anti-false-green",
  "version": 1,
  "kind": "gate",
  "point": "verify.command-contract",
  "trust": "public",
  "cases": "cases/",
  "stage": "observe",
  "enforce": false,
  "placement": { "timing": "pre", "enforce": true },
  "actionClass": "block",
  "requires": ["commands"],
  "params": {
    "require_exit_zero": { "type": "boolean", "default": true },
    "forbid_bypass_flags": { "type": "boolean", "default": true }
  },
  "rule": {
    "kind": "command_check",
    "inputField": "commands",
    "requireExitZero": true,
    "forbidPatterns": [
      "--no-verify",
      "git\\s+push\\b.*(?:\\s-f\\b|--force\\b)",
      "\\|\\|\\s*true\\b",
      "\\|\\|\\s*echo\\b",
      "--passWithNoTests\\b",
      "(?:\\s|;)exit\\s+0\\b"
    ]
  },
  "playbook": {
    "summary": "高风险或交付级改动必守 R0 十项防线与防结构性假绿（FG-001..FG-008）门禁，严禁吞错、跳过钩子或以单点替代全量验证。",
    "when": {
      "riskTiers": ["elevated"]
    },
    "steps": [
      "R0 事务与持久边界：外层事务用 SAVEPOINT 或重抛禁吞错；不可回滚外部副作用后置最外层提交；失败路径零部分写入",
      "R0 输入与历史边界：路径/数字 ID/URL 别名归一化与 Fail-Closed；改旧逻辑前必查 git log/blame 防冲掉既有修复",
      "防结构性假绿（FG-001..FG-008）：证据必须绑定精确 40 位或短 SHA + 真实运行环境 + 持久化回读，禁拿旧构建冒充实装",
      "命令与边界底线：至少自带 1 组负向/别名/回滚回归；禁 --no-verify、git push --force、|| true 或 --passWithNoTests"
    ]
  }
}
---

# R0 防线与防结构性假绿守卫

## 意图
将「R0 十项高频对抗防线」与「防结构性假绿（`FG-001`..`FG-008`）」沉淀为可复用零代码门禁与 Playbook：在执行阶段拦截绕过 Git 钩子、强推、空测试放行及吞掉失败退出码的伪验收命令，同时为中高风险工单注入事务隔离、后置副作用、输入别名归一化与 SHA 实装证据绑定指南。

## 判据
1. 若 `commands` 字段缺失（`null`/`undefined`），返回 `unmeasured(missing-input)`；
2. 若任一命令超时或中止（`timedOut` / `aborted`），返回 `unmeasured(timeout)`；
3. 若任一命令退出码非 `0`，或包含 `--no-verify`、`git push -f/--force`、`|| true`、`|| echo`、`--passWithNoTests`、`; exit 0` 等假绿绕过模式，返回 `deny`；
4. 所有命令均以 `0` 退出且未命中绕过模式时返回 `allow`。

## 正反例
见 `cases/cases.json`：覆盖真实测试命令全绿放行、强推/`--no-verify`/`|| true`/`--passWithNoTests` 拦截、非零退出码拦截，以及缺失输入 `missing-input` 与超时 `timeout` 三态诚实返回。

## 例外
仅限观测模式（`stage: observe`）试运行或老板在治理面板显式禁用；强推与 `--no-verify` 等高危绕过指令默认永不放行。

## 修复指引
请移除 `--no-verify`、`--force`、`|| true`、`--passWithNoTests` 等绕过标记，并在干净 Worktree 重跑真实可失败的验证命令且附带精确 SHA 与负向边界结果。
