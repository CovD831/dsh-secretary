// @vitest-environment jsdom
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { auditSessionPrefixCache } from '../scripts/audit-prefix-cache.ts'
import { runDoctorChecks } from '../src/runtime/doctor.ts'
import { RuntimeEventBus } from '../src/runtime/event-bus.ts'
import { checkReadonlyToolGuard, createSandboxedBashOperations } from '../src/runtime/sandbox.ts'
import { createSecretaryMemoryExtension } from '../src/runtime/secretary-context.ts'
import { buildWorkflowSecretaryTools, WorkflowRunner } from '../src/runtime/workflows/index.ts'
import { StateStore } from '../src/storage/state-store.ts'
import { createSpineAppender, ensureSpineSchema } from '../src/spine/index.ts'
import { createTraceRecorderExtension } from '../src/trace/recorder.ts'

const req = createRequire(join(process.cwd(), 'app', 'package.json'))
const React = req('react') as {
  createElement: (...args: unknown[]) => unknown
  useState: <T>(init: T) => [T, (next: T | ((prev: T) => T)) => void]
  act: (fn: () => void | Promise<void>) => Promise<void>
}
const ReactDOMClient = req('react-dom/client') as { createRoot: (el: Element) => { render: (node: unknown) => void; unmount: () => void } }
const loadMod = <T = Record<string, unknown>>(rel: string): Promise<T> => import(/* @vite-ignore */ join(process.cwd(), rel)) as Promise<T>

const temps: string[] = []
const stores: StateStore[] = []
const cleanups: Array<() => void | Promise<void>> = []
const mkTmp = (p: string) => { const d = realpathSync(mkdtempSync(join(tmpdir(), p))); temps.push(d); return d }

