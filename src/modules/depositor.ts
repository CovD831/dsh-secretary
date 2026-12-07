/** 零阻力对话式工作流沉淀器：一键生成 .md Playbook 或零代码声明式 Guard（含自动红绿用例 + 变异自测门禁 + 热重载）。 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { compileDeclarativeEntry } from '../judgement/declarative.ts'
import { loadDepositPackage, runDepositCases, type DepositCasesReport } from '../judgement/deposit.ts'
import type { DeclarativeRule, DepositManifest } from '../judgement/types.ts'
import type { ModuleManager } from './loader.ts'
import type { LoadedModuleInfo, ModuleStage } from './types.ts'

const PLAYBOOK_STAGES = new Set<ModuleStage>(['shadow', 'observe', 'active', 'disabled'])
const GUARD_STAGES = new Set<ModuleStage>(['shadow', 'observe', 'active', 'enforce', 'disabled'])
const SAFE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,60}$/i

const yamlScalar = (v: string): string => JSON.stringify(v.replace(/[\r\n]+/g, ' ').trim())

export function normalizeModuleId(raw: string, fallbackPrefix = 'rule'): string {
  const clean = raw.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-._]+|[-._]+$/g, '').slice(0, 56)
  if (clean && /^[a-z0-9]/.test(clean)) return clean
  return `${fallbackPrefix}-${createHash('sha1').update(raw || String(Date.now())).digest('hex').slice(0, 8)}`
}

export interface CreatePlaybookInput {
  readonly id: string
  readonly name?: string
  readonly description?: string
  readonly stage?: ModuleStage
  readonly content: string
}

export async function createPlaybookModule(modules: ModuleManager, input: CreatePlaybookInput): Promise<{
  readonly ok: true
  readonly module: LoadedModuleInfo
  readonly items: readonly LoadedModuleInfo[]
  readonly path: string
}> {
  const id = input.id.trim()
  const content = input.content.trim()
  if (!SAFE_ID_RE.test(id)) throw Object.assign(new Error('非法 Playbook id（仅允许字母、数字、点、下划线和连字符，长度 1–61）'), { statusCode: 400 })
  if (!content) throw Object.assign(new Error('Playbook 正文 content 不能为空'), { statusCode: 400 })
  const stage: ModuleStage = input.stage ?? 'active'
  if (!PLAYBOOK_STAGES.has(stage)) throw Object.assign(new Error(`Playbook 仅支持 shadow / observe / active / disabled，收到: ${stage}`), { statusCode: 400 })
  const targetDir = modules.getModuleDirs()[0]
  if (!targetDir) throw Object.assign(new Error('未配置可写模块目录'), { statusCode: 500 })

  mkdirSync(targetDir, { recursive: true })
  const fmLines = ['---', `id: ${yamlScalar(id)}`, `stage: ${stage}`]
  if (input.name?.trim()) fmLines.push(`name: ${yamlScalar(input.name)}`)
  if (input.description?.trim()) fmLines.push(`description: ${yamlScalar(input.description)}`)
  fmLines.push('---', '', content, '')
  const filePath = join(targetDir, `${id}.md`)
  writeFileSync(filePath, fmLines.join('\n'), 'utf8')
  const items = await modules.reload()
  const loaded = modules.get(id)
  if (!loaded) throw Object.assign(new Error(`Playbook 写入后重载未找到: ${id}`), { statusCode: 500 })
  await modules.setStage(id, stage)
  return { ok: true, module: modules.get(id)!, items: modules.list(), path: filePath }
}

export interface CreateGuardInput {
  readonly id: string
  readonly name?: string
  readonly intent: string
  readonly stage?: ModuleStage
  readonly ruleType: 'path_rules' | 'command_check'
  readonly forbiddenGlobs?: readonly string[]
  readonly allowedPrefixes?: readonly string[]
  readonly maxChangedFiles?: number
  readonly forbidPatterns?: readonly string[]
  readonly requiredCommands?: readonly string[]
  readonly requireExitZero?: boolean
  readonly mustAllowSamples?: readonly string[]
  readonly mustBlockSamples?: readonly string[]
  readonly playbookSteps?: readonly string[]
  readonly repairHint?: string
}

export interface CreateGuardResult {
  readonly ok: boolean
  readonly module?: LoadedModuleInfo
  readonly items?: readonly LoadedModuleInfo[]
  readonly path?: string
  readonly selfTest?: Pick<DepositCasesReport, 'ok' | 'passed' | 'total' | 'mutationPassed'>
  readonly error?: string
}

function sampleFromGlob(glob: string): string {
  return glob.trim().replace(/^\.\//, '').replace(/\*\*\//g, 'sub/').replace(/\*\*/g, 'dir/file').replace(/\*/g, 'sample').replace(/\?/g, 'x')
}

