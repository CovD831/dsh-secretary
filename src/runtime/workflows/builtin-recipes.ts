/** 内置工作流配方目录（与 WorkflowStore 分离以控单文件体量）：含通用研发 SOP ticket-to-pr 配方。 */
import type { WorkflowRecipe } from './types.ts'

export const BUILTIN_WORKFLOW_RECIPES: readonly WorkflowRecipe[] = [
  {
    id: 'ideate-ship',
    name: '发散 → 审校 Spec → 拍板 → 实现 → 异构验收',
    description: '高配多 AI 接力：发散位提出 3 个差异化方案，主帅位对照代码收敛唯一 Spec（降级同源自动折叠），你一键拍板后交由执行位隔离 Worktree 实现并异构复核。',
    builtin: true,
    steps: [
      {
        kind: 'agent', id: 'ideate', label: '发散方案', profile: 'ideator', mode: 'readonly',
        prompt: '针对以下需求做发散思考，给出 2–3 个真正差异化的技术方案（含核心思路、收益与主要风险，每方案 ≤ 6 行）：\n\n{{input}}',
      },
      {
        kind: 'agent', id: 'spec', label: '主帅审校收敛 Spec', profile: 'lead', mode: 'readonly',
        skipIfSameTargetAs: 'ideate',
        prompt: '对照当前仓库真实代码审校以下发散方案，砍掉脱离代码现状的方案，收敛出唯一可执行 Spec（精确文件路径、改动边界、关键风险与定向验证命令）：\n\n原始需求：\n{{input}}\n\n发散方案：\n{{steps.ideate.output}}',
      },
      {
        kind: 'gate', id: 'approve_spec', label: '老板拍板 Spec', showStepOutput: 'spec',
        question: '请确认上述收敛方案（可附修改意见），放行后将在隔离 Worktree 启动编码实现',
      },
      {
        kind: 'agent', id: 'implement', label: 'Worktree 编码实现', profile: 'executor', mode: 'coding', editMode: 'worktree',
        prompt: '严格按以下已拍板 Spec 实现并运行定向验证，不要偏离改动边界：\n\n原始需求：{{input}}\n\n收敛 Spec：\n{{steps.spec.output}}\n\n老板补充意见：{{gate.approve_spec.note}}',
      },
      {
        kind: 'agent', id: 'review', label: '异构代码复核', profile: 'reviewer', mode: 'readonly',
        cwdFromStep: 'implement', skipIfSameTargetAs: 'implement',
        prompt: '对刚才在隔离工作区完成的编码改动做独立复核，结合当前工作区真实代码与下方 git diff 指出边界 Bug、回归风险与遗漏测试：\n\nSpec：\n{{steps.spec.output}}\n\n实际改动文件：\n{{steps.implement.files}}\n\n真实 git diff：\n{{steps.implement.diff}}\n\n实现交付摘要：\n{{steps.implement.output}}',
      },
    ],
  },
  {
    id: 'council',
    name: '多 AI 并行会诊',
    description: '主帅、发散位、执行位三路并发只读分析同一难题，最后由主帅汇总「共识 / 分歧 / 最硬反例 / 建议」。',
    builtin: true,
    steps: [
      {
        kind: 'parallel', id: 'panel', label: '三路并行会诊',
        branches: [
          { id: 'lead', label: '主帅视角', profile: 'lead', mode: 'readonly', prompt: '从架构边界与工程经济学独立分析以下问题并给出最硬反例：\n\n{{input}}' },
          { id: 'ideator', label: '发散视角', profile: 'ideator', mode: 'readonly', prompt: '从非常规替代方案与长期演进视角独立分析以下问题：\n\n{{input}}' },
          { id: 'executor', label: '落地视角', profile: 'executor', mode: 'readonly', prompt: '从具体代码实现复杂度、边界坑与测试验证成本独立分析以下问题：\n\n{{input}}' },
        ],
      },
      {
        kind: 'agent', id: 'synthesize', label: '收敛对照结论', profile: 'lead', mode: 'readonly',
        prompt: '综合三路会诊意见，按「核心共识 / 关键分歧 / 最硬反例 / 推荐下一步」输出精炼决策卡：\n\n原始问题：{{input}}\n\n各方意见：\n{{steps.panel.output}}',
      },
    ],
  },
  {
    id: 'google-ops',
    name: 'Google Flow / Colab 生态作业',
    description: '先只读核查 Flow 积分 / Colab 算力余额并出操作清单，经老板显式拍板确认费用后再执行。',
    builtin: true,
    steps: [
      {
        kind: 'agent', id: 'plan_ops', label: '核查余额与起草命令', profile: 'ideator', mode: 'readonly',
        capabilities: ['gflow', 'colab'],
        prompt: '先用只读命令核查本机 gflow 积分（`gflow credits`）或 Colab 状态（`colab-kit status`），再针对以下需求列出精确待执行命令、预估积分/GPU 开销与产物保存路径（严禁在本步骤直接扣费或租卡）：\n\n{{input}}',
      },
      {
        kind: 'gate', id: 'approve_spend', label: '扣费 / 租卡前确认', showStepOutput: 'plan_ops',
        authorizesSpend: true,
        question: '请确认上述 Flow 积分或 Colab 算力开销，批准后将执行对应命令',
      },
      {
        kind: 'agent', id: 'execute_ops', label: '执行并回传产物', profile: 'ideator', mode: 'coding', editMode: 'in-place',
        capabilities: ['gflow', 'colab'],
        prompt: '按已确认计划执行操作，并将生成的图片/视频/结果产物路径清晰汇报（若老板有补充意见请优先遵循）：\n\n计划：\n{{steps.plan_ops.output}}\n\n老板补充：{{gate.approve_spend.note}}',
      },
    ],
  },
  {
    id: 'ticket-to-pr',
    name: '工单接单 → Worktree 研发 → 对抗评审 → H2 人工拍板',
    description: '平台无关的通用交付流水线：基于主干真代码核对显式入列工单，过 H1 定界确认后隔离 Worktree 开发、自查 R0 防线并做独立对抗评审，最终停在 H2 人工终审交接点（严禁自动合主干或关单）。',
    builtin: true,
    steps: [
      {
        kind: 'agent', id: 'intake', label: '基线核对与需求定界', profile: 'lead', mode: 'readonly',
        prompt: [
          '仅处理显式纳入 AI 开发队列的工单，先只读核查当前仓库主干（origin/main 或 origin/master）真实代码与关联历史提交：',
          '1. 按「本次改动（精确命中条件）/ 保持不变（不动边界）/ 执行顺序」拆清行为契约，严禁用长顿号混串维度；',
          '2. 评定风险等级 tier:A / tier:B / tier:C（涉及权限、迁移、资金、常驻进程或公共入口必须 tier:A）；',
          '3. 列出 1 组正向验收路径与至少 2 类负向边界（越权、空值/别名、幂等重放、失败回滚）及对应验证命令。',
          '',
          '工单与需求输入：',
          '{{input}}',
        ].join('\n'),
      },
      {
        kind: 'gate', id: 'gate_h1', label: 'H1 范围与风险确认', showStepOutput: 'intake',
        reworkToStep: 'intake', maxReworks: 2,
        question: '请确认 H1 工单定界、风险分级与验收清单，放行后将创建独立 Worktree 进入开发',
      },
      {
        kind: 'agent', id: 'implement', label: 'Worktree 研发与 R0 自检', profile: 'executor', mode: 'coding', editMode: 'worktree',
        prompt: [
          '在隔离 Worktree 基于主干实现以下已确认方案（严禁反向合入 develop/release，改旧代码先用 git log/blame 查清历史语义）：',
          '1. 严格过 R0 高频防线：外层事务保存点/重抛不吞错、不可回滚副作用后置提交、失败零部分写入、路径/ID/URL 别名归一化与 Fail-Closed、杜绝空 catch 与 || true；',
          '2. 补齐正向 + 负向回归单测，运行真实可证伪验收命令（禁 --no-verify、禁 --passWithNoTests、禁跳过断言）；',
          '3. 汇报精确 HEAD SHA、实测命令退出码与固定交接卡（未测维度诚实标 NOT RUN / UNMEASURED）。',
          '',
          '原始工单：{{input}}',
          'H1 定界方案：{{steps.intake.output}}',
          '人工补充意见：{{gate.gate_h1.note}}',
          '返修打回意见：{{rework.feedback}}',
        ].join('\n'),
      },
      {
        kind: 'agent', id: 'adversarial_review', label: '独立只读对抗评审', profile: 'reviewer', mode: 'readonly',
        cwdFromStep: 'implement', skipIfSameTargetAs: 'implement',
        prompt: [
          '以【独立只读对抗评审者】身份审阅本次 Worktree 交付（严禁修改源码或替人工审批）：',
          '1. 核对 H1 契约、实际改动文件与 git diff，查验是否存在 R0 违例（吞错、部分写入、提前发副作用、输入别名绕过）及结构性假绿（FG-001..FG-008）；',
          '2. 针对核心改动构造 2–3 个破坏性反例探针（越权 / 空值 / 并发重放 / 异常中断）并逐条核查是否会破坏已有回归；',
          '3. 按「首句结论（预审零阻塞 或 存在 P0/P1 阻断）+ P0/P1/P2 清单（含文件:行号）+ 绑定 head_sha」输出交接意见。',
          '',
          'H1 方案：{{steps.intake.output}}',
          '改动文件：{{steps.implement.files}}',
          '真实 git diff：{{steps.implement.diff}}',
          '研发交付摘要：{{steps.implement.output}}',
        ].join('\n'),
      },
      {
        kind: 'gate', id: 'gate_h2', label: 'H2 人工验收与主干合入', showStepOutput: 'adversarial_review',
        reworkToStep: 'implement', maxReworks: 2,
        question: 'H2 人工终审：请核对测试实装、红框图证与对抗评审意见。放行仅归档交接摘要；主干合入与关单仍由人类在平台执行（如需返修请打回）。',
      },
    ],
  },
]
