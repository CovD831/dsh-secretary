import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SettingsSchema } from '../src/policy.ts'
import { buildSpaceMatterSecretaryTools } from '../src/runtime/space-matter-tools.ts'
import { buildWatchSecretaryTools } from '../src/runtime/watch-tools.ts'
import { MAX_ACTIVE_WATCHES, WatchManager } from '../src/runtime/watches.ts'
import { buildCodingContextCapsule } from '../src/runtime/worker-context.ts'
import { MAX_ACTIVE_MATTERS, WorkItemManager } from '../src/runtime/work-items.ts'
import { createBackendApp, type BackendApp } from '../src/server/app.ts'
import { normalizeAndValidateWorkspaces } from '../src/server/workspace-helper.ts'
import { runWorkspacesGc } from '../src/server/workspace-extras.ts'
import { createSpineAppender, ensureSpineSchema } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'
import { assertValidNamedSpaceId, isPathInsideSensitiveState } from '../src/workspaces/general-space.ts'
import { validateWorkspaceDef } from '../src/workspaces/registry.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'

const tempDirs: string[] = []
const apps: BackendApp[] = []

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (apps.length) await apps.pop()!.close().catch(() => undefined)
  while (tempDirs.length) try { rmSync(tempDirs.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
})

async function createApp(initialSettings?: Parameters<typeof createBackendApp>[0]['initialSettings']) {
  const stateDir = makeTemp('dsh-v89-')
  const app = await createBackendApp({ stateDir, includeBuiltinDeposits: false, ...(initialSettings ? { initialSettings } : {}) })
  apps.push(app)
  await app.start(0)
  return { app, stateDir, baseUrl: app.server.baseUrl() }
}

function parseToolJson(res: { content: readonly { type: string; text?: string }[] }): Record<string, unknown> {
  return JSON.parse(res.content[0]?.text ?? '{}') as Record<string, unknown>
}

