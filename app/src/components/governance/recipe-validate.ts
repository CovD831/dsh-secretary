/** 客户端零依赖配方校验器：严格镜像 src/runtime/workflows/types.ts 的 WorkflowRecipeSchema，输出精确字段路径与只读步骤流预览。 */
const WORKFLOW_ID_RE = /^[a-z][a-z0-9-]{0,47}$/
const STEP_ID_RE = /^[a-z][a-z0-9_-]{0,40}$/i
const VALID_MODES = new Set(['readonly', 'coding'])
const VALID_EDIT_MODES = new Set(['worktree', 'in-place'])
const VALID_CAPS = new Set(['gflow', 'colab', 'web', 'github', 'cloudflare', 'ego', 'desktop'])

export interface RecipeBranchPreview {
  readonly id: string
  readonly label: string
  readonly profile: string
  readonly mode: string
  readonly editMode?: string
  readonly capabilities: readonly string[]
  readonly cwdFromStep?: string
  readonly skipIfSameTargetAs?: string
}

export interface RecipeStepPreview {
  readonly id: string
  readonly kind: 'agent' | 'parallel' | 'gate' | 'check'
  readonly label: string
  readonly profile?: string
  readonly mode?: string
  readonly editMode?: string
  readonly capabilities?: readonly string[]
  readonly cwdFromStep?: string
  readonly skipIfSameTargetAs?: string
  readonly showStepOutput?: string
  readonly authorizesSpend?: boolean
  readonly question?: string
  readonly command?: string
  readonly timeoutSeconds?: number
  readonly reworkToStep?: string
  readonly maxReworks?: number
  readonly branches?: readonly RecipeBranchPreview[]
}

export interface RecipeValidationResult {
  readonly ok: boolean
  readonly errors: readonly string[]
  readonly steps: readonly RecipeStepPreview[]
  readonly parsedSteps?: readonly Record<string, unknown>[]
}

const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v))
const nonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0

function validateBranch(raw: unknown, prefix: string, errors: string[]): RecipeBranchPreview | null {
  if (!isRec(raw)) { errors.push(`${prefix}: 必须是对象`); return null }
  const id = typeof raw.id === 'string' ? raw.id : ''
  if (!STEP_ID_RE.test(id)) errors.push(`${prefix}.id: 须字母开头，仅含字母/数字/下划线/连字符（≤41位）`)
  if (!nonEmptyStr(raw.profile) || raw.profile.trim().length > 60) errors.push(`${prefix}.profile: 必须为 1–60 字非空字符串`)
  if (!nonEmptyStr(raw.prompt) || raw.prompt.trim().length > 8000) errors.push(`${prefix}.prompt: 必须为 1–8000 字非空字符串`)
  const mode = raw.mode === undefined ? 'readonly' : raw.mode
  if (typeof mode !== 'string' || !VALID_MODES.has(mode)) errors.push(`${prefix}.mode: 仅支持 readonly 或 coding`)
  if (raw.editMode !== undefined && (typeof raw.editMode !== 'string' || !VALID_EDIT_MODES.has(raw.editMode))) {
    errors.push(`${prefix}.editMode: 仅支持 worktree 或 in-place`)
  }
  const caps: string[] = []
  if (raw.capabilities !== undefined) {
    if (!Array.isArray(raw.capabilities)) errors.push(`${prefix}.capabilities: 必须是字符串数组`)
    else {
      raw.capabilities.forEach((c, idx) => {
        if (typeof c !== 'string' || !VALID_CAPS.has(c)) errors.push(`${prefix}.capabilities[${idx}]: 不支持的能力包 "${String(c)}"`)
        else caps.push(c)
      })
    }
  }
  if (raw.cwdFromStep !== undefined && (typeof raw.cwdFromStep !== 'string' || !STEP_ID_RE.test(raw.cwdFromStep))) {
    errors.push(`${prefix}.cwdFromStep: 非法步骤 ID 引用`)
  }
  if (raw.skipIfSameTargetAs !== undefined && (!nonEmptyStr(raw.skipIfSameTargetAs) || raw.skipIfSameTargetAs.trim().length > 40)) {
    errors.push(`${prefix}.skipIfSameTargetAs: 必须为 1–40 字非空字符串`)
  }
  return {
    id: id || '?',
    label: nonEmptyStr(raw.label) ? raw.label.trim() : (id || '?'),
    profile: nonEmptyStr(raw.profile) ? raw.profile.trim() : '?',
    mode: typeof mode === 'string' ? mode : 'readonly',
    ...(typeof raw.editMode === 'string' ? { editMode: raw.editMode } : {}),
    capabilities: caps,
    ...(typeof raw.cwdFromStep === 'string' ? { cwdFromStep: raw.cwdFromStep } : {}),
    ...(typeof raw.skipIfSameTargetAs === 'string' ? { skipIfSameTargetAs: raw.skipIfSameTargetAs } : {}),
  }
}

