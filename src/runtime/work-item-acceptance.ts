/** 需求级验收契约：共享类型、输入规范化、受保护路径判定、确定性/模型判定分立的验收报告与返工提示（冻结/验真见 acceptance-freeze.ts）。 */
import { createHash } from 'node:crypto'
import { isAbsolute, relative, resolve } from 'node:path'
import type { RawAcceptanceVerdict } from '../judgement/gates/diff-review.ts'
import { normalizeBrowserCheckSpec, type BrowserCheckResult, type BrowserCheckSpec } from './browser-check-types.ts'
import type { VerifyCommandOutcome } from './worker-types.ts'

import { isUnmeasuredExit } from './acceptance-freeze.ts'

export { freezeAcceptanceInWorktree, verifyAndRestoreProtectedPaths } from './acceptance-freeze.ts'

export type AcceptanceItemStatus = 'pass' | 'fail' | 'unmeasured' | 'non_discriminative'
export interface AcceptanceItem { readonly id: string; readonly criterion: string; readonly command?: string; readonly browserCheck?: BrowserCheckSpec; readonly required: boolean }
export interface AcceptanceBaselineProbe { readonly command: string; readonly exitCode: number | null; readonly discriminative: boolean; readonly outputTail?: string }
export interface AcceptanceContract {
  readonly items: readonly AcceptanceItem[]; readonly commands: readonly string[]; readonly protectedPaths: readonly string[]
  readonly frozenHashes: Record<string, string>; readonly frozenHash: string; readonly frozenAt: string
  readonly maxReworkRounds: number; readonly baselineProbes?: readonly AcceptanceBaselineProbe[]
}
export interface AcceptanceItemVerdict {
  readonly id: string; readonly criterion: string; readonly kind: 'deterministic' | 'rubric'; readonly status: AcceptanceItemStatus
  readonly command?: string; readonly browserCheckUrl?: string; readonly screenshotUrl?: string; readonly evidence: string; readonly fixInstruction?: string
}
export interface AcceptanceCounts { readonly passed: number; readonly failed: number; readonly unmeasured: number; readonly nonDiscriminative: number; readonly total: number }
export interface AcceptanceReport {
  readonly workItemId?: string; readonly round: number; readonly maxRounds: number; readonly overall: 'pass' | 'fail' | 'unmeasured'
  readonly haltedReason?: 'passed' | '2-strike' | 'budget_exhausted' | 'unmeasured' | 'tampered'
  readonly deterministic: AcceptanceCounts; readonly rubric: AcceptanceCounts; readonly items: AcceptanceItemVerdict[]
  readonly tamperBlockers?: string[]; readonly failureFingerprints: string[]; readonly at: string
}
export interface AcceptanceInput {
  readonly doneMeans?: string; readonly commands?: readonly string[]; readonly protectedPaths?: readonly string[]; readonly maxReworkRounds?: number
  readonly items?: ReadonlyArray<string | { readonly id?: string; readonly criterion: string; readonly command?: string; readonly browserCheck?: BrowserCheckSpec; readonly required?: boolean }>
}