describe('v8.9 MECH-026: Named Spaces + Matter/Watch Convergence', () => {
  it('enforces named space ID rules, rejects worktree editMode and blocks sensitive stateDir paths', async () => {
    const stateDir = makeTemp('dsh-v89-val-')
    for (const bad of ['', '   ', 'General', 'general', 'tk-1', 'th-abc', 'bad_id', '../escape', 'a/b']) {
      expect(() => assertValidNamedSpaceId(bad)).toThrow()
    }
    expect(assertValidNamedSpaceId('douyin-ops')).toBe('douyin-ops')

    expect(() => SettingsSchema.parse({
      workspaces: [{ id: 'douyin-ops', kind: 'space', repository: join(stateDir, 'spaces', 'douyin-ops'), editMode: 'worktree' }],
    })).toThrow()
    expect(() => SettingsSchema.parse({
      workspaces: [{ id: 'tk-fake', kind: 'space', repository: join(stateDir, 'spaces', 'tk-fake'), editMode: 'in-place' }],
    })).toThrow()
    expect(() => validateWorkspaceDef({
      id: 'douyin-ops', kind: 'space', repository: join(stateDir, 'spaces', 'douyin-ops'),
      baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I2', editMode: 'worktree',
    })).toThrow()

    const sensitiveMem = join(stateDir, 'memory')
    mkdirSync(sensitiveMem, { recursive: true })
    expect(isPathInsideSensitiveState(sensitiveMem, stateDir)).toBe(true)
    expect(isPathInsideSensitiveState(stateDir, stateDir)).toBe(true)
    expect(isPathInsideSensitiveState(dirname(stateDir), stateDir)).toBe(true)
    const spacesRoot = join(stateDir, 'spaces')
    mkdirSync(join(spacesRoot, 'douyin-ops'), { recursive: true })
    expect(isPathInsideSensitiveState(spacesRoot, stateDir)).toBe(true)
    expect(isPathInsideSensitiveState(join(spacesRoot, 'douyin-ops'), stateDir)).toBe(false)
    await expect(normalizeAndValidateWorkspaces([{ id: 'bad-space', kind: 'space', repository: sensitiveMem }], stateDir)).rejects.toThrow(/敏感状态目录/)
    await expect(normalizeAndValidateWorkspaces([{ id: 'bad-root', kind: 'space', repository: stateDir }], stateDir)).rejects.toThrow(/敏感状态目录/)
    await expect(normalizeAndValidateWorkspaces([{ id: 'bad-spaces', kind: 'space', repository: spacesRoot }], stateDir)).rejects.toThrow(/敏感状态目录/)

    const validNormalized = await normalizeAndValidateWorkspaces([{ id: 'trip-japan', kind: 'space', description: '东京自由行资料库' }], stateDir)
    expect(validNormalized[0]?.kind).toBe('space')
    expect(validNormalized[0]?.editMode).toBe('in-place')
    expect(validNormalized[0]?.repository).toBe(join(stateDir, 'spaces', 'trip-japan'))
    expect(existsSync(join(stateDir, 'spaces', 'trip-japan', 'artifacts'))).toBe(true)
  })

  it('provisions spaces via POST /api/spaces & PUT /api/workspaces, records M0 space.created and skips GC', async () => {
    const { app, stateDir, baseUrl } = await createApp()
    const r1 = await fetch(`${baseUrl}/api/spaces`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'douyin-ops', description: '抖音日常运营空间' }),
    })
    expect(r1.status).toBe(201)
    const j1 = await r1.json() as { space: { id: string; kind: string; repository: string; editMode: string }; items: unknown[] }
    expect(j1.space.id).toBe('douyin-ops')
    expect(j1.space.kind).toBe('space')
    expect(j1.space.editMode).toBe('in-place')
    expect(j1.space.repository).toBe(join(stateDir, 'spaces', 'douyin-ops'))
    expect(existsSync(join(j1.space.repository, 'artifacts'))).toBe(true)

    const dup = await fetch(`${baseUrl}/api/spaces`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'douyin-ops' }),
    })
    expect(dup.status).toBe(409)

    const putRes = await fetch(`${baseUrl}/api/workspaces`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaces: [...j1.items, { id: 'tax-2026', kind: 'space', description: '报税台账' }] }),
    })
    expect(putRes.status).toBe(200)
    expect(existsSync(join(stateDir, 'spaces', 'tax-2026', 'artifacts'))).toBe(true)

    const events = (app.host.store.db.prepare('SELECT value FROM event_spine').all() as Array<{ value: string }>)
      .map(r => JSON.parse(r.value) as { type: string; payload?: { id?: string } })
    expect(events.some(e => e.type === 'space.created' && e.payload?.id === 'douyin-ops')).toBe(true)

    const gc = await runWorkspacesGc(app.host)
    expect(gc.checked).toBe(0)
  })

  it('routes tasks & threads on named spaces with workspaceId + spaceKind=general, scoped M3 memory, and preserves ephemeral general', async () => {
    const { app, stateDir, baseUrl } = await createApp()
    const spaceRes = await fetch(`${baseUrl}/api/spaces`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'content-ops', description: '内容运营' }),
    })
    expect(spaceRes.status).toBe(201)

    const thNamed = await app.threads.create({ workspaceId: 'content-ops', editMode: 'worktree' })
    expect(thNamed.workspaceId).toBe('content-ops')
    expect(thNamed.spaceKind).toBe('general')
    expect(thNamed.editMode).toBe('in-place')
    expect(thNamed.workDir).toBe(join(stateDir, 'spaces', 'content-ops'))

    const thEph = await app.threads.create({ workspaceId: 'general' })
    expect(thEph.workspaceId).toBeUndefined()
    expect(thEph.spaceKind).toBe('general')
    expect(thEph.workDir).toBe(join(stateDir, 'spaces', thEph.id))

    const tkNamed = await app.host.tasks.start({
      mode: 'coding', title: '编写周报', prompt: '整理本周数据', workspaceId: 'content-ops', editMode: 'worktree',
    })
    expect(tkNamed.workspaceId).toBe('content-ops')
    expect(tkNamed.spaceKind).toBe('general')
    expect(tkNamed.editMode).toBe('in-place')
    const finishedNamed = await app.host.tasks.waitFor(tkNamed.id)
    expect(finishedNamed?.delivery?.diffReview).toBeUndefined()
    expect(app.host.workItems.findByTask(tkNamed.id)?.kind).toBe('matter')
    expect(app.host.workItems.findByTask(tkNamed.id)?.workspaceId).toBe('content-ops')

    const retried = await app.host.tasks.retryTask(tkNamed.id)
    expect(retried.workspaceId).toBe('content-ops')
    expect(retried.spaceKind).toBe('general')
    await app.host.tasks.waitFor(retried.id)

    const tkEph = await app.host.tasks.start({ mode: 'coding', title: '临时草稿', prompt: 'draft', workspaceId: 'general' })
    expect(tkEph.workspaceId).toBeUndefined()
    expect(tkEph.spaceKind).toBe('general')
    expect(tkEph.workDir).toBe(join(stateDir, 'spaces', tkEph.id))
    await app.host.tasks.waitFor(tkEph.id)

    const seedRef = app.host.appender.append({
      id: 'v89-m3-seed', stream: 'memory:m3', type: 'trigger.received',
      source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted', payload: {},
    })
    const m3Write = await app.host.memory.propose({
      layer: 'm3', slug: 'rules', workspaceKey: 'content-ops', scope: 'workspace:content-ops',
      statement: '内容运营封面标题禁止超过14字', sourceType: 'user_direct', sourceRef: seedRef, author: 'user',
    })
    expect(m3Write.kind).toBe('accepted')
    expect(existsSync(join(app.host.memoryDir, 'm3', 'content-ops', 'rules.md'))).toBe(true)

    const capsule = await buildCodingContextCapsule({
      workDir: tkNamed.workDir, prompt: '写一个封面标题', memoryDir: app.host.memoryDir, workspaceKey: tkNamed.workspaceId,
    })
    expect(capsule.pitfallCount).toBeGreaterThanOrEqual(1)
    expect(capsule.text).toContain('禁止超过14字')
  })

  it('enforces space_propose ruling gate: zero side effect before approval, provisions on approve, stays clean on reject', async () => {
    const { app, stateDir } = await createApp()
    const tools = buildSpaceMatterSecretaryTools(app.host)
    const propose = tools.find(t => t.name === 'space_propose')!
    const listSpaces = tools.find(t => t.name === 'space_list')!

    const p1 = parseToolJson(await propose.execute('c1', { id: 'travel-plan', description: '旅行规划' }, undefined, undefined, undefined as never))
    expect(p1.ok).toBe(true)
    expect(p1.pendingApproval).toBe(true)
    expect(existsSync(join(stateDir, 'spaces', 'travel-plan'))).toBe(false)
    expect(app.host.getSettings().workspaces.some(w => w.id === 'travel-plan')).toBe(false)

    app.host.rulings.resolve(String(p1.rulingId), { decision: 'reject' })
    expect(existsSync(join(stateDir, 'spaces', 'travel-plan'))).toBe(false)
    expect(app.host.getSettings().workspaces.some(w => w.id === 'travel-plan')).toBe(false)

    const p2 = parseToolJson(await propose.execute('c2', { id: 'travel-plan', description: '京都行程' }, undefined, undefined, undefined as never))
    expect(p2.ok).toBe(true)
    expect(existsSync(join(stateDir, 'spaces', 'travel-plan'))).toBe(false)

    app.host.rulings.resolve(String(p2.rulingId), { decision: 'approve', selectedOptionId: 'create' })
    expect(existsSync(join(stateDir, 'spaces', 'travel-plan', 'artifacts'))).toBe(true)
    expect(app.host.getSettings().workspaces.some(w => w.id === 'travel-plan' && w.kind === 'space')).toBe(true)

    const listed = parseToolJson(await listSpaces.execute('c3', {}, undefined, undefined, undefined as never))
    expect((listed.items as Array<{ id: string }>).some(i => i.id === 'travel-plan')).toBe(true)
  })

  it('converges WorkItem matters & watches: TTL clamping, active caps, pre-probe expiry, note dedup, auto-close, and code compat', async () => {
    let nowMs = Date.parse('2026-12-25T10:00:00.000Z')
    const store = new StateStore(':memory:')
    const bus = new RuntimeEventBus()
    const appender = createSpineAppender(store)
    ensureSpineSchema(store.db)
    const wiMgr = new WorkItemManager(store, bus, () => new Date(nowMs))

    // 1) Existing code WorkItem semantics unaffected
    const codeWi = wiMgr.create({ title: '普通代码单', taskId: 'tk-code-1' })
    expect(codeWi.kind).toBeUndefined()
    wiMgr.syncFromState([{
      id: 'tk-code-1', mode: 'coding', title: '普通代码单', prompt: 'x', workDir: '/tmp/r',
      editMode: 'in-place', status: 'completed', createdAt: '2026-12-25T09:00:00.000Z',
    }], [])
    expect(wiMgr.get(codeWi.id)?.status).toBe('ready_to_merge')

    // 2) Matter TTL defaults (14d), max clamp (90d), and MAX_ACTIVE_MATTERS (30) cap
    const mDefault = wiMgr.create({ title: '默认TTL事项', kind: 'matter', doneMeans: '完成汇总' })
    expect(mDefault.status).toBe('tracking')
    expect(Date.parse(mDefault.expiresAt!) - nowMs).toBe(14 * 86_400_000)

    const mClamped = wiMgr.create({ title: '超长TTL钳位', kind: 'matter', doneMeans: '长期关注', ttlDays: 365 })
    expect(Date.parse(mClamped.expiresAt!) - nowMs).toBe(90 * 86_400_000)

    for (let i = 2; i < MAX_ACTIVE_MATTERS; i++) {
      wiMgr.create({ title: `事项-${i}`, kind: 'matter', doneMeans: 'done' })
    }
    expect(() => wiMgr.create({ title: '超限事项', kind: 'matter', doneMeans: 'done' })).toThrow(/已达上限/)

    // 3) Watch TTL pre-probe expiry (never fires fetchImpl once expired) & MAX_ACTIVE_WATCHES (20) cap
    let fetchCalls = 0
    const watches = new WatchManager({
      store, appender, bus,
      getSettings: () => SettingsSchema.parse({}),
      getWorkItem: id => wiMgr.get(id),
      appendFeed: () => undefined,
      fetchImpl: (async () => {
        fetchCalls += 1
        return new Response('hello world', { status: 200, headers: { 'content-type': 'text/plain' } })
      }) as typeof fetch,
      now: () => new Date(nowMs),
    })

    const expWatch = watches.create({ title: '网页价格盯梢', kind: 'url', targetUrl: 'https://example.com', workItemId: mDefault.id, ttlDays: 1 })
    expect(Date.parse(expWatch.expiresAt!) - nowMs).toBe(86_400_000)
    nowMs += 2 * 86_400_000
    const expiredOut = await watches.checkOne(expWatch.id, true)
    expect(expiredOut.outcome).toBe('idle')
    expect(expiredOut.detail).toBe('expired')
    expect(fetchCalls).toBe(0)
    expect(watches.get(expWatch.id)?.status).toBe('cancelled')
    const expEvents = (store.db.prepare('SELECT value FROM event_spine').all() as Array<{ value: string }>)
      .map(r => JSON.parse(r.value) as { type: string })
      .filter(e => e.type === 'watch.expired')
    expect(expEvents.length).toBe(1)

    for (let i = 0; i < MAX_ACTIVE_WATCHES; i++) {
      watches.create({ title: `watch-${i}`, kind: 'reminder', dueAt: new Date(nowMs + 3_600_000).toISOString() })
    }
    expect(() => watches.create({ title: 'overflow', kind: 'reminder', dueAt: new Date(nowMs + 3_600_000).toISOString() })).toThrow(/已达上限/)
    store.close()
  })

  it('links Watch -> Matter end-to-end: inherits workspaceId, writes deduped notes, drives needs_you, and closes linked watches on close', async () => {
    let nowMs = Date.parse('2026-12-25T12:00:00.000Z')
    const stateDir = makeTemp('dsh-v89-conv-')
    const app2 = await createBackendApp({ stateDir, includeBuiltinDeposits: false, now: () => new Date(nowMs) })
    apps.push(app2)
    await app2.start(0)
    const apiBase = app2.server.baseUrl()

    // Create named space via POST /api/spaces
    const spRes = await fetch(`${apiBase}/api/spaces`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'vendor-ops', description: '供应商比价' }),
    })
    expect(spRes.status).toBe(201)

    // Secretary tools: workitem_create requires doneMeans
    const secTools = buildSpaceMatterSecretaryTools(app2.host)
    const wiCreate = secTools.find(t => t.name === 'workitem_create')!
    const badWi = parseToolJson(await wiCreate.execute('w0', { title: '缺完成标准', doneMeans: '   ' }, undefined, undefined, undefined as never))
    expect(badWi.ok).toBe(false)

    const goodWi = parseToolJson(await wiCreate.execute('w1', {
      title: '跟进云厂商报价下调', doneMeans: '确认降价后下单续费', workspaceId: 'vendor-ops', ttlDays: 7,
    }, undefined, undefined, undefined as never))
    expect(goodWi.ok).toBe(true)
    const workItemId = String(goodWi.workItemId)

    // Add manual boss note via HTTP POST /api/work-items/:id/notes
    const noteRes = await fetch(`${apiBase}/api/work-items/${encodeURIComponent(workItemId)}/notes`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '已发邮件询问大客户折扣' }),
    })
    expect(noteRes.status).toBe(200)

    // Attach reminder watch via watch_create tool (omitting workspaceId -> inherits vendor-ops!)
    const wTools = buildWatchSecretaryTools(() => app2.watches)
    const wCreate = wTools.find(t => t.name === 'watch_create')!
    const wRes = parseToolJson(await wCreate.execute('wt1', {
      title: '检查报价回复提醒', kind: 'reminder', dueAt: new Date(nowMs + 60_000).toISOString(), workItemId,
    }, undefined, undefined, undefined as never))
    expect(wRes.ok).toBe(true)
    const watchId = String(wRes.watchId)
    expect(app2.watches.get(watchId)?.workspaceId).toBe('vendor-ops')
    expect(app2.host.workItems.get(workItemId)?.watchIds).toContain(watchId)
    expect(app2.host.workItems.get(workItemId)?.status).toBe('tracking')

    // Advance clock past dueAt & trigger watch
    nowMs += 120_000
    const trig = await app2.watches.checkOne(watchId, true)
    expect(trig.outcome).toBe('triggered')

    const afterTrig = app2.host.workItems.get(workItemId)!
    expect(afterTrig.status).toBe('needs_you')
    expect(afterTrig.notes?.some(n => n.source === 'watch' && n.watchId === watchId)).toBe(true)

    // Dedup check: appending same watchId + same at timestamp must not duplicate
    const beforeLen = afterTrig.notes?.length ?? 0
    app2.host.workItems.appendNote(workItemId, { source: 'watch', watchId, text: 'dup', at: app2.watches.get(watchId)!.lastTriggeredAt! })
    expect(app2.host.workItems.get(workItemId)?.notes?.length).toBe(beforeLen)

    // Also add an active second watch via HTTP POST /api/watches, then close WorkItem -> auto-closes linked watches
    const w2Res = await fetch(`${apiBase}/api/watches`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '二次提醒', kind: 'reminder', dueAt: new Date(nowMs + 3_600_000).toISOString(), workItemId, ttlDays: 5 }),
    })
    expect(w2Res.status).toBe(201)
    const w2Json = await w2Res.json() as { watch: { id: string } }

    const closeRes = await fetch(`${apiBase}/api/work-items/${encodeURIComponent(workItemId)}/close`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ note: '已完成续费' }),
    })
    expect(closeRes.status).toBe(200)
    expect(app2.host.workItems.get(workItemId)?.status).toBe('done')
    expect(app2.watches.get(watchId)?.status).toBe('done')
    expect(app2.watches.get(w2Json.watch.id)?.status).toBe('done')
  })

  it('prevents Wave 12 CSS layout regressions in governance card head and mobile segmented tabs', () => {
    const govCss = readFileSync(resolve('app/src/styles/governance.css'), 'utf8')
    expect(govCss).toMatch(/\.gov-card-head\s*>\s*\.gov-row-main\s*\{[^}]*flex:\s*1\s+1\s+180px[^}]*min-width:\s*0/s)
    expect(govCss).toMatch(/\.gov-card-head\s*>\s*\.topbar-group\s*\{[^}]*flex-shrink:\s*0/s)

    const mobCss = readFileSync(resolve('app/src/styles/mobile.css'), 'utf8')
    const segMatch = mobCss.match(/\.mob-seg\s*\{([^}]*)\}/)
    expect(segMatch).not.toBeNull()
    const segBody = segMatch![1]!
    expect(segBody).toContain('grid-auto-flow: column')
    expect(segBody).toContain('grid-auto-columns: minmax(0, 1fr)')
    expect(segBody).not.toContain('repeat(3')
  })
})
