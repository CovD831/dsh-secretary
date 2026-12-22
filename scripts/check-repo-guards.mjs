#!/usr/bin/env node
/** 仓内防臃肿与机制演化账本机检守门脚本：支持 --ledger=<path> 供黑盒红绿测试覆盖。 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join, relative, resolve } from 'node:path'

const repoRoot = resolve('.')
const argv = process.argv.slice(2)
const ledgerArg = argv.find(a => a.startsWith('--ledger='))?.slice(9)
const appSrcArg = argv.find(a => a.startsWith('--app-src='))?.slice(10)
const ledgerPath = resolve(ledgerArg ?? join(repoRoot, 'docs', 'MECHANISM-LEDGER.md'))
const appSrcDir = resolve(appSrcArg ?? join(repoRoot, 'app', 'src'))

const MAX_PROD_LINES = 300
const MAX_COMMENT_RATIO = 0.15
const REQUIRED_FIELDS = ['状态', '动作', '来源', '根因契约', '提升了什么', '损害与代价', '证伪单测', '淘汰条件']
const VALID_STATUS = new Set(['active', 'watching', 'pruned'])
const VALID_ACTION = new Set(['Add', 'Tighten', 'Simplify', 'Prune'])

function walkFiles(dir, exts) {
  if (!existsSync(dir)) return []
  const out = []
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === 'dist' || ent.name.startsWith('.')) continue
    const abs = join(dir, ent.name)
    if (ent.isDirectory()) out.push(...walkFiles(abs, exts))
    else if (ent.isFile() && exts.some(ext => ent.name.endsWith(ext))) out.push(abs)
  }
  return out.sort()
}

function measureTsFile(absPath) {
  const lines = readFileSync(absPath, 'utf8').split(/\r?\n/)
  const nonEmpty = lines.filter(l => l.trim().length > 0)
  const comments = nonEmpty.filter(l => /^\s*(?:\/\/|\/\*|\*)/.test(l))
  return { nonEmpty: nonEmpty.length, commentRatio: nonEmpty.length ? comments.length / nonEmpty.length : 0, raw: lines.join('\n') }
}

const FORBIDDEN_DIALOG_RE = /\bwindow\.(?:alert|confirm)\s*\(/
const FORBIDDEN_COLD_HEX_RE = /#(?:0d0f12|12151a|3b82f6|c084fc)\b/i
const FORBIDDEN_TRANSITION_ALL_RE = /transition\s*:\s*all\b/i
const RAW_HEX_RE = /#[0-9a-f]{3,8}\b/i

const failures = []
const srcFiles = walkFiles(join(repoRoot, 'src'), ['.ts'])
const appTsFiles = walkFiles(appSrcDir, ['.ts', '.tsx'])
const appCssFiles = walkFiles(appSrcDir, ['.css'])
const prodFiles = [...srcFiles, ...appTsFiles]
let prodNonEmptyTotal = 0
for (const f of prodFiles) {
  const isAppFile = appSrcArg ? f.startsWith(appSrcDir) : f.startsWith(join(repoRoot, 'app', 'src'))
  const rel = isAppFile ? join('app/src', relative(appSrcDir, f)) : relative(repoRoot, f)
  const m = measureTsFile(f)
  prodNonEmptyTotal += m.nonEmpty
  if (m.nonEmpty > MAX_PROD_LINES) failures.push(`LINE_LIMIT(${m.nonEmpty}>${MAX_PROD_LINES}): ${rel}`)
  if (m.commentRatio > MAX_COMMENT_RATIO) failures.push(`COMMENT_RATIO(${(m.commentRatio * 100).toFixed(1)}%>15%): ${rel}`)
  if (isAppFile) {
    if (/(?:style=\{\{|style=")/.test(m.raw)) failures.push(`INLINE_STYLE: ${rel}`)
    if (FORBIDDEN_DIALOG_RE.test(m.raw)) failures.push(`FORBIDDEN_DIALOG: ${rel}`)
    if (FORBIDDEN_COLD_HEX_RE.test(m.raw)) failures.push(`FORBIDDEN_COLD_PALETTE: ${rel}`)
  }
}
for (const f of appCssFiles) {
  const rel = join('app/src', relative(appSrcDir, f))
  const stripped = readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  if (FORBIDDEN_TRANSITION_ALL_RE.test(stripped)) failures.push(`FORBIDDEN_TRANSITION_ALL: ${rel}`)
  if (FORBIDDEN_COLD_HEX_RE.test(stripped)) failures.push(`FORBIDDEN_COLD_PALETTE: ${rel}`)
  if (basename(f) !== 'tokens.css' && RAW_HEX_RE.test(stripped)) failures.push(`RAW_HEX_IN_STYLES: ${rel}`)
}

const guardFiles = [
  ...walkFiles(join(repoRoot, 'tests'), ['.ts', '.tsx', '.mjs']),
  ...walkFiles(join(repoRoot, 'scripts'), ['.ts', '.mjs']),
]
const guardNonEmptyTotal = guardFiles.reduce((s, f) => s + measureTsFile(f).nonEmpty, 0)
if (guardNonEmptyTotal > prodNonEmptyTotal) {
  failures.push(`TEST_TO_PROD_RATIO(${guardNonEmptyTotal}>${prodNonEmptyTotal}, ${(guardNonEmptyTotal / Math.max(1, prodNonEmptyTotal) * 100).toFixed(1)}%)`)
}

if (!existsSync(ledgerPath)) {
  failures.push(`MISSING_LEDGER: ${ledgerPath}`)
} else {
  const md = readFileSync(ledgerPath, 'utf8')
  const matches = [...md.matchAll(/^##\s+\[(MECH-\d+)\][^\n]*$/gm)]
  if (matches.length === 0) failures.push('LEDGER_EMPTY: no ## [MECH-NNN] sections found')
  const seenIds = new Set()
  for (let i = 0; i < matches.length; i++) {
    const id = matches[i][1]
    if (seenIds.has(id)) failures.push(`LEDGER_DUP_ID: ${id}`)
    seenIds.add(id)
    const start = matches[i].index + matches[i][0].length
    const end = i + 1 < matches.length ? matches[i + 1].index : md.length
    const body = md.slice(start, end)
    const fields = new Map()
    for (const line of body.split(/\r?\n/)) {
      const fm = /^-\s+\*\*([^*]+)\*\*:\s*(.+)$/.exec(line.trim())
      if (fm) fields.set(fm[1].trim(), fm[2].trim())
    }
    for (const req of REQUIRED_FIELDS) {
      if (!fields.get(req)) failures.push(`LEDGER_MISSING_FIELD(${id}): ${req}`)
    }
    const status = fields.get('状态')
    if (status && !VALID_STATUS.has(status)) failures.push(`LEDGER_BAD_STATUS(${id}): ${status}`)
    const action = fields.get('动作')
    if (action && !VALID_ACTION.has(action)) failures.push(`LEDGER_BAD_ACTION(${id}): ${action}`)
    if (status === 'active' || status === 'watching') {
      const testField = fields.get('证伪单测') ?? ''
      const testPaths = [...testField.matchAll(/`([^`]+)`/g)].map(x => x[1].trim()).filter(Boolean)
      if (testPaths.length === 0) failures.push(`LEDGER_NO_TEST_PATH(${id})`)
      for (const tp of testPaths) {
        if (!existsSync(resolve(repoRoot, tp))) failures.push(`LEDGER_MISSING_TEST(${id}): ${tp}`)
      }
    }
  }
}

if (failures.length > 0) {
  console.error('[check-repo-guards] FAILED:\n' + failures.map(f => ` - ${f}`).join('\n'))
  process.exit(1)
}
const ratioPct = ((guardNonEmptyTotal / Math.max(1, prodNonEmptyTotal)) * 100).toFixed(1)
console.log(`[check-repo-guards] OK | prodFiles=${prodFiles.length} (${prodNonEmptyTotal} lines) | test+scripts=${guardFiles.length} (${guardNonEmptyTotal} lines, ${ratioPct}%) | ledger=${ledgerPath}`)