export const DEFAULT_MAX_REWORK_ROUNDS = 2
const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const uniq = <T>(xs: readonly T[]): T[] => [...new Set(xs)]
const ANSI_RE = /\x1B\[[0-?]*[ -/]*[@-~]/g
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:spec|test)\.[a-z0-9]+$/i
const STATIC_CHECK_CMD_RE = /(?:^|[\s&|;])(?:(?:pnpm|npm|yarn|bun)\s+(?:(?:--dir\s+\S+\s+)?(?:run|exec)\s+)?(?:typecheck|tsc|lint|eslint|biome|build(?::\S+)?|check)\b|(?:npx\s+|(?:\.\/)?(?:app\/)?node_modules\/\.bin\/)?(?:tsc|eslint|biome|tsdown|vite\s+build)\b|(?:mypy|pyright|ruff|flake8)\b|cargo\s+(?:check|clippy)\b|go\s+vet\b)/i
const TEST_RUNNER_CMD_RE = /\b(?:vitest|jest|mocha|pytest|unittest|cargo\s+test|go\s+test|node\s+--test|(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?test)\b/i

function parsePassedTestCount(output: string | undefined): number | undefined {
  if (!output) return undefined
  const clean = output.replace(ANSI_RE, '')
  const nodePass = /ℹ\s*pass\s+(\d+)/i.exec(clean)
  if (nodePass) return Number(nodePass[1])
  const vitestPass = /\bTests\s+(?:\d+\s+failed\s*\|\s*)?(\d+)\s+passed\b/i.exec(clean)
  if (vitestPass) return Number(vitestPass[1])
  const cargoPass = /\btest result:\s*ok\.\s*(\d+)\s+passed;\s*0\s+failed\b/i.exec(clean)
  if (cargoPass) return Number(cargoPass[1])
  const pytestPass = /(?:^|\n|=+\s*)(\d+)\s+passed\b/im.exec(clean)
  if (pytestPass) return Number(pytestPass[1])
  const goPasses = clean.match(/^---\s+PASS:/gm)
  return goPasses?.length ? goPasses.length : undefined
}

const hasTestFileChange = (files?: readonly string[]): boolean => Boolean(files?.some(f => TEST_FILE_RE.test(f.trim().replace(/\\/g, '/').replace(/^\.\//, ''))))

export function validateProtectedPath(raw: string): string {
  const s = String(raw).trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
  if (!s || isAbsolute(s) || /[\0\r\n]/.test(s) || s.split('/').includes('..') || s === '.git' || s.startsWith('.git/')) throw httpErr(400, `非法受保护路径（仅允许工作区内相对路径）：${raw}`)
  return s
}

export const allAcceptanceCommands = (c: Pick<AcceptanceContract, 'items' | 'commands'>): string[] => uniq([...c.commands, ...c.items.flatMap(i => (i.command ? [i.command] : []))].map(s => s.trim()).filter(Boolean))

export function computeFrozenHash(c: Pick<AcceptanceContract, 'items' | 'commands' | 'protectedPaths' | 'frozenHashes' | 'maxReworkRounds'>): string {
  const sorted = Object.fromEntries(Object.entries(c.frozenHashes).sort(([a], [b]) => a.localeCompare(b)))
  return createHash('sha256').update(JSON.stringify({ items: c.items, commands: c.commands, protectedPaths: c.protectedPaths, frozenHashes: sorted, maxReworkRounds: c.maxReworkRounds })).digest('hex')
}

/** 把旧字符串 doneMeans 或结构化输入规范化为「待冻结」验收单（frozenHash 为空串）；prev 提供未显式给出字段的回退。 */
export function normalizeAcceptanceInput(input: AcceptanceInput | string, prev?: AcceptanceContract): AcceptanceContract {
  const inp: AcceptanceInput = typeof input === 'string' ? { doneMeans: input } : input
  const rawItems = inp.items ?? (inp.doneMeans?.trim() ? [inp.doneMeans.trim()] : prev?.items ?? [])
  const items: AcceptanceItem[] = rawItems.map((it, i) => {
    const o = typeof it === 'string' ? { criterion: it } : it
    const criterion = o.criterion.trim(), command = ('command' in o ? o.command : undefined)?.trim()
    const browserCheck = 'browserCheck' in o && o.browserCheck !== undefined ? normalizeBrowserCheckSpec(o.browserCheck) : undefined
    if (!criterion) throw httpErr(400, `第 ${i + 1} 条验收标准不能为空`)
    if (command && browserCheck) throw httpErr(400, `第 ${i + 1} 条验收标准不能同时设置 command 与 browserCheck，请拆分为两条`)
    return { id: ('id' in o && o.id?.trim()) || `ac-${i + 1}`, criterion, ...(command ? { command } : {}), ...(browserCheck ? { browserCheck } : {}), required: !('required' in o) || o.required !== false }
  })
  if (new Set(items.map(i => i.id)).size !== items.length) throw httpErr(400, '验收标准 id 不能重复')
  const rounds = inp.maxReworkRounds ?? prev?.maxReworkRounds ?? DEFAULT_MAX_REWORK_ROUNDS
  if (!Number.isInteger(rounds) || rounds < 0 || rounds > 5) throw httpErr(400, 'maxReworkRounds 必须为 0–5 的整数')
  const commands = uniq((inp.commands ?? prev?.commands ?? []).map(s => String(s).trim()).filter(Boolean))
  const protectedPaths = uniq((inp.protectedPaths ?? prev?.protectedPaths ?? []).map(validateProtectedPath))
  return { items, commands, protectedPaths, frozenHashes: {}, frozenHash: '', frozenAt: '', maxReworkRounds: rounds, ...(prev?.baselineProbes ? { baselineProbes: prev.baselineProbes } : {}) }
}

/** 总秘 run_task 入参：仅当显式给出验收项/受保护路径时启用验收闭环（纯 doneMeans 保持旧行为）。 */
export function acceptanceFromRunTask(p: { readonly doneMeans?: string; readonly acceptanceItems?: AcceptanceInput['items']; readonly protectedPaths?: readonly string[] }): AcceptanceInput | undefined {
  if (!p.acceptanceItems?.length && !p.protectedPaths?.length) return undefined
  return { ...(p.doneMeans?.trim() ? { doneMeans: p.doneMeans.trim() } : {}), ...(p.acceptanceItems?.length ? { items: p.acceptanceItems } : {}), ...(p.protectedPaths?.length ? { protectedPaths: p.protectedPaths } : {}) }
}

/** 路径是否落入受保护集合（大小写不敏感，兼容 macOS 默认文件系统）。 */
export function isProtectedPath(workDir: string, target: string, protectedPaths: readonly string[]): boolean {
  const rel = relative(resolve(workDir), resolve(workDir, target)).replace(/\\/g, '/').toLowerCase()
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return false
  return protectedPaths.some(p => { const q = p.toLowerCase(); return rel === q || rel.startsWith(`${q}/`) })
}
export const protectedGlobs = (protectedPaths: readonly string[]): string[] => protectedPaths.flatMap(p => [p, `${p}/**`])

export const ACCEPTANCE_JUDGE_SYSTEM_HINT = '同时你是验收裁判：对给定验收标准逐条独立判定，输出 acceptanceVerdicts 数组（id 必须取自清单，status 仅 pass|fail|unmeasured，pass 必须附可核查 evidence，证据不足一律 unmeasured）。'
export function buildAcceptanceJudgePrompt(items: readonly AcceptanceItem[]): string {
  return ['## 验收标准（逐条独立判定，禁止漏判）', ...items.map(i => `- [${i.id}] ${i.criterion}${i.required ? '' : '（可选）'}`),
    '最终 JSON 须额外包含：\"acceptanceVerdicts\":[{\"id\":\"<验收标准 id>\",\"status\":\"pass|fail|unmeasured\",\"evidence\":\"...\",\"fixInstruction\":\"fail 时给出精确修复指引\"}]'].join('\n')
}

export function parseAcceptanceVerdicts(raw: unknown): RawAcceptanceVerdict[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: RawAcceptanceVerdict[] = []
  for (const v of raw) {
    if (!v || typeof v !== 'object') continue
    const o = v as Record<string, unknown>, id = typeof o['id'] === 'string' ? o['id'].trim() : ''
    const status = o['status'] === 'pass' || o['status'] === 'fail' || o['status'] === 'unmeasured' ? o['status'] : undefined
    const fix = typeof o['fixInstruction'] === 'string' ? o['fixInstruction'].trim() : ''
    if (id && status) out.push({ id, status, evidence: typeof o['evidence'] === 'string' ? o['evidence'].trim() : '', ...(fix ? { fixInstruction: fix } : {}) })
  }
  return out
}

const countOf = (vs: readonly AcceptanceItemVerdict[]): AcceptanceCounts => ({
  passed: vs.filter(v => v.status === 'pass').length, failed: vs.filter(v => v.status === 'fail').length,
  unmeasured: vs.filter(v => v.status === 'unmeasured').length, nonDiscriminative: vs.filter(v => v.status === 'non_discriminative').length, total: vs.length,
})

export interface BuildAcceptanceReportInput {
  readonly contract: AcceptanceContract; readonly workItemId?: string; readonly round: number; readonly commandResults: readonly VerifyCommandOutcome[]
  readonly changedFiles?: readonly string[]
  readonly browserCheckResults?: readonly { readonly itemId: string; readonly result: BrowserCheckResult }[]
  readonly judge?: { readonly status: 'ok'; readonly verdicts: readonly RawAcceptanceVerdict[] } | { readonly status: 'unavailable'; readonly detail: string }
  readonly tamperBlockers?: readonly string[]; readonly extraFailures?: readonly string[]; readonly at: string
}

export function computeFailureFingerprints(items: readonly AcceptanceItemVerdict[], tamperBlockers: readonly string[] = [], extraFailures: readonly string[] = []): string[] {
  return uniq([...items.filter(i => i.status === 'fail').map(i => `${i.kind}:${i.id}`), ...tamperBlockers.map(b => `tamper:${b.split('：').pop()}`), ...extraFailures.map(t => `extra:${t.slice(0, 80)}`)]).sort()
}

function formatBrowserEvidence(r: BrowserCheckResult): string {
  const parts = [`${r.url} (HTTP ${r.httpStatus ?? 'N/A'}, ${r.durationMs}ms)`]
  if (r.reason) parts.push(`原因：${r.reason}`)
  if (r.consoleErrors.length) parts.push(`consoleErrors(${r.consoleErrors.length}): ${r.consoleErrors.join('; ')}`)
  if (r.pageErrors.length) parts.push(`pageErrors(${r.pageErrors.length}): ${r.pageErrors.join('; ')}`)
  if (r.failedRequests.length) parts.push(`failedRequests(${r.failedRequests.length}): ${r.failedRequests.map(q => `${q.status} ${q.url}`).join('; ')}`)
  if (r.assertionResults.length) parts.push(`断言: ${r.assertionResults.map(a => `${a.passed ? '✓' : '✗'} ${a.assertion.kind}${a.detail ? `(${a.detail})` : ''}`).join('; ')}`)
  return parts.join('\n').slice(0, 1200)
}

function formatBrowserFix(r: BrowserCheckResult): string {
  const issues = [
    ...(r.consoleErrors.length ? [`控制台错误: ${r.consoleErrors.join('; ')}`] : []),
    ...(r.pageErrors.length ? [`页面异常: ${r.pageErrors.join('; ')}`] : []),
    ...(r.failedRequests.length ? [`请求失败: ${r.failedRequests.map(q => `${q.status} ${q.url}`).join('; ')}`] : []),
    ...r.assertionResults.filter(a => !a.passed).map(a => `断言未过 ${a.assertion.kind}: ${a.detail}`),
  ]
  return (issues.length ? issues.join('；') : `修复 ${r.url} 浏览器检查失败（HTTP ${r.httpStatus ?? 'N/A'}）`).slice(0, 600)
}

/** 确定性命令与独立模型判定分立计数；无区分力命令不计 pass；超时/缺判/无证据一律 unmeasured。 */
export function buildAcceptanceReport(inp: BuildAcceptanceReportInput): AcceptanceReport {
  const probes = new Map((inp.contract.baselineProbes ?? []).map(p => [p.command, p]))
  const rows: Array<{ v: AcceptanceItemVerdict; required: boolean; standalone: boolean }> = []
  const detRow = (id: string, criterion: string, command: string, required: boolean, standalone: boolean) => {
    const r = inp.commandResults.find(x => x.command === command), probe = probes.get(command), tail = r?.outputTail ? `\n${r.outputTail}` : ''
    const unmeasured = !r || isUnmeasuredExit(r.exitCode, r.outputTail)
    const basePass = probe?.discriminative === false ? parsePassedTestCount(probe.outputTail) : undefined
    const afterPass = probe?.discriminative === false && !unmeasured && r?.exitCode === 0 ? parsePassedTestCount(r.outputTail) : undefined
    const incrementalPass = basePass !== undefined && afterPass !== undefined && afterPass > basePass && hasTestFileChange(inp.changedFiles)
    const staticCheckPass = probe?.discriminative === false && !unmeasured && r?.exitCode === 0
      && STATIC_CHECK_CMD_RE.test(command) && !TEST_RUNNER_CMD_RE.test(command) && (inp.changedFiles?.length ?? 0) > 0
    const status: AcceptanceItemStatus = unmeasured ? 'unmeasured' : r!.exitCode !== 0 ? 'fail' : probe?.discriminative === false && !incrementalPass && !staticCheckPass ? 'non_discriminative' : 'pass'
    const note = status === 'non_discriminative'
      ? '（基线 commit 上该命令已通过，无区分力，不能证明本次改动）'
      : incrementalPass ? `（新增通过用例 ${basePass} → ${afterPass}，具备增量测试区分力）`
      : staticCheckPass ? '（静态/构建回归检查通过，验证新改动无编译或类型错误）' : ''
    const fix = status === 'fail' ? { fixInstruction: `修复使命令通过：${command}` } : {}
    rows.push({ required, standalone, v: { id, criterion, kind: 'deterministic', status, command, evidence: `$ ${command} => exit ${r?.exitCode ?? 'null'}${note}${tail}`.slice(0, 1200), ...fix } })
  }
  const covered = new Set<string>()
  for (const it of inp.contract.items) {
    if (it.command) { covered.add(it.command); detRow(it.id, it.criterion, it.command, it.required, false); continue }
    if (it.browserCheck) {
      const r = inp.browserCheckResults?.find(x => x.itemId === it.id)?.result
      if (!r) {
        rows.push({ required: it.required, standalone: false, v: { id: it.id, criterion: it.criterion, kind: 'deterministic', status: 'unmeasured', browserCheckUrl: it.browserCheck.url, evidence: '宿主未执行浏览器验收检查' } })
      } else {
        const screenshotUrl = r.screenshotFile ? `/api/browser-checks/${r.screenshotFile}` : undefined
        rows.push({ required: it.required, standalone: false, v: { id: it.id, criterion: it.criterion, kind: 'deterministic', status: r.status, browserCheckUrl: r.url, ...(screenshotUrl ? { screenshotUrl } : {}), evidence: formatBrowserEvidence(r), ...(r.status === 'fail' ? { fixInstruction: formatBrowserFix(r) } : {}) } })
      }
      continue
    }
    const j = inp.judge?.status === 'ok' ? inp.judge.verdicts.find(x => x.id === it.id) : undefined
    const ok = j && (j.status !== 'pass' || j.evidence.length > 0)
    const status: AcceptanceItemStatus = ok ? j.status : 'unmeasured'
    const evidence = ok ? j.evidence : inp.judge?.status === 'unavailable' ? `独立裁判不可用：${inp.judge.detail}` : j ? '独立裁判判 pass 但未给出证据，按未测处理' : '独立裁判未覆盖该条（漏判）'
    rows.push({ required: it.required, standalone: false, v: { id: it.id, criterion: it.criterion, kind: 'rubric', status, evidence, ...(ok && j.fixInstruction ? { fixInstruction: j.fixInstruction } : {}) } })
  }
  allAcceptanceCommands({ items: [], commands: inp.contract.commands }).filter(c => !covered.has(c)).forEach((c, i) => detRow(`cmd-${i + 1}`, c, c, true, true))
  for (const [i, text] of (inp.extraFailures ?? []).entries()) rows.push({ required: true, standalone: false, v: { id: `extra-${i + 1}`, criterion: '无其余阻断项（Diff 复核 / 工作区验证命令）', kind: text.startsWith('验证命令失败') ? 'deterministic' : 'rubric', status: 'fail', evidence: text.slice(0, 1200), fixInstruction: text.slice(0, 600) } })
  const items = rows.map(r => r.v), tamper = [...(inp.tamperBlockers ?? [])], req = rows.filter(r => r.required)
  const fail = tamper.length > 0 || req.some(r => r.v.status === 'fail')
  const unproven = req.some(r => r.v.status === 'unmeasured' || (r.v.status === 'non_discriminative' && !r.standalone)) || !req.some(r => r.v.status === 'pass')
  const overall = fail ? 'fail' : unproven ? 'unmeasured' : 'pass'
  return {
    ...(inp.workItemId ? { workItemId: inp.workItemId } : {}), round: inp.round, maxRounds: inp.contract.maxReworkRounds + 1, overall,
    ...(overall === 'pass' ? { haltedReason: 'passed' as const } : {}),
    deterministic: countOf(items.filter(i => i.kind === 'deterministic')), rubric: countOf(items.filter(i => i.kind === 'rubric')), items,
    ...(tamper.length ? { tamperBlockers: tamper } : {}), failureFingerprints: computeFailureFingerprints(items, tamper, inp.extraFailures), at: inp.at,
  }
}

/** 精准返工提示：仅列出未通过/未测项与篡改拦截，并声明受保护文件已被还原且不可再改。 */
export function buildAcceptanceReworkPrompt(report: AcceptanceReport, originalPrompt = ''): string {
  const bad = report.items.filter(i => i.status === 'fail' || i.status === 'unmeasured')
  return [`需求验收第 ${report.round}/${report.maxRounds} 轮未通过，请在当前 worktree 内精准补齐（只修未通过项，勿重写已通过部分）：`,
    ...bad.map(i => `- [${i.id}] ${i.criterion}（${i.kind === 'deterministic' ? (i.browserCheckUrl ? `浏览器检查 ${i.browserCheckUrl}` : `命令 ${i.command}`) : '模型核验'}，${i.status}）\n  证据：${i.evidence.slice(0, 500)}${i.fixInstruction ? `\n  修复指引：${i.fixInstruction}` : ''}`),
    ...(report.tamperBlockers?.length ? ['【防篡改】以下受保护验收文件被改动，已从冻结快照还原；严禁再修改测试/验收脚本，只能改实现代码：', ...report.tamperBlockers.map(b => `- ${b}`)] : []),
    ...(originalPrompt ? [`原始任务：${originalPrompt.slice(0, 600)}`] : [])].join('\n')
}
