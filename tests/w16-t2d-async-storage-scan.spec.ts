import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const scanCounter = { calls: 0 }
vi.mock('../src/runtime/storage-hygiene.ts', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/runtime/storage-hygiene.ts')>()
  return {
    ...mod,
    scanStorageHygiene: (...args: Parameters<typeof mod.scanStorageHygiene>) => {
      scanCounter.calls += 1
      return mod.scanStorageHygiene(...args)
    },
  }
})

import { cleanExternalHygieneItems, DAY_MS } from '../src/runtime/storage-hygiene-external.ts'
import { cleanStorageHygiene, scanStorageHygiene } from '../src/runtime/storage-hygiene.ts'
import type { StorageScanReport } from '../src/runtime/storage-hygiene-types.ts'
import { createBackendApp, type BackendApp } from '../src/server/app.ts'

const cleanups: Array<() => Promise<void> | void> = []

function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeAged(filePath: string, content: string, ageMs: number, nowMs: number): void {
  mkdirSync(join(filePath, '..'), { recursive: true })
  writeFileSync(filePath, content)
  const ts = new Date(nowMs - ageMs)
  utimesSync(filePath, ts, ts)
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]!
}

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

describe('w16 T2-D: async non-blocking storage scan, single-flight, and clean O_NOFOLLOW/TOCTOU hardening', () => {
  it('coalesces 4 concurrent /api/storage/scan requests and keeps /api/health P95 < 100ms across 300 external files', async () => {
    const root = makeTmp('w16-t2d-srv-')
    const stateDir = join(root, 'state')
    const fakeHome = join(root, 'home')
    const dshHome = join(root, 'dsh')
    mkdirSync(dshHome, { recursive: true })
    const nowMs = Date.now()
    const payloadPad = 'x'.repeat(256)
    for (let i = 0; i < 300; i++) {
      const fp = join(fakeHome, '.claude', 'projects', `proj-${i % 10}`, `sess-${i}.jsonl`)
      writeAged(fp, `{"sessionId":"ext-w16-${i}","pad":"${payloadPad}"}\n`, 20 * DAY_MS, nowMs)
    }

    const prevHome = process.env['HOME']
    const prevDsh = process.env['DSH_HOME']
    process.env['HOME'] = fakeHome
    process.env['DSH_HOME'] = dshHome
    const app: BackendApp = await createBackendApp({ stateDir, includeBuiltinDeposits: false })
    const port = await app.start(0)
    const baseUrl = `http://127.0.0.1:${port}`
    cleanups.push(async () => {
      await app.close()
      if (prevHome === undefined) delete process.env['HOME']; else process.env['HOME'] = prevHome
      if (prevDsh === undefined) delete process.env['DSH_HOME']; else process.env['DSH_HOME'] = prevDsh
    })

    scanCounter.calls = 0
    const scanPromises = Array.from({ length: 4 }, () =>
      fetch(`${baseUrl}/api/storage/scan?days=14&externalDays=14`).then(async r => ({ status: r.status, body: await r.json() as StorageScanReport })),
    )
    const healthPromises = Array.from({ length: 80 }, async () => {
      const t0 = performance.now()
      const res = await fetch(`${baseUrl}/api/health`)
      await res.json()
      return { status: res.status, ms: performance.now() - t0 }
    })

    const [scans, healths] = await Promise.all([Promise.all(scanPromises), Promise.all(healthPromises)])
    for (const s of scans) {
      expect(s.status).toBe(200)
      expect(s.body.items.filter(i => i.category === 'external-harness').length).toBe(300)
    }
    expect(healths.every(h => h.status === 200)).toBe(true)
    const p95 = percentile(healths.map(h => h.ms), 95)
    expect(p95).toBeLessThan(100)
    expect(scanCounter.calls).toBe(1)

    const diffKeyRes = await Promise.all([
      fetch(`${baseUrl}/api/storage/scan?days=7&externalDays=14`),
      fetch(`${baseUrl}/api/storage/scan?days=30&externalDays=14`),
    ])
    expect(diffKeyRes.every(r => r.status === 200)).toBe(true)
    expect(scanCounter.calls).toBe(3)
    const repeatRes = await fetch(`${baseUrl}/api/storage/scan?days=14&externalDays=14`)
    expect(repeatRes.status).toBe(200)
    expect(scanCounter.calls).toBe(4)
  }, 30_000)

  it('rejects post-scan symlink swap and recent mtime modification in cleanStorageHygiene without harming target', async () => {
    const root = makeTmp('w16-t2d-toctou-')
    const stateDir = join(root, 'state')
    const homeDir = join(root, 'home')
    const outside = join(root, 'outside')
    mkdirSync(outside, { recursive: true })
    const now = new Date('2026-12-25T12:00:00Z')
    const nowMs = now.getTime()

    const swapPath = join(stateDir, 'sessions', 'swap-me.jsonl')
    const touchedPath = join(stateDir, 'sessions', 'touched-me.jsonl')
    const outsideTarget = join(outside, 'precious.jsonl')
    const extPath = join(homeDir, '.claude', 'projects', 'p', 'ext-swap.jsonl')
    writeAged(swapPath, '{"old":1}\n', 30 * DAY_MS, nowMs)
    writeAged(touchedPath, '{"old":2}\n', 30 * DAY_MS, nowMs)
    writeAged(outsideTarget, 'DO_NOT_DELETE', 30 * DAY_MS, nowMs)
    writeAged(extPath, '{"sessionId":"ext-swap"}\n', 30 * DAY_MS, nowMs)

    const preScan = await scanStorageHygiene({ stateDir, homeDir, now })
    const extItem = preScan.items.find(i => i.path === extPath)!
    expect(extItem).toBeDefined()

    const res = await cleanStorageHygiene({
      stateDir,
      homeDir,
      now,
      dryRun: false,
      categories: ['sessions'],
      inspectWorktrees: async () => {
        unlinkSync(swapPath)
        symlinkSync(outsideTarget, swapPath)
        const recent = new Date(nowMs - 60_000)
        utimesSync(touchedPath, recent, recent)
        return []
      },
    })

    expect(res.skippedIds).toContain('session:swap-me.jsonl')
    expect(res.errors.some(e => e.includes('session:swap-me.jsonl'))).toBe(true)
    expect(readFileSync(outsideTarget, 'utf8')).toBe('DO_NOT_DELETE')
    expect(res.skippedIds).toContain('session:touched-me.jsonl')
    expect(existsSync(touchedPath)).toBe(true)

    unlinkSync(extPath)
    symlinkSync(outsideTarget, extPath)
    const extRes = cleanExternalHygieneItems({
      items: [extItem],
      homeDir,
      dryRun: false,
      includeExternal: true,
      confirmExternal: true,
      now,
    })
    expect(extRes.skippedIds).toContain(extItem.id)
    expect(extRes.errors.length).toBeGreaterThan(0)
    expect(readFileSync(outsideTarget, 'utf8')).toBe('DO_NOT_DELETE')
  })
})
