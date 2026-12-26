// @vitest-environment jsdom
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { compileDeclarativeEntry } from '../src/judgement/declarative.ts'
import { createBackendApp } from '../src/server/app.ts'
import type { LoadedModuleInfo, ModuleInspectResult, ThreadRecord } from '../app/src/types.ts'

const req = createRequire(join(process.cwd(), 'app', 'package.json'))
const React = req('react') as { createElement: (...args: unknown[]) => unknown; act: (fn: () => void | Promise<void>) => Promise<void> }
const ReactDOMClient = req('react-dom/client') as { createRoot: (el: Element) => { render: (node: unknown) => void; unmount: () => void } }
const loadMod = <T = Record<string, unknown>>(rel: string): Promise<T> => import(/* @vite-ignore */ join(process.cwd(), rel)) as Promise<T>

const temps: string[] = []
const cleanups: Array<() => void | Promise<void>> = []
const mkTmp = (p: string) => { const d = realpathSync(mkdtempSync(join(tmpdir(), p))); temps.push(d); return d }

beforeEach(() => { ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true })
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

async function mount(el: unknown) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  await React.act(async () => { root.render(el) })
  cleanups.push(async () => { await React.act(async () => { root.unmount() }); host.remove() })
  return host
}

describe('Wave 5 Card D: Boot interruption receipt/dedup & Guardrails plain-talk hygiene', () => {
  it('1. boot recovery notifies secretary feed even after boss follow-up turns on a secretary-created thread', async () => {
    const dir = mkTmp('w5-boot-sec-')
    const stateDir = join(dir, 'state'), workDir = join(dir, 'repo')
    const app1 = await createBackendApp({
      stateDir, includeBuiltinDeposits: false,
      initialSettings: { workspaces: [{ id: 'demo', repository: workDir, baseBranch: 'main', branchPrefix: 'sec/', isolation: 'I1', editMode: 'in-place', cowPaths: [], verifyCommands: [] }] },
    })
    const th = await app1.threads.create({ workspaceId: 'demo', harness: 'pi', editMode: 'in-place', title: '总秘开出的续聊工位' })
    app1.threads.appendAndEmit(th.id, { id: 'u-1', kind: 'user_message', createdAt: '2026-12-20T00:00:00Z', text: '先查一下', origin: 'secretary', delivery: 'direct' })
    app1.threads.appendAndEmit(th.id, { id: 'a-1', kind: 'assistant_message', createdAt: '2026-12-20T00:00:01Z', text: '查好了。', streaming: false })
    app1.threads.appendAndEmit(th.id, { id: 'u-2', kind: 'user_message', createdAt: '2026-12-20T00:01:00Z', text: '我来接着问一嘴', origin: 'boss', delivery: 'direct' })
    app1.threads.appendAndEmit(th.id, { id: 'a-2', kind: 'assistant_message', createdAt: '2026-12-20T00:01:02Z', text: '一半输出', streaming: true })
    app1.threads.emitUpdated({ ...app1.threads.get(th.id)!, status: 'running' })
    await app1.close()

    const app2 = await createBackendApp({ stateDir, includeBuiltinDeposits: false })
    try {
      const deliveries = app2.host.getFeed().filter(f => f.kind === 'delivery' && f.meta?.status === 'interrupted' && f.meta?.threadId === th.id)
      expect(deliveries).toHaveLength(1)
      expect(deliveries[0]!.text).toContain('【中断】总秘开出的续聊工位')
    } finally {
      await app2.close()
    }
  })

  it('2. TimelineList deduplicates mismatched boot error banner vs idle lastError', async () => {
    const { TimelineList } = await loadMod<{ TimelineList: unknown }>('app/src/components/timeline/TimelineList.tsx')
    const thread: ThreadRecord = {
      id: 'th-1', title: '测试工位', harness: 'pi', status: 'idle', canSteer: true,
      workDir: '/tmp/repo', editMode: 'in-place', createdAt: '2026-12-20T00:00:00Z', updatedAt: '2026-12-20T00:01:00Z',
      lastError: '服务重启，上轮执行已中断，已恢复待命（可直接继续对话）',
    }
    const host = await mount(React.createElement(TimelineList, {
      mode: 'thread',
      sessionKey: 'th-1',
      thread,
      items: [
        { id: 'u1', kind: 'user_message', createdAt: '2026-12-20T00:00:00Z', text: '你好', origin: 'boss', delivery: 'direct' },
        { id: 'e-boot-1', kind: 'error', createdAt: '2026-12-20T00:01:00Z', message: '服务重启，上轮执行已中断，工位已恢复为待命态（可直接发消息续聊）' },
      ],
      feed: [], tasks: [], threads: [thread], secretaryStreamText: '', secretaryTools: [],
      hasMore: false, onLoadMore: () => {},
    }))
    expect(host.querySelectorAll('.banner-err')).toHaveLength(1)
    expect(host.querySelectorAll('.handoff-divider[role="status"]')).toHaveLength(0)
  })

  it('3. ModuleCard hides Rung 1, raw hooks, backticks and raw id pill by default, while keeping raw IDs in advancedMode or inspect detail', async () => {
    const { ModuleCard } = await loadMod<{ ModuleCard: unknown }>('app/src/components/governance/ModuleCard.tsx')
    const mod: LoadedModuleInfo = {
      id: 'friction.seen-three',
      name: '高频同类摩擦自动沉淀提案',
      path: '/tmp/deposits/friction.seen-three/DEPOSIT.md',
      kind: 'deposit',
      stage: 'observe',
      builtin: true,
      description: '遵守宪法裁决 D5（九级梯 Rung 1 非阻塞提案权）：当同类工作流摩擦达到 `seenCount >= 3` 时在 `observe` 阶段触发。',
      hooks: ['deposit.friction', 'tool_call'],
      hasCases: true,
      runtimeCapability: 'executable',
    }
    const detail: ModuleInspectResult = {
      info: mod,
      casesCount: 2,
      markdownBody: 'body',
    }

    const defaultHost = await mount(React.createElement(ModuleCard, {
      mod, currentHook: 'deposit.friction', detail: undefined, replayBusy: false, confirmDelete: false,
      onStageChange: () => {}, onToggleInspect: () => {}, onReplay: () => {},
      onAskDelete: () => {}, onCancelDelete: () => {}, onConfirmDelete: () => {},
    }))
    const defText = defaultHost.textContent ?? ''
    expect(defText).not.toContain('Rung 1')
    expect(defText).not.toContain('friction.seen-three')
    expect(defText).not.toContain('tool_call')
    expect(defText).not.toContain('`')
    expect(defText).toContain('执行前拦阻')

    const advHost = await mount(React.createElement(ModuleCard, {
      mod, currentHook: 'deposit.friction', advancedMode: true, detail, replayBusy: false, confirmDelete: false,
      onStageChange: () => {}, onToggleInspect: () => {}, onReplay: () => {},
      onAskDelete: () => {}, onCancelDelete: () => {}, onConfirmDelete: () => {},
    }))
    const advText = advHost.textContent ?? ''
    expect(advText).toContain('friction.seen-three')
    expect(advText).toContain('deposit.friction, tool_call')
  })

  it('4. declarative.ts summarizes first sentence cleanly without dangling unbalanced backticks', () => {
    const entry = compileDeclarativeEntry({
      id: 'friction.seen-three',
      version: '0.1.0',
      kind: 'counter-rule',
      point: 'deposit.friction',
      prose: '当同类工作流摩擦达到阈值（默认 `seenCount >= 3`）时，在 `observe` 阶段触发。' + '后续补充长句包含很长标记 `some_very_long_backtick_identifier_that_gets_sliced_midway` 结尾。',
      rule: { kind: 'predicates', clauses: [{ path: 'seen', op: 'gte', value: 3 }] },
    } as never)
    expect((entry as { description?: string }).description).toBe('当同类工作流摩擦达到阈值（默认 `seenCount >= 3`）时，在 `observe` 阶段触发。')

    const noPeriod = compileDeclarativeEntry({
      id: 'long.nobacktick',
      version: '0.1.0',
      kind: 'counter-rule',
      point: 'deposit.friction',
      prose: 'A'.repeat(150) + ' `unclosed_extremely_long_token_name_crossing_slice_limit` tail',
      rule: { kind: 'predicates', clauses: [{ path: 'seen', op: 'gte', value: 3 }] },
    } as never)
    const tickCount = (((noPeriod as { description?: string }).description ?? '').match(/`/g) ?? []).length
    expect(tickCount % 2).toBe(0)
  })

  it('5. All 15 builtin deposits expose plain-Chinese titles (name !== id) and render cleanly in ModuleCard', async () => {
    const dir = mkTmp('w51-builtin-mods-')
    const app = await createBackendApp({ stateDir: join(dir, 'state'), includeBuiltinDeposits: true })
    try {
      const builtins = app.modules.list().filter(m => m.builtin && m.kind === 'deposit')
      expect(builtins).toHaveLength(15)
      for (const m of builtins) {
        expect(m.error).toBeUndefined()
        expect(m.name).not.toBe(m.id)
        expect(m.name).not.toMatch(/^(?:verify|intake|outward|replay|friction|ticket)\.[a-z0-9-]+$/i)
      }
      const changedPathsMod = builtins.find(m => m.id === 'verify.changed-paths')!
      const { ModuleCard } = await loadMod<{ ModuleCard: unknown }>('app/src/components/governance/ModuleCard.tsx')
      const defaultHost = await mount(React.createElement(ModuleCard, {
        mod: changedPathsMod, currentHook: 'tool_call', detail: undefined, replayBusy: false, confirmDelete: false,
        onStageChange: () => {}, onToggleInspect: () => {}, onReplay: () => {},
        onAskDelete: () => {}, onCancelDelete: () => {}, onConfirmDelete: () => {},
      }))
      const defText = defaultHost.textContent ?? ''
      expect(defText).toContain('变更路径越界拦截')
      expect(defText).not.toContain('verify.changed-paths')

      const advHost = await mount(React.createElement(ModuleCard, {
        mod: changedPathsMod, currentHook: 'tool_call', advancedMode: true, detail: undefined, replayBusy: false, confirmDelete: false,
        onStageChange: () => {}, onToggleInspect: () => {}, onReplay: () => {},
        onAskDelete: () => {}, onCancelDelete: () => {}, onConfirmDelete: () => {},
      }))
      const advText = advHost.textContent ?? ''
      expect(advText).toContain('变更路径越界拦截')
      expect(advText).toContain('verify.changed-paths')
    } finally {
      await app.close()
    }
  })
})
