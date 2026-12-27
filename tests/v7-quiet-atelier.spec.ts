import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SettingsSchema } from '../src/policy.ts'
import { DirectThreadManager } from '../src/runtime/direct-threads/manager.ts'
import type { DirectSessionDriver } from '../src/runtime/direct-threads/types.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { ProviderManager } from '../src/runtime/providers.ts'
import { RulingManager } from '../src/runtime/rulings.ts'
import { AttachmentStore } from '../src/runtime/workspace-files.ts'
import { createGitShardSink, createSpineAppender, createSpineFlusher, ensureSpineSchema, GitRepoLock } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'

type RGB = readonly [number, number, number]

function parseBlockTokens(css: string, selectorRe: RegExp): Record<string, string> {
  const m = selectorRe.exec(css)
  if (!m) throw new Error(`Missing CSS block for ${selectorRe}`)
  const out: Record<string, string> = {}
  for (const line of m[1]!.split('\n')) {
    const kv = /(--[a-z0-9-]+)\s*:\s*([^;]+);/i.exec(line)
    if (kv) out[kv[1]!] = kv[2]!.trim()
  }
  return out
}

function parseHex(hex: string): RGB {
  const h = hex.replace('#', '').trim()
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]
}

function compositeOver(rgba: string, bg: RGB): RGB {
  const m = /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/.exec(rgba)
  if (!m) throw new Error(`Invalid rgba: ${rgba}`)
  const a = m[4] === undefined ? 1 : Number(m[4])
  return [
    Math.round(Number(m[1]) * a + bg[0] * (1 - a)),
    Math.round(Number(m[2]) * a + bg[1] * (1 - a)),
    Math.round(Number(m[3]) * a + bg[2] * (1 - a)),
  ]
}

function lum([r, g, b]: RGB): number {
  const lin = (v: number) => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

function cr(a: RGB, b: RGB): number {
  const [l1, l2] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number]
  return (l1 + 0.05) / (l2 + 0.05)
}

function readRel(rel: string): string {
  return readFileSync(join(process.cwd(), rel), 'utf8')
}

