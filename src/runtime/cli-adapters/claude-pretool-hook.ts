/** 只读 0500 Claude Code PreToolUse 守卫钩子：由宿主张贴至隔离 <stateDir>/hooks，拦截硬红线与 active/enforce 规则。 */
import { chmodSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { PreToolGuardPolicy } from '../../modules/flywheel.ts'

export interface PreparedClaudePreToolHook {
  readonly hookDir: string
  readonly scriptPath: string
  readonly command: string
  readonly matcher: string
}

const HOOK_MATCHER = 'Edit|Write|MultiEdit|NotebookEdit|Bash|Read|Grep|Glob'

function buildPreToolHookScript(): string {
  return `import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HARD_PATH_RE = /(?:^|\\\/)(?:\\.dsh|\\.pi|\\.ssh|\\.aws|\\.env(?:[*?][^\\/]*|\\.[^\\/]+|rc)?|id_(?:rsa|ed25519|ecdsa)|[^\\/]+_ed25519|connectors\\\/vault\\.(?:key|enc)|models\\\/(?:byok-providers|web-search)\\.json)(?=$|\\\/)/i
const EGO_PATH_RE = /(?:\\.local\\\/share\\\/ego\\b|ego\\s+lite\\.app\\b|com\\.citrolabs\\.ego\\.)/i
const BASH_ENV_RE = /(?:^|[\\s"'=/>(<;|&])\\.env(?:\\.[a-zA-Z0-9_.-]+|rc)?(?=$|[\\s"';|&>)\\]])/i
const BASH_SECRET_FILE_RE = /(?:^|[\\s"'=/>(<;|&])(?:[^\\s"']*\\/)?(?:connectors\\/vault\\.(?:key|enc)|models\\/(?:byok-providers|web-search)\\.json)(?=$|[\\s"';|&>)\\]])/i
const BASH_DIR_RE = /(?:^|[\\s"'=/>(<;|&])(?:~\\/|\\$HOME\\/|\\/[^\\s"']*\\/)?\\.(?:dsh|pi|ssh|aws)(?=$|[\\s/"';|&>)])/i
const BASH_BYPASS_RE = /\\bosascript\\b[\\s\\S]*\\bdo\\s+shell\\s+script\\b|\\bsandbox-exec\\b/i
const BASH_EGO_RE = /(?:\\bego-browser\\b|ego[\\s\\\\]+lite\\.app|\\.local\\\/share\\\/ego\\b|com\\.citrolabs\\.ego\\.)/i
const VERIFY_CMD_RE = /\\b(?:test|vitest|jest|pytest|mocha|ava|tap|tsc|typecheck|check|build|lint|eslint|biome|mypy|ruff|phpunit|rspec|cargo\\s+test|go\\s+test|npm\\s+run\\s+(?:test|check|build|lint)|pnpm\\s+(?:test|check|build|lint))\\b/i
const SWALLOW_RE = /(?:\\|\\|\\s*(?:true|:|exit\\s+0)(?=\\s|$|[;&|])|;\\s*(?:true|:|exit\\s+0)(?=\\s|$|[;&|])|\\|\\s*(?:tail|head|cat|true|:|exit\\s+0)(?=\\s|$|[;&|]))/i
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Read', 'Grep', 'Glob'])

function deny(reason) {
  const out = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }
  process.stdout.write(JSON.stringify(out) + '\\n')
  process.stderr.write(reason + '\\n')
  process.exit(2)
}

function canonical(p) {
  const abs = path.resolve(p)
  const tails = []
  let cur = abs
  while (true) {
    try { return tails.length ? path.join(fs.realpathSync(cur), ...tails) : fs.realpathSync(cur) } catch {}
    const parent = path.dirname(cur)
    if (!parent || parent === cur) return abs
    tails.unshift(path.basename(cur))
    cur = parent
  }
}

function expandHome(raw) {
  if (raw === '~') return os.homedir()
  return raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw
}

function isInside(baseDir, target) {
  const rel = path.relative(canonical(baseDir), canonical(target)).replace(/\\\\/g, '/')
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function globToRegex(glob) {
  const body = glob.trim().replace(/\\\\/g, '/').replace(/^\\.\\//, '')
    .replace(/[.+^\${}()|[\\]\\\\]/g, '\\\\$&').replace(/\\*\\*\\//g, '\\0DS\\0').replace(/\\*\\*/g, '\\0DD\\0')
    .replace(/\\*/g, '[^/]*').replace(/\\?/g, '[^/]').replace(/\\0DS\\0/g, '(?:.*/)?').replace(/\\0DD\\0/g, '.*')
  return new RegExp('^' + body + '$', 'i')
}

function extractPaths(inp) {
  const out = []
  for (const k of ['file_path', 'notebook_path', 'path', 'filePath', 'target']) {
    if (typeof inp[k] === 'string' && inp[k].trim()) out.push(inp[k].trim())
  }
  if (Array.isArray(inp.edits)) {
    for (const e of inp.edits) {
      if (e && typeof e === 'object') {
        for (const k of ['file_path', 'path']) if (typeof e[k] === 'string' && e[k].trim()) out.push(e[k].trim())
      }
    }
  }
  return [...new Set(out)]
}

let policy
try { policy = JSON.parse(fs.readFileSync(new URL('./policy.json', import.meta.url), 'utf8')) } catch (err) {
  deny('PreToolUse policy load failed: ' + (err && err.message ? err.message : String(err)))
}
if (!policy || typeof policy !== 'object') deny('PreToolUse policy is invalid')
const workDir = typeof policy.workDir === 'string' ? policy.workDir : ''
const rules = policy.rules && typeof policy.rules === 'object' ? policy.rules : {}

let rawStdin = ''
try {
  for await (const chunk of process.stdin) rawStdin += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
} catch { deny('PreToolUse 钩子输入解析失败') }
let payload
try { payload = JSON.parse(rawStdin) } catch { deny('PreToolUse 钩子输入解析失败') }
if (!payload || typeof payload !== 'object') deny('PreToolUse 钩子输入解析失败')

const toolName = String(payload.tool_name || '')
const toolInput = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {}

if (FILE_TOOLS.has(toolName)) {
  if ((toolName === 'Grep' || toolName === 'Glob') && typeof toolInput.glob === 'string' && HARD_PATH_RE.test(toolInput.glob.replace(/\\\\/g, '/'))) {
    deny('Hard redline blocked sensitive glob: ' + toolInput.glob)
  }
  if (toolName === 'Glob' && typeof toolInput.pattern === 'string' && HARD_PATH_RE.test(toolInput.pattern.replace(/\\\\/g, '/'))) {
    deny('Hard redline blocked sensitive glob pattern: ' + toolInput.pattern)
  }
  const paths = extractPaths(toolInput)
  for (const raw of paths) {
    const slashRaw = raw.replace(/\\\\/g, '/')
    const expanded = expandHome(raw)
    const targetAbs = path.isAbsolute(expanded) ? expanded : path.resolve(workDir || '.', expanded)
    const canonTarget = canonical(targetAbs).replace(/\\\\/g, '/')
    const rel = workDir ? path.relative(canonical(workDir), canonTarget).replace(/\\\\/g, '/') : slashRaw
    if (HARD_PATH_RE.test(slashRaw) || HARD_PATH_RE.test(rel) || HARD_PATH_RE.test(canonTarget)) deny('Hard redline blocked sensitive path: ' + raw)
    if (EGO_PATH_RE.test(slashRaw) || EGO_PATH_RE.test(rel) || EGO_PATH_RE.test(canonTarget)) deny('Hard redline blocked ego-browser / Ego Lite path: ' + raw)
    for (const dir of ['.ssh', '.aws', '.dsh', '.pi']) {
      if (isInside(path.join(os.homedir(), dir), targetAbs)) deny('Hard redline blocked host directory ~/' + dir + ': ' + raw)
    }
    if (!WRITE_TOOLS.has(toolName)) continue
    const hasDotDot = /(?:^|[\\\\/])\\.\\.(?:$|[\\\\/])/.test(raw)
    const escapedWork = Boolean(workDir) && (rel.startsWith('..') || path.isAbsolute(rel))
    if (rules.rejectTraversal && (hasDotDot || escapedWork)) deny('Path traversal outside workDir blocked: ' + raw)
    const normRel = rel.replace(/^\\.\\//, '')
    for (const g of rules.forbiddenGlobs || []) {
      if (globToRegex(g).test(normRel)) deny('Forbidden path glob (' + g + ') blocked: ' + normRel)
    }
    const ci = process.platform === 'darwin' || process.platform === 'win32'
    const cmpNorm = ci ? normRel.toLowerCase() : normRel
    const prefixSets = Array.isArray(rules.allowedPrefixSets)
      ? rules.allowedPrefixSets
      : (Array.isArray(rules.allowedPrefixes) && rules.allowedPrefixes.length ? [rules.allowedPrefixes] : [])
    for (const rawSet of prefixSets) {
      const prefixes = (Array.isArray(rawSet) ? rawSet : []).map(p => String(p).trim().replace(/\\\\/g, '/').replace(/^\\.\\//, '').replace(/\\/+$/, '')).filter(Boolean)
      if (prefixes.length > 0 && !prefixes.some(pre => {
        if (/[*?]/.test(pre)) return globToRegex(pre).test(normRel)
        const cmpPre = ci ? pre.toLowerCase() : pre
        return cmpNorm === cmpPre || cmpNorm.startsWith(cmpPre + '/')
      })) {
        deny('Path "' + normRel + '" outside allowedPrefixSet [' + prefixes.join(', ') + ']')
      }
    }
  }
}

if (toolName === 'Bash') {
  const cmd = String(toolInput.command || toolInput.cmd || '').replace(/\\\\\\r?\\n/g, ' ').trim()
  if (cmd) {
    if (BASH_ENV_RE.test(cmd)) deny('Hard redline blocked .env access in command')
    if (BASH_SECRET_FILE_RE.test(cmd)) deny('Hard redline blocked connector vault / model key file in command')
    if (BASH_DIR_RE.test(cmd)) deny('Hard redline blocked sensitive host dir (~/.ssh|~/.aws|~/.dsh|~/.pi)')
    if (BASH_BYPASS_RE.test(cmd)) deny('Hard redline blocked sandbox bypass (sandbox-exec / osascript)')
    if (BASH_EGO_RE.test(cmd)) deny('Hard redline blocked ego-browser / Ego Lite IPC escape')
    for (const pat of rules.forbidPatterns || []) {
      let matched = cmd.includes(pat)
      if (!matched) { try { matched = new RegExp(pat).test(cmd) } catch {} }
      if (matched) deny('Forbidden command pattern (' + pat + ') blocked')
    }
    if (rules.commandContractEnforce && VERIFY_CMD_RE.test(cmd) && SWALLOW_RE.test(cmd)) {
      deny('verify.command-contract blocked exit-code swallowing in verification command')
    }
  }
}

process.exit(0)
`
}

/** 写入只读 0500 钩子目录（含 0400 policy.json 与 0500 pretool-hook.mjs）供 Claude Code --settings PreToolUse 调用。 */
export function prepareClaudePreToolHook(input: {
  readonly stateDir: string
  readonly taskId: string
  readonly workDir: string
  readonly policy: PreToolGuardPolicy
  readonly declaredPaths?: readonly string[]
}): PreparedClaudePreToolHook {
  const safeTaskId = input.taskId.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'task'
  const hookDir = join(input.stateDir, 'hooks', `${safeTaskId}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
  mkdirSync(hookDir, { recursive: true, mode: 0o700 })
  const policyPath = join(hookDir, 'policy.json')
  const scriptPath = join(hookDir, 'pretool-hook.mjs')
  const declared = (input.declaredPaths ?? []).map(raw => {
    const t = raw.trim().replace(/\\/g, '/')
    if (!t) return ''
    if (!isAbsolute(t)) return t.replace(/^\.\//, '')
    if (!input.workDir) return ''
    const rel = relative(resolve(input.workDir), resolve(t)).replace(/\\/g, '/')
    return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : ''
  }).filter(Boolean)
  const rules: PreToolGuardPolicy = declared.length > 0
    ? { ...input.policy, allowedPrefixSets: [...input.policy.allowedPrefixSets, declared], rejectTraversal: true }
    : input.policy
  writeFileSync(policyPath, JSON.stringify({ workDir: input.workDir, rules }), { mode: 0o400 })
  writeFileSync(scriptPath, buildPreToolHookScript(), { mode: 0o500 })
  chmodSync(policyPath, 0o400)
  chmodSync(scriptPath, 0o500)
  chmodSync(hookDir, 0o500)
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
  return { hookDir, scriptPath, command: `${q(process.execPath)} ${q(scriptPath)}`, matcher: HOOK_MATCHER }
}

/** 恢复 0700/0600 写权限后安全删除只读钩子目录（best-effort）。 */
export function cleanupClaudePreToolHook(hookDir: string): void {
  if (!hookDir) return
  try { chmodSync(hookDir, 0o700) } catch { /* ignore */ }
  try {
    for (const ent of readdirSync(hookDir)) {
      try { chmodSync(join(hookDir, ent), 0o600) } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  try { rmSync(hookDir, { recursive: true, force: true }) } catch { /* ignore */ }
}
