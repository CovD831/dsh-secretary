import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { composePrompt, defaultPrompts, Prompts } from '../src/app/prompts.ts'
import { decideMasterReasoningEffort, extractExplicitDeepThink, isDesktopOnlyMode } from '../src/app/secretary-effort.ts'
import { Store } from '../src/app/store.ts'
import { mainTools } from '../src/app/tools/main.ts'
import type { Trigger } from '../src/core/index.ts'
import { SettingsSchema } from '../src/policy.ts'
import type { Variable } from '../src/app/execution-environment.ts'

const dirs: string[] = []
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }) })

function makeStore() {
  const dir = mkdtempSync(join(tmpdir(), 'sec-effort-'))
  dirs.push(dir)
  return new Store(join(dir, 'db'))
}

describe('secretary effort routing and desktop-only slimming', () => {
  it('detects desktop-only mode only when external sources are disabled and no external tickets are open', () => {
    expect(isDesktopOnlyMode(SettingsSchema.parse({}))).toBe(false)
    const deskSettings = SettingsSchema.parse({ sources: { github: { enabled: false, config: {} } } })
    expect(isDesktopOnlyMode(deskSettings)).toBe(true)
    const withFeishu = SettingsSchema.parse({ sources: { github: { enabled: false, config: {} }, feishu: { enabled: true, config: {} } } })
    expect(isDesktopOnlyMode(withFeishu)).toBe(false)

    const store = makeStore()
    store.tickets.save({
      id: 'T-ext', title: 'External', decisionId: 'd1', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
      origin: { triggerId: 'tr-1', triggerIds: ['tr-1'] },
      mandate: { policyVersion: 'p1', strength: 'explicit', actor: { source: 'github', id: 'alice' }, scope: 'x',
        basis: { source: 'github', via: 'addressed', addressed: 'direct' } },
      assignments: [], inputs: [], undelivered: [], channels: [],
    })
    expect(isDesktopOnlyMode(deskSettings, store)).toBe(false)
    store.close()
  })

  it('extracts /deep and 深度思考 prefixes safely', () => {
    expect(extractExplicitDeepThink('/deep 检查架构风险')).toEqual({ deepThink: true, cleanText: '检查架构风险' })
    expect(extractExplicitDeepThink('深度思考：对比两种缓存方案')).toEqual({ deepThink: true, cleanText: '对比两种缓存方案' })
    expect(extractExplicitDeepThink('/deep   ')).toEqual({ deepThink: false, cleanText: '/deep' })
    expect(extractExplicitDeepThink('普通回复')).toEqual({ deepThink: false, cleanText: '普通回复' })
  })

  it('routes reasoning effort structurally without mistaking candidate JSON wrapper length for boss text', () => {
    const base = { provider: 'deepseek-account', model: 'deepseek-flash' }
    const triggerMap = new Map<string, Trigger>([
      ['desk-short', { id: 'desk-short', source: 'secretary-bus', threads: [{ source: 'secretary-bus', id: 't1' }],
        actor: { source: 'secretary-bus', id: 'boss' }, human: true, addressed: 'direct', at: '2026-12-01T00:00:00Z',
        text: '你好，报个平安', meta: { localAuthenticated: true } }],
      ['desk-deep', { id: 'desk-deep', source: 'secretary-bus', threads: [{ source: 'secretary-bus', id: 't2' }],
        actor: { source: 'secretary-bus', id: 'boss' }, human: true, addressed: 'direct', at: '2026-12-01T00:00:00Z',
        text: '分析现状', meta: { localAuthenticated: true, deepThink: true } }],
      ['desk-long', { id: 'desk-long', source: 'secretary-bus', threads: [{ source: 'secretary-bus', id: 't3' }],
        actor: { source: 'secretary-bus', id: 'boss' }, human: true, addressed: 'direct', at: '2026-12-01T00:00:00Z',
        text: '请仔细检查今天的所有重构边界与跨模块依赖，确认是否存在隐藏的兼容风险并列出回滚清单。'.repeat(5), meta: { localAuthenticated: true } }],
    ])
    const cardOf = (id: string, strength: 'explicit' | 'inferred' = 'explicit') => JSON.stringify({
      kind: 'candidate', trigger_id: id, strength, padding: 'x'.repeat(280),
    })

    expect(decideMasterReasoningEffort({ baseModel: null, text: 'hi', mode: 'steer', pendingRulingCount: 0, openTicketCount: 0 })).toBeUndefined()
    expect(decideMasterReasoningEffort({
      baseModel: base, text: cardOf('desk-short'), mode: 'steer', pendingRulingCount: 0, openTicketCount: 0, lookupTrigger: id => triggerMap.get(id),
    })).toBe('low')
    expect(decideMasterReasoningEffort({
      baseModel: { ...base, reasoningEffort: 'off' }, text: cardOf('desk-short'), mode: 'steer', pendingRulingCount: 0, openTicketCount: 0, lookupTrigger: id => triggerMap.get(id),
    })).toBe('off')
    expect(decideMasterReasoningEffort({
      baseModel: { ...base, reasoningEffort: 'off' }, text: cardOf('desk-deep'), mode: 'steer', pendingRulingCount: 0, openTicketCount: 0, lookupTrigger: id => triggerMap.get(id),
    })).toBe('high')
    expect(decideMasterReasoningEffort({
      baseModel: { ...base, reasoningEffort: 'max' }, text: cardOf('desk-short'), mode: 'steer', pendingRulingCount: 0, openTicketCount: 0, lookupTrigger: id => triggerMap.get(id),
    })).toBe('max')

    for (const relay of [
      cardOf('desk-short', 'inferred'),
      JSON.stringify({ kind: 'ruling_decided', ruling_id: 'r1', decision: 'approve' }),
      JSON.stringify({ kind: 'worker_attention', ticket_id: 't1' }),
      JSON.stringify({ kind: 'gate_escalation', ticket_id: 't1' }),
      JSON.stringify({ kind: 'unknown_side_effect', ticket_id: 't1' }),
      JSON.stringify({ kind: 'worker_report', state: 'failed' }),
      cardOf('desk-long'),
    ]) {
      expect(decideMasterReasoningEffort({
        baseModel: base, text: relay, mode: 'steer', pendingRulingCount: 0, openTicketCount: 0, lookupTrigger: id => triggerMap.get(id),
      })).toBe('high')
    }
    const busyText = '请结合当前两个正在执行的工单状态与等待人工拍板的待裁决项做跨工作区优先级重排，梳理依赖关系、阻塞原因并给出结论与回滚清单，另外请同步对比两个工单最近测试覆盖范围以及是否存在回归隐患，并明确标注优先级顺序与风险。'
    expect(busyText.length).toBeGreaterThanOrEqual(100)
    expect(busyText.length).toBeLessThan(180)
    expect(decideMasterReasoningEffort({
      baseModel: base, text: busyText,
      mode: 'steer', pendingRulingCount: 0, openTicketCount: 0,
    })).toBe('low')
    expect(decideMasterReasoningEffort({
      baseModel: base, text: busyText,
      mode: 'steer', pendingRulingCount: 1, openTicketCount: 2,
    })).toBe('high')
  })

  it('slims master system prompt by >80%, preserves custom team edits, and hides external tools only in desktop-only mode', () => {
    const store = makeStore()
    store.saveSettings(SettingsSchema.parse({ sources: { github: { enabled: false, config: {} } } }),
      { source: 'panel', block: 'source:github', policyVersion: 'p0', policyChanged: false, notified: [] })
    const vars = (): Variable[] => []
    const prompts = new Prompts(store, () => 100000, vars, () => false)
    const full = composePrompt(defaultPrompts(), 'orchestrator', 'env')
    const slim = prompts.compose(defaultPrompts(), 'orchestrator')
    expect(slim.length).toBeLessThan(full.length * 0.2)
    expect(slim).toContain('## Desktop secretary routing')
    const customSlim = prompts.compose({ ...defaultPrompts(), communication: '始终先给结论。' }, 'orchestrator')
    expect(customSlim).toContain('始终先给结论。')
    expect(customSlim).not.toContain('Before and After visual evidence')
    expect(prompts.skills(defaultPrompts())).toEqual([])

    const dummyHost = {
      context: {} as never, engine: {} as never, store, prompts, sessions: {} as never, settings: {} as never,
      assessor: {} as never, resources: {} as never, requestPass: () => {}, sendReplies: async () => {}, quietly: (f: () => unknown) => f(),
    }
    const desktopToolNames = new Set(mainTools(dummyHost as never, { id: 'm' } as never).map(t => t.name))
    expect(desktopToolNames.has('orchestrator_eval')).toBe(false)
    expect(desktopToolNames.has('orchestrator_reply')).toBe(false)
    expect(desktopToolNames.has('orchestrator_route')).toBe(true)

    store.saveSettings(SettingsSchema.parse({ sources: { github: { enabled: true, config: { repository: 'acme/app', cli: '/bin/gh' } } } }),
      { source: 'panel', block: 'source:github', policyVersion: 'p1', policyChanged: false, notified: [] })
    const fullToolNames = new Set(mainTools(dummyHost as never, { id: 'm' } as never).map(t => t.name))
    expect(fullToolNames.has('orchestrator_eval')).toBe(true)
    expect(fullToolNames.has('orchestrator_reply')).toBe(true)
    store.close()
  })
})