describe('v7.0 Quiet Atelier: warm charcoal dark + daylight paper light + calm defaults', () => {
  const tokensCss = readRel('app/src/styles/tokens.css')

  it('eliminates cold AI-slop dark slate hexes across tokens, HTML, and App shell', () => {
    const combined = [tokensCss, readRel('app/index.html'), readRel('app/src/App.tsx'), readRel('app/src/styles/layout.css')].join('\n')
    for (const banned of ['#0d0f12', '#12151a', '#171b22', '#c084fc', 'rgba(15, 23, 42']) {
      expect(combined.toLowerCase(), `banned cold slate token ${banned}`).not.toContain(banned)
    }
    expect(readRel('app/index.html')).toContain('data-theme="dark"')
    expect(readRel('app/index.html')).toContain('content="#1a1e28"')
    expect(tokensCss).toContain('--highlight-top:')
    expect(tokensCss).toContain('--text-display:')
    expect(tokensCss).toContain('--stage-max-w:')
  })

  it('passes WCAG AA >= 4.5:1 across all 7 alpha-composited surfaces in BOTH Dark and Light themes', () => {
    const light = parseBlockTokens(tokensCss, /:root\s*\{([\s\S]*?)\n\}/)
    const dark = parseBlockTokens(tokensCss, /\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/)

    for (const [mode, t] of [['light', light], ['dark', dark]] as const) {
      const desk = parseHex(t['--bg-desk']!)
      const panel = parseHex(t['--bg-panel']!)
      const sheet = parseHex(t['--bg-sheet']!)
      const subtle = parseHex(t['--bg-subtle']!)
      const surfaces: ReadonlyArray<readonly [string, RGB]> = [
        ['desk', desk],
        ['panel', panel],
        ['sheet', sheet],
        ['subtle', subtle],
        ['wash@panel', compositeOver(t['--bg-wash']!, panel)],
        ['hover@panel', compositeOver(t['--bg-wash-hover']!, panel)],
        ['hover@subtle', compositeOver(t['--bg-wash-hover']!, subtle)],
      ]

      for (const inkKey of ['--ink', '--ink-secondary', '--ink-muted', '--hl-comment']) {
        const fg = parseHex(t[inkKey]!)
        for (const [sName, bg] of surfaces) {
          const ratio = cr(fg, bg)
          expect(ratio, `${mode} ${inkKey} on ${sName} (${ratio.toFixed(2)}:1)`).toBeGreaterThanOrEqual(4.5)
        }
      }

      for (const [fgKey, washKey] of [['--sage', '--sage-wash'], ['--brass', '--brass-wash'], ['--rust', '--rust-wash'], ['--slate-blue', null]] as const) {
        const fg = parseHex(t[fgKey]!)
        const bgs: Array<readonly [string, RGB]> = [['desk', desk], ['panel', panel], ['subtle', subtle]]
        if (washKey) bgs.push([`${fgKey}-wash@panel`, compositeOver(t[washKey]!, panel)])
        for (const [sName, bg] of bgs) {
          expect(cr(fg, bg), `${mode} ${fgKey} on ${sName}`).toBeGreaterThanOrEqual(4.5)
        }
      }
      expect(cr(parseHex(t['--cta-ink']!), parseHex(t['--cta-bg']!)), `${mode} CTA contrast`).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('locks Quiet Atelier normalized-entry defaults, Calm Mode, and jargon-free empty stage', () => {
    const app = readRel('app/src/App.tsx')
    const timeline = readRel('app/src/components/timeline/TimelineList.tsx')
    const studio = readRel('app/src/components/studio/PixelStudioPane.tsx')
    const dock = readRel('app/src/components/dock/DiffDock.tsx')
    const gov = readRel('app/src/components/governance/GovernanceModal.tsx')
    const sidebar = readRel('app/src/components/sidebar/ThreadSidebar.tsx')
    const topbar = readRel('app/src/components/Topbar.tsx')

    expect(app).toContain("usePersistentChoice<'dark' | 'light'>('dsh_theme', THEME_MODES, 'dark')")
    expect(app).toContain("usePersistentFlag('dsh.sidebar.collapsed', () => typeof window !== 'undefined' && window.innerWidth < 1024)")
    expect(app).toContain("usePersistentFlag('dsh.ui.advanced', false)")
    expect(app).toContain('useState<boolean>(false)')
    expect(app).toContain("useState<DockTabId>('focus')")
    expect(app).toContain('window.innerWidth >= 1024')
    expect(app).toContain('quickCreateThread')
    expect(app).toContain('api.createThread({ workspaceId: targetWsId })')

    expect(timeline).not.toContain('总秘频道已就绪')
    expect(timeline).not.toContain('Guard / Playbook')
    expect(timeline).not.toContain('M1–M6')
    expect(timeline).not.toContain('empty-ws-card')

    expect(studio).not.toContain('常驻项目')
    expect(studio).not.toContain('studio-ws-row')
    expect(studio).not.toContain('onNewThread')
    expect(sidebar).toContain('自定义新建…')
    expect(dock).toContain('props.advancedMode')
    expect(gov).toContain('简洁模式')
    expect(gov).toContain('高级工具已开')
    expect(topbar).toContain('onToggleTheme')
    expect(topbar).toContain('onOpenGov')
  })

  it('creates zero-title direct threads with friendly placeholder and auto-renames on first message', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-v7-autotitle-'))
    const store = new StateStore(join(dir, 'state.sqlite'))
    try {
      ensureSpineSchema(store.db)
      const bus = new RuntimeEventBus()
      const flusher = createSpineFlusher(store.db, createGitShardSink({ dir: join(dir, 'mem'), lock: new GitRepoLock() }))
      const appender = createSpineAppender(store, flusher)
      const settings = SettingsSchema.parse({ workspaces: [{ id: 'demo', repository: dir, baseBranch: 'main', editMode: 'in-place' }] })
      const fakeDriver: DirectSessionDriver = {
        harness: 'pi',
        canSteer: true,
        isBusy: () => false,
        sendTurn: async () => ({ assistantText: 'ok' }),
        abort: async () => false,
        dispose: async () => undefined,
      }
      const mgr = new DirectThreadManager({
        stateDir: dir,
        sessionsDir: join(dir, 'sessions'),
        store,
        appender,
        bus,
        providers: await ProviderManager.create(dir),
        rulings: new RulingManager(store, appender, bus),
        attachments: new AttachmentStore(dir),
        getSettings: () => settings,
        createDriverOverride: () => fakeDriver,
      })
      const created = await mgr.create({ workspaceId: 'demo' })
      expect(created.title).toBe('demo · 新对话')
      await mgr.sendMessage(created.id, { text: '帮我排查首页登录超时与 token 刷新逻辑' })
      expect(mgr.get(created.id)?.title).toBe('帮我排查首页登录超时与 token 刷新逻辑')
      await mgr.close()
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('enforces zero transition:all, zero inline styles, and <= 300 non-empty lines across v7 UI files', () => {
    for (const rel of [
      'app/src/styles/tokens.css',
      'app/src/styles/layout.css',
      'app/src/styles/timeline.css',
      'app/src/styles/dock.css',
      'app/src/styles/studio.css',
    ]) {
      const css = readRel(rel)
      expect(css, `${rel} transition: all`).not.toMatch(/transition\s*:\s*all\b/i)
    }
    for (const rel of [
      'app/src/App.tsx',
      'app/src/components/Topbar.tsx',
      'app/src/components/dock/DiffDock.tsx',
      'app/src/components/studio/PixelStudioPane.tsx',
      'app/src/components/DesktopSessionStage.tsx',
      'app/src/components/timeline/TimelineList.tsx',
      'app/src/components/sidebar/ThreadSidebar.tsx',
      'app/src/components/governance/GovernanceModal.tsx',
      'app/src/components/WorkbenchModals.tsx',
    ]) {
      const src = readRel(rel)
      const nonEmpty = src.split(/\r?\n/).filter(l => l.trim().length > 0).length
      expect(nonEmpty, `${rel} non-empty lines`).toBeLessThanOrEqual(300)
      expect(src, `${rel} inline style`).not.toMatch(/style\s*=|style=\{\{|cssText/)
      expect(src, `${rel} alert/confirm`).not.toMatch(/\bwindow\.(alert|confirm)\s*\(/)
    }
  })
})