export function validateRecipeDraft(input: {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly stepsJson: string
}): RecipeValidationResult {
  const errors: string[] = []
  const cleanId = input.id.trim().toLowerCase()
  if (!WORKFLOW_ID_RE.test(cleanId)) errors.push('id: 仅允许小写字母开头与小写字母/数字/连字符（最长 48 位）')
  if (!input.name.trim() || input.name.trim().length > 80) errors.push('name: 必须为 1–80 字非空字符串')
  if (input.description.trim().length > 300) errors.push('description: 最长 300 字')

  let parsed: unknown
  try { parsed = JSON.parse(input.stepsJson) } catch (err) {
    errors.push(`steps: JSON 解析失败（${err instanceof Error ? err.message : String(err)}）`)
    return { ok: false, errors, steps: [] }
  }
  if (!Array.isArray(parsed)) {
    errors.push('steps: 必须是步骤数组 [...]')
    return { ok: false, errors, steps: [] }
  }
  if (parsed.length < 1 || parsed.length > 16) errors.push('steps: 步骤数需在 1–16 之间')

  const seenIds = new Set<string>()
  const previews: RecipeStepPreview[] = []
  parsed.forEach((raw, idx) => {
    const p = `steps[${idx}]`
    if (!isRec(raw)) { errors.push(`${p}: 必须是对象`); return }
    const kind = raw.kind
    const id = typeof raw.id === 'string' ? raw.id : ''
    if (id) {
      if (seenIds.has(id)) errors.push(`${p}.id: 步骤 ID "${id}" 重复`)
      seenIds.add(id)
    }
    if (kind === 'agent') {
      const b = validateBranch(raw, p, errors)
      if (b) previews.push({ kind: 'agent', ...b })
    } else if (kind === 'parallel') {
      if (!STEP_ID_RE.test(id)) errors.push(`${p}.id: 须字母开头，仅含字母/数字/下划线/连字符`)
      if (!Array.isArray(raw.branches) || raw.branches.length < 1 || raw.branches.length > 5) {
        errors.push(`${p}.branches: 必须包含 1–5 个并行分支`)
      }
      const branches: RecipeBranchPreview[] = []
      if (Array.isArray(raw.branches)) {
        raw.branches.forEach((br, bi) => {
          const item = validateBranch(br, `${p}.branches[${bi}]`, errors)
          if (item) branches.push(item)
        })
      }
      previews.push({ id: id || '?', kind: 'parallel', label: nonEmptyStr(raw.label) ? raw.label.trim() : (id || '?'), branches })
    } else if (kind === 'gate') {
      if (!STEP_ID_RE.test(id)) errors.push(`${p}.id: 须字母开头，仅含字母/数字/下划线/连字符`)
      if (!nonEmptyStr(raw.question) || raw.question.trim().length > 400) errors.push(`${p}.question: 必须为 1–400 字非空字符串`)
      if (raw.authorizesSpend !== undefined && typeof raw.authorizesSpend !== 'boolean') errors.push(`${p}.authorizesSpend: 必须为布尔值`)
      if (raw.reworkToStep !== undefined && (typeof raw.reworkToStep !== 'string' || !STEP_ID_RE.test(raw.reworkToStep))) {
        errors.push(`${p}.reworkToStep: 非法步骤 ID 引用`)
      }
      if (raw.maxReworks !== undefined && (!Number.isInteger(raw.maxReworks) || Number(raw.maxReworks) < 1 || Number(raw.maxReworks) > 2)) {
        errors.push(`${p}.maxReworks: 须为 1–2 的整数`)
      }
      previews.push({
        id: id || '?', kind: 'gate', label: nonEmptyStr(raw.label) ? raw.label.trim() : (id || '?'),
        ...(nonEmptyStr(raw.question) ? { question: raw.question.trim() } : {}),
        ...(nonEmptyStr(raw.showStepOutput) ? { showStepOutput: raw.showStepOutput.trim() } : {}),
        ...(raw.authorizesSpend === true ? { authorizesSpend: true } : {}),
        ...(typeof raw.reworkToStep === 'string' ? { reworkToStep: raw.reworkToStep } : {}),
        ...(typeof raw.maxReworks === 'number' ? { maxReworks: raw.maxReworks } : {}),
      })
    } else if (kind === 'check') {
      if (!STEP_ID_RE.test(id)) errors.push(`${p}.id: 须字母开头，仅含字母/数字/下划线/连字符`)
      if (!nonEmptyStr(raw.command) || raw.command.trim().length > 2000) errors.push(`${p}.command: 必须为 1–2000 字非空字符串`)
      if (raw.cwdFromStep !== undefined && (typeof raw.cwdFromStep !== 'string' || !STEP_ID_RE.test(raw.cwdFromStep))) {
        errors.push(`${p}.cwdFromStep: 非法步骤 ID 引用`)
      }
      if (raw.timeoutSeconds !== undefined && (!Number.isInteger(raw.timeoutSeconds) || Number(raw.timeoutSeconds) < 1 || Number(raw.timeoutSeconds) > 600)) {
        errors.push(`${p}.timeoutSeconds: 须为 1–600 的整数`)
      }
      if (raw.reworkToStep !== undefined && (typeof raw.reworkToStep !== 'string' || !STEP_ID_RE.test(raw.reworkToStep))) {
        errors.push(`${p}.reworkToStep: 非法步骤 ID 引用`)
      }
      if (raw.maxReworks !== undefined && (!Number.isInteger(raw.maxReworks) || Number(raw.maxReworks) < 1 || Number(raw.maxReworks) > 2)) {
        errors.push(`${p}.maxReworks: 须为 1–2 的整数`)
      }
      previews.push({
        id: id || '?', kind: 'check', label: nonEmptyStr(raw.label) ? raw.label.trim() : (id || '?'),
        ...(nonEmptyStr(raw.command) ? { command: raw.command.trim() } : {}),
        ...(typeof raw.cwdFromStep === 'string' ? { cwdFromStep: raw.cwdFromStep } : {}),
        ...(typeof raw.timeoutSeconds === 'number' ? { timeoutSeconds: raw.timeoutSeconds } : {}),
        ...(typeof raw.reworkToStep === 'string' ? { reworkToStep: raw.reworkToStep } : {}),
        ...(typeof raw.maxReworks === 'number' ? { maxReworks: raw.maxReworks } : {}),
      })
    } else {
      errors.push(`${p}.kind: 仅支持 agent / parallel / gate / check（收到 "${String(kind)}"）`)
    }
  })

  // 检查跨步骤引用是否在前面已定义
  const priorIds = new Set<string>()
  const priorAgents = new Set<string>()
  previews.forEach((s, idx) => {
    if (s.cwdFromStep && !priorIds.has(s.cwdFromStep)) errors.push(`steps[${idx}].cwdFromStep: 引用的前置步骤 "${s.cwdFromStep}" 不存在`)
    if (s.showStepOutput && !priorIds.has(s.showStepOutput)) errors.push(`steps[${idx}].showStepOutput: 引用的前置步骤 "${s.showStepOutput}" 不存在`)
    if (s.reworkToStep && !priorAgents.has(s.reworkToStep)) errors.push(`steps[${idx}].reworkToStep: 必须指向前置的 agent 步骤（未找到 "${s.reworkToStep}"）`)
    s.branches?.forEach((b, bi) => {
      if (b.cwdFromStep && !priorIds.has(b.cwdFromStep)) errors.push(`steps[${idx}].branches[${bi}].cwdFromStep: 引用的前置步骤 "${b.cwdFromStep}" 不存在`)
    })
    if (s.id !== '?') {
      priorIds.add(s.id)
      if (s.kind === 'agent') priorAgents.add(s.id)
    }
  })

  return {
    ok: errors.length === 0,
    errors,
    steps: previews,
    ...(errors.length === 0 ? { parsedSteps: parsed as readonly Record<string, unknown>[] } : {}),
  }
}
