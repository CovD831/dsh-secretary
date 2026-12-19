// @vitest-environment jsdom
import { createRequire } from 'node:module'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { inflateSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DioramaEngine, hasActiveDioramaMotion } from '../app/src/components/studio/engine.ts'
import { buildCompactPlan, DIORAMA_ASSETS, type HitBox } from '../app/src/components/studio/plans.ts'
import { projectThreadsToStudio } from '../app/src/components/studio/project-threads.ts'
import { buildActors, drawDynamicScene } from '../app/src/components/studio/scene.ts'
import { makeWorkerVariant, sharedAssets } from '../app/src/components/studio/sprites.ts'
import type { TaskRecord } from '../app/src/types.ts'

const ROOT = resolve(import.meta.dirname, '..')
const STUDIO_PUBLIC_DIR = join(ROOT, 'app', 'public', 'studio')
const req = createRequire(join(ROOT, 'app', 'package.json'))
const React = req('react') as { createElement: (...a: unknown[]) => unknown; act: (fn: () => void | Promise<void>) => Promise<void> }
const ReactDOMClient = req('react-dom/client') as { createRoot: (el: Element) => { render: (n: unknown) => void; unmount: () => void } }

function walkPngs(dir: string, out: string[] = []): string[] {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name)
    if (ent.isDirectory()) walkPngs(full, out)
    else if (ent.name.endsWith('.png')) out.push(full)
  }
  return out
}

function decodeRgbaPng(buf: Buffer): { width: number; height: number; rgba: Uint8Array } {
  let off = 8
  let width = 0, height = 0, colorType = 0
  const idat: Buffer[] = []
  while (off < buf.length) {
    const len = buf.readUInt32BE(off)
    const type = buf.subarray(off + 4, off + 8).toString('ascii')
    const data = buf.subarray(off + 8, off + 8 + len)
    if (type === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); colorType = data[9]! }
    else if (type === 'IDAT') idat.push(data)
    else if (type === 'IEND') break
    off += 12 + len
  }
  expect(colorType).toBe(6)
  const raw = inflateSync(Buffer.concat(idat))
  const stride = width * 4
  const rgba = new Uint8Array(width * height * 4)
  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
  }
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)]!
    const src = y * (stride + 1) + 1
    const dst = y * stride
    for (let x = 0; x < stride; x++) {
      const val = raw[src + x]!
      const a = x >= 4 ? rgba[dst + x - 4]! : 0
      const b = y > 0 ? rgba[dst - stride + x]! : 0
      const c = x >= 4 && y > 0 ? rgba[dst - stride + x - 4]! : 0
      const recon = ft === 0 ? val : ft === 1 ? val + a : ft === 2 ? val + b : ft === 3 ? val + ((a + b) >> 1) : val + paeth(a, b, c)
      rgba[dst + x] = recon & 0xff
    }
  }
  return { width, height, rgba }
}

function makeMockCtx() {
  return {
    fillStyle: '', strokeStyle: '', lineWidth: 1, font: '', textBaseline: 'alphabetic',
    imageSmoothingEnabled: true, globalCompositeOperation: 'source-over',
    setTransform: vi.fn(), clearRect: vi.fn(), fillRect: vi.fn(), strokeRect: vi.fn(),
    fillText: vi.fn(), measureText: (t: string) => ({ width: t.length * 6 }),
    beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), closePath: vi.fn(),
    fill: vi.fn(), stroke: vi.fn(), ellipse: vi.fn(), drawImage: vi.fn(),
    save: vi.fn(), restore: vi.fn(), translate: vi.fn(), scale: vi.fn(),
    createRadialGradient: () => ({ addColorStop: vi.fn() }),
  } as unknown as CanvasRenderingContext2D
}

function makeMockCanvas() {
  const ctx = makeMockCtx()
  const listeners = new Map<string, Array<(e: unknown) => void>>()
  return {
    clientWidth: 380, clientHeight: 224, width: 0, height: 0, className: '', ctx,
    classList: { toggle: vi.fn(), remove: vi.fn() },
    getContext: () => ctx,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 380, height: 224 }),
    addEventListener: (t: string, fn: (e: unknown) => void) => { listeners.set(t, [...(listeners.get(t) ?? []), fn]) },
    removeEventListener: (t: string, fn: (e: unknown) => void) => { listeners.set(t, (listeners.get(t) ?? []).filter(x => x !== fn)) },
  }
}

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { while (cleanups.length) await cleanups.pop()!() })

