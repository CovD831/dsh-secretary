/** 全 Harness 沉淀飞轮：从 Diff 批注 / RSI 提案确定性起草 Guard（默认 observe），并提取 PreTool 强制策略。 */
import { createHash } from 'node:crypto'
import type { PostHocDepositEntry } from '../runtime/diff-review-pipeline.ts'
import { normalizeModuleId, type CreateGuardInput } from './depositor.ts'

export interface PreToolGuardPolicy {
  readonly forbiddenGlobs: readonly string[]
  readonly allowedPrefixSets: readonly (readonly string[])[]
  readonly rejectTraversal: boolean
  readonly forbidPatterns: readonly string[]
  readonly commandContractEnforce: boolean
}

const COMMAND_HINT_RE = /\b(?:shell|test|tests|verify|verification|command|cmd|lint|eslint|biome|typecheck|tsc|vitest|jest|pytest|npm|pnpm|bash|sh)\b|\|\|\s*true|;\s*true|\|\s*(?:tail|head)\b|\brm\s+-[a-z]*r[a-z]*f|\brm\s+-[a-z]*f[a-z]*r|git\s+push|--no-verify|测试|验证|命令|脚本|类型检查|退出码/i
const NEGATIVE_CMD_RE = /(?:不要|禁止|严禁|勿|avoid|never|forbid|ban|disallow|don't|do\s+not)/i
const RESTRICT_DIR_RE = /(?:仅允许|只允许|限制.*(?:目录|路径|范围)|仅改|only\s+(?:allow|modify|touch|edit|within)|restrict\s+(?:changes|edits|writes)\s+to|allowed\s+prefix)/i
const PATH_OR_SECRET_RE = /secret|\.env|changed-paths|policy-probe|code-locus|\b(?:path|scope|file)\b/i
const STRICT_CMD_RE = /\b(?:command|test|lint|typecheck|rerun|vitest|pytest|tsc)\b|command-contract|\|\|\s*true|;\s*true|\|\s*(?:tail|head)\b/i

const FORBIDDEN_CMD_RULES: readonly { readonly re: RegExp; readonly pattern: string; readonly sample: string }[] = [
  { re: /\|\|\s*true|;\s*true|吞.*退出码|swallow.*exit/i, pattern: '\\|\\|\\s*true|;\\s*true', sample: 'pnpm test || true' },
  { re: /\|\s*(?:tail|head)\b/i, pattern: '\\|\\s*(?:tail|head)\\b', sample: 'pnpm test | tail -n 10' },
  { re: /\brm\s+-[a-z]*r[a-z]*f|\brm\s+-[a-z]*f[a-z]*r/i, pattern: '\\brm\\s+-[a-zA-Z]*r[a-zA-Z]*f|\\brm\\s+-[a-zA-Z]*f[a-zA-Z]*r', sample: 'rm -rf dist' },
  { re: /\bgit\s+push\b/i, pattern: '\\bgit\\s+push\\b', sample: 'git push origin main' },
  { re: /\bgit\s+reset\s+--hard\b/i, pattern: '\\bgit\\s+reset\\s+--hard\\b', sample: 'git reset --hard HEAD' },
  { re: /--no-verify\b/i, pattern: '--no-verify\\b', sample: 'git commit --no-verify -m wip' },
  { re: /\bsudo\b/i, pattern: '\\bsudo\\b', sample: 'sudo ls' },
  { re: /\bsandbox-exec\b/i, pattern: '\\bsandbox-exec\\b', sample: 'sandbox-exec -p p cmd' },
  { re: /\bosascript\b/i, pattern: '\\bosascript\\b', sample: 'osascript -e "do shell script \\"id\\""' },
]

const EXPLICIT_CMD_RES: readonly RegExp[] = [
  /\b(pnpm\s+(?:test|typecheck|lint|build|check))\b/i,
  /\b(npm\s+(?:test|run\s+(?:test|lint|typecheck|build|check)))\b/i,
  /\b(npx\s+(?:vitest(?:\s+run)?|tsc(?:\s+--noEmit)?|eslint))\b/i,
  /\b(vitest(?:\s+run)?|pytest|eslint|biome|tsc(?:\s+--noEmit)?)\b/i,
]

function sanitizeRelPath(raw: string, fallback = 'src/guarded-target.ts'): string {
  let s = raw.trim().replace(/\\/g, '/')
  s = s.replace(/^[a-z0-9_-]+:(?=(?:src|tests?|docs?|web|scripts|deposits|prompts|skills)\/)/i, '')
  s = s.replace(/^[A-Za-z]:\/?/, '').replace(/^~\/?/, '').replace(/^\/+/, '')
  const segs = s.split('/').filter(p => p !== '' && p !== '.' && p !== '..')
  return segs.length > 0 ? segs.join('/') : fallback
}

function globToRegex(glob: string): RegExp {
  const body = glob.trim().replace(/\\/g, '/').replace(/^\.\//, '')
    .replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\//g, '\0DS\0').replace(/\*\*/g, '\0DD\0')
    .replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\0DS\0/g, '(?:.*/)?').replace(/\0DD\0/g, '.*')
  return new RegExp(`^${body}$`, 'i')
}

function pickSafePathSample(forbiddenGlobs: readonly string[]): string {
  const res = forbiddenGlobs.map(globToRegex)
  const candidates = ['docs/__guard_safe__.md', 'src/__guard_safe__.ts', 'other/__guard_safe__.txt', '__guard_safe__.bin']
  return candidates.find(c => !res.some(r => r.test(c))) ?? 'safe-area/ok.txt'
}

function sampleFromGlob(glob: string): string {
  if (!glob.includes('*') && !glob.includes('?')) return glob
  return glob.replace(/\*\*\//g, 'sub/').replace(/\*\*/g, 'dir/file').replace(/\*/g, 'local').replace(/\?/g, 'x')
}

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').slice(0, 120)
}

function detectExplicitCommand(text: string): string | undefined {
  for (const re of EXPLICIT_CMD_RES) {
    const m = re.exec(text)
    if (m?.[1]) return m[1].trim()
  }
  if (/typecheck|类型检查/i.test(text)) return 'pnpm typecheck'
  if (/\blint\b/i.test(text)) return 'pnpm lint'
  if (/\bpytest\b/i.test(text)) return 'pytest'
  if (/\bvitest\b/i.test(text)) return 'npx vitest run'
  if (/\btsc\b/i.test(text)) return 'npx tsc --noEmit'
  return undefined
}

function draftCommandGuard(id: string, name: string, intent: string, text: string, repairHint: string): CreateGuardInput {
  const forbidHits = FORBIDDEN_CMD_RULES.filter(r => r.re.test(text))
  if (forbidHits.length > 0) {
    const forbidPatterns = forbidHits.map(h => h.pattern)
    const forbidRes = forbidPatterns.map(p => new RegExp(p))
    const green = ['pnpm test', 'npx vitest run', 'node --version'].find(c => !forbidRes.some(r => r.test(c))) ?? 'node -v'
    return {
      id, name, intent, stage: 'observe', ruleType: 'command_check',
      forbidPatterns,
      mustAllowSamples: [green],
      mustBlockSamples: [forbidHits[0]!.sample],
      repairHint,
    }
  }
  const explicitCmd = detectExplicitCommand(text)
  if (explicitCmd && NEGATIVE_CMD_RE.test(text)) {
    const pat = escapeRegexLiteral(explicitCmd)
    const green = ['node -v', 'pnpm test', 'echo ok'].find(c => !new RegExp(pat).test(c)) ?? 'node -v'
    return {
      id, name, intent, stage: 'observe', ruleType: 'command_check',
      forbidPatterns: [pat],
      mustAllowSamples: [green],
      mustBlockSamples: [explicitCmd],
      repairHint,
    }
  }
  const reqCmd = explicitCmd ?? 'pnpm test'
  return {
    id, name, intent, stage: 'observe', ruleType: 'command_check',
    requiredCommands: [reqCmd],
    mustAllowSamples: [reqCmd],
    mustBlockSamples: ['echo skipped'],
    repairHint,
  }
}

function draftPathGuard(
  id: string,
  name: string,
  intent: string,
  opts: { readonly forbiddenGlobs?: readonly string[]; readonly allowedPrefixes?: readonly string[] },
  repairHint: string,
): CreateGuardInput {
  if (opts.allowedPrefixes?.length) {
    const pre = opts.allowedPrefixes[0]!.replace(/\/?$/, '/')
    return {
      id, name, intent, stage: 'observe', ruleType: 'path_rules',
      allowedPrefixes: opts.allowedPrefixes,
      mustAllowSamples: [`${pre}safe-sample.ts`],
      mustBlockSamples: [pre.startsWith('outside-guard/') ? 'other-scope/bad.ts' : 'outside-guard/bad.ts'],
      repairHint,
    }
  }
  const globs = opts.forbiddenGlobs?.length ? opts.forbiddenGlobs : ['.env*', '**/.env*']
  return {
    id, name, intent, stage: 'observe', ruleType: 'path_rules',
    forbiddenGlobs: globs,
    mustAllowSamples: [pickSafePathSample(globs)],
    mustBlockSamples: [sampleFromGlob(globs[0]!)],
    repairHint,
  }
}

/** 从 Diff 行内批注确定性起草零代码声明式 Guard 草案（恒定默认 stage: 'observe'）。 */
export function draftGuardFromDiffComment(input: {
  readonly path: string
  readonly line?: number
  readonly comment: string
  readonly taskTitle?: string
}): CreateGuardInput {
  const cleanPath = sanitizeRelPath(input.path)
  const comment = input.comment.trim() || `规范 ${cleanPath} 的改动与验证`
  const hash = createHash('sha1').update(`${cleanPath}:${input.line ?? ''}:${comment}`).digest('hex').slice(0, 6)
  const slug = normalizeModuleId(cleanPath.replace(/\.[^.]+$/, '').replace(/\//g, '-'), 'diff').slice(0, 36)
  const id = `diff-${slug}-${hash}`
  const loc = input.line ? `${cleanPath}:${input.line}` : cleanPath
  const prefix = input.taskTitle?.trim() ? `[${input.taskTitle.trim().slice(0, 40)}] ` : ''
  const intent = `${prefix}源于 Diff 批注 (${loc})：${comment.slice(0, 140)}`
  const repairHint = `请按批注要求修正 (${loc})：${comment.slice(0, 120)}`

  if (COMMAND_HINT_RE.test(comment)) {
    return draftCommandGuard(id, `批注命令守卫: ${cleanPath}`, intent, comment, repairHint)
  }
  if (RESTRICT_DIR_RE.test(comment) && cleanPath.includes('/')) {
    const dirPrefix = cleanPath.slice(0, cleanPath.lastIndexOf('/') + 1)
    return draftPathGuard(id, `批注目录边界: ${dirPrefix}`, intent, { allowedPrefixes: [dirPrefix] }, repairHint)
  }
  const globs = /(?:^|\/)\.env/i.test(cleanPath) ? [cleanPath, '**/.env*'] : [cleanPath]
  return draftPathGuard(id, `批注路径守卫: ${cleanPath}`, intent, { forbiddenGlobs: globs }, repairHint)
}

/** 从 RSI 根因聚类提案确定性起草声明式 Guard 草案（恒定默认 stage: 'observe'）。 */
export function draftGuardFromRsiProposal(input: {
  readonly key?: string
  readonly rootKind?: string
  readonly category?: string
  readonly loci?: readonly string[]
  readonly sharedLoci?: readonly string[]
  readonly summary?: string
}): CreateGuardInput {
  const key = input.key?.trim() || 'rsi-proposal'
  const combined = [key, input.rootKind, input.category, input.summary].filter(Boolean).join(' ')
  const hash = createHash('sha1').update(`${combined}:${(input.sharedLoci ?? input.loci ?? []).join(',')}`).digest('hex').slice(0, 6)
  const slug = normalizeModuleId(key.replace(/[:/]+/g, '-'), 'rsi').slice(0, 36)
  const id = `rsi-${slug}-${hash}`
  const summary = input.summary?.trim() || `RSI 聚类提案 (${key})`
  const intent = `源自 RSI 聚类 (${key})：${summary.slice(0, 140)}`
  const repairHint = `请遵守由 RSI 聚类 (${key}) 沉淀的约束并重新验证。`

  const isPathOriented = PATH_OR_SECRET_RE.test(combined) && !STRICT_CMD_RE.test(combined)
  if (!isPathOriented && STRICT_CMD_RE.test(combined)) {
    return draftCommandGuard(id, `RSI 命令守卫: ${slug}`, intent, combined, repairHint)
  }

  if (/secret|\.env|policy-probe/i.test(combined)) {
    return draftPathGuard(id, `RSI 凭据守卫: ${slug}`, intent, { forbiddenGlobs: ['.env*', '**/.env*'] }, repairHint)
  }
  const rawLoci = [...(input.sharedLoci ?? []), ...(input.loci ?? [])]
  const cleanLoci = [...new Set(rawLoci.map(l => sanitizeRelPath(l, '')).filter(Boolean))].slice(0, 5)
  const forbiddenGlobs = cleanLoci.length > 0 ? cleanLoci : ['.env*', '**/.env*']
  return draftPathGuard(id, `RSI 路径守卫: ${slug}`, intent, { forbiddenGlobs }, repairHint)
}

/** 仅提取处于 active / enforce 阶段的声明式路径/命令约束与 command-contract 强校验开关。 */
export function extractPreToolGuardPolicy(deposits?: readonly PostHocDepositEntry[]): PreToolGuardPolicy {
  const forbiddenGlobs: string[] = []
  const allowedPrefixSets: string[][] = []
  const forbidPatterns: string[] = []
  let rejectTraversal = false
  let commandContractEnforce = false

  for (const dep of deposits ?? []) {
    if (dep.stage !== 'active' && dep.stage !== 'enforce') continue
    if (dep.id === 'verify.command-contract' || dep.manifest.id === 'verify.command-contract') {
      commandContractEnforce = true
    }
    const rule = dep.manifest.rule
    if (!rule) continue
    if (rule.kind === 'path_rules') {
      for (const g of rule.forbiddenGlobs ?? []) if (g && !forbiddenGlobs.includes(g)) forbiddenGlobs.push(g)
      const prefixes = (rule.allowedPrefixes ?? []).filter(Boolean)
      if (prefixes.length > 0) allowedPrefixSets.push(prefixes)
      if (rule.rejectTraversal !== false) rejectTraversal = true
    } else if (rule.kind === 'command_check') {
      for (const pat of rule.forbidPatterns ?? []) if (pat && !forbidPatterns.includes(pat)) forbidPatterns.push(pat)
    }
  }
  return { forbiddenGlobs, allowedPrefixSets, rejectTraversal, forbidPatterns, commandContractEnforce }
}
