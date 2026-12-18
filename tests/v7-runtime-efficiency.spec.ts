import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { writeMemoryPage } from '../src/memory/codec.ts'
import {
  buildWorkspacePitfallAppend,
  createBudgetedSearchToolDefinitions,
  DEFAULT_MASK_HARD_CHARS,
  DEFAULT_MASK_SOFT_CHARS,
  DIRECT_PITFALL_HEADER,
  maskOldToolOutputs,
  resolveAdaptiveThinkingLevel,
  SEARCH_LIMITS,
} from '../src/runtime/worker-context.ts'

const temps: string[] = []
const mkTmp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe('v7 P1 runtime efficiency: context mask, search budget, M3 pitfalls, adaptive thinking', () => {
  it('calibrates default dual-watermark masking to 60K/120K chars while preserving recent 6 messages', () => {
    expect(DEFAULT_MASK_SOFT_CHARS).toBe(60_000)
    expect(DEFAULT_MASK_HARD_CHARS).toBe(120_000)

    const mkTool = (i: number) => ({ role: 'toolResult', toolName: `read_${i}`, content: `head_${i}\n${'x'.repeat(8_000)}` })
    const belowSoft = [...Array.from({ length: 5 }, (_, i) => mkTool(i)), { role: 'user', content: 'next' }]
    expect(maskOldToolOutputs(belowSoft)).toEqual(belowSoft)

    const tail = Array.from({ length: 6 }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content: `tail_${i}` }))
    const mid = [...Array.from({ length: 10 }, (_, i) => mkTool(i)), ...tail]
    const midOut = maskOldToolOutputs(mid)
    expect(String(midOut[0]!.content)).toContain('[masked tool output: read_0')
    expect(String(midOut[5]!.content)).toContain('[masked tool output: read_5')
    expect(String(midOut[7]!.content)).not.toContain('[masked tool output:')
    expect(String(midOut[midOut.length - 1]!.content)).toBe('tail_5')

    const hard = [...Array.from({ length: 18 }, (_, i) => mkTool(i)), ...tail]
    const hardOut = maskOldToolOutputs(hard)
    expect(String(hardOut[17]!.content)).toContain('[masked tool output: read_17')
    expect(String(hardOut[18]!.content)).toBe('tail_0')
  })

  it('budgets grep and find outputs cleanly without breaking small queries', async () => {
    const dir = mkTmp('v7-search-')
    const big = Array.from({ length: 150 }, (_, i) => `needle_line_${i}: ${'a'.repeat(120)}`).join('\n')
    writeFileSync(join(dir, 'big.txt'), big, 'utf8')
    writeFileSync(join(dir, 'tiny.txt'), 'unique_marker_alpha\nsecond_line\n', 'utf8')
    for (let i = 0; i < 95; i += 1) writeFileSync(join(dir, `f-${String(i).padStart(3, '0')}.ts`), 'export const x = 1\n', 'utf8')

    const tools = createBudgetedSearchToolDefinitions(dir, 'readonly')
    const grepTool = tools.find(t => t.name === 'grep')!
    const findTool = tools.find(t => t.name === 'find')!
    expect(grepTool).toBeTruthy()
    expect(findTool).toBeTruthy()

    const bigGrep = await grepTool.execute('g1', { pattern: 'needle_line_', path: 'big.txt', limit: 200 } as never, undefined, undefined, undefined as never)
    const bigText = (bigGrep.content[0] as { text: string }).text
    expect(bigText).toContain('Truncated to readonly search budget')
    expect(Buffer.byteLength(bigText, 'utf8')).toBeLessThanOrEqual(SEARCH_LIMITS.readonly.maxBytes + 256)

    const smallGrep = await grepTool.execute('g2', { pattern: 'unique_marker_alpha', path: 'tiny.txt' } as never, undefined, undefined, undefined as never)
    const smallText = (smallGrep.content[0] as { text: string }).text
    expect(smallText).toContain('unique_marker_alpha')
    expect(smallText).not.toContain('Truncated to')

    const bigFind = await findTool.execute('f1', { pattern: '*.ts', limit: 200 } as never, undefined, undefined, undefined as never)
    const findText = (bigFind.content[0] as { text: string }).text
    expect(findText.split('\n').length).toBeLessThanOrEqual(SEARCH_LIMITS.readonly.maxLines + 8)
  })

  it('loads workspace M3 pitfall append cleanly for direct threads and gracefully skips empty dirs', async () => {
    const memDir = mkTmp('v7-m3-')
    await writeMemoryPage(memDir, 'm3/dsh-secretary/pitfalls.md', {
      version: 1,
      layer: 'm3',
      pageKey: 'm3/dsh-secretary/pitfalls.md',
      scope: 'workspace:dsh-secretary',
      revision: 1,
      updatedAt: '2026-12-18T00:00:00.000Z',
      changeLog: [],
      entries: [{
        id: 'mem-m3-cow-1',
        statement: 'dsh-secretary worktree 需要 APFS cowPaths 复制 node_modules，避免每次重装依赖。',
        scope: 'workspace:dsh-secretary',
        sourceType: 'user_direct',
        sourceRef: { seq: 1, id: 'ev-1' },
        observedAt: '2026-12-18T00:00:00.000Z',
        validFrom: '2026-12-18T00:00:00.000Z',
        confidence: 'stated',
        author: 'user',
        taint: 'clean',
        clearance: 'workspace',
        triggerKeys: { primary: ['worktree'] },
      }],
    })

    const out = await buildWorkspacePitfallAppend(memDir, 'dsh-secretary', 1200)
    expect(out).toContain(DIRECT_PITFALL_HEADER)
    expect(out).toContain('cowPaths')
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(1200)
    expect(await buildWorkspacePitfallAppend(memDir, 'nonexistent-ws')).toBe('')
    expect(await buildWorkspacePitfallAppend(undefined, 'dsh-secretary')).toBe('')
  })

  it('resolves adaptive thinking levels cleanly across explicit, readonly, trivial, default coding, and heavy tasks', () => {
    expect(resolveAdaptiveThinkingLevel({ mode: 'coding', prompt: '改个错别字', effort: 'max' })).toBe('xhigh')
    expect(resolveAdaptiveThinkingLevel({ mode: 'coding', prompt: '普通需求', roleThinkingLevel: 'high' })).toBe('high')
    expect(resolveAdaptiveThinkingLevel({ mode: 'readonly', prompt: '分析整个系统架构和并发竞态' })).toBe('low')
    expect(resolveAdaptiveThinkingLevel({ mode: 'coding', prompt: '修一下 README 里的 typo', declaredPaths: ['README.md'] })).toBe('low')
    expect(resolveAdaptiveThinkingLevel({ mode: 'coding', prompt: '给用户列表接口加分页参数并补单测', declaredPaths: ['src/api.ts', 'tests/api.spec.ts'] })).toBe('medium')
    expect(resolveAdaptiveThinkingLevel({ mode: 'coding', prompt: '重构状态机修复并发竞态死锁' })).toBe('high')
    expect(resolveAdaptiveThinkingLevel({ mode: 'coding', prompt: '同步四处接口字段', declaredPaths: ['a.ts', 'b.ts', 'c.ts', 'd.ts'] })).toBe('high')
  })

  it('wires mask, budgeted search, and M3 pitfalls into both Pi worker and PiDirectDriver within <= 300 lines', () => {
    const workerExec = readFileSync(join(process.cwd(), 'src/runtime/worker-pi-exec.ts'), 'utf8')
    const piDriver = readFileSync(join(process.cwd(), 'src/runtime/direct-threads/pi-driver.ts'), 'utf8')
    const workerCtx = readFileSync(join(process.cwd(), 'src/runtime/worker-context.ts'), 'utf8')

    expect(workerExec).toContain('createContextMaskExtension()')
    expect(workerExec).toContain('createBudgetedSearchToolDefinitions(')
    expect(workerExec).toContain('resolveAdaptiveThinkingLevel(')
    expect(piDriver).toContain('createContextMaskExtension()')
    expect(piDriver).toContain('createBudgetedSearchToolDefinitions(')
    expect(piDriver).toContain('buildWorkspacePitfallAppend(')

    for (const [name, src] of [['worker-context.ts', workerCtx], ['worker-pi-exec.ts', workerExec], ['pi-driver.ts', piDriver]] as const) {
      const nonEmpty = src.split(/\r?\n/).filter(l => l.trim().length > 0).length
      expect(nonEmpty, `${name} non-empty lines`).toBeLessThanOrEqual(300)
    }
  })
})