function sampleFromForbidPattern(pat: string): string {
  if (/\\\|\\\|.*true|\|\|.*true/i.test(pat)) return 'npm test || true'
  if (/npm\s*\\s\+publish|npm\s+publish/i.test(pat)) return 'npm publish'
  if (/git\s*\\s\+push|git\s+push/i.test(pat)) return 'git push origin main'
  if (/rm\s*\\s\+-rf|rm\s+-rf/i.test(pat)) return 'rm -rf dist'
  return pat.replace(/\\s\+/g, ' ').replace(/\\s\*/g, ' ').replace(/\\b/g, '').replace(/\\([|.*+?^$()[\]{}])/g, '$1').replace(/[\^$]/g, '')
}

function buildGuardRuleAndCases(input: CreateGuardInput): {
  readonly rule: DeclarativeRule
  readonly requires: readonly string[]
  readonly cases: Array<{ name: string; expected: 'allow' | 'deny' | 'unmeasured'; ctx: unknown }>
} {
  if (input.ruleType === 'path_rules') {
    const forbiddenGlobs = (input.forbiddenGlobs ?? []).map(s => s.trim()).filter(Boolean)
    const allowedPrefixes = (input.allowedPrefixes ?? []).map(s => s.trim()).filter(Boolean)
    const maxFiles = input.maxChangedFiles && input.maxChangedFiles > 0 ? Math.floor(input.maxChangedFiles) : undefined
    if (!forbiddenGlobs.length && !allowedPrefixes.length && !maxFiles) {
      throw Object.assign(new Error('path_rules 至少需指定 forbiddenGlobs、allowedPrefixes 或 maxChangedFiles 之一'), { statusCode: 400 })
    }
    const rule: DeclarativeRule = {
      kind: 'path_rules',
      inputField: 'changedPaths',
      ...(forbiddenGlobs.length ? { forbiddenGlobs } : {}),
      ...(allowedPrefixes.length ? { allowedPrefixes } : {}),
      ...(maxFiles ? { maxChangedFiles: maxFiles } : {}),
      rejectTraversal: true,
    }
    const rawGreen = input.mustAllowSamples?.length
      ? [...input.mustAllowSamples]
      : [allowedPrefixes[0] ? `${allowedPrefixes[0].replace(/\/?$/, '/')}ok.ts` : 'src/safe-sample.ts']
    const greenPaths = maxFiles ? rawGreen.slice(0, Math.max(1, Math.min(rawGreen.length, maxFiles))) : rawGreen
    const cases: Array<{ name: string; expected: 'allow' | 'deny' | 'unmeasured'; ctx: unknown }> = [
      { name: 'allow-clean-path', expected: 'allow', ctx: { changedPaths: greenPaths } },
    ]
    if (input.mustBlockSamples?.length) {
      cases.push({ name: 'deny-violating-path', expected: 'deny', ctx: { changedPaths: [input.mustBlockSamples[0]!] } })
    } else if (forbiddenGlobs.length) {
      cases.push({ name: 'deny-forbidden-glob', expected: 'deny', ctx: { changedPaths: [sampleFromGlob(forbiddenGlobs[0]!)] } })
    } else if (allowedPrefixes.length) {
      cases.push({ name: 'deny-outside-prefix', expected: 'deny', ctx: { changedPaths: ['outside-forbidden/bad.ts'] } })
    }
    if (maxFiles) {
      const basePre = allowedPrefixes[0] ? allowedPrefixes[0].replace(/\/?$/, '/') : 'src/'
      cases.push({ name: 'deny-exceeds-max-files', expected: 'deny', ctx: { changedPaths: Array.from({ length: maxFiles + 1 }, (_, i) => `${basePre}f${i}.ts`) } })
    }
    cases.push({ name: 'unmeasured-missing-paths', expected: 'unmeasured', ctx: {} })
    return { rule, requires: ['changedPaths'], cases }
  }

  const forbidPatterns = (input.forbidPatterns ?? []).map(s => s.trim()).filter(Boolean)
  const requiredCommands = (input.requiredCommands ?? []).map(s => s.trim()).filter(Boolean)
  if (!forbidPatterns.length && !requiredCommands.length) {
    throw Object.assign(new Error('command_check 至少需指定 forbidPatterns 或 requiredCommands 之一'), { statusCode: 400 })
  }
  const requireExitZero = input.requireExitZero !== false
  const rule: DeclarativeRule = {
    kind: 'command_check',
    inputField: 'commands',
    ...(forbidPatterns.length ? { forbidPatterns } : {}),
    ...(requiredCommands.length ? { requiredCommands } : {}),
    requireExitZero,
  }
  const greenCmd = input.mustAllowSamples?.[0] ?? requiredCommands[0] ?? 'node --test'
  const redCmd = input.mustBlockSamples?.[0] ?? (forbidPatterns[0] ? sampleFromForbidPattern(forbidPatterns[0]) : 'echo skipped')
  const cases: Array<{ name: string; expected: 'allow' | 'deny' | 'unmeasured'; ctx: unknown }> = [
    { name: 'allow-valid-command', expected: 'allow', ctx: { commands: [{ command: greenCmd, exitCode: 0 }] } },
    { name: 'deny-violating-command', expected: 'deny', ctx: { commands: [{ command: redCmd, exitCode: 0 }] } },
    { name: 'unmeasured-missing-commands', expected: 'unmeasured', ctx: {} },
  ]
  return { rule, requires: ['commands'], cases }
}

