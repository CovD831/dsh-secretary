import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { HarnessIcon, harnessDisplayName } from '../app/src/components/HarnessIcon.tsx'

type RGB = [number, number, number]

function parseRootTokens(css: string): Record<string, string> {
  const match = css.match(/:root\s*\{([\s\S]*?)\}/)
  const rootBody = match?.[1]
  if (!rootBody) throw new Error('Missing :root block in tokens.css')
  const map: Record<string, string> = {}
  for (const line of rootBody.split(/\r?\n/)) {
    const m = line.match(/^\s*(--[a-z0-9-]+)\s*:\s*([^;]+);/)
    const key = m?.[1]
    const val = m?.[2]
    if (key && val !== undefined) map[key] = val.trim()
  }
  return map
}

function parseHex(hex: string): RGB {
  const clean = hex.replace('#', '')
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ]
}

function parseRgba(val: string): [number, number, number, number] {
  const m = val.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/)
  if (!m) throw new Error(`Unsupported color: ${val}`)
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])]
}

function compositeOver(fg: string, bg: RGB): RGB {
  if (fg.startsWith('#')) return parseHex(fg)
  const [r, g, b, a] = parseRgba(fg)
  return [
    Math.round(r * a + bg[0] * (1 - a)),
    Math.round(g * a + bg[1] * (1 - a)),
    Math.round(b * a + bg[2] * (1 - a)),
  ]
}

function toLinear(v: number): number {
  const s = v / 255
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
}

function relativeLuminance([r, g, b]: RGB): number {
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b)
}

function requireToken(tokens: Record<string, string>, name: string): string {
  const val = tokens[name]
  if (val === undefined) throw new Error(`Missing CSS token: ${name}`)
  return val
}

function contrastRatio(fg: RGB, bg: RGB): number {
  const l1 = relativeLuminance(fg)
  const l2 = relativeLuminance(bg)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

describe('v6.1 Warm-Neutral Stone tokens & monochrome HarnessIcon', () => {
  const rootDir = process.cwd()
  const tokensPath = join(rootDir, 'app', 'src', 'styles', 'tokens.css')
  const iconPath = join(rootDir, 'app', 'src', 'components', 'HarnessIcon.tsx')
  const tokensCss = readFileSync(tokensPath, 'utf8')
  const iconSrc = readFileSync(iconPath, 'utf8')

  it('eliminates cold slate rgba(15, 23, 42) leakage and defines .harness-icon', () => {
    expect(tokensCss).not.toContain('rgba(15, 23, 42')
    expect(tokensCss).toMatch(/\.harness-icon\s*\{[^}]*color:\s*var\(--ink-secondary\)/)
  })

  it('meets WCAG AA >= 4.5:1 across all 6 light backgrounds and semantic pill washes', () => {
    const tokens = parseRootTokens(tokensCss)
    const white = parseHex(requireToken(tokens, '--bg-desk'))
    const panel = parseHex(requireToken(tokens, '--bg-panel'))
    const subtle = parseHex(requireToken(tokens, '--bg-subtle'))

    const sixBgs: Array<[string, RGB]> = [
      ['white', white],
      ['panel', panel],
      ['subtle', subtle],
      ['wash@panel', compositeOver(requireToken(tokens, '--bg-wash'), panel)],
      ['hover@panel', compositeOver(requireToken(tokens, '--bg-wash-hover'), panel)],
      ['hover@subtle', compositeOver(requireToken(tokens, '--bg-wash-hover'), subtle)],
    ]

    for (const inkKey of ['--ink', '--ink-secondary', '--ink-muted', '--hl-comment']) {
      const fg = parseHex(requireToken(tokens, inkKey))
      for (const [bgName, bg] of sixBgs) {
        const ratio = contrastRatio(fg, bg)
        expect(ratio, `${inkKey} on ${bgName} (${ratio.toFixed(2)}:1)`).toBeGreaterThanOrEqual(4.5)
      }
    }

    const semanticPairs: Array<[string, string | null, string]> = [
      ['--rust', '--rust-wash', 'rust'],
      ['--brass', '--brass-wash', 'brass'],
      ['--sage', '--sage-wash', 'sage'],
      ['--slate-blue', null, 'slate-blue'],
    ]
    for (const [fgKey, washKey, label] of semanticPairs) {
      const fg = parseHex(requireToken(tokens, fgKey))
      const bgs: Array<[string, RGB]> = [
        ['white', white],
        ['panel', panel],
        ['subtle', subtle],
      ]
      if (washKey) bgs.push([`${label}-wash@panel`, compositeOver(requireToken(tokens, washKey), panel)])
      for (const [bgName, bg] of bgs) {
        const ratio = contrastRatio(fg, bg)
        expect(ratio, `${fgKey} on ${bgName} (${ratio.toFixed(2)}:1)`).toBeGreaterThanOrEqual(4.5)
      }
    }

    expect(contrastRatio(parseHex(requireToken(tokens, '--cta-ink')), parseHex(requireToken(tokens, '--cta-bg')))).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(parseHex(requireToken(tokens, '--sage-ink')), parseHex(requireToken(tokens, '--sage')))).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(parseHex(requireToken(tokens, '--hl-number')), panel)).toBeGreaterThanOrEqual(4.5)
  })

  it('keeps HarnessIcon.tsx within CSP, line-count, and comment-ratio guardrails', () => {
    expect(iconSrc).not.toMatch(/style=/)
    expect(iconSrc).not.toMatch(/style=\{\{/)
    const lines = iconSrc.split(/\r?\n/)
    const nonBlank = lines.filter(l => l.trim().length > 0)
    const commentLines = nonBlank.filter(l => /^\s*(\/\/|\/\*|\*)/.test(l))
    expect(nonBlank.length).toBeLessThanOrEqual(150)
    expect(commentLines.length / nonBlank.length).toBeLessThanOrEqual(0.15)
  })

  it('renders accessible monochrome currentColor SVGs and display names for all 10 harnesses', () => {
    const harnesses = ['pi', 'claude', 'codex', 'mcode', 'omp', 'opencode', 'gemini', 'agy', 'dsh', 'secretary']
    const serializedGlyphs = new Set<string>()

    for (const h of harnesses) {
      const name = harnessDisplayName(h)
      expect(name.length).toBeGreaterThan(0)
      const el = HarnessIcon({ harness: h, size: 14 }) as {
        props: { className: string; children: { type: string; props: Record<string, unknown> } }
      }
      expect(el.props.className).toBe('harness-icon')
      const svg = el.props.children
      expect(svg.type).toBe('svg')
      expect(svg.props.width).toBe(14)
      expect(svg.props.height).toBe(14)
      expect(svg.props.viewBox).toBe('0 0 24 24')
      expect(svg.props.role).toBe('img')
      expect(svg.props['aria-label']).toBe(name)
      const children = svg.props.children as Array<{ type: string; props: Record<string, unknown> }>
      expect(children[0]?.type).toBe('title')
      expect(children[0]?.props.children).toBe(name)
      const glyphJson = JSON.stringify(children[1])
      expect(glyphJson).toContain('currentColor')
      serializedGlyphs.add(glyphJson)
    }

    expect(serializedGlyphs.size).toBe(harnesses.length)
    expect(harnessDisplayName('custom-cli')).toBe('custom-cli')
    expect(harnessDisplayName('   ')).toBe('Agent')
    const fallbackEl = HarnessIcon({ harness: 'custom-cli' }) as {
      props: { children: { props: Record<string, unknown> } }
    }
    expect(fallbackEl.props.children.props['aria-label']).toBe('custom-cli')
  })
})
