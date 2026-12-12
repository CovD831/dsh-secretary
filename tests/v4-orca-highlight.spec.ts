import { describe, expect, it } from 'vitest'
import { highlightCodeLine, type HighlightToken } from '../app/src/lib/code-highlight.ts'

const rejoin = (toks: readonly HighlightToken[]) => toks.map(t => t.text).join('')

describe('Zero-dep Diff syntax highlighter (code-highlight.ts)', () => {
  it('highlights TS/JS keywords, function calls, strings, numbers, and line comments', () => {
    const line = 'const total = computeSum(42, "ok") // end'
    const toks = highlightCodeLine(line, 'src/demo.ts')
    expect(rejoin(toks)).toBe(line)
    expect(toks.find(t => t.text === 'const')?.cls).toBe('hl-kw')
    expect(toks.find(t => t.text === 'computeSum')?.cls).toBe('hl-fn')
    expect(toks.find(t => t.text === '42')?.cls).toBe('hl-num')
    expect(toks.find(t => t.text === '"ok"')?.cls).toBe('hl-str')
    expect(toks.find(t => t.text === '// end')?.cls).toBe('hl-cmt')
  })

  it('highlights JSON keys, string values, numbers, and booleans/null', () => {
    const line = '  "retryCount": 3, "enabled": true, "note": "hi", "extra": null'
    const toks = highlightCodeLine(line, 'config/settings.json')
    expect(rejoin(toks)).toBe(line)
    expect(toks.find(t => t.text === '"retryCount"')?.cls).toBe('hl-fn')
    expect(toks.find(t => t.text === '3')?.cls).toBe('hl-num')
    expect(toks.find(t => t.text === 'true')?.cls).toBe('hl-kw')
    expect(toks.find(t => t.text === '"hi"')?.cls).toBe('hl-str')
    expect(toks.find(t => t.text === 'null')?.cls).toBe('hl-kw')
  })

  it('highlights Python and Shell keywords, strings, numbers, and # comments', () => {
    const pyLine = "def run(n): return 'v1' if n > 0 else None # check"
    const pyToks = highlightCodeLine(pyLine, 'scripts/job.py')
    expect(rejoin(pyToks)).toBe(pyLine)
    expect(pyToks.find(t => t.text === 'def')?.cls).toBe('hl-kw')
    expect(pyToks.find(t => t.text === 'run')?.cls).toBe('hl-fn')
    expect(pyToks.find(t => t.text === "'v1'")?.cls).toBe('hl-str')
    expect(pyToks.find(t => t.text === '0')?.cls).toBe('hl-num')
    expect(pyToks.find(t => t.text === 'None')?.cls).toBe('hl-kw')
    expect(pyToks.find(t => t.text === '# check')?.cls).toBe('hl-cmt')

    const shLine = 'if [ -f "app.sh" ]; then export PORT=8080; fi # shell'
    const shToks = highlightCodeLine(shLine, 'bin/start.sh')
    expect(rejoin(shToks)).toBe(shLine)
    expect(shToks.find(t => t.text === 'if')?.cls).toBe('hl-kw')
    expect(shToks.find(t => t.text === 'export')?.cls).toBe('hl-kw')
    expect(shToks.find(t => t.text === '"app.sh"')?.cls).toBe('hl-str')
    expect(shToks.find(t => t.text === '8080')?.cls).toBe('hl-num')
    expect(shToks.find(t => t.text === '# shell')?.cls).toBe('hl-cmt')
  })

  it('highlights CSS lines and preserves XSS characters as plain text', () => {
    const cssLine = '.box { padding: 12px; color: var(--ink); /* theme */ }'
    const cssToks = highlightCodeLine(cssLine, 'styles/app.css')
    expect(rejoin(cssToks)).toBe(cssLine)
    expect(cssToks.find(t => t.text === 'var')?.cls).toBe('hl-fn')
    expect(cssToks.find(t => t.text === '/* theme */')?.cls).toBe('hl-cmt')

    const xss = 'const raw = "<script>alert(1)</script>" + <img onerror=alert(2)>'
    const xssToks = highlightCodeLine(xss, 'a.tsx')
    expect(rejoin(xssToks)).toBe(xss)
    expect(xssToks.some(t => t.text.includes('<script>alert(1)</script>'))).toBe(true)
  })

  it('degrades > 600 char lines to a single plain token without hanging and merges adjacent plain chars', () => {
    const huge = `const s = "${'a'.repeat(650)}"`
    const t0 = performance.now()
    const toks = highlightCodeLine(huge, 'big.ts')
    const elapsed = performance.now() - t0
    expect(elapsed).toBeLessThan(20)
    expect(toks).toEqual([{ text: huge }])
    expect(rejoin(toks)).toBe(huge)

    const plainToks = highlightCodeLine('a + b * c', 'math.ts')
    expect(rejoin(plainToks)).toBe('a + b * c')
    expect(plainToks.every(t => !t.cls)).toBe(true)
    expect(plainToks).toHaveLength(1)
  })
})
