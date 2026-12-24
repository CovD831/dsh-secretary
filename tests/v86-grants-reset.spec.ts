import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createBackendApp } from '../src/server/app.ts'
import type { SpineEnvelope } from '../src/spine/types.ts'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

function readResetEvents(app: Awaited<ReturnType<typeof createBackendApp>>): SpineEnvelope<Record<string, unknown>>[] {
  const rows = app.host.store.db.prepare('SELECT value FROM event_spine ORDER BY seq ASC').all() as Array<{ value: string }>
  return rows
    .map(r => JSON.parse(r.value) as SpineEnvelope<Record<string, unknown>>)
    .filter(ev => ev.type === 'ruling.grants_reset')
}

describe('Card 2: DELETE /api/grants bulk reset & M0 audit', () => {
  it('clears thread and persistent grants, re-blocks matched actions, writes M0 audit, and emits grants.updated', async () => {
    const stateDir = makeTempDir('v86-grants-')
    const app = await createBackendApp({ stateDir, includeBuiltinDeposits: false })
    const port = await app.start(0)
    try {
      app.host.updateSettings({ approvalMode: 'full-trust' })
      app.host.rulings.grants.grant({
        requestedScope: 'thread', maxScope: 'thread',
        grantKey: 'bash:gflow video', label: '命令 gflow video',
        toolName: 'bash', taskId: 'tk-1', workspaceId: 'demo',
      })
      app.host.rulings.grants.grant({
        requestedScope: 'persistent', maxScope: 'persistent',
        grantKey: 'bash:pnpm test', label: '命令 pnpm test',
        toolName: 'bash', workspaceId: 'demo',
      })

      expect(app.host.rulings.grants.findMatch({ grantKey: 'bash:gflow video', maxScope: 'thread', taskId: 'tk-1', workspaceId: 'demo' })).toBeTruthy()
      expect(app.host.rulings.grants.findMatch({ grantKey: 'bash:pnpm test', maxScope: 'persistent', taskId: 'tk-other', workspaceId: 'demo' })).toBeTruthy()

      const busEvents: Array<{ items: unknown[] }> = []
      const unsub = app.host.bus.subscribe(ev => {
        if (ev.type === 'grants.updated') busEvents.push(ev.data as { items: unknown[] })
      })

      const res = await fetch(`http://127.0.0.1:${port}/api/grants`, { method: 'DELETE' })
      unsub()
      expect(res.status).toBe(200)
      const body = await res.json() as { ok: boolean; items: unknown[]; clearedCount: number; clearedThreadCount: number; clearedPersistentCount: number; approvalMode?: string }
      expect(body).toEqual({
        ok: true,
        items: [],
        clearedCount: 2,
        clearedThreadCount: 1,
        clearedPersistentCount: 1,
      })
      expect(app.host.getSettings().approvalMode).toBe('full-trust')

      const listAfter = await fetch(`http://127.0.0.1:${port}/api/grants`).then(r => r.json()) as { items: unknown[] }
      expect(listAfter.items).toHaveLength(0)

      expect(app.host.rulings.grants.findMatch({ grantKey: 'bash:gflow video', maxScope: 'thread', taskId: 'tk-1', workspaceId: 'demo' })).toBeUndefined()
      expect(app.host.rulings.grants.findMatch({ grantKey: 'bash:pnpm test', maxScope: 'persistent', taskId: 'tk-other', workspaceId: 'demo' })).toBeUndefined()

      expect(busEvents.some(e => Array.isArray(e.items) && e.items.length === 0)).toBe(true)

      const resets = readResetEvents(app)
      expect(resets).toHaveLength(1)
      expect(resets[0]?.id).toMatch(/^grant:reset:\d+:[a-f0-9]{6}$/)
      expect(resets[0]?.stream).toBe('ruling:global')
      expect(resets[0]?.source).toEqual({ kind: 'human', ref: 'boss' })
      expect(resets[0]?.evidence).toEqual([])
      expect(resets[0]?.taint).toBe('trusted')
      expect(resets[0]?.payload).toEqual({
        clearedCount: 2,
        clearedThreadCount: 1,
        clearedPersistentCount: 1,
      })
    } finally {
      await app.close()
    }
  })

  it('supports resetApprovalMode via query param and JSON body while staying tolerant of empty body', async () => {
    const stateDir = makeTempDir('v86-grants-mode-')
    const app = await createBackendApp({ stateDir, includeBuiltinDeposits: false })
    const port = await app.start(0)
    try {
      app.host.updateSettings({ approvalMode: 'full-trust' })
      const qRes = await fetch(`http://127.0.0.1:${port}/api/grants?resetApprovalMode=1`, { method: 'DELETE' })
      expect(qRes.status).toBe(200)
      const qBody = await qRes.json() as { ok: boolean; clearedCount: number; approvalMode?: string }
      expect(qBody.ok).toBe(true)
      expect(qBody.clearedCount).toBe(0)
      expect(qBody.approvalMode).toBe('smart-auto')
      expect(app.host.getSettings().approvalMode).toBe('smart-auto')

      app.host.updateSettings({ approvalMode: 'full-trust' })
      const bRes = await fetch(`http://127.0.0.1:${port}/api/grants`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resetApprovalMode: true }),
      })
      expect(bRes.status).toBe(200)
      const bBody = await bRes.json() as { approvalMode?: string }
      expect(bBody.approvalMode).toBe('smart-auto')
      expect(app.host.getSettings().approvalMode).toBe('smart-auto')

      app.host.updateSettings({ approvalMode: 'full-trust' })
      const eRes = await fetch(`http://127.0.0.1:${port}/api/grants`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
      })
      expect(eRes.status).toBe(200)
      expect(app.host.getSettings().approvalMode).toBe('full-trust')
    } finally {
      await app.close()
    }
  })
})