function installDummySprites() {
  const prevSec = sharedAssets.images.char_secretary
  const prevWorker = sharedAssets.images.char_worker
  const prevLoaded = sharedAssets.loaded
  const dummyImg = { width: 192, height: 96, naturalWidth: 192, naturalHeight: 96 } as unknown as HTMLImageElement
  sharedAssets.images.char_secretary = dummyImg
  sharedAssets.images.char_worker = dummyImg
  sharedAssets.loaded = true
  cleanups.push(() => {
    sharedAssets.loaded = prevLoaded
    if (prevSec) sharedAssets.images.char_secretary = prevSec; else delete sharedAssets.images.char_secretary
    if (prevWorker) sharedAssets.images.char_worker = prevWorker; else delete sharedAssets.images.char_worker
  })
}

describe('v78-pixel-crew-studio', () => {
  it('validates 192x96 6-col sprites with alpha in {0, 255}, fixed lower body, and 30 PNGs < 60KB', () => {
    const files = walkPngs(STUDIO_PUBLIC_DIR)
    expect(files).toHaveLength(30)
    const totalBytes = files.reduce((sum, f) => sum + statSync(f).size, 0)
    expect(totalBytes).toBeLessThan(60 * 1024)
    expect(DIORAMA_ASSETS.char_secretary?.w).toBe(192)
    expect(DIORAMA_ASSETS.char_worker?.w).toBe(192)

    for (const name of ['char_secretary.png', 'char_worker.png']) {
      const { width, height, rgba } = decodeRgbaPng(readFileSync(join(STUDIO_PUBLIC_DIR, 'office', name)))
      expect(width).toBe(192)
      expect(height).toBe(96)
      let semiTransparent = 0
      for (let i = 3; i < rgba.length; i += 4) {
        if (rgba[i] !== 0 && rgba[i] !== 255) semiTransparent++
      }
      expect(semiTransparent).toBe(0)

      // Cols 4 & 5 must keep lower body (y >= 27) identical to Col 3 while animating upper hands/head
      for (const row of [0, 1]) {
        for (const col of [4, 5]) {
          let upperDiffs = 0
          for (let y = 0; y < 48; y++) {
            for (let x = 0; x < 32; x++) {
              const i3 = ((row * 48 + y) * 192 + (3 * 32 + x)) * 4
              const ic = ((row * 48 + y) * 192 + (col * 32 + x)) * 4
              const same = rgba[i3] === rgba[ic] && rgba[i3 + 1] === rgba[ic + 1] && rgba[i3 + 2] === rgba[ic + 2] && rgba[i3 + 3] === rgba[ic + 3]
              if (y >= 27) expect(same).toBe(true)
              else if (!same) upperDiffs++
            }
          }
          expect(upperDiffs).toBeGreaterThan(10)
        }
      }
    }

    // Verify makeWorkerVariant processes full 192x96 dimensions across all 6 columns
    const origGetCtx = HTMLCanvasElement.prototype.getContext
    const fakeData = new Uint8ClampedArray(192 * 96 * 4)
    // Put a blue shirt pixel in col 5 (x=170, y=20) and hair pixel in col 4 (x=140, y=5)
    const p5 = (20 * 192 + 170) * 4
    fakeData[p5] = 40; fakeData[p5 + 1] = 60; fakeData[p5 + 2] = 150; fakeData[p5 + 3] = 255
    const p4 = (5 * 192 + 140) * 4
    fakeData[p4] = 70; fakeData[p4 + 1] = 50; fakeData[p4 + 2] = 40; fakeData[p4 + 3] = 255
    const mockCtx2d = {
      drawImage: vi.fn(),
      getImageData: vi.fn(() => ({ data: fakeData, width: 192, height: 96 })),
      putImageData: vi.fn(),
    }
    HTMLCanvasElement.prototype.getContext = (() => mockCtx2d) as unknown as typeof HTMLCanvasElement.prototype.getContext
    cleanups.push(() => { HTMLCanvasElement.prototype.getContext = origGetCtx })
    const outCanvas = makeWorkerVariant({ naturalWidth: 192, naturalHeight: 96, width: 192, height: 96 } as HTMLImageElement, 0)
    expect(outCanvas?.width).toBe(192)
    expect(outCanvas?.height).toBe(96)
    expect(fakeData[p5]).not.toBe(40)
    expect(fakeData[p4]).not.toBe(70)
  })

  it('draws working actors strictly with seated typing frames (col 4=128, col 5=160) and never standing col 0', () => {
    installDummySprites()
    const plan = buildCompactPlan()
    const snap = {
      secretary: 'working' as const,
      workers: [
        { id: 'w-dev', title: 'Dev', harness: 'pi', status: 'working' as const, tag: '开发', subtitle: 'coding' },
        { id: 'w-rev', title: 'Rev', harness: 'pi', status: 'reviewing' as const, tag: '查看', subtitle: 'reading' },
      ],
    }

    const xs = new Set<number>()
    const collabCropHs = new Set<number>()
    for (const ms of [0, 160, 320, 480, 640, 960]) {
      const ctx = makeMockCtx()
      drawDynamicScene(ctx, plan, snap, 1, ms, (u, v) => ({ x: u * 16, y: v * 8 }), null, new Map(), { crewMode: true })
      const calls = (ctx.drawImage as ReturnType<typeof vi.fn>).mock.calls
      for (const call of calls) {
        if (call[0] === sharedAssets.images.char_secretary || call[0] === sharedAssets.images.char_worker) {
          const sx = call[1] as number, sh = call[4] as number
          xs.add(sx)
          expect(sx).not.toBe(0)
          if (sh === 29) collabCropHs.add(sh)
        }
      }
    }
    expect(xs.has(128)).toBe(true)
    expect(xs.has(160)).toBe(true)
    expect(xs.has(0)).toBe(false)
    expect(collabCropHs.has(29)).toBe(true)
  })

  it('keeps completed tasks lingering for 25s when nowMs is passed, and stays unchanged when omitted', () => {
    const t0 = Date.parse('2026-12-19T10:00:00.000Z')
    const tasks: TaskRecord[] = [
      { id: 'tk-ro-done', mode: 'readonly', title: '调研完', workDir: '/tmp', editMode: 'readonly', status: 'completed', createdAt: '2026-12-19T09:59:00.000Z', endedAt: '2026-12-19T10:00:00.000Z' },
      { id: 'tk-fail', mode: 'coding', title: '失败任务', workDir: '/tmp', editMode: 'in-place', status: 'failed', error: 'boom', createdAt: '2026-12-19T09:59:00.000Z', endedAt: '2026-12-19T10:00:00.000Z' },
      { id: 'tk-wt', mode: 'coding', title: '待合变更', workDir: '/tmp', editMode: 'worktree', status: 'completed', createdAt: '2026-12-19T09:00:00.000Z', endedAt: '2026-12-19T09:30:00.000Z', delivery: { changedFiles: ['a.ts'] } },
    ]

    const legacy = projectThreadsToStudio({ threads: [], tasks, rulings: [], secBusy: false })
    expect(legacy.snapshot.workers).toHaveLength(0)
    expect(legacy.nextExpiryMs).toBeUndefined()

    const warm = projectThreadsToStudio({ threads: [], tasks, rulings: [], secBusy: false, nowMs: t0 + 10_000 })
    expect(warm.snapshot.workers.map(w => [w.id, w.status, w.tag])).toEqual([
      ['tk-fail', 'needsDecision', '异常'],
      ['tk-ro-done', 'done', '已交卷'],
      ['tk-wt', 'done', '待审'],
    ])
    expect(warm.nextExpiryMs).toBe(t0 + 25_000)

    const cooled = projectThreadsToStudio({ threads: [], tasks, rulings: [], secBusy: false, nowMs: t0 + 26_000 })
    expect(cooled.snapshot.workers.map(w => [w.id, w.status, w.tag])).toEqual([
      ['tk-wt', 'done', '待审'],
    ])
  })

  it('supports Fixed Crew Mode with zero-RAF idle and Seat 2 walk-in/walk-out settling after 1100ms', () => {
    installDummySprites()
    const plan = buildCompactPlan()
    const idleActors = buildActors(plan, { secretary: 'idle', workers: [] }, { crewMode: true })
    expect(idleActors.map(a => a.id)).toEqual(['secretary', 'crew-builder', 'crew-scout'])
    expect(hasActiveDioramaMotion({ secretary: 'idle', workers: [] })).toBe(false)

    // Readonly task routes to Seat 1 (Scout) while Builder stays on Seat 0
    const roActors = buildActors(plan, {
      secretary: 'idle',
      workers: [{ id: 'tk-ro', title: 'Readonly', harness: 'pi', status: 'working', tag: '查看', subtitle: 'reading', actionType: 'open-task' }],
    }, { crewMode: true })
    expect(roActors.map(a => a.id)).toEqual(['secretary', 'crew-builder', 'tk-ro'])

    let fakeNow = 1000
    const rafCbs: Array<(ts: number) => void> = []
    const raf = vi.fn((cb: (ts: number) => void) => { rafCbs.push(cb); return rafCbs.length })
    const cancelRaf = vi.fn()
    const canvas = makeMockCanvas()
    const engine = new DioramaEngine(canvas as unknown as HTMLCanvasElement, {
      crewMode: true, assetsReady: true, autoLoadAssets: false, raf, cancelRaf,
      now: () => fakeNow, win: { devicePixelRatio: 1 }, doc: { hidden: false, documentElement: { dataset: { theme: 'dark' } }, createElement: () => makeMockCanvas() } as unknown as Document,
    })
    cleanups.push(() => engine.destroy())

    // Idle crew -> zero RAF
    expect(raf).not.toHaveBeenCalled()

    // Add 2 concurrent coding items -> Seat 2 appears and walks in from entrance
    engine.update({
      secretary: 'idle',
      workers: [
        { id: 'w1', title: 'W1', harness: 'pi', status: 'done', tag: 'pi', subtitle: 'done' },
        { id: 'w2', title: 'W2', harness: 'pi', status: 'done', tag: 'pi', subtitle: 'done' },
      ],
    })
    expect(raf).toHaveBeenCalledTimes(1)
    expect(engine.hitBoxes.some(b => b.id === 'w2')).toBe(true)

    // Advance 200ms -> still walking (col 1 or 2, cropH 48)
    fakeNow = 1200
    ;(canvas.ctx.drawImage as ReturnType<typeof vi.fn>).mockClear()
    rafCbs.at(-1)?.(fakeNow)
    const walkCalls = (canvas.ctx.drawImage as ReturnType<typeof vi.fn>).mock.calls.filter(
      c => c[0] === sharedAssets.images.char_worker && (c[1] === 32 || c[1] === 64) && c[4] === 48,
    )
    expect(walkCalls.length).toBeGreaterThan(0)

    // Advance past 1100ms -> Seat 2 settled, no active motion -> RAF stops!
    fakeNow = 2150
    const callsBeforeSettle = raf.mock.calls.length
    rafCbs.at(-1)?.(fakeNow)
    expect(raf.mock.calls.length).toBe(callsBeforeSettle)

    // Remove Seat 2 -> walks out to entrance (not clickable!), then stops RAF after 1100ms
    engine.update({
      secretary: 'idle',
      workers: [{ id: 'w1', title: 'W1', harness: 'pi', status: 'done', tag: 'pi', subtitle: 'done' }],
    })
    expect(raf.mock.calls.length).toBe(callsBeforeSettle + 1)
    expect(engine.hitBoxes.some(b => b.id.includes('w2'))).toBe(false)

    fakeNow = 3300
    const callsBeforeExitDone = raf.mock.calls.length
    rafCbs.at(-1)?.(fakeNow)
    expect(raf.mock.calls.length).toBe(callsBeforeExitDone)
  })

  it('renders 现场动态 unified list with tasks + threads and triggers onOpenTask', async () => {
    installDummySprites()
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const origGetCtx = HTMLCanvasElement.prototype.getContext
    HTMLCanvasElement.prototype.getContext = (() => makeMockCtx()) as unknown as typeof HTMLCanvasElement.prototype.getContext
    const studioDir = 'studio'
    const { PixelStudioPane } = await import(`../app/src/components/${studioDir}/PixelStudioPane.tsx`)
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = ReactDOMClient.createRoot(host)
    const onOpenTask = vi.fn(), onOpenThread = vi.fn()
    const nowIso = new Date().toISOString()

    await React.act(async () => {
      root.render(React.createElement(PixelStudioPane, {
        theme: 'dark',
        threads: [],
        tasks: [{ id: 'tk-live-1', mode: 'readonly', title: '排查权限日志', workDir: '/tmp', editMode: 'readonly', status: 'completed', createdAt: nowIso, endedAt: nowIso }],
        rulings: [], secBusy: false, focusBadgeCount: 0,
        onOpenThread, onOpenTask, onOpenFocus: vi.fn(),
      }))
    })
    cleanups.push(async () => {
      HTMLCanvasElement.prototype.getContext = origGetCtx
      await React.act(async () => { root.unmount() })
      host.remove()
    })

    expect(host.querySelector('.studio-shortcuts-head')?.textContent).toBe('现场动态')
    const row = host.querySelector('button.studio-shortcut-row') as HTMLButtonElement | null
    expect(row?.textContent).toContain('排查权限日志')
    await React.act(async () => { row?.click() })
    expect(onOpenTask).toHaveBeenCalledWith('tk-live-1')
  })
})