/** 生成零代码声明式 DEPOSIT.md + 红绿用例，经准入+红绿+变异自测全绿后才原子落盘热加载。 */
export async function createDeclarativeGuardModule(modules: ModuleManager, input: CreateGuardInput): Promise<CreateGuardResult> {
  const dirId = normalizeModuleId(input.id.trim().replace(/^verify\./i, ''), 'guard')
  const stageSlug = dirId.replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '') || 'custom'
  const stage: ModuleStage = input.stage ?? 'observe'
  if (!GUARD_STAGES.has(stage)) return { ok: false, error: `非法阶段 stage: ${stage}` }
  const targetRoot = modules.getModuleDirs()[0]
  if (!targetRoot) return { ok: false, error: '未配置可写模块目录' }

  const { rule, requires, cases } = buildGuardRuleAndCases(input)
  const manifest: Omit<DepositManifest, 'prose'> = {
    id: `verify.${stageSlug}`,
    version: 1,
    kind: 'gate',
    point: `verify.${stageSlug}` as DepositManifest['point'],
    trust: 'owner',
    cases: 'cases/',
    stage: stage === 'disabled' ? 'shadow' : (stage === 'active' ? 'observe' : stage),
    enforce: stage === 'enforce',
    side: 'hard',
    placement: { timing: 'pre', enforce: stage === 'enforce' },
    actionClass: stage === 'enforce' || stage === 'active' ? 'block' : 'observe',
    requires,
    params: {},
    rule,
    ...(input.playbookSteps?.length ? { playbook: { summary: input.name?.trim() || input.intent.trim().slice(0, 80), steps: input.playbookSteps } } : {}),
  }

  const intentText = input.intent.trim() || input.name?.trim() || dirId
  const repairText = input.repairHint?.trim() || '请严格遵守该规则约束并重新验证后交付。'
  const md = [
    '---',
    JSON.stringify(manifest, null, 2),
    '---',
    '',
    `# ${input.name?.trim() || manifest.id}`,
    '',
    `## 意图\n${intentText}`,
    '',
    `## 判据\n由零代码声明式规则 \`${rule.kind}\` 在 Worker 工具调用与结单前自动校验，不依赖口头自觉。`,
    '',
    `## 正反例\n见 \`cases/cases.json\` 中的自动红绿与不可测夹具。`,
    '',
    `## 例外\n无自动豁免；如需放宽请通过模块阶段切换至 \`observe\` 或 \`disabled\`。`,
    '',
    `## 修复指引\n${repairText}`,
    '',
  ].join('\n')

  mkdirSync(targetRoot, { recursive: true })
  const stageDir = join(targetRoot, `.staging-${dirId}-${Date.now()}`)
  const finalDir = join(targetRoot, dirId)
  try {
    mkdirSync(join(stageDir, 'cases'), { recursive: true })
    writeFileSync(join(stageDir, 'DEPOSIT.md'), md, 'utf8')
    writeFileSync(join(stageDir, 'cases', 'cases.json'), JSON.stringify(cases, null, 2), 'utf8')

    const pkg = await loadDepositPackage(stageDir)
    if (!pkg.admission.admitted) {
      return { ok: false, error: `准入校验未通过：${pkg.admission.violations.map(v => `${v.field}: ${v.reason}`).join('；')}` }
    }
    const compiled = compileDeclarativeEntry(pkg.admission.manifest)
    const report = await runDepositCases(compiled, pkg.cases)
    if (!report.ok || !report.mutationPassed) {
      const fails = report.results.filter(r => !r.passed).map(r => {
        const detail = r.actual.kind === 'deny' ? ` [${r.actual.blockers.join(', ')}]` : r.actual.kind === 'unmeasured' ? ` [${r.actual.detail}]` : ''
        return `${r.name}(期望 ${r.expected}，实得 ${r.actual.kind}${detail})`
      }).join('；')
      return {
        ok: false,
        error: `红绿自测或变异检查未通过（passed ${report.passed}/${report.total}，mutation=${report.mutationPassed}）：${fails || report.error || '请调整规则或正反例'}`,
        selfTest: { ok: report.ok, passed: report.passed, total: report.total, mutationPassed: report.mutationPassed },
      }
    }

    if (existsSync(finalDir)) rmSync(finalDir, { recursive: true, force: true })
    renameSync(stageDir, finalDir)
    await modules.reload()
    const stageRes = await modules.setStage(manifest.id, stage)
    if (!stageRes.ok) return { ok: false, error: stageRes.reason ?? '切换阶段失败' }
    return {
      ok: true,
      module: modules.get(manifest.id)!,
      items: modules.list(),
      path: join(finalDir, 'DEPOSIT.md'),
      selfTest: { ok: report.ok, passed: report.passed, total: report.total, mutationPassed: report.mutationPassed },
    }
  } finally {
    if (existsSync(stageDir)) rmSync(stageDir, { recursive: true, force: true })
  }
}
