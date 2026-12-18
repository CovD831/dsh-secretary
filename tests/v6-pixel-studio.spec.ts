import { existsSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DIORAMA_FRAME_INTERVAL_MS, DioramaEngine, hasActiveDioramaMotion } from '../app/src/components/studio/engine.ts'
import { DIORAMA_ASSETS, type HitBox } from '../app/src/components/studio/plans.ts'
import { projectThreadsToStudio } from '../app/src/components/studio/project-threads.ts'
import { sharedAssets } from '../app/src/components/studio/sprites.ts'
import type { RulingItem, ThreadRecord } from '../app/src/types.ts'

const ROOT = resolve(import.meta.dirname, '..')
const STUDIO_PUBLIC_DIR = join(ROOT, 'app', 'public', 'studio')

type Listener = (ev: Record<string, unknown>) => void

function makeMockCtx() {
  const fillStyles: string[] = []
  let curFill = ''
  return {
    fillStyles,
    get fillStyle() { return curFill },
    set fillStyle(v: string) { curFill = v; fillStyles.push(v) },
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textBaseline: 'alphabetic',
    imageSmoothingEnabled: true,
    globalCompositeOperation: 'source-over',
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    fillText: vi.fn(),
    measureText: (t: string) => ({ width: t.length * 6 }),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    ellipse: vi.fn(),
    drawImage: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    scale: vi.fn(),
    createRadialGradient: () => ({ addColorStop: vi.fn() }),
  }
}

class MockCanvas {
  clientWidth = 380
  clientHeight = 224
  width = 0
  height = 0
  className = ''
  listeners = new Map<string, Listener[]>()
  ctx = makeMockCtx()
  classList = {
    toggle: (cls: string, force?: boolean) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean))
      const on = force === undefined ? !set.has(cls) : Boolean(force)
      if (on) set.add(cls); else set.delete(cls)
      this.className = [...set].join(' ')
    },
    remove: (cls: string) => this.classList.toggle(cls, false),
  }
  getContext() { return this.ctx }
  getBoundingClientRect() { return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight } }
  addEventListener(type: string, fn: Listener) {
    const arr = this.listeners.get(type) ?? []
    arr.push(fn)
    this.listeners.set(type, arr)
  }
  removeEventListener(type: string, fn: Listener) {
    const arr = this.listeners.get(type)
    if (arr) this.listeners.set(type, arr.filter(x => x !== fn))
  }
  dispatch(type: string, extra: Record<string, unknown> = {}) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn({ type, ...extra })
  }
}

function makeMockDoc() {
  const listeners = new Map<string, Listener[]>()
  return {
    hidden: false,
    documentElement: { dataset: { theme: '' } },
    createElement: (tag: string) => (tag === 'canvas' ? new MockCanvas() : {}),
    addEventListener: (type: string, fn: Listener) => {
      const arr = listeners.get(type) ?? []
      arr.push(fn)
      listeners.set(type, arr)
    },
    removeEventListener: (type: string, fn: Listener) => {
      const arr = listeners.get(type)
      if (arr) listeners.set(type, arr.filter(x => x !== fn))
    },
  }
}

function makeThread(over: Partial<ThreadRecord> & { id: string }): ThreadRecord {
  return {
    title: over.id,
    harness: 'pi',
    editMode: 'worktree',
    workDir: '/tmp/repo',
    status: 'idle',
    canSteer: true,
    createdAt: '2026-12-17T00:00:00Z',
    updatedAt: '2026-12-17T00:00:00Z',
    ...over,
  }
}

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name)
    if (ent.isDirectory()) walkFiles(full, out)
    else out.push(full)
  }
  return out
}

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

