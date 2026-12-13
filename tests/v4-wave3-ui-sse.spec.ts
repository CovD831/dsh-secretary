import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { createBackendApp } from '../src/server/app.ts'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

describe('v4 wave3 UI, SSE & server amplification fixes', () => {
  it('(a) app/src/lib/sse.ts subscribes to workitem.updated, task.phase, and task.usage', () => {
    const src = readFileSync('app/src/lib/sse.ts', 'utf8')
    expect(src).toContain("'workitem.updated'")
    expect(src).toContain("'task.phase'")
    expect(src).toContain("'task.usage'")
  })

  it('(b) RuntimeEventBus default buffer retains >= 2000 events', () => {
    const bus = new RuntimeEventBus()
    for (let i = 1; i <= 2000; i++) {
      bus.emit('chat.delta', { seqIdx: i })
    }
    const replayed = bus.since(0)
    expect(replayed.length).toBe(2000)
    expect(replayed[0]?.seq).toBe(1)
    expect(replayed[1999]?.seq).toBe(2000)
  })

  it('(c) GET /api/tasks strips delivery.patches while GET /api/tasks/:id retains them', async () => {
    const stateDir = makeTempDir('wave3-tasks-')
    const app = await createBackendApp({ stateDir, includeBuiltinDeposits: false })
    const port = await app.start(0)
    const baseUrl = `http://127.0.0.1:${port}`
    try {
      const taskId = 'tk-patch-strip-1'
      const now = new Date().toISOString()
      ;(app.host.tasks as unknown as { upsert(r: unknown): void }).upsert({
        id: taskId,
        mode: 'coding',
        title: 'strip-patches-test',
        prompt: 'test prompt',
        status: 'completed',
        createdAt: now,
        delivery: {
          summary: 'done',
          changedFiles: ['src/a.ts'],
          verifyResults: [{ command: 'pnpm typecheck', exitCode: 0, output: 'ok' }],
          durationMs: 1200,
          patches: [{ path: 'src/a.ts', diff: '@@ -1 +1 @@\n-a\n+b' }],
        },
      })

      const listRes = await fetch(`${baseUrl}/api/tasks`)
      expect(listRes.status).toBe(200)
      const listJson = await listRes.json() as { items: Array<{ id: string; delivery?: Record<string, unknown> }> }
      const item = listJson.items.find(t => t.id === taskId)
      expect(item).toBeDefined()
      expect(item?.delivery?.summary).toBe('done')
      expect(item?.delivery?.changedFiles).toEqual(['src/a.ts'])
      expect(item?.delivery?.patches).toBeUndefined()

      const detailRes = await fetch(`${baseUrl}/api/tasks/${taskId}`)
      expect(detailRes.status).toBe(200)
      const detailJson = await detailRes.json() as { id: string; delivery?: { patches?: unknown[] } }
      expect(detailJson.delivery?.patches).toHaveLength(1)
    } finally {
      await app.close()
    }
  })

  it('(d) text-reveal.ts keeps useEffect deps free of targetText and resets on shrink', () => {
    const src = readFileSync('app/src/lib/text-reveal.ts', 'utf8')
    expect(src).toContain('targetRef.current = targetText')
    expect(src).toContain('}, [streaming, needsAnim])')
    expect(src).toContain('const overflowed = visibleLen > targetText.length')
    expect(src).toContain('}, [overflowed])')
  })

  it('(e) app/src/styles/timeline.css has no 0.7rem (< 12px) font-size violation', () => {
    const css = readFileSync('app/src/styles/timeline.css', 'utf8')
    expect(css).not.toContain('0.7rem')
    expect(css).toContain('.code-lang')
    expect(css).toContain('var(--text-xs)')
  })
})
