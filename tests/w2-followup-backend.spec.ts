import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryWriter, readMemoryPage } from '../src/memory/index.ts'
import { buildDeterministicThreadBrief } from '../src/runtime/direct-threads/index.ts'
import { buildMacOsSandboxProfile, buildSandboxChildEnv, SEATBELT_DENY_ENV_RULES } from '../src/runtime/process-control.ts'
import { classifyToolRisk, isHardRedline } from '../src/runtime/sandbox.ts'
import { createSpineAppender, ensureSpineSchema, GitRepoLock } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'

const temps: string[] = []

function mkTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function countUnclosedMarkdown(s: string): { backticks: number; bolds: number } {
  let i = 0
  let inCode = 0
  let boldOpen = false
  while (i < s.length) {
    if (s[i] === '`') {
      let run = 0
      while (i + run < s.length && s[i + run] === '`') run += 1
      if (inCode === 0) inCode = run
      else if (run === inCode) inCode = 0
      i += run
      continue
    }
    if (inCode === 0 && s.startsWith('**', i)) {
      boldOpen = !boldOpen
      i += 2
      continue
    }
    i += 1
  }
  return { backticks: inCode, bolds: boldOpen ? 1 : 0 }
}

describe('W2 followup backend fixes', () => {
  it('1a. Seatbelt allows compound .env.<name>.(example|sample|template) reads, blocks secrets & writes, and sets UV_FROZEN=1', () => {
    const root = mkTmp('w2-seatbelt-env-')
    const workDir = join(root, 'repo')
    const deniedDir = join(workDir, 'denied-dir')
    mkdirSync(join(workDir, 'deploy'), { recursive: true })
    mkdirSync(deniedDir, { recursive: true })

    const allowedTemplates = [
      ['.env.example', 'BASE_EXAMPLE=1\n'],
      ['.env.sample', 'BASE_SAMPLE=1\n'],
      ['.env.template', 'BASE_TEMPLATE=1\n'],
      ['deploy/.env.production.example', 'PROD_EXAMPLE=1\n'],
      ['deploy/.env.staging.sample', 'STAGING_SAMPLE=1\n'],
      ['deploy/.env.FOO-bar_1.template', 'CUSTOM_TEMPLATE=1\n'],
    ] as const
    for (const [rel, body] of allowedTemplates) writeFileSync(join(workDir, rel), body, 'utf8')

    const deniedReads = [
      ['.env', 'SECRET=1\n'],
      ['.env.local', 'SECRET=2\n'],
      ['.env.production', 'SECRET=3\n'],
      ['.envrc', 'SECRET=4\n'],
      ['.env.example.local', 'SECRET=5\n'],
      ['.env.examples', 'SECRET=6\n'],
      ['.env.example2', 'SECRET=7\n'],
      ['denied-dir/.env.example', 'SECRET=8\n'],
    ] as const
    for (const [rel, body] of deniedReads) writeFileSync(join(workDir, rel), body, 'utf8')

    const profile = buildMacOsSandboxProfile(workDir, [], [deniedDir])
    expect(profile.endsWith(SEATBELT_DENY_ENV_RULES)).toBe(true)

    expect(buildSandboxChildEnv({ PATH: '/usr/bin' })['UV_NO_SYNC']).toBe('1')
    expect(buildSandboxChildEnv({ PATH: '/usr/bin' })['UV_FROZEN']).toBe('1')
    expect(buildSandboxChildEnv({ PATH: '/usr/bin', UV_FROZEN: '0' })['UV_FROZEN']).toBe('1')
    expect(buildSandboxChildEnv({ PATH: '/usr/bin' }, '/tmp/sb-uv')['UV_FROZEN']).toBe('1')

    if (process.platform !== 'darwin') return

    for (const [rel, expected] of allowedTemplates) {
      const res = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/cat', join(workDir, rel)], { encoding: 'utf8' })
      expect(res.status, `expected reading ${rel} to succeed: ${res.stderr}`).toBe(0)
      expect(res.stdout).toContain(expected.trim())
    }

    for (const [rel] of deniedReads) {
      const res = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/cat', join(workDir, rel)], { encoding: 'utf8' })
      expect(res.status, `expected reading ${rel} to fail`).not.toBe(0)
      expect(res.stdout).not.toContain('SECRET')
    }

    for (const rel of ['.env.example', 'deploy/.env.production.example']) {
      const wRes = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/sh', '-c', `echo PWNED >> "${join(workDir, rel)}"`], { encoding: 'utf8' })
      expect(wRes.status, `expected writing ${rel} to fail`).not.toBe(0)
      expect(readFileSync(join(workDir, rel), 'utf8')).not.toContain('PWNED')
    }
  })

  it('1b. sandbox.ts allows read/shell template reads while hard-redlining writes and mixed/non-template .env* shell tokens', () => {
    const dir = mkTmp('w2-sandbox-')

    expect(isHardRedline('read', { path: '.env.example' }, dir)).toBeUndefined()
    expect(isHardRedline('read', { path: 'deploy/.env.production.example' }, dir)).toBeUndefined()
    expect(isHardRedline('read', { path: 'deploy/.env.staging.sample' }, dir)).toBeUndefined()
    expect(isHardRedline('bash', { command: 'rg -n FOO .env.example' }, dir)).toBeUndefined()
    expect(isHardRedline('bash', { command: 'cat deploy/.env.production.example' }, dir)).toBeUndefined()
    expect(classifyToolRisk('bash', { command: 'rg -n FOO .env.example' }, dir).risk).toBe('safe')
    expect(classifyToolRisk('bash', { command: 'cat deploy/.env.production.example' }, dir).risk).toBe('safe')

    expect(isHardRedline('write', { path: '.env.example' }, dir)).toContain('硬红线')
    expect(isHardRedline('edit', { path: 'deploy/.env.production.example' }, dir)).toContain('硬红线')
    expect(isHardRedline('bash', { command: 'cat .env.example && cat .env' }, dir)).toBeTruthy()
    expect(isHardRedline('bash', { command: 'cat .env.example.local' }, dir)).toBeTruthy()
    expect(isHardRedline('bash', { command: 'cat .env.production.local' }, dir)).toBeTruthy()
    expect(isHardRedline('bash', { command: 'cat .env.example/.env' }, dir)).toBeTruthy()
    expect(isHardRedline('bash', { command: 'cat .env.examples' }, dir)).toBeTruthy()
    expect(isHardRedline('bash', { command: 'cat .env.example2' }, dir)).toBeTruthy()
    expect(isHardRedline('bash', { command: 'cat .envrc' }, dir)).toBeTruthy()
    expect(isHardRedline('bash', { command: "cat '.env'" }, dir)).toBeTruthy()
  })

  it('2. buildDeterministicThreadBrief never leaves unclosed backtick or bold delimiters when clipping at 280 chars', () => {
    const baseOutcome = (assistantText: string) => ({
      turnId: 't-1', origin: 'secretary' as const, prompt: '检查文档', assistantText, toolSummaries: [], endedAt: '2026-12-19T00:00:00Z',
    })

    const backtickText = `${'已完成前置核对与目录扫描，'.repeat(21)}以及 \`docs/design/memory-async-consolidation.md\` 全部核对完毕。`
    const b1 = buildDeterministicThreadBrief(baseOutcome(backtickText))
    expect(b1.length).toBeLessThanOrEqual(280)
    expect(b1.endsWith('…')).toBe(true)
    expect(countUnclosedMarkdown(b1)).toEqual({ backticks: 0, bolds: 0 })

    const boldText = `${'已核对本轮变更说明，'.repeat(26)}重点关注 **重要配置与注意事项不可遗漏的完整段落**。`
    const b2 = buildDeterministicThreadBrief(baseOutcome(boldText))
    expect(b2.length).toBeLessThanOrEqual(280)
    expect(b2.endsWith('…')).toBe(true)
    expect(countUnclosedMarkdown(b2)).toEqual({ backticks: 0, bolds: 0 })

    const nestedText = `${'已核对配置，'.repeat(42)}请看 **核心路径 \`docs/design/memory-async-consolidation.md\` 说明** 即可。`
    const b3 = buildDeterministicThreadBrief(baseOutcome(nestedText))
    expect(b3.length).toBeLessThanOrEqual(280)
    expect(b3.endsWith('…')).toBe(true)
    expect(countUnclosedMarkdown(b3)).toEqual({ backticks: 0, bolds: 0 })

    const innerAsterisks = `已确认 \`a ** b\` 正常，${'继续扫描中，'.repeat(38)}以及 \`docs/design/memory-async-consolidation.md\` 完成。`
    const b4 = buildDeterministicThreadBrief(baseOutcome(innerAsterisks))
    expect(b4.length).toBeLessThanOrEqual(280)
    expect(b4).toContain('`a ** b`')
    expect(countUnclosedMarkdown(b4)).toEqual({ backticks: 0, bolds: 0 })

    const leadingCode = `\`${'very_long_identifier_segment_'.repeat(12)}\``
    const b5 = buildDeterministicThreadBrief(baseOutcome(leadingCode))
    expect(b5.length).toBeLessThanOrEqual(280)
    expect(b5.length).toBeGreaterThan(20)
    expect(countUnclosedMarkdown(b5)).toEqual({ backticks: 0, bolds: 0 })

    const leadingBold = `**${'整段加粗超长文本内容'.repeat(30)}**`
    const b6 = buildDeterministicThreadBrief(baseOutcome(leadingBold))
    expect(b6.length).toBeLessThanOrEqual(280)
    expect(b6.length).toBeGreaterThan(20)
    expect(countUnclosedMarkdown(b6)).toEqual({ backticks: 0, bolds: 0 })
  })

  it('3. MemoryWriter normalizes topicKey separators across activeTopics/tombHits/conflicts and blocks duplicate active statements for inference', async () => {
    const dir = mkTmp('w2-mem-writer-')
    const store = new StateStore(join(dir, 'state.sqlite'))
    try {
      ensureSpineSchema(store.db)
      const lock = new GitRepoLock()
      const memDir = join(dir, 'memory')
      const appender = createSpineAppender(store, { kick: () => {} })
      let now = new Date('2026-12-19T09:00:00.000Z')
      const writer = new MemoryWriter({ dir: memDir, lock, now: () => now })
      await writer.init()

      const ref = appender.append({
        id: 'ev-w2-1', at: now.toISOString(), stream: 'memory:m2', type: 'trigger.received',
        source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted', payload: {},
      })

      const seed = await writer.propose({
        layer: 'm2', scope: 'global', sourceType: 'user_direct', m2Kind: 'preference', topicKey: 'code_report_style',
        sourceRef: ref, author: 'user', observedAt: '2026-12-19T09:00:00.000Z',
        statement: '代码汇报只写结论',
      })
      expect(seed.kind).toBe('accepted')

      // Advance clock so it's not within the 2s paraphrase window
      now = new Date('2026-12-19T10:00:00.000Z')

      // Duplicate exact/whitespace-normalized active statement from inference must be rejected cleanly
      const dupRes = await writer.propose({
        layer: 'm2', scope: 'global', sourceType: 'inference', m2Kind: 'preference', topicKey: 'code-report-style',
        sourceRef: ref, author: 'consolidator', observedAt: '2026-12-19T10:00:00.000Z',
        verbatimQuote: '代码汇报只写结论', evidenceText: '记住：代码汇报只写结论，不要铺陈细节',
        statement: '  代码汇报只写结论  ',
      })
      expect(dupRes).toEqual({
        kind: 'rejected',
        reason: 'duplicate-active-statement',
        detail: '已存在相同有效记忆，跳过重复准入',
      })

      // Same statement in a DIFFERENT scope (person:alice vs global) must NOT be treated as duplicate
      const diffScopeRes = await writer.propose({
        layer: 'm2', scope: 'person:alice', sourceType: 'inference', m2Kind: 'preference', topicKey: 'code-report-style',
        sourceRef: ref, author: 'consolidator', observedAt: '2026-12-19T10:00:00.000Z',
        verbatimQuote: '代码汇报只写结论', evidenceText: 'Alice: 代码汇报只写结论',
        statement: '代码汇报只写结论',
      })
      expect(diffScopeRes.kind).toBe('accepted')

      // Different statement on separator-equivalent topicKey ('code-report-style' vs 'code_report_style') must conflict
      const conflictRes = await writer.propose({
        layer: 'm2', scope: 'global', sourceType: 'inference', m2Kind: 'preference', topicKey: '  Code-Report Style ',
        sourceRef: ref, author: 'consolidator', observedAt: '2026-12-19T10:00:00.000Z',
        verbatimQuote: '代码汇报必须附带行号', evidenceText: '以后代码汇报必须附带行号',
        statement: '代码汇报必须附带行号',
      })
      expect(conflictRes.kind).toBe('conflict')

      // Same-turn paraphrase with mismatched topicKey separator hits topic-superseded-by-user-direct
      const recentUd = await writer.propose({
        layer: 'm2', scope: 'global', sourceType: 'user_direct', m2Kind: 'preference', topicKey: 'report_layout',
        sourceRef: ref, author: 'user', observedAt: '2026-12-19T10:00:01.000Z',
        statement: '周报改用表格',
      })
      expect(recentUd.kind).toBe('accepted')
      const paraRes = await writer.propose({
        layer: 'm2', scope: 'global', sourceType: 'inference', m2Kind: 'preference', topicKey: 'report-layout',
        sourceRef: ref, author: 'consolidator', observedAt: '2026-12-19T10:00:00.000Z',
        verbatimQuote: '周报全部改表格', evidenceText: '以后周报全部改表格',
        statement: '老板偏好周报使用表格形式',
      })
      expect(paraRes).toMatchObject({ kind: 'rejected', reason: 'topic-superseded-by-user-direct' })

      // Tombstone block works across separator variants
      const deadUd = await writer.propose({
        layer: 'm2', scope: 'global', sourceType: 'user_direct', m2Kind: 'preference', topicKey: 'legacy_tab_style',
        sourceRef: ref, author: 'user', statement: '旧版缩进用两空格',
      })
      if (deadUd.kind !== 'accepted') throw new Error('expected accepted')
      await writer.tombstone({
        target: { layer: 'm2' }, entryId: deadUd.entry.id, reason: 'obsolete', sourceRef: ref, author: 'user',
      })
      const reviveRes = await writer.propose({
        layer: 'm2', scope: 'global', sourceType: 'inference', m2Kind: 'preference', topicKey: 'legacy-tab-style',
        sourceRef: ref, author: 'consolidator', verbatimQuote: '旧版缩进用四空格', evidenceText: '旧版缩进用四空格',
        statement: '旧版缩进用四空格',
      })
      expect(reviveRes).toMatchObject({ kind: 'rejected', reason: 'tombstone-blocked' })

      const m2Page = await readMemoryPage(memDir, 'm2/profile.md')
      expect(m2Page?.layer === 'm2' ? m2Page.entries.filter(e => !e.invalidatedBy) : []).toHaveLength(3)
    } finally {
      store.close()
    }
  })
})
