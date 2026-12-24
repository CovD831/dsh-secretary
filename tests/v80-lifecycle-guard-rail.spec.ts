// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  anchorProposalToCheckpoints, buildAnchoredActions, buildCheckpointSummaries,
  filterModules, formatModuleCheckpointBadge, getModuleCheckpoints, groupModulesByHook, mapHookToCheckpoint,
} from '../app/src/lib/module-lifecycle.ts'
import type {
  EvalProposalItem, LoadedModuleInfo, ModuleLedgerRow, SopDraftItem,
} from '../app/src/types.ts'

const req = createRequire(join(process.cwd(), 'app', 'package.json'))
const React = req('react') as { createElement: (...args: unknown[]) => unknown; act: (fn: () => void | Promise<void>) => Promise<void> }
const ReactDOMClient = req('react-dom/client') as { createRoot: (el: Element) => { render: (node: unknown) => void; unmount: () => void } }
const loadMod = <T = Record<string, unknown>>(rel: string): Promise<T> => import(/* @vite-ignore */ join(process.cwd(), rel)) as Promise<T>

const cleanups: Array<() => void | Promise<void>> = []

beforeEach(() => { ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true })
afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length) await cleanups.pop()!()
})

async function mount(el: unknown) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  await React.act(async () => { root.render(el) })
  cleanups.push(async () => { await React.act(async () => { root.unmount() }); host.remove() })
  return host
}

const mkMod = (over: Partial<LoadedModuleInfo> & Pick<LoadedModuleInfo, 'id' | 'name' | 'hooks'>): LoadedModuleInfo => ({
  kind: 'deposit',
  stage: 'active',
  path: `/tmp/${over.id}`,
  hasCases: true,
  runtimeCapability: 'executable',
  ...over,
})