beforeEach(() => { ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true })
afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length) await cleanups.pop()!()
  while (stores.length) stores.pop()!.close()
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe('v7.9.4 OpenHuman 4-Card Absorption', () => {
  it('Card 1: recorder emits toolsHash/systemHash and auditSessionPrefixCache catches schema/system drift vs clean sessions', () => {
    const entries: Array<{ type: string; data: Record<string, unknown> }> = []
    const handlers = new Map<string, (ev: unknown, ctx: unknown) => unknown>()
    const ext = createTraceRecorderExtension()
    const runExt = (e: unknown, pi: unknown) => { (typeof e === 'function' ? e : (e as { factory: (p: unknown) => void }).factory)(pi) }
    runExt(ext, {
      on: (ev: string, fn: (e: unknown, c: unknown) => unknown) => { handlers.set(ev, fn) },
      appendEntry: (type: string, data: Record<string, unknown>) => { entries.push({ type, data }) },
    })

    const ctx = { sessionManager: { getSessionId: () => 's1' } }
    const reqHandler = handlers.get('before_provider_request')!
    reqHandler({ payload: { model: 'm', system: 'SYS A', tools: [{ name: 't1', description: 'd1' }], messages: [{ role: 'user', content: 'hi' }] } }, ctx)
    reqHandler({ payload: { model: 'm', system: 'SYS A', tools: [{ name: 't1', description: 'd1-mutated' }], messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'ok' }] } }, ctx)
    reqHandler({ payload: { model: 'm', system: 'SYS B', tools: [{ name: 't1', description: 'd1-mutated' }], messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: '2' }] } }, ctx)

    expect(entries).toHaveLength(3)
    expect(entries[0]!.data['toolsHash']).toBeTruthy()
    expect(entries[0]!.data['systemHash']).toBeTruthy()
    expect(entries[0]!.data['toolsHash']).not.toBe(entries[1]!.data['toolsHash'])
    expect(entries[1]!.data['systemHash']).not.toBe(entries[2]!.data['systemHash'])

    const jsonl = [
      JSON.stringify({ type: 'custom', customType: 'trace_provider_req', data: entries[0]!.data }),
      JSON.stringify({ type: 'message', message: { role: 'assistant', usage: { input: 3000, cacheRead: 0, cacheWrite: 0, output: 20 } } }),
      JSON.stringify({ type: 'custom', customType: 'trace_provider_req', data: entries[1]!.data }),
      JSON.stringify({ type: 'message', message: { role: 'assistant', usage: { input: 3100, cacheRead: 0, cacheWrite: 0, output: 20 } } }),
      JSON.stringify({ type: 'custom', customType: 'trace_provider_req', data: entries[2]!.data }),
      JSON.stringify({ type: 'message', message: { role: 'assistant', usage: { input: 3200, cacheRead: 0, cacheWrite: 0, output: 20 } } }),
    ].join('\n')
    const driftRep = auditSessionPrefixCache(jsonl)
    expect(driftRep.toolDriftCount).toBe(1)
    expect(driftRep.systemDriftCount).toBe(1)

    const cleanJsonl = [
      JSON.stringify({ type: 'custom', customType: 'trace_provider_req', data: { ...entries[0]!.data, messageCount: 1 } }),
      JSON.stringify({ type: 'message', message: { role: 'assistant', usage: { input: 3000, cacheRead: 0, cacheWrite: 0, output: 20 } } }),
      JSON.stringify({ type: 'custom', customType: 'trace_provider_req', data: { ...entries[0]!.data, messageCount: 3 } }),
      JSON.stringify({ type: 'message', message: { role: 'assistant', usage: { input: 200, cacheRead: 3000, cacheWrite: 0, output: 20 } } }),
    ].join('\n')
    const cleanRep = auditSessionPrefixCache(cleanJsonl)
    expect(cleanRep.toolDriftCount).toBe(0)
    expect(cleanRep.systemDriftCount).toBe(0)
    expect(cleanRep.historyDropCount).toBe(0)
    expect(cleanRep.cacheHitPct).toBeGreaterThan(45)
  })

  it('Card 2: sandbox spill redacts secrets before writing cmd-*.log and allows coding read/grep only on own taskTempDir (still blocking .env)', async () => {
    const dir = mkTmp('w79-spill-')
    const repo = join(dir, 'repo'), taskTmp = join(dir, 'task-tmp', 'tk-1'), otherDir = join(dir, 'other')
    mkdirSync(repo, { recursive: true }); mkdirSync(taskTmp, { recursive: true }); mkdirSync(otherDir, { recursive: true })
    execFileSync('git', ['init'], { cwd: repo })

    const sb = createSandboxedBashOperations(repo, { tempDir: taskTmp, maxOutputChars: 1200 })
    const chunks: string[] = []
    const cmd = 'python3 -c "print(\'SECRET_A=sk-proj-TestSecretToken1234567890abcdef\'); print(\'Bearer supersecretbearertoken999\'); print(\'X\'*3000)"'
    const res = await sb.operations.exec(cmd, repo, { onData: d => chunks.push(d.toString('utf8')) })
    expect(res.exitCode).toBe(0)

    const outText = chunks.join('')
    const m = /saved:\s*([^\]]+cmd-[^\]]+\.log)/.exec(outText)
    expect(m?.[1]).toBeTruthy()
    const logContent = readFileSync(m![1]!, 'utf8')
    expect(logContent).not.toContain('sk-proj-TestSecretToken1234567890abcdef')
    expect(logContent).not.toContain('supersecretbearertoken999')
    expect(logContent).toContain('[REDACTED]')

    // Guard allows coding read/grep on taskTempDir, blocks .env inside taskTempDir, blocks unrelated dirs & readonly mode
    expect(checkReadonlyToolGuard('read', { path: m![1]! }, repo, true, [taskTmp])).toBeUndefined()
    expect(checkReadonlyToolGuard('grep', { path: taskTmp, pattern: 'REDACTED' }, repo, true, [taskTmp])).toBeUndefined()
    expect(checkReadonlyToolGuard('edit', { path: m![1]! }, repo, true, [taskTmp])).toContain('禁止访问工作区外路径')
    expect(checkReadonlyToolGuard('read', { path: join(taskTmp, '.env') }, repo, true, [taskTmp])).toContain('.env')
    expect(checkReadonlyToolGuard('read', { path: join(otherDir, 'note.txt') }, repo, true, [taskTmp])).toContain('禁止访问工作区外路径')
    expect(checkReadonlyToolGuard('read', { path: m![1]! }, repo, false)).toContain('只读任务禁止访问工作区外路径')
  })

  it('Card 3: workflow_save forces enabled=false draft, runner blocks execution until explicitly enabled, legacy recipes stay runnable, UI renders Enable button', async () => {
    const dir = mkTmp('w79-wf-')
    const stateDir = join(dir, 'state')
    mkdirSync(join(stateDir, 'workflows'), { recursive: true })
    const store = new StateStore(join(stateDir, 'state.sqlite')); stores.push(store); ensureSpineSchema(store.db)
    const appender = createSpineAppender(store, { kick: () => {} })
    const bus = new RuntimeEventBus()

    const runner = new WorkflowRunner({
      stateDir, store, appender, bus,
      tasks: { start: async () => ({ id: 'tk-1', status: 'completed', workDir: dir }), waitFor: async () => ({ id: 'tk-1', status: 'completed', workDir: dir, delivery: { brief: 'done', changedFiles: [] } }) } as never,
      rulings: { list: () => [], requestApproval: async () => ({ decision: 'approve' }) } as never,
      providers: {
        listProviders: () => [{ id: 'mock' }],
        resolveRoleModel: () => ({ model: { provider: 'mock', id: 'm1' }, tier: 'configured', fallbackToFlagship: false }),
        resolveExplicitModel: () => ({ provider: 'mock', id: 'm1' }),
      } as never,
      getSettings: () => ({ workspaces: [{ id: 'w1', repository: dir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I1', editMode: 'in-place', cowPaths: [], verifyCommands: [] }] }) as never,
    })

    // Legacy custom recipe on disk without enabled field remains runnable
    writeFileSync(join(stateDir, 'workflows', 'legacy-flow.json'), JSON.stringify({
      id: 'legacy-flow', name: '旧版工作流', description: '无 enabled 字段',
      steps: [{ kind: 'agent', id: 's1', profile: 'ideator', mode: 'readonly', prompt: '{{input}}' }],
    }))
    const legacyRun = await runner.start({ recipeId: 'legacy-flow', input: 'test', workspaceId: 'w1' })
    expect(legacyRun.id).toBeTruthy()
    await runner.waitFor(legacyRun.id)

    // Agent workflow_save forces enabled=false even when agent passes enabled=true
    const tools = buildWorkflowSecretaryTools(() => runner)
    const wfSave = tools.find(t => t.name === 'workflow_save')!
    const wfList = tools.find(t => t.name === 'workflow_list')!
    const textOf = (res: { content: Array<{ type: string; text?: string }> }) => String(res.content[0]?.text ?? '')
    const saveRes = JSON.parse(textOf(await wfSave.execute('ws1', {
      recipeJson: JSON.stringify({
        id: 'agent-draft', name: 'AI 起草高危流', description: '编码流', enabled: true, draftedBy: 'boss',
        steps: [{ kind: 'agent', id: 'c1', profile: 'executor', mode: 'coding', prompt: '{{input}}' }],
      }),
    }, undefined, undefined, undefined as never))) as { ok: boolean; enabled: boolean; draftedBy: string }
    expect(saveRes).toMatchObject({ ok: true, enabled: false, draftedBy: 'agent' })

    const listRes = JSON.parse(textOf(await wfList.execute('wl1', {}, undefined, undefined, undefined as never))) as { recipes: Array<{ id: string; enabled: boolean }> }
    expect(listRes.recipes.find(r => r.id === 'agent-draft')?.enabled).toBe(false)

    await expect(runner.start({ recipeId: 'agent-draft', input: 'run now', workspaceId: 'w1' })).rejects.toMatchObject({ statusCode: 403 })

    // Boss enables it explicitly -> now starts cleanly
    const enabledRecipe = runner.wfStore.setRecipeEnabled('agent-draft', true)
    expect(enabledRecipe.enabled).toBe(true)
    const started = await runner.start({ recipeId: 'agent-draft', input: 'run after enable', workspaceId: 'w1' })
    expect(started.id).toBeTruthy()
    await runner.waitFor(started.id)
    await runner.shutdown()

    // UI verification in WorkflowRecipesTab
    const { api } = await loadMod<{ api: { setWorkflowEnabled: (id: string, enabled: boolean) => Promise<unknown> } }>('app/src/lib/api.ts')
    const enableSpy = vi.spyOn(api, 'setWorkflowEnabled').mockResolvedValue({ id: 'agent-draft', enabled: true })
    const { WorkflowRecipesTab } = await loadMod<{ WorkflowRecipesTab: unknown }>('app/src/components/governance/WorkflowRecipesTab.tsx')
    const host = document.createElement('div'); document.body.appendChild(host)
    const root = ReactDOMClient.createRoot(host)
    cleanups.push(async () => { await React.act(async () => { root.unmount() }); host.remove() })
    await React.act(async () => {
      root.render(React.createElement(WorkflowRecipesTab, {
        recipes: [{ id: 'agent-draft', name: 'AI 起草高危流', description: '待审', enabled: false, draftedBy: 'agent', steps: [{ kind: 'agent', id: 'c1', profile: 'executor', mode: 'coding', prompt: 'x' }] }],
        workspaces: [{ id: 'w1', repository: dir, baseBranch: 'main' }],
        onMessage: () => {}, onRefresh: () => {}, onStartedRun: () => {}, onConsumeDraft: () => {},
      }))
    })
    expect(host.textContent).toContain('待启用草稿')
    const btns = [...host.querySelectorAll('button')]
    const runBtn = btns.find(b => (b.textContent ?? '').includes('运行'))!
    const enableBtn = btns.find(b => (b.textContent ?? '').trim() === '启用')!
    expect(runBtn.disabled).toBe(true)
    await React.act(async () => { enableBtn.click() })
    expect(enableSpy).toHaveBeenCalledWith('agent-draft', true)
  })

  it('Card 4: secretary-context deduplicates unchanged [待审未合并改动], re-emits on change/compact; doctor is read-only across static/connect tiers', async () => {
    const dir = mkTmp('w79-c4-')
    const store = new StateStore(join(dir, 'state.sqlite')); stores.push(store)
    let tasksList = [{
      id: 'tk-u1', title: '修文档', prompt: '改文档', mode: 'coding' as const, editMode: 'worktree' as const,
      branch: 'sec/tk-u1', status: 'completed' as const, workDir: dir, workspaceId: 'dsh-secretary', createdAt: '2026-12-20T00:00:00Z',
    }]
    const handlers = new Map<string, (ev: unknown) => Promise<unknown>>()
    const ext = createSecretaryMemoryExtension({
      epochInjector: {
        residentSection: () => '',
        prepareTurnDelta: async () => ({ text: '', includedEntries: [], includedIds: [], droppedIds: [], timedOut: false, latencyMs: 0 }),
        onCompactionEnded: async () => ({ anchorText: '[锚点]', residentText: '', epoch: 2 }),
      },
      store,
      tasks: { get: id => tasksList.find(t => t.id === id), list: () => tasksList },
      rulings: { list: () => [] },
      waitForPendingDistill: async () => undefined,
      getWorkspaces: () => [],
      getSessionId: () => 'sec-1',
    })
    const invokeExt = (e: unknown, pi: unknown) => { (typeof e === 'function' ? e : (e as { factory: (p: unknown) => void }).factory)(pi) }
    invokeExt(ext, { on: (ev: string, fn: (e: unknown) => Promise<unknown>) => { handlers.set(ev, fn) } })

    const beforeStart = handlers.get('before_agent_start')!
    const onCompact = handlers.get('session_compact')!
    const r1 = (await beforeStart({ messageType: 'user', prompt: '第一句' })) as { message?: { content: string } } | undefined
    expect(r1?.message?.content).toContain('[待审未合并改动')
    const r2 = await beforeStart({ messageType: 'user', prompt: '第二句相同列表' })
    expect(r2).toBeUndefined()

    // Clearing then adding a new unmerged worktree notifies again
    tasksList = [{ ...tasksList[0]!, id: 'tk-u2', title: '另一任务', branch: 'sec/tk-u2' }]
    const r3 = (await beforeStart({ messageType: 'user', prompt: '第三句变更' })) as { message?: { content: string } } | undefined
    expect(r3?.message?.content).toContain('tk-u2')

    // Compaction resets dedup snapshot
    await onCompact({})
    const r4 = (await beforeStart({ messageType: 'user', prompt: '压缩后' })) as { message?: { content: string } } | undefined
    expect(r4?.message?.content).toContain('[锚点]')
    expect(r4?.message?.content).toContain('tk-u2')

    // Doctor static & connect tests (never creates missing stateDir!)
    const missingState = join(dir, 'nonexistent-state')
    const staticRep = await runDoctorChecks({
      tier: 'static', stateDir: missingState, workspaces: [], providerCount: 0,
      modules: [{ id: 'verify.changed-paths', builtin: true }],
    })
    expect(existsSync(missingState)).toBe(false)
    expect(staticRep.checks.map(c => c.id)).toEqual([
      'env/state-dir', 'env/git', 'sandbox/seatbelt', 'providers/configured', 'workspaces/repos', 'modules/builtins', 'skills/discovered',
    ])
    expect(staticRep.checks.find(c => c.id === 'env/state-dir')?.status).toBe('warn')

    const srv = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}') })
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()))
    cleanups.push(() => new Promise<void>(r => srv.close(() => r())))
    const port = (srv.address() as { port: number }).port
    const connectRep = await runDoctorChecks({
      tier: 'connect', stateDir: dir, workspaces: [], providerCount: 1,
      modules: [{ id: 'verify.changed-paths', builtin: true }], connectorsCount: 2, daemonUrl: `http://127.0.0.1:${port}`,
    })
    expect(connectRep.ok).toBe(true)
    expect(connectRep.checks.find(c => c.id === 'daemon/health')?.status).toBe('ok')
    expect(connectRep.checks.find(c => c.id === 'connectors/configured')?.detail).toContain('2')
  })

  it('Card 3 SSE sync: workflow_save/enable/delete emit workflow.recipes.updated and update mounted UI without reload', async () => {
    const dir = mkTmp('w79-wf-sse-')
    const stateDir = join(dir, 'state')
    mkdirSync(join(stateDir, 'workflows'), { recursive: true })
    const store = new StateStore(join(stateDir, 'state.sqlite')); stores.push(store); ensureSpineSchema(store.db)
    const appender = createSpineAppender(store, { kick: () => {} })
    const bus = new RuntimeEventBus()
    const emitted: Array<{ seq: number; at: string; type: string; data: unknown }> = []
    bus.subscribe(ev => {
      if (ev.type === 'workflow.recipes.updated') emitted.push(ev)
    })

    const runner = new WorkflowRunner({
      stateDir, store, appender, bus,
      tasks: { start: async () => ({ id: 'tk-1', status: 'completed', workDir: dir }), waitFor: async () => ({ id: 'tk-1', status: 'completed', workDir: dir }) } as never,
      rulings: { list: () => [], requestApproval: async () => ({ decision: 'approve' }) } as never,
      providers: {
        listProviders: () => [], resolveRoleModel: () => ({ model: { provider: 'mock', id: 'm1' }, tier: 'configured', fallbackToFlagship: false }),
        resolveExplicitModel: () => ({ provider: 'mock', id: 'm1' }),
      } as never,
      getSettings: () => ({ workspaces: [{ id: 'w1', repository: dir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I1', editMode: 'in-place', cowPaths: [], verifyCommands: [] }] }) as never,
    })

    const wfSave = buildWorkflowSecretaryTools(() => runner).find(t => t.name === 'workflow_save')!
    await wfSave.execute('ws-sse', {
      recipeJson: JSON.stringify({
        id: 'live-sync-draft', name: '实时同步草稿', description: '验证免刷新推送',
        steps: [{ kind: 'agent', id: 's1', profile: 'ideator', mode: 'readonly', prompt: '{{input}}' }],
      }),
    }, undefined, undefined, undefined as never)
    runner.setRecipeEnabled('live-sync-draft', true)
    runner.deleteRecipe('live-sync-draft')
    await runner.shutdown()

    expect(emitted).toHaveLength(3)
    const snap = (idx: number) => ((emitted[idx]!.data as { recipes: Array<{ id: string; enabled?: boolean; draftedBy?: string }> }).recipes).find(r => r.id === 'live-sync-draft')
    expect(snap(0)).toMatchObject({ id: 'live-sync-draft', enabled: false, draftedBy: 'agent' })
    expect(snap(1)).toMatchObject({ id: 'live-sync-draft', enabled: true })
    expect(snap(2)).toBeUndefined()

    const { api } = await loadMod<{ api: { listWorkflows: () => Promise<unknown[]> } }>('app/src/lib/api.ts')
    const listSpy = vi.spyOn(api, 'listWorkflows').mockResolvedValue([
      { id: 'fallback-flow', name: '回退拉取', description: 'fallback', enabled: true, steps: [{ kind: 'agent', id: 'f1', profile: 'ideator', mode: 'readonly', prompt: 'x' }] },
    ])
    const { createWorkbenchBusHandler } = await loadMod<{ createWorkbenchBusHandler: (d: Record<string, unknown>) => (ev: Record<string, unknown>) => void }>('app/src/hooks/workbench-bus-events.ts')
    const { WorkflowRecipesTab } = await loadMod<{ WorkflowRecipesTab: unknown }>('app/src/components/governance/WorkflowRecipesTab.tsx')

    let busHandler!: (ev: Record<string, unknown>) => void
    function Harness() {
      const [recipes, setRecipes] = React.useState<unknown[]>([])
      busHandler = createWorkbenchBusHandler({
        activeIdRef: { current: 'secretary' }, activeAttemptIdRef: { current: null },
        secBusyRef: { current: false }, bossTurnInFlightRef: { current: false },
        onPulseBusEventRef: { current: undefined }, onSelectActiveId: () => {},
        setSecBusy: () => {}, setSecStream: () => {}, setSecTools: () => {}, setFeed: () => {},
        setThreads: () => {}, setTimeline: () => {}, setRulings: () => {}, setGrants: () => {}, setWatches: () => {},
        setTasks: () => {}, setWorkflows: setRecipes, setWorkflowRuns: () => {}, setWorkItems: () => {},
        setSettings: () => {}, setConnectors: () => {}, setSwarms: () => {}, setRecentSwarmPosts: () => {},
        refreshMemoryInbox: async () => undefined,
      })
      return React.createElement(WorkflowRecipesTab, {
        recipes, workspaces: [{ id: 'w1', repository: dir, baseBranch: 'main' }],
        onMessage: () => {}, onRefresh: () => {}, onStartedRun: () => {}, onConsumeDraft: () => {},
      })
    }

    const host = document.createElement('div'); document.body.appendChild(host)
    const root = ReactDOMClient.createRoot(host)
    cleanups.push(async () => { await React.act(async () => { root.unmount() }); host.remove() })
    await React.act(async () => { root.render(React.createElement(Harness)) })
    expect(host.textContent).not.toContain('/live-sync-draft')

    await React.act(async () => { busHandler(emitted[0]!) })
    const draftRow = [...host.querySelectorAll('.gov-row')].find(el => (el.textContent ?? '').includes('/live-sync-draft'))
    expect(draftRow).toBeTruthy()
    expect(draftRow!.textContent).toContain('待启用草稿')
    const btns = [...draftRow!.querySelectorAll('button')]
    expect(btns.find(b => (b.textContent ?? '').includes('运行'))?.disabled).toBe(true)
    expect(btns.find(b => (b.textContent ?? '').trim() === '启用')?.disabled).toBe(false)

    await React.act(async () => {
      busHandler({ seq: 99, at: 't', type: 'workflow.recipes.updated', data: {} })
      await Promise.resolve()
    })
    expect(listSpy).toHaveBeenCalledTimes(1)
    expect(host.textContent).toContain('/fallback-flow')
  })
})
