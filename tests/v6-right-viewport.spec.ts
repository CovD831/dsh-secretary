import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = process.cwd()
const readRel = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')
const nonEmptyLines = (src: string) => src.split('\n').filter(l => l.trim().length > 0)
const commentRatio = (src: string) => {
  const lines = nonEmptyLines(src)
  const comments = lines.filter(l => /^\s*(\/\/|\/\*|\*)/.test(l)).length
  return lines.length === 0 ? 0 : comments / lines.length
}

describe('v6.2 right visual viewport: Pixel Studio + L1 Remote Screen inside DiffDock', () => {
  it('removes top-banner PixelStudioPane from DesktopSessionStage for 100% secretary height', () => {
    const stage = readRel('app/src/components/DesktopSessionStage.tsx')
    expect(stage).not.toContain('PixelStudioPane')
    expect(stage).not.toContain('studioOpen')
    expect(stage).not.toContain('onCloseStudio')
    expect(stage).toContain('<TimelineList')
  })

  it('extends DiffDock with studio/screen visual viewport switcher, Bell focus jump, and lazy PixelStudioPane', () => {
    const dock = readRel('app/src/components/dock/DiffDock.tsx')
    expect(dock).toContain("'studio' | 'screen'")
    expect(dock).toContain("lazy(() => import('../studio/PixelStudioPane'))")
    expect(dock).toContain('像素工作室')
    expect(dock).toContain('远程屏幕')
    expect(dock).toContain('<RemoteScreenPane')
    expect(dock).toContain("onTabChange('focus')")
  })

  it('RemoteScreenPane enforces privacy-first opt-in, ObjectURL cleanup, visibility pause, and permission guidance', () => {
    const screen = readRel('app/src/components/dock/RemoteScreenPane.tsx')
    expect(screen).toContain('api.getScreenStatus()')
    expect(screen).toContain('useState(false)')
    const liveIdx = screen.indexOf('const [live, setLive] = useState(false)')
    expect(liveIdx).toBeGreaterThan(-1)
    expect(screen).toContain('if (!live || subTab !== \'desktop\') return')
    expect(screen).toContain('URL.createObjectURL')
    expect(screen).toContain('URL.revokeObjectURL')
    expect(screen).toContain("document.addEventListener('visibilitychange'")
    expect(screen).toContain("document.visibilityState !== 'visible'")
    expect(screen).toContain('permission_required')
    expect(screen).toContain('查看 Agent 浏览器快照')
    expect(screen).toContain('api.fetchAssetBlob')
    expect(screen).not.toMatch(/style\s*=|style=\{\{|cssText/)
  })

  it('wires Topbar, App, ThreadSidebar, api.ts, PixelStudioPane, studio.css, and DESIGN.md consistently', () => {
    const topbar = readRel('app/src/components/Topbar.tsx')
    const app = readRel('app/src/App.tsx')
    const sidebar = readRel('app/src/components/sidebar/ThreadSidebar.tsx')
    const apiSrc = readRel('app/src/lib/api.ts')
    const studio = readRel('app/src/components/studio/PixelStudioPane.tsx')
    const css = readRel('app/src/styles/studio.css')
    const design = readRel('DESIGN.md')

    expect(topbar).toContain('Monitor')
    expect(topbar).toContain('onToggleViewport')
    expect(topbar).not.toContain('Building2')
    expect(app).toContain("'dsh.viewport.mode'")
    expect(app).not.toContain('dsh.studio.open')
    expect(sidebar).toContain("['focus', 'tasks', 'swarms', 'workflows'].includes(props.dockTab)")
    expect(apiSrc).toContain('getScreenStatus')
    expect(apiSrc).toContain('fetchScreenFrame')
    expect(apiSrc).toContain('resolveAssetUrl')
    expect(apiSrc).toContain('fetchAssetBlob')
    expect(studio).toContain('工位快捷入口')
    expect(studio).toContain('.slice(0, 6)')
    expect(studio).toContain('onClose?: () => void')
    expect(css).toContain('height: 280px')
    expect(css).toContain('aspect-ratio: 16 / 9')
    expect(design).toContain('实景视口')
    expect(design).toContain('远程屏幕')
  })

  it('enforces <= 300 non-empty lines, exact per-file caps, <= 15% comments, zero inline styles and hex colors', () => {
    const limits: Record<string, number> = {
      'app/src/components/dock/RemoteScreenPane.tsx': 185,
      'app/src/components/dock/DiffDock.tsx': 298,
      'app/src/components/studio/PixelStudioPane.tsx': 175,
      'app/src/components/DesktopSessionStage.tsx': 240,
      'app/src/components/Topbar.tsx': 225,
      'app/src/App.tsx': 295,
      'app/src/components/sidebar/ThreadSidebar.tsx': 240,
      'app/src/lib/api.ts': 300,
    }
    for (const [rel, cap] of Object.entries(limits)) {
      const src = readRel(rel)
      const count = nonEmptyLines(src).length
      expect(count, `${rel} non-empty lines`).toBeLessThanOrEqual(cap)
      expect(count, `${rel} hard cap`).toBeLessThanOrEqual(300)
      expect(commentRatio(src), `${rel} comment ratio`).toBeLessThanOrEqual(0.15)
      expect(src, `${rel} inline style`).not.toMatch(/style\s*=|style=\{\{|cssText/)
      if (rel.startsWith('app/src/components/') || rel.startsWith('app/src/lib/')) {
        expect(src, `${rel} hex color`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
      }
    }
    expect(readRel('app/src/styles/studio.css')).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
  })
})
