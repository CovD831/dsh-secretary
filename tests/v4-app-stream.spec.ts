import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildSplitRows, parseUnifiedPatch } from '../app/src/lib/diff-parser.ts'
import { computeDisclosureScrollTop, computeRevealStep } from '../app/src/lib/stream-math.ts'
import { renderSafeMarkdown, splitStreamingMarkdown } from '../app/src/lib/streaming-markdown.ts'
import { classifyTaskGroups, extractL1Conclusion, extractL2Brief, formatTaskError, stripFillerPreamble } from '../app/src/lib/summary-cleaner.ts'
import { buildTraceSteps } from '../app/src/lib/task-trace.ts'
import { groupTimelineItems, summarizeRun } from '../app/src/lib/turn-collapse.ts'
import type { TaskRecord, ThreadTimelineItem } from '../app/src/types.ts'
import { createBackendApp } from '../src/server/app.ts'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

function walkAppSrc(dir: string, acc: string[] = []): string[] {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name)
    if (ent.isDirectory()) walkAppSrc(full, acc)
    else if (/\.(ts|tsx|css)$/.test(ent.name)) acc.push(full)
  }
  return acc
}

describe('Wave 2–4: Paseo stream performance, CSP hygiene & dual-track static serving', () => {
  it('Paced Text Reveal smooths bursts and converges monotonically', () => {
    expect(computeRevealStep(0, 16)).toBe(0)
    expect(computeRevealStep(200, 16, 0)).toBe(200)
    const step = computeRevealStep(280, 16, 140)
    expect(step).toBeGreaterThanOrEqual(28)
    expect(step).toBeLessThan(280)

    let remaining = 600
    let frames = 0
    while (remaining > 0 && frames < 100) {
      remaining -= computeRevealStep(remaining, 16, 140)
      frames += 1
    }
    expect(remaining).toBe(0)
    expect(frames).toBeGreaterThan(5)
    expect(frames).toBeLessThan(40)
  })

  it('Incremental Streaming Markdown seals 2KB head chunks, keeps open fences intact, and sanitizes XSS', () => {
    const para = '这是一段稳定的中文段落内容用于测试封存分块。\n\n'
    const big = para.repeat(120) + '```ts\nconst openFence = 1\n// still streaming'
    const p1 = splitStreamingMarkdown(big)
    expect(p1.sealedHeads.length).toBeGreaterThanOrEqual(1)
    expect(p1.tail).toContain('const openFence = 1')

    // Appending inside the open tail fence must keep earlier sealed head chunks byte-identical
    const p2 = splitStreamingMarkdown(big + '\nconst nextLine = 2')
    expect(p2.sealedHeads[0]).toBe(p1.sealedHeads[0])

    const safeHtml = renderSafeMarkdown('<script>alert(1)</script>\n\n[bad](javascript:alert(2)) **ok**')
    expect(safeHtml).not.toContain('<script>')
    expect(safeHtml).not.toContain('javascript:')
    expect(safeHtml).toContain('href="#"')
    expect(safeHtml).toContain('<strong>ok</strong>')
  })

  it('Disclosure Hold scroll calculation compensates exact trigger Y drift', () => {
    expect(computeDisclosureScrollTop({ prevScrollTop: 400, prevTop: 120, nextTop: 120 })).toBe(400)
    expect(computeDisclosureScrollTop({ prevScrollTop: 400, prevTop: 120, nextTop: 260 })).toBe(540)
    expect(computeDisclosureScrollTop({ prevScrollTop: 50, prevTop: 200, nextTop: 100 })).toBe(0)
  })

  it('Diff parser builds aligned Unified and Split rows', () => {
    const patch = [
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -1,3 +1,3 @@',
      ' const a = 1',
      '-const b = 2',
      '+const b = 3',
      ' export { a, b }',
    ].join('\n')
    const lines = parseUnifiedPatch(patch)
    expect(lines.filter(l => l.type === 'add').length).toBe(1)
    expect(lines.filter(l => l.type === 'del').length).toBe(1)
    const split = buildSplitRows(lines)
    const change = split.find(r => r.type === 'change')
    expect(change?.left?.text).toBe('const b = 2')
    expect(change?.right?.text).toBe('const b = 3')
  })

  it('Lossless summary cleaner strips EN/ZH filler preambles, formats Markdown/tables/JSON errors, and preserves raw source', () => {
    const rawZh = '我会进行只读扫描。先并行做顶层浏览和 manifest 发现。## 一、顶层清单\n\n- `sched-v3-src/` — 主体仓库（Rust/Tauri）\n- `web/` — 控制台'
    expect(stripFillerPreamble(rawZh).startsWith('## 一、顶层清单')).toBe(true)

    const rawEn = "I'll do a read-only audit. Let me start by exploring the workspace structure.\n\nNow probing the environment in parallel.\n\n## 结论\n\n**总计可删体积 ≈ KB 级，可删目录数量 = 1 个。**\n\n⚠️ 前置说明：无 shell 权限。"
    const t1: TaskRecord = {
      id: 'tk-1', title: '扫描构建流程', mode: 'readonly', status: 'completed', workDir: '/tmp', createdAt: '2026-12-10T00:00:00Z',
      delivery: { summary: rawEn },
    }
    expect(extractL1Conclusion(t1)).toBe('总计可删体积 ≈ KB 级，可删目录数量 = 1 个。')
    expect(extractL1Conclusion({
      id: 'tk-boiler', title: '敏感文件检查', mode: 'readonly', status: 'completed', workDir: '/tmp', createdAt: '2026-12-18T00:00:00Z',
      delivery: { summary: '已完成只读检查，未做任何修改。回报如下：\n**1) .env / 密码 / 密钥类文件**：根目录无任何敏感凭据文件。' },
    })).toContain('根目录无任何敏感凭据文件')
    expect(extractL1Conclusion({
      id: 'tk-conc', title: '核查账本', mode: 'readonly', status: 'completed', workDir: '/tmp', createdAt: '2026-12-18T00:00:00Z',
      delivery: { briefStatus: 'ready', brief: '- `src/rsi/cluster-ledger.ts` 持久化问题簇\n结论：同一个 runId 重复导入已幂等，不会翻倍。', summary: '' },
    })).toBe('结论：同一个 runId 重复导入已幂等，不会翻倍。')
    const l2 = extractL2Brief(t1)
    expect(l2.rawMarkdown).toBe(rawEn) // 100% lossless
    expect(l2.caveat).toContain('前置说明')

    const rawTable = '侦察结论\n\n| # | 问题 | 证据 |\n|---|---|---|\n| 1 | `ops/__pycache__` 冗余缓存 | `lib.rs:1560` |\n| 2 | 锁粒度过大 | `lib.rs:1610` |'
    const tTable: TaskRecord = {
      id: 'tk-2', title: '调度评审', mode: 'readonly', status: 'completed', workDir: '/tmp', createdAt: '2026-12-10T01:00:00Z',
      delivery: { summary: rawTable },
    }
    expect(extractL1Conclusion(tTable)).toContain('ops/__pycache__')
    expect(extractL1Conclusion(tTable)).not.toContain('|---|')
    const tableBrief = extractL2Brief(tTable)
    expect(tableBrief.bullets.length).toBe(2)
    expect(renderSafeMarkdown(tableBrief.bullets[0]!)).toContain('<code>ops/__pycache__</code>')

    const rawErr = '上游模型请求中断：pinhaozhan API error (502): {"message":"服务暂时不可用，请稍后再试","code":"upstream_auth_error"}'
    expect(formatTaskError(rawErr)).toBe('上游接口异常 (502)：服务暂时不可用，请稍后再试')

    const tFail: TaskRecord = { id: 'tk-3', title: '失败任务', mode: 'readonly', status: 'failed', workDir: '/tmp', createdAt: '2026-12-10T02:00:00Z', error: rawErr }
    const tWorktree: TaskRecord = { id: 'tk-4', title: '待合并编码', mode: 'coding', status: 'completed', editMode: 'worktree', branch: 'sec/feat', workDir: '/tmp', createdAt: '2026-12-10T03:00:00Z' }
    const groups = classifyTaskGroups([t1, tTable, tFail, tWorktree])
    expect(groups.attention.map(t => t.id)).toEqual(['tk-3'])
    expect(groups.review.map(t => t.id)).toEqual(['tk-4'])
    expect(groups.completed.map(t => t.id)).toEqual(['tk-2', 'tk-1'])

    const steps = buildTraceSteps([
      { seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: '扫描仓库' }] } },
      { seq: 2, type: 'tool/call', data: { callId: 'c1', name: 'ls', arguments: '{"path":"/tmp"}' } },
      { seq: 3, type: 'trace/trace_tool_end', data: { callId: 'c1', durationMs: 14, isError: false } },
      { seq: 4, type: 'tool/result', data: { message: { role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: 'README.md' }] } } },
    ])
    expect(steps).toHaveLength(2)
    expect(steps[1]?.durationMs).toBe(14)
    expect(steps[1]?.outputText).toContain('README.md')
  })

  it('Turn Collapse groups completed consecutive reasoning/tool steps while keeping active runs expanded', () => {
    const doneItems: ThreadTimelineItem[] = [
      { id: 'u1', kind: 'user_message', createdAt: 't', text: 'check' },
      { id: 'r1', kind: 'reasoning', createdAt: 't', text: 'thinking', durationMs: 20 },
      { id: 't1', kind: 'tool_call', createdAt: 't', name: 'read', category: 'read', status: 'completed', durationMs: 12 },
      { id: 't2', kind: 'tool_call', createdAt: 't', name: 'edit', category: 'edit', status: 'completed', durationMs: 30 },
      { id: 'a1', kind: 'assistant_message', createdAt: 't', text: 'done' },
    ]
    const segs = groupTimelineItems(doneItems)
    expect(segs.map(s => s.kind)).toEqual(['single', 'collapsed_run', 'single'])
    const collapsed = segs[1]
    expect(collapsed?.kind).toBe('collapsed_run')
    if (collapsed?.kind === 'collapsed_run') {
      const stats = summarizeRun(collapsed.items)
      expect(stats.label).toBe('已完成 3 步过程操作')
      expect(stats.detail).toBe('读 1 · 改 1 · 思考 1')
      expect(stats.durationLabel).toBe('62ms')
    }

    const activeItems: ThreadTimelineItem[] = [
      { id: 't1', kind: 'tool_call', createdAt: 't', name: 'read', category: 'read', status: 'completed' },
      { id: 't2', kind: 'tool_call', createdAt: 't', name: 'bash', category: 'bash', status: 'running' },
    ]
    expect(groupTimelineItems(activeItems).every(s => s.kind === 'single')).toBe(true)
  })

  it('Enforces DESIGN.md v4.0 CSP hygiene and <= 300 non-blank lines across all app/src files', () => {
    const root = join(process.cwd(), 'app', 'src')
    const files = walkAppSrc(root)
    expect(files.length).toBeGreaterThanOrEqual(15)
    for (const f of files) {
      const src = readFileSync(f, 'utf8')
      const nonBlank = src.split(/\r?\n/).filter(l => l.trim().length > 0).length
      if (/\.(ts|tsx)$/.test(f)) {
        expect(nonBlank, `${f} exceeded 300 non-blank lines (${nonBlank})`).toBeLessThanOrEqual(300)
        expect(src, `${f} contains forbidden inline style={{`).not.toMatch(/style=\{\{/)
        expect(src, `${f} contains forbidden window.alert/confirm`).not.toMatch(/\bwindow\.(alert|confirm)\b/)
      }
      expect(src, `${f} contains forbidden transition: all`).not.toMatch(/transition\s*:\s*all\b/)
    }
  })

  it('Serves app/dist/ exclusively with strict CSP after retiring legacy web/', async () => {
    const distIdx = join(process.cwd(), 'app', 'dist', 'index.html')
    expect(existsSync(distIdx)).toBe(true)
    const stateDir = mkdtempSync(join(tmpdir(), 'v4-static-'))
    tempDirs.push(stateDir)
    const app = await createBackendApp({ stateDir, includeBuiltinDeposits: false })
    const port = await app.start(0)
    try {
      const v4Res = await fetch(`http://127.0.0.1:${port}/`)
      expect(v4Res.status).toBe(200)
      expect(v4Res.headers.get('content-security-policy')).toContain("style-src 'self'")
      const v4Html = await v4Res.text()
      expect(v4Html).toContain('<div id="root"></div>')

      // ?legacy=1 已退役：不再设置 dsh_ui=legacy，继续直出 app/dist/
      const legacyRes = await fetch(`http://127.0.0.1:${port}/?legacy=1`)
      expect(legacyRes.status).toBe(200)
      expect(legacyRes.headers.get('set-cookie') ?? '').not.toContain('dsh_ui=legacy')
      expect(await legacyRes.text()).toContain('<div id="root"></div>')
    } finally {
      await app.close()
    }
  })
})
