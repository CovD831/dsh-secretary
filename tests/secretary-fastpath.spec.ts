import { describe, expect, it } from 'vitest'
import type { Ticket } from '../src/core/index.ts'
import type { RulingItem } from '../src/app/ruling-queue.ts'
import { buildInstantAck, hasMemoryIntent, trySecretaryFastReply, type SecretaryFastState } from '../src/app/tools/secretary-fastpath.ts'

function ticket(id: string, title: string, stage: 'working' | 'person' = 'working'): Ticket {
  return {
    id,
    title,
    scope: '',
    origin: { triggerId: `tr-${id}`, source: 'secretary-bus', at: '2026-11-30T08:00:00Z' },
    channels: [],
    mandate: { strength: 'explicit', basis: {}, actor: { source: 'secretary-bus', id: 'boss' } },
    policyVersion: 'v1',
    createdAt: '2026-11-30T08:00:00Z',
    assignments: stage === 'working'
      ? [{ id: 'a1', state: 'running', startedAt: '2026-11-30T08:01:00Z', inputs: [] }]
      : [{ id: 'a1', state: 'ended', startedAt: '2026-11-30T08:01:00Z', endedAt: '2026-11-30T08:02:00Z', inputs: [] }],
    ...(stage === 'person' ? { attention: { kind: 'blocked' as const, summary: 'need answer', at: '2026-11-30T08:02:00Z' } } : {}),
  } as unknown as Ticket
}

function ruling(id: string): RulingItem {
  return {
    id, kind: 'secretary_ask', status: 'pending', question: '确认继续？',
    options: [{ id: 'yes', label: '继续', consequence: '继续执行', recommended: true }],
    allowFreeText: true, createdAt: '2026-11-30T08:00:00Z',
  }
}

function baseState(overrides: Partial<SecretaryFastState> = {}): SecretaryFastState {
  return {
    openTickets: [],
    pendingRulings: [],
    workspaces: [{ id: 'default', repository: '/srv/app', baseBranch: 'main', branchPrefix: 'agent/', isolation: 'I3' }],
    now: new Date('2026-11-30T10:00:00+08:00'),
    ...overrides,
  }
}

describe('secretary-fastpath L0 & L1', () => {
  it('handles pure greetings immediately with live counts and happy mood', () => {
    for (const msg of ['你好', '在吗？', '早安', 'hi']) {
      const res = trySecretaryFastReply(msg, baseState())
      expect(res).toBeDefined()
      expect(res!.intent).toBe('greeting')
      expect(res!.expression).toBe('happy')
      expect(res!.text).toContain('0 个')
    }
    const busy = trySecretaryFastReply('你好呀', baseState({
      openTickets: [ticket('t1', '修复登录')],
      pendingRulings: [ruling('r1')],
    }))
    expect(busy).toBeDefined()
    expect(busy!.text).toContain('1 个')
    expect(busy!.text).toContain('1 项')
  })

  it('handles pure status queries with exact counts and active ticket titles', () => {
    const empty = trySecretaryFastReply('现在有工单吗', baseState())
    expect(empty).toMatchObject({ intent: 'status', expression: 'happy' })
    expect(empty!.text).toContain('0 个')

    const active = trySecretaryFastReply('进度怎么样？', baseState({
      openTickets: [ticket('t1', '修复回调超时'), ticket('t2', '补齐单测', 'person')],
      pendingRulings: [],
    }))
    expect(active).toMatchObject({ intent: 'status', expression: 'neutral' })
    expect(active!.text).toContain('1 个在跑')
    expect(active!.text).toContain('修复回调超时')

    const urgent = trySecretaryFastReply('查一下待办', baseState({
      openTickets: [ticket('t1', '修复回调超时')],
      pendingRulings: [ruling('r1')],
    }))
    expect(urgent).toMatchObject({ intent: 'status', expression: 'concerned' })
    expect(urgent!.text).toContain('1 项待拍板')
  })

  it('refuses compound, task, memory, and identity utterances so LLM handles them', () => {
    for (const msg of [
      '你好，帮我查一下登录超时',
      '你好秘书，记住以后先给结论',
      '你是谁',
      '帮我排查支付回调',
    ]) {
      expect(trySecretaryFastReply(msg, baseState())).toBeUndefined()
    }
  })

  it('builds grounded L1 instantAck for memory, status, action, and general utterances', () => {
    expect(hasMemoryIntent('你记得上次我说过的偏好吗')).toBe(true)
    expect(buildInstantAck('你记得上次我说过的偏好吗', { ...baseState(), memoryHits: 2 })).toContain('命中 2 条相关记录')
    expect(buildInstantAck('帮我查一下当前工单进度卡在哪里', {
      ...baseState({ openTickets: [ticket('t1', '修日志')], pendingRulings: [ruling('r1')] }),
    })).toContain('1 个在跑工单、1 项待拍板')
    expect(buildInstantAck('帮我修复这个构建失败的问题', {
      ...baseState({
        workspaces: [
          { id: 'ws1', repository: '/srv/a', baseBranch: 'main', branchPrefix: 'a/', isolation: 'I3' },
          { id: 'ws2', repository: '/srv/b', baseBranch: 'main', branchPrefix: 'b/', isolation: 'I3' },
        ],
      }),
    })).toContain('2 个工作区')
    expect(buildInstantAck('你是谁', baseState())).toBe('收到，正在整理回复…')
    expect(buildInstantAck('帮我修一下构建脚本', baseState({ workspaces: [] }))).toContain('1 个工作区')
  })
})