describe('v80: 4-Stage Guardrail Lifecycle Rail & RSI/SOP Anchoring', () => {
  it('1. maps 4 lifecycle checkpoints accurately and refuses to fake-assign non-4-stage hooks', () => {
    for (const h of ['before_agent_start', 'input', 'context', 'context_with_system', 'before_provider_request']) {
      expect(mapHookToCheckpoint(h)).toBe('before_start')
    }
    expect(mapHookToCheckpoint('tool_call')).toBe('in_flight')
    for (const h of ['tool_result', 'after_provider_response', 'turn_end', 'session_before_compact', 'session_compact']) {
      expect(mapHookToCheckpoint(h)).toBe('post_tool')
    }
    for (const h of ['agent_before_settle', 'verify.changed-paths', 'verify.rerun']) {
      expect(mapHookToCheckpoint(h)).toBe('settle_gate')
    }
    for (const h of ['pi.extension', 'deposit.friction', 'intake.bug-quadruple', 'outward.reply-desk', '']) {
      expect(mapHookToCheckpoint(h)).toBeNull()
    }
    expect(getModuleCheckpoints(['pi.extension'])).toEqual([])
    expect(getModuleCheckpoints(['deposit.friction'])).toEqual([])
    expect(getModuleCheckpoints([])).toEqual([])
    expect(getModuleCheckpoints(['agent_before_settle', 'tool_call'])).toEqual(['in_flight', 'settle_gate'])
  })

  it('2. filterModules preserves pi.extension & unassigned modules when unselected, and filters strictly by stage', () => {
    const mods: LoadedModuleInfo[] = [
      mkMod({ id: 'ext-helper', name: '内置扩展', kind: 'ts', hooks: ['pi.extension'], runtimeCapability: 'executable' }),
      mkMod({ id: 'pb-guide', name: '提示词规范', kind: 'markdown', hooks: ['before_agent_start'], runtimeCapability: 'playbook' }),
      mkMod({ id: 'guard-paths', name: '路径护栏', hooks: ['tool_call', 'agent_before_settle'], stage: 'enforce' }),
      mkMod({ id: 'host-intake', name: '问题受理', hooks: ['intake.bug-quadruple'], builtin: true, runtimeCapability: 'host_scope_only' }),
    ]
    const allUsable = filterModules(mods, 'usable', null)
    expect(allUsable.map(m => m.id)).toEqual(['ext-helper', 'guard-paths', 'pb-guide'])
    expect(filterModules(mods, 'usable', 'in_flight').map(m => m.id)).toEqual(['guard-paths'])
    expect(filterModules(mods, 'usable', 'before_start').map(m => m.id)).toEqual(['pb-guide'])
    expect(groupModulesByHook(filterModules(mods, 'usable', 'in_flight'), 'in_flight').map(([h]) => h)).toEqual(['tool_call'])
  })

  it('3. aggregates M0 ledger honestly for multi-stage Guards without faking per-hook splits', async () => {
    const mods: LoadedModuleInfo[] = [
      mkMod({ id: 'verify.changed-paths', name: '路径越界拦截', hooks: ['tool_call', 'agent_before_settle'], stage: 'enforce' }),
      mkMod({ id: 'pb-tone', name: '汇报规范', kind: 'markdown', hooks: ['before_agent_start'], stage: 'disabled', runtimeCapability: 'playbook' }),
    ]
    const rows: ModuleLedgerRow[] = [
      { moduleId: 'verify.changed-paths', triggers: 12, effectCount: 3, denyCount: 3, wouldBlockCount: 0, bossRejectCount: 0, unmeasuredCount: 0, totalDurationMs: 60, avgDurationMs: 5, recommendation: 'keep', reasons: [] },
    ]
    const summaries = buildCheckpointSummaries(mods, rows, [])
    const s2 = summaries.find(s => s.meta.id === 'in_flight')!
    const s4 = summaries.find(s => s.meta.id === 'settle_gate')!
    const s1 = summaries.find(s => s.meta.id === 'before_start')!
    expect(s1.activeCount).toBe(0)
    expect(s1.totalCount).toBe(1)
    expect(s2.activeCount).toBe(1)
    expect(s2.triggers).toBe(12)
    expect(s2.denyCount).toBe(3)
    expect(s2.hasMultiStage).toBe(true)
    expect(s4.triggers).toBe(12)
    expect(s4.denyCount).toBe(3)

    const { LifecycleStageRail } = await loadMod<{ LifecycleStageRail: unknown }>('app/src/components/governance/LifecycleStageRail.tsx')
    const host = await mount(React.createElement(LifecycleStageRail, {
      modules: mods,
      ledger: { generatedAt: '2026-12-23T00:00:00Z', totalEventsScanned: 40, items: rows },
      proposals: { totalM0Events: 40, proposals: [] },
      sopDrafts: { drafts: [] },
      selectedStage: null,
      onSelectStage: () => {},
      onAdoptStage: () => {},
      onOpenAndPrefill: () => {},
      onMessage: () => {},
    }))
    const text = host.textContent ?? ''
    expect(text).toContain('关联触发 12 · 拦 3')
    expect(text).toContain('① 启动前提醒')
    expect(text).toContain('② 执行前拦阻')
    expect(text).toContain('③ 执行后检查')
    expect(text).toContain('④ 交付前把关')
  })

  it('4. anchors promote_module, deposit_candidate (no ruleType), and sopDrafts to expected checkpoints', () => {
    const mods: LoadedModuleInfo[] = [
      mkMod({ id: 'mod-start', name: '开场提醒', hooks: ['before_agent_start'], stage: 'observe' }),
      mkMod({ id: 'mod-ext', name: '主机扩展', hooks: ['pi.extension'], stage: 'observe' }),
    ]
    const pStart: EvalProposalItem = { kind: 'promote_module', moduleId: 'mod-start', currentStage: 'observe', suggestedStage: 'active', summary: '晋升开场' }
    const pFallback: EvalProposalItem = { kind: 'promote_module', moduleId: 'mod-ext', currentStage: 'observe', suggestedStage: 'active', summary: '晋升扩展' }
    const dPath: EvalProposalItem = { kind: 'deposit_candidate', key: 'glob:lockfiles', sharedLoci: ['pnpm-lock.yaml'], summary: '禁止修改锁文件 *.lock' }
    const dCmd: EvalProposalItem = { kind: 'deposit_candidate', key: 'cmd:rerun', sharedLoci: ['src/app.ts'], summary: '修改代码后未运行 vitest 命令验证' }
    const dTestsPath: EvalProposalItem = { kind: 'deposit_candidate', key: 'path:tests', sharedLoci: ['tests/a.spec.ts'], summary: '禁止越界修改 tests/a.spec.ts 文件路径' }
    const sop: SopDraftItem = { id: 'sop-verify', name: '结单跑单测', intent: '交付前运行 pnpm test', rule: { kind: 'command_check', requiredCommands: ['pnpm test'] } }

    expect(anchorProposalToCheckpoints(pStart, mods)).toEqual(['before_start'])
    expect(anchorProposalToCheckpoints(pFallback, mods)).toEqual(['settle_gate'])
    expect(anchorProposalToCheckpoints(dPath, mods)).toEqual(['in_flight'])
    expect(anchorProposalToCheckpoints(dCmd, mods)).toEqual(['settle_gate'])
    expect(anchorProposalToCheckpoints(dTestsPath, mods)).toEqual(['in_flight'])

    const actions = buildAnchoredActions(mods, [pStart, dPath, dCmd], [sop])
    expect(actions.find(a => a.kind === 'sop_draft')?.checkpoints).toEqual(['settle_gate'])
  })

  it('5. LifecycleStageRail enforces promote_module direct action and deposit_candidate race + re-entry guards', async () => {
    const { govApi } = await loadMod<{ govApi: Record<string, (...args: unknown[]) => Promise<unknown>> }>('app/src/lib/api-gov.ts')
    type Deferred = { resolve: (v: unknown) => void }
    const pending: Deferred[] = []
    const draftSpy = vi.spyOn(govApi, 'draftGuardFromProposal').mockImplementation(() => new Promise(res => { pending.push({ resolve: res }) }))

    const onAdoptStage = vi.fn()
    const onOpenAndPrefill = vi.fn()
    const mods: LoadedModuleInfo[] = [mkMod({ id: 'mod-obs', name: '路径观察', hooks: ['tool_call'], stage: 'observe' })]
    const proposals: EvalProposalItem[] = [
      { kind: 'promote_module', moduleId: 'mod-obs', currentStage: 'observe', suggestedStage: 'enforce', summary: '观察期命中 3 次' },
      { kind: 'deposit_candidate', key: 'cand-slow', sharedLoci: ['.env'], summary: '读取 .env 风险' },
      { kind: 'deposit_candidate', key: 'cand-fast', sharedLoci: ['package.json'], summary: '改动 package.json 路径越界' },
    ]
    const { LifecycleStageRail } = await loadMod<{ LifecycleStageRail: unknown }>('app/src/components/governance/LifecycleStageRail.tsx')
    const host = await mount(React.createElement(LifecycleStageRail, {
      modules: mods,
      ledger: { generatedAt: '2026-12-23T00:00:00Z', totalEventsScanned: 10, items: [] },
      proposals: { totalM0Events: 10, proposals },
      sopDrafts: { drafts: [] },
      selectedStage: 'in_flight',
      onSelectStage: () => {},
      onAdoptStage,
      onOpenAndPrefill,
      onMessage: () => {},
    }))

    const btns = [...host.querySelectorAll('button')]
    const promoteBtn = btns.find(b => b.textContent?.includes('切至 enforce'))!
    expect(promoteBtn).toBeTruthy()
    await React.act(async () => { promoteBtn.click() })
    expect(onAdoptStage).toHaveBeenCalledWith('mod-obs', 'enforce')
    expect(onOpenAndPrefill).not.toHaveBeenCalled()

    const draftBtns = btns.filter(b => b.textContent?.includes('一键预填 Guard'))
    expect(draftBtns).toHaveLength(2)

    await React.act(async () => { draftBtns[0]!.click(); draftBtns[0]!.click() })
    expect(draftSpy).toHaveBeenCalledTimes(1)

    await React.act(async () => { draftBtns[1]!.click() })
    expect(draftSpy).toHaveBeenCalledTimes(2)

    await React.act(async () => {
      pending[1]!.resolve({ draft: { id: 'fast-guard', name: 'Fast', ruleType: 'path_rules' } })
    })
    expect(onOpenAndPrefill).toHaveBeenCalledTimes(1)
    expect(onOpenAndPrefill.mock.calls[0]?.[0]).toMatchObject({ kind: 'guard', draft: { id: 'fast-guard' } })

    await React.act(async () => {
      pending[0]!.resolve({ draft: { id: 'slow-stale', name: 'Slow', ruleType: 'path_rules' } })
    })
    expect(onOpenAndPrefill).toHaveBeenCalledTimes(1)
  })

  it('6. ModulesTab filters by checkpoint, preserves pi.extension, and auto-expands <details> on SOP prefill', async () => {
    const { govApi } = await loadMod<{ govApi: Record<string, (...args: unknown[]) => Promise<unknown>> }>('app/src/lib/api-gov.ts')
    vi.spyOn(govApi, 'listModules').mockResolvedValue({
      items: [
        mkMod({ id: 'ext-pi', name: 'Pi 扩展插件', kind: 'ts', hooks: ['pi.extension'], runtimeCapability: 'executable' }),
        mkMod({ id: 'guard-settle', name: '结单必跑核验', hooks: ['agent_before_settle'], stage: 'enforce' }),
      ],
    })
    vi.spyOn(govApi, 'evalLedger').mockResolvedValue({ generatedAt: '2026-12-23T00:00:00Z', totalEventsScanned: 5, items: [] })
    vi.spyOn(govApi, 'evalCases').mockResolvedValue({ items: [] })
    vi.spyOn(govApi, 'evalProposals').mockResolvedValue({ totalM0Events: 5, proposals: [] })
    vi.spyOn(govApi, 'evalSopDrafts').mockResolvedValue({
      drafts: [{ id: 'sop-test-check', name: '交付前跑 vitest', intent: '确保交付前跑单测', rule: { kind: 'command_check', requiredCommands: ['pnpm test'] } }],
    })

    const { ModulesTab } = await loadMod<{ ModulesTab: unknown }>('app/src/components/governance/ModulesTab.tsx')
    const host = await mount(React.createElement(ModulesTab, { onMessage: () => {} }))
    await React.act(async () => { await new Promise(r => setTimeout(r, 20)) })

    expect(host.textContent).toContain('Pi 扩展插件')
    expect(host.textContent).toContain('结单必跑核验')

    const stage4Btn = [...host.querySelectorAll<HTMLButtonElement>('button.lc-node')].find(b => b.textContent?.includes('交付前把关'))!
    await React.act(async () => { stage4Btn.click() })
    expect(host.textContent).not.toContain('Pi 扩展插件')
    expect(host.textContent).toContain('结单必跑核验')

    await React.act(async () => { stage4Btn.click() })
    expect(host.textContent).toContain('Pi 扩展插件')

    const outerDetails = host.querySelector('details.gov-details') as HTMLDetailsElement
    expect(outerDetails.open).toBe(false)

    const sopBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === '预填为 Guard')!
    await React.act(async () => { sopBtn.click() })
    expect(outerDetails.open).toBe(true)
    const innerDetails = outerDetails.querySelector('details.gov-details') as HTMLDetailsElement
    expect(innerDetails.open).toBe(true)
    const idInput = innerDetails.querySelector('input') as HTMLInputElement
    expect(idInput.value).toBe('sop-test-check')
  })

  it('7. ModuleCard renders de-jargonized checkpoint pill without raw hooks and stays honest for pi.extension', async () => {
    expect(formatModuleCheckpointBadge(['tool_call', 'agent_before_settle'])).toEqual({
      text: '关卡 ②·④',
      title: '② 执行前拦阻 · ④ 交付前把关',
    })
    expect(formatModuleCheckpointBadge(['pi.extension'])).toBeNull()

    const { ModuleCard } = await loadMod<{ ModuleCard: unknown }>('app/src/components/governance/ModuleCard.tsx')
    const guardHost = await mount(React.createElement(ModuleCard, {
      mod: mkMod({ id: 'verify.changed-paths', name: '路径越界拦截', hooks: ['tool_call', 'agent_before_settle'] }),
      replayBusy: false, confirmDelete: false,
      onStageChange: () => {}, onToggleInspect: () => {}, onReplay: () => {},
      onAskDelete: () => {}, onCancelDelete: () => {}, onConfirmDelete: () => {},
    }))
    const guardText = guardHost.textContent ?? ''
    expect(guardText).toContain('关卡 ②·④')
    expect(guardText).not.toContain('tool_call')
    expect(guardText).not.toContain('agent_before_settle')

    const extHost = await mount(React.createElement(ModuleCard, {
      mod: mkMod({ id: 'ext-custom', name: '自定义扩展', kind: 'ts', hooks: ['pi.extension'] }),
      replayBusy: false, confirmDelete: false,
      onStageChange: () => {}, onToggleInspect: () => {}, onReplay: () => {},
      onAskDelete: () => {}, onCancelDelete: () => {}, onConfirmDelete: () => {},
    }))
    expect(extHost.textContent ?? '').not.toContain('关卡')
  })

  it('8. governance.css preserves .recipe-err-list, adds responsive .lc-* classes, and avoids raw hex & transition: all', () => {
    const css = readFileSync(join(process.cwd(), 'app/src/styles/governance.css'), 'utf8')
    expect(css).toContain('.recipe-err-list')
    expect(css).toContain('.lc-rail-grid')
    expect(css).toContain('@media (max-width: 768px)')
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '')
    expect(stripped).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(stripped).not.toMatch(/transition\s*:\s*all\b/i)
  })
})