describe('v6-pixel-studio: assets, thread projection, and Canvas2D diorama engine', () => {
  it('bundles exact 30 PNGs under 60KB without unreferenced room_ai_quantized.png', () => {
    const files = walkFiles(STUDIO_PUBLIC_DIR)
    expect(files).toHaveLength(30)
    expect(files.every(f => f.endsWith('.png'))).toBe(true)
    expect(files.some(f => f.includes('room_ai_quantized'))).toBe(false)
    const totalBytes = files.reduce((sum, f) => sum + statSync(f).size, 0)
    expect(totalBytes).toBeLessThan(60 * 1024)
    for (const asset of Object.values(DIORAMA_ASSETS)) {
      expect(asset.url.startsWith('/studio/')).toBe(true)
      expect(existsSync(join(ROOT, 'app', 'public', asset.url))).toBe(true)
    }
  })

  it('projects threads by priority into top 3 seats, overflowCount, and secretary status', () => {
    const threads: ThreadRecord[] = [
      makeThread({ id: 't-idle', harness: 'pi', status: 'idle', updatedAt: '2026-12-17T05:00:00Z' }),
      makeThread({ id: 't-done', harness: 'codex', status: 'idle', diffStat: { additions: 12, deletions: 3, files: 2 }, updatedAt: '2026-12-17T04:00:00Z' }),
      makeThread({ id: 't-run', harness: 'claude', status: 'running', updatedAt: '2026-12-17T03:00:00Z' }),
      makeThread({ id: 't-err', harness: 'pi', status: 'error', lastError: 'API 502', updatedAt: '2026-12-17T01:00:00Z' }),
      makeThread({ id: 't-wait', harness: 'codex', status: 'waiting_approval', updatedAt: '2026-12-17T02:00:00Z' }),
      makeThread({ id: 't-arch', harness: 'pi', status: 'running', archivedAt: '2026-12-17T06:00:00Z' }),
    ]
    const rulings: RulingItem[] = [{ id: 'r1', status: 'pending', question: 'Allow rm?', createdAt: '2026-12-17T00:00:00Z' }]
    const res = projectThreadsToStudio({ threads, rulings, secBusy: false })

    expect(res.snapshot.secretary).toBe('needsDecision')
    expect(res.overflowCount).toBe(2)
    expect(res.activeCount).toBe(2)
    expect(res.attentionCount).toBe(2)
    expect(res.snapshot.workers.map(w => [w.id, w.status, w.tag])).toEqual([
      ['t-wait', 'needsDecision', '拍板'],
      ['t-err', 'needsDecision', '异常'],
      ['t-run', 'working', 'claude'],
    ])

    const doneProj = projectThreadsToStudio({ threads: [threads[1]!, threads[0]!], rulings: [], secBusy: true, dreamer: true })
    expect(doneProj.snapshot.secretary).toBe('working')
    expect(doneProj.snapshot.dreamer).toBe(true)
    expect(hasActiveDioramaMotion({ secretary: 'idle', dreamer: true, workers: [] })).toBe(true)
    expect(doneProj.snapshot.workers[0]).toMatchObject({ id: 't-done', status: 'done', tag: 'codex' })
    expect(doneProj.snapshot.workers[1]).toMatchObject({ id: 't-idle', status: 'idle', tag: 'pi' })

    const withTasks = projectThreadsToStudio({
      threads: [],
      tasks: [
        { id: 'tk-ro', mode: 'readonly', title: '查项目', prompt: 'p', workDir: '/tmp', editMode: 'readonly', status: 'running', createdAt: '2026-12-18T00:00:00Z' },
        { id: 'tk-done', mode: 'readonly', title: '已完成', prompt: 'p', workDir: '/tmp', editMode: 'readonly', status: 'completed', createdAt: '2026-12-18T00:00:00Z' },
      ],
      rulings: [],
      secBusy: false,
    })
    expect(withTasks.activeCount).toBe(1)
    expect(withTasks.snapshot.workers).toHaveLength(1)
    expect(withTasks.snapshot.workers[0]).toMatchObject({ id: 'tk-ro', status: 'working', tag: '查看', actionType: 'open-focus' })
  })

  it('supports transparent vs walnut backdrop, idle auto-pause, hit-test click, and destroy', () => {
    expect(DIORAMA_FRAME_INTERVAL_MS).toBeGreaterThanOrEqual(80)
    expect(hasActiveDioramaMotion({ secretary: 'idle', workers: [] })).toBe(false)
    expect(hasActiveDioramaMotion({ secretary: 'idle', workers: [{ id: 'w1', title: 'w1', harness: 'pi', status: 'done', tag: 'pi', subtitle: '' }] })).toBe(false)
    expect(hasActiveDioramaMotion({ secretary: 'working', workers: [] })).toBe(true)

    const prevSec = sharedAssets.images.char_secretary
    const prevWorker = sharedAssets.images.char_worker
    const dummyImg = { width: 128, height: 96, naturalWidth: 128, naturalHeight: 96 } as unknown as HTMLImageElement
    sharedAssets.images.char_secretary = dummyImg
    sharedAssets.images.char_worker = dummyImg
    cleanups.push(() => {
      if (prevSec) sharedAssets.images.char_secretary = prevSec; else delete sharedAssets.images.char_secretary
      if (prevWorker) sharedAssets.images.char_worker = prevWorker; else delete sharedAssets.images.char_worker
    })

    const doc = makeMockDoc()
    const canvas = new MockCanvas()
    const staticLayers: MockCanvas[] = []
    let nextRafId = 1
    const raf = vi.fn(() => nextRafId++)
    const cancelRaf = vi.fn()
    const picked: HitBox[] = []

    const engine = new DioramaEngine(canvas as unknown as HTMLCanvasElement, {
      backdrop: 'transparent',
      doc: doc as unknown as Document,
      win: { devicePixelRatio: 1 },
      raf,
      cancelRaf,
      assetsReady: true,
      autoLoadAssets: false,
      onPick: hit => picked.push(hit),
      createCanvas: () => { const c = new MockCanvas(); staticLayers.push(c); return c as unknown as HTMLCanvasElement },
    })
    cleanups.push(() => engine.destroy())

    expect(engine.staticRedrawCount).toBe(1)
    expect(raf).not.toHaveBeenCalled()
    expect(staticLayers[0]!.ctx.clearRect).toHaveBeenCalled()
    expect(staticLayers[0]!.ctx.fillStyles).not.toContain('#201a18')

    engine.setBackdrop('walnut')
    expect(engine.staticRedrawCount).toBe(2)
    expect(staticLayers[0]!.ctx.fillStyles).toContain('#201a18')

    engine.update({
      secretary: 'idle',
      workers: [{ id: 'th-1', title: 'Fix bug', harness: 'pi', status: 'working', tag: 'pi', subtitle: 'running' }],
    })
    expect(raf).toHaveBeenCalledTimes(1)
    const workerBox = engine.hitBoxes.find(b => b.id === 'th-1')
    expect(workerBox).toBeDefined()
    canvas.dispatch('click', { clientX: workerBox!.x + 4, clientY: workerBox!.y + 4 })
    expect(picked.map(p => p.id)).toEqual(['th-1'])

    engine.update({ secretary: 'idle', workers: [] })
    expect(cancelRaf).toHaveBeenCalled()

    engine.destroy()
    expect(engine.paused).toBe(true)
    expect(canvas.listeners.get('click') ?? []).toHaveLength(0)
  })
})
