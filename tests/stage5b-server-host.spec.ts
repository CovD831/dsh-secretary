import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentSession } from '@earendil-works/pi-coding-agent'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { clearHarnessProbeCache } from '../src/runtime/cli-adapters/registry.ts'
import { appendDistillUsageEvent, attachSecretaryUsageTracker } from '../src/runtime/secretary-context.ts'
import { SecretaryHost } from '../src/runtime/secretary-host.ts'
import { createBackendApp } from '../src/server/app.ts'

const tempRoots: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

afterAll(() => {
  clearHarnessProbeCache()
  for (const d of tempRoots) rmSync(d, { recursive: true, force: true })
})

describe('stage5b server, host and web hygiene', () => {
  it('POST /api/tasks/:id/steer 校验 400/404/409 与 202 正常转发', async () => {
    const stateDir = makeTempDir('s5b-steer-')
    const app = await createBackendApp({ stateDir, includeBuiltinDeposits: false })
    const port = await app.start(0)
    const baseUrl = `http://127.0.0.1:${port}`
    const host = app.host
    try {
      // 空消息 -> 400
      const emptyRes = await fetch(`${baseUrl}/api/tasks/tk-missing/steer`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: '   ' }),
      })
      expect(emptyRes.status).toBe(400)

      // 非法 mode -> 400
      const badModeRes = await fetch(`${baseUrl}/api/tasks/tk-missing/steer`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: '请补充单测', mode: 'invalid' }),
      })
      expect(badModeRes.status).toBe(400)

      // 不存在任务 -> 404
      const notFoundRes = await fetch(`${baseUrl}/api/tasks/tk-missing/steer`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: '请补充单测' }),
      })
      expect(notFoundRes.status).toBe(404)

      // 非运行/未就绪任务 -> 409
      host.tasks.upsert({
        id: 'tk-stopped',
        mode: 'coding',
        title: 'stopped',
        prompt: 'p',
        workDir: stateDir,
        editMode: 'in-place',
        harness: 'pi',
        status: 'completed',
        createdAt: new Date().toISOString(),
      })
      const conflictRes = await fetch(`${baseUrl}/api/tasks/tk-stopped/steer`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: '继续' }),
      })
      expect(conflictRes.status).toBe(409)

      // 外部 CLI 任务 -> 409
      host.tasks.upsert({
        id: 'tk-ext-run',
        mode: 'coding',
        title: 'ext',
        prompt: 'p',
        workDir: stateDir,
        editMode: 'in-place',
        harness: 'claude',
        status: 'running',
        createdAt: new Date().toISOString(),
      })
      const extConflict = await fetch(`${baseUrl}/api/tasks/tk-ext-run/steer`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: '继续' }),
      })
      expect(extConflict.status).toBe(409)

      // 正常 202（默认 steer 与显式 followUp）
      const spy = vi.spyOn(host.tasks, 'steer')
        .mockResolvedValueOnce({ ok: true, mode: 'steer', taskId: 'tk-live' })
        .mockResolvedValueOnce({ ok: true, mode: 'followUp', taskId: 'tk-live' })

      const okDefault = await fetch(`${baseUrl}/api/tasks/tk-live/steer`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: '改用增量方案' }),
      })
      expect(okDefault.status).toBe(202)
      expect(await okDefault.json()).toEqual({ ok: true, mode: 'steer', taskId: 'tk-live' })
      expect(spy).toHaveBeenNthCalledWith(1, 'tk-live', '改用增量方案', 'steer')

      const okFollow = await fetch(`${baseUrl}/api/tasks/tk-live/steer`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: '顺便跑 typecheck', mode: 'followUp' }),
      })
      expect(okFollow.status).toBe(202)
      expect(await okFollow.json()).toEqual({ ok: true, mode: 'followUp', taskId: 'tk-live' })
      expect(spy).toHaveBeenNthCalledWith(2, 'tk-live', '顺便跑 typecheck', 'followUp')
      spy.mockRestore()
    } finally {
      await app.close()
    }
  })

  it('GET /api/harnesses 命中 60s TTL 缓存且 ?refresh=1 强制刷新', async () => {
    clearHarnessProbeCache()
    const stateDir = makeTempDir('s5b-harness-')
    const binDir = join(stateDir, 'bin')
    mkdirSync(binDir, { recursive: true })
    const countFile = join(stateDir, 'probe-count.txt')
    const probeScript = join(binDir, 'mock-claude-probe')
    writeFileSync(probeScript, `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(countFile)}, '1\\n', 'utf8');
console.log('2.1.0-test');
`, 'utf8')
    chmodSync(probeScript, 0o755)

    const app = await createBackendApp({
      stateDir,
      includeBuiltinDeposits: false,
      initialSettings: {
        harnesses: {
          overrides: {
            claude: { command: probeScript, enabled: true },
            codex: { enabled: false },
            dsh: { enabled: false },
            opencode: { enabled: false },
            agy: { enabled: false },
            gemini: { enabled: false },
          },
        },
      },
    })
    const port = await app.start(0)
    const baseUrl = `http://127.0.0.1:${port}`
    try {
      const r1 = await fetch(`${baseUrl}/api/harnesses`)
      expect(r1.status).toBe(200)
      const b1 = (await r1.json()) as { items: Array<{ id: string; available: boolean }> }
      expect(b1.items.find(i => i.id === 'claude')?.available).toBe(true)

      const r2 = await fetch(`${baseUrl}/api/harnesses`)
      expect(r2.status).toBe(200)
      const hitsAfterCache = readFileSync(countFile, 'utf8').trim().split(/\r?\n/).length
      expect(hitsAfterCache).toBe(1)

      const r3 = await fetch(`${baseUrl}/api/harnesses?refresh=1`)
      expect(r3.status).toBe(200)
      const hitsAfterRefresh = readFileSync(countFile, 'utf8').trim().split(/\r?\n/).length
      expect(hitsAfterRefresh).toBe(2)
    } finally {
      await app.close()
    }
  })

  it('secretary-host 传入 memoryDir 并向 M0 追加 distiller 与 secretary 的 usage.recorded 事件', async () => {
    const stateDir = makeTempDir('s5b-usage-')
    const host = await SecretaryHost.create({ stateDir })
    try {
      // 1. TaskRunner 收到 memoryDir
      const runnerDeps = (host.tasks as unknown as { deps: { memoryDir?: string } }).deps
      expect(runnerDeps.memoryDir).toBe(host.memoryDir)

      // 2. distiller usage.recorded (role: 'distiller')
      appendDistillUsageEvent(
        host.appender,
        { taskId: 'tk-distill-1', model: 'fast-model', bypassed: false, inputTokens: 120, outputTokens: 30, totalTokens: 150 },
        {
          id: 'tk-distill-1', mode: 'coding', title: 't', prompt: 'p', workDir: stateDir,
          editMode: 'worktree', workspaceId: 'ws-1', status: 'completed', createdAt: new Date().toISOString(),
        },
        new Date().toISOString(),
      )
      // bypassed 不应重复记账
      appendDistillUsageEvent(host.appender, { taskId: 'tk-distill-bypass', bypassed: true }, undefined, new Date().toISOString())

      // 3. secretary agent_end usage.recorded (role: 'secretary') + 防重复 + 零异常
      let listener: ((ev: { type: string }) => void) | undefined
      let stats = { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 }
      const fakeSession = {
        subscribe: (fn: (ev: { type: string }) => void) => { listener = fn; return () => undefined },
        getSessionStats: () => stats,
      } as unknown as AgentSession

      attachSecretaryUsageTracker(fakeSession, {
        appender: host.appender,
        getSessionId: () => 'sec-sess-1',
        getTurnId: () => 'turn-1',
        getModel: () => 'sec-model',
        now: () => new Date('2026-12-09T06:00:00Z'),
        isClosed: () => false,
      })

      stats = { tokens: { input: 200, output: 80, cacheRead: 50, cacheWrite: 0, total: 330 }, cost: 0.02 }
      listener?.({ type: 'agent_end' })
      // 重复触发且无新增 token 不应重复记账
      listener?.({ type: 'agent_end' })

      const rows = host.store.db.prepare("SELECT value FROM event_spine WHERE value LIKE '%usage.recorded%'").all() as Array<{ value: string }>
      const payloads = rows.map(r => (JSON.parse(r.value) as { payload: Record<string, unknown> }).payload)

      const distillUsage = payloads.find(p => p['role'] === 'distiller')
      expect(distillUsage).toBeDefined()
      expect(distillUsage?.['taskId']).toBe('tk-distill-1')
      expect(distillUsage?.['billableTokens']).toBe(150)

      const secUsages = payloads.filter(p => p['role'] === 'secretary')
      expect(secUsages).toHaveLength(1)
      expect(secUsages[0]?.['billableTokens']).toBe(280)
      expect(secUsages[0]?.['sessionId']).toBe('sec-sess-1')

      // appender 异常不得影响聊天主链路
      const brokenSession = {
        subscribe: (fn: (ev: { type: string }) => void) => { listener = fn; return () => undefined },
        getSessionStats: () => ({ tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 }, cost: 0 }),
      } as unknown as AgentSession
      attachSecretaryUsageTracker(brokenSession, {
        appender: { append: () => { throw new Error('disk full') } },
        getSessionId: () => 'sec-sess-2',
        getTurnId: () => 'turn-2',
        getModel: () => 'sec-model',
        now: () => new Date(),
        isClosed: () => false,
      })
      expect(() => listener?.({ type: 'agent_end' })).not.toThrow()
    } finally {
      await host.close()
    }
  })

  it('web/app.js 首屏 Promise.all 已解耦 api.harnesses 且零 DESIGN.md 反模式', () => {
    const appJs = readFileSync(join(process.cwd(), 'web/app.js'), 'utf8')
    const apiJs = readFileSync(join(process.cwd(), 'web/api.js'), 'utf8')

    const refreshBlock = /async function refreshSnapshot\(\)\s*\{([\s\S]*?)^\}/m.exec(appJs)?.[1] ?? ''
    expect(refreshBlock).toContain('Promise.all')
    expect(refreshBlock).not.toContain('api.harnesses')

    expect(appJs).toContain("type === 'task.phase'")
    expect(appJs).toContain("type === 'task.usage'")
    expect(apiJs).toContain("'task.phase'")
    expect(apiJs).toContain("'task.usage'")
    expect(apiJs).toContain('steerTask:')
    expect(apiJs).toContain('/api/harnesses?refresh=1')

    for (const src of [appJs, apiJs]) {
      expect(src).not.toMatch(/style\s*=/)
      expect(src).not.toMatch(/\b(alert|confirm)\s*\(/)
      expect(src).not.toContain('transition: all')
    }
  })
})
