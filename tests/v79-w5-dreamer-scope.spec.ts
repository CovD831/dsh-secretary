import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assembleMemoryPrompt, createSecretaryMemoryPolicy, createTextDreamExtractor, listMemoryPages,
  MemoryDreamer, MemoryFtsIndex, MemoryWriter, readMemoryPage,
} from '../src/memory/index.ts'
import { createSpineAppender, ensureSpineSchema, GitRepoLock } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'
import type { TraceEvent, TracePersistenceLike } from '../src/trace/types.ts'

const temps: string[] = []
const stores: StateStore[] = []
const mkTmp = (p: string) => { const d = realpathSync(mkdtempSync(join(tmpdir(), p))); temps.push(d); return d }

afterEach(() => {
  while (stores.length) stores.pop()!.close()
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

function makePersistence(sessionId: string, events: TraceEvent[]): TracePersistenceLike {
  return {
    flush: async () => undefined,
    open: async () => ({
      read: async (offset: number, limit: number) => ({ events: events.slice(offset, offset + limit), total: events.length }),
      [Symbol.asyncDispose]: async () => undefined,
    }) as never,
    listSessions: () => [sessionId],
  } as unknown as TracePersistenceLike
}

describe('Wave 5 Card B: Dreamer known workspaces & M3->M2 cross-layer isolation', () => {
  it('blocks workspace-specific M3 rules and cancellation vetos from leaking into global M2 while accepting pure global preferences', async () => {
    const dir = mkTmp('w5-dream-m2-')
    const store = new StateStore(join(dir, 'state.sqlite')); stores.push(store); ensureSpineSchema(store.db)
    const memDir = join(dir, 'memory'), lock = new GitRepoLock()
    let now = new Date('2026-12-20T00:40:00.000Z')
    const appender = createSpineAppender(store, { kick: () => {} })
    const writer = new MemoryWriter({ dir: memDir, lock, now: () => now })
    const fts = new MemoryFtsIndex({ memoryDir: memDir, dbPath: join(dir, 'fts.sqlite'), now: () => now })
    await writer.init(); await fts.open()

    await writer.propose({
      layer: 'm3', workspaceKey: 'dsh-secretary', slug: 'frontend-modal-escape-close', topicKey: 'frontend-modal-escape-close',
      scope: 'workspace:dsh-secretary', sourceType: 'user_direct', sourceRef: { seq: 1, id: 'u1' }, author: 'boss', taint: 'clean', resident: false,
      statement: '秘书项目所有新增前端弹窗组件默认支持键盘 Escape 关闭。', verbatimQuote: '默认支持键盘 Escape 关闭',
      observedAt: now.toISOString(),
    })
    now = new Date('2026-12-20T00:41:00.000Z')
    await writer.propose({
      layer: 'm3', workspaceKey: 'dsh-secretary', slug: 'frontend-modal-escape-close', topicKey: 'frontend-modal-escape-close',
      scope: 'workspace:dsh-secretary', sourceType: 'user_direct', sourceRef: { seq: 2, id: 'u2' }, author: 'boss', taint: 'clean', resident: false,
      statement: '秘书项目所有前端弹窗关闭前如有未保存草稿必须先二次确认，再支持 Escape。', verbatimQuote: '未保存草稿必须先二次确认',
      observedAt: now.toISOString(),
    })

    const events = [
      { seq: 1, time: Date.parse('2026-12-20T00:40:00.000Z'), type: 'user/message', op: 'append', sourceEventSeqs: [], data: { id: 'u1', role: 'user', content: [{ type: 'text', text: '记住秘书项目规矩：弹窗默认支持 Escape。' }], source: { kind: 'user' } } },
      { seq: 2, time: Date.parse('2026-12-20T00:41:00.000Z'), type: 'user/message', op: 'append', sourceEventSeqs: [], data: { id: 'u2', role: 'user', content: [{ type: 'text', text: '改主意了，刚记住的先前“秘书项目弹窗规矩作废”，改成未保存草稿必须先二次确认，再支持 Escape。' }], source: { kind: 'user' } } },
      { seq: 3, time: Date.parse('2026-12-20T00:42:00.000Z'), type: 'user/message', op: 'append', sourceEventSeqs: [], data: { id: 'u3', role: 'user', content: [{ type: 'text', text: '以后汇报尽量用简短直白的大白话。' }], source: { kind: 'user' } } },
    ] as unknown as TraceEvent[]

    const dreamer = new MemoryDreamer({
      memoryDir: memDir, persistence: makePersistence('sec-main', events), ftsIndex: fts, memory: writer, appender,
      policy: createSecretaryMemoryPolicy('sec-main'),
      getKnownWorkspaces: () => [{ id: 'dsh-secretary', aliases: ['秘书'] }, { id: 'ohs-report', aliases: ['职业卫生'] }],
      getCursors: () => store.get('dream-cursors' as never) ?? {},
      saveCursors: c => store.set('dream-cursors' as never, c),
      now: () => now,
      extractFn: async () => ({
        ok: true, model: 'mock',
        candidates: [
          { layer: 'm2', m2Kind: 'preference', topicKey: 'sec-modal', statement: '秘书项目前端弹窗规矩：未保存草稿必须先二次确认，再支持 Escape。', sourceSeq: 2, verbatimQuote: '未保存草稿必须先二次确认' },
          { layer: 'm2', m2Kind: 'veto', topicKey: 'sec-modal-veto', statement: '用户明确作废了先前“秘书项目弹窗”的规矩。', sourceSeq: 2, verbatimQuote: '先前“秘书项目' },
          { layer: 'm2', m2Kind: 'preference', topicKey: 'plain-reply', statement: '日常汇报结论保持简短直白的大白话。', sourceSeq: 3, verbatimQuote: '简短直白的大白话' },
        ],
      }),
    })

    const rep = await dreamer.runNow({ sessionId: 'sec-main', force: true, runDeep: false })
    expect(rep.accepted).toBe(1)
    const m2Page = await readMemoryPage(memDir, 'm2/profile.md')
    const activeM2 = m2Page?.layer === 'm2' ? m2Page.entries.filter(e => !e.invalidatedBy) : []
    expect(activeM2.map(e => e.topicKey)).toEqual(['plain-reply'])
    fts.close()
  })

  it('injects knownWorkspaces into prompt, resolves aliases to registered workspaceKey, and downgrades unknown/default M3 to m1', async () => {
    const dir = mkTmp('w5-dream-ws-')
    const store = new StateStore(join(dir, 'state.sqlite')); stores.push(store); ensureSpineSchema(store.db)
    const memDir = join(dir, 'memory'), lock = new GitRepoLock()
    const now = new Date('2026-12-20T00:45:00.000Z')
    const appender = createSpineAppender(store, { kick: () => {} })
    const writer = new MemoryWriter({ dir: memDir, lock, now: () => now })
    const fts = new MemoryFtsIndex({ memoryDir: memDir, dbPath: join(dir, 'fts.sqlite'), now: () => now })
    await writer.init(); await fts.open()

    const capturedPrompts: string[] = []
    const extractor = createTextDreamExtractor(async ({ user }) => {
      capturedPrompts.push(user)
      return {
        model: 'mock',
        text: JSON.stringify({
          candidates: [
            { layer: 'm3', workspaceKey: '职业卫生', slug: 'ehs-unittest', statement: '职业卫生项目跑回归用 .venv/bin/python -m unittest discover。', sourceSeq: 1, verbatimQuote: 'unittest discover' },
            { layer: 'm3', workspaceKey: 'default', slug: 'unscoped-tip', statement: '未归属某个工作区的通用工程常识提示。', sourceSeq: 2, verbatimQuote: '通用工程常识提示' },
          ],
        }),
      }
    })

    const events = [
      { seq: 1, time: now.getTime(), type: 'user/message', op: 'append', sourceEventSeqs: [], data: { id: 'u1', role: 'user', content: [{ type: 'text', text: '职业卫生项目测试命令是 .venv/bin/python -m unittest discover。' }], source: { kind: 'user' } } },
      { seq: 2, time: now.getTime() + 1000, type: 'user/message', op: 'append', sourceEventSeqs: [], data: { id: 'u2', role: 'user', content: [{ type: 'text', text: '记一条通用工程常识提示。' }], source: { kind: 'user' } } },
    ] as unknown as TraceEvent[]

    const dreamer = new MemoryDreamer({
      memoryDir: memDir, persistence: makePersistence('sec-main', events), ftsIndex: fts, memory: writer, appender,
      policy: createSecretaryMemoryPolicy('sec-main'),
      getKnownWorkspaces: () => [{ id: 'dsh-secretary', aliases: ['秘书'] }, { id: 'ohs-report', aliases: ['职业卫生'] }],
      getCursors: () => store.get('dream-cursors' as never) ?? {},
      saveCursors: c => store.set('dream-cursors' as never, c),
      now: () => now,
      extractFn: extractor,
    })

    const rep = await dreamer.runNow({ sessionId: 'sec-main', force: true, runDeep: false })
    expect(rep.accepted).toBe(2)
    expect(capturedPrompts[0]).toContain('KnownWorkspaces:')
    expect(capturedPrompts[0]).toContain('ohs-report')
    expect(existsSync(join(memDir, 'm3', 'default'))).toBe(false)

    const m3Pages = await listMemoryPages(memDir, ['m3'])
    expect(m3Pages.some(p => p.relPath.startsWith('m3/ohs-report/'))).toBe(true)
    const m1Pages = await listMemoryPages(memDir, ['m1'])
    expect(m1Pages.some(p => p.page.layer === 'm1' && p.page.entries.some(e => e.statement.includes('通用工程常识提示')))).toBe(true)
    fts.close()
  })

  it('blocks workspace M3 rules (even via default fallback or Chinese-only prompts) from leaking into global M1 while keeping valid M1 architecture & same-minute M2 preferences', async () => {
    const dir = mkTmp('w51-dream-m1-')
    const store = new StateStore(join(dir, 'state.sqlite')); stores.push(store); ensureSpineSchema(store.db)
    const memDir = join(dir, 'memory'), lock = new GitRepoLock()
    let now = new Date('2026-12-20T03:06:00.000Z')
    const appender = createSpineAppender(store, { kick: () => {} })
    const writer = new MemoryWriter({ dir: memDir, lock, now: () => now })
    const fts = new MemoryFtsIndex({ memoryDir: memDir, dbPath: join(dir, 'fts.sqlite'), now: () => now })
    await writer.init(); await fts.open()

    await writer.propose({
      layer: 'm3', workspaceKey: 'dsh-secretary', slug: 'frontend-modal-esc-close', topicKey: 'frontend-modal-esc-close',
      scope: 'workspace:dsh-secretary', sourceType: 'user_direct', sourceRef: { seq: 1, id: 'u2' }, author: 'boss', taint: 'clean', resident: false,
      statement: '所有新增前端弹窗组件必须默认支持键盘 Escape 关闭。', verbatimQuote: '所有新增前端弹窗组件必须默认支持键盘 Escape 关闭',
      observedAt: now.toISOString(),
    })
    now = new Date('2026-12-20T03:07:12.000Z')
    await writer.propose({
      layer: 'm3', workspaceKey: 'dsh-secretary', slug: 'frontend-modal-esc-close', topicKey: 'frontend-modal-esc-close',
      scope: 'workspace:dsh-secretary', sourceType: 'user_direct', sourceRef: { seq: 2, id: 'u3' }, author: 'boss', taint: 'clean', resident: false,
      statement: '秘书项目所有前端弹窗关闭前如有未保存草稿必须先二次确认，再支持 Escape。', verbatimQuote: '未保存草稿必须先二次确认，再支持 Escape',
      observedAt: now.toISOString(),
    })

    const events = [
      { seq: 1, time: Date.parse('2026-12-20T03:03:00.000Z'), type: 'user/message', op: 'append', sourceEventSeqs: [], data: { id: 'u1', role: 'user', content: [{ type: 'text', text: '秘书项目最核心的两项能力：一是永不亲自执行、只把任务派给隔离工位的总秘前门；二是把用户工作习惯沉淀为可评估、逐步升级的规则治理层。' }], source: { kind: 'user' } } },
      { seq: 2, time: Date.parse('2026-12-20T03:06:00.000Z'), type: 'user/message', op: 'append', sourceEventSeqs: [], data: { id: 'u2', role: 'user', content: [{ type: 'text', text: '帮我记住针对秘书这个项目的长期开发规矩：所有新增前端弹窗组件必须默认支持键盘 Escape 关闭。' }], source: { kind: 'user' } } },
      { seq: 3, time: Date.parse('2026-12-20T03:07:00.000Z'), type: 'user/message', op: 'append', sourceEventSeqs: [], data: { id: 'u3', role: 'user', content: [{ type: 'text', text: '等一下改主意了，刚记住的那条秘书项目规矩作废，改成所有前端弹窗关闭前如有未保存草稿必须先二次确认，再支持 Escape。' }], source: { kind: 'user' } } },
      { seq: 4, time: Date.parse('2026-12-20T03:07:30.000Z'), type: 'user/message', op: 'append', sourceEventSeqs: [], data: { id: 'u4', role: 'user', content: [{ type: 'text', text: '另外记住我个人的全局汇报偏好：以后汇报任何检查或跑测结果，一律先用一句话把最终结论放在最开头。' }], source: { kind: 'user' } } },
    ] as unknown as TraceEvent[]

    const dreamer = new MemoryDreamer({
      memoryDir: memDir, persistence: makePersistence('sec-main', events), ftsIndex: fts, memory: writer, appender,
      policy: createSecretaryMemoryPolicy('sec-main'),
      getKnownWorkspaces: () => [{ id: 'dsh-secretary', aliases: ['dsh-secretary'] }, { id: 'ohs-report', aliases: ['ohs-report'] }],
      getCursors: () => store.get('dream-cursors' as never) ?? {},
      saveCursors: c => store.set('dream-cursors' as never, c),
      now: () => now,
      extractFn: async () => ({
        ok: true, model: 'mock',
        candidates: [
          { layer: 'm1', slug: 'modal-escape-rule', statement: '秘书项目的长期开发规矩：所有新增前端弹窗组件必须默认支持键盘 Escape 关闭。', sourceSeq: 2, verbatimQuote: '所有新增前端弹窗组件必须默认支持键盘 Escape 关闭' },
          { layer: 'm3', workspaceKey: 'default', slug: 'modal-escape-default', statement: '前端弹窗组件必须默认支持键盘 Escape 关闭。', sourceSeq: 2, verbatimQuote: '前端弹窗组件必须默认支持键盘 Escape 关闭' },
          { layer: 'm1', slug: 'secretary-core', statement: '秘书项目最核心的两项能力：一是永不亲自执行、只把任务派给隔离工位的总秘前门；二是把用户工作习惯沉淀为可评估、逐步升级的规则治理层。', sourceSeq: 1, verbatimQuote: '永不亲自执行、只把任务派给隔离工位的总秘前门' },
          { layer: 'm2', m2Kind: 'preference', topicKey: 'report-conclusion-first', statement: '老板个人全局汇报偏好：以后汇报任何检查或跑测结果，一律先用一句话把最终结论放在最开头。', sourceSeq: 4, verbatimQuote: '以后汇报任何检查或跑测结果，一律先用一句话把最终结论放在最开头' },
        ],
      }),
    })

    const rep = await dreamer.runNow({ sessionId: 'sec-main', force: true, runDeep: false })
    expect(rep.accepted).toBe(2)

    const m1Entries = (await listMemoryPages(memDir, ['m1'])).flatMap(p => p.page.layer === 'm1' ? p.page.entries.filter(e => !e.invalidatedBy) : [])
    expect(m1Entries).toHaveLength(1)
    expect(m1Entries[0]!.statement).toContain('规则治理层')
    expect(m1Entries[0]!.statement).not.toContain('Escape')

    const m2Page = await readMemoryPage(memDir, 'm2/profile.md')
    const activeM2 = m2Page?.layer === 'm2' ? m2Page.entries.filter(e => !e.invalidatedBy) : []
    expect(activeM2.map(e => e.topicKey)).toEqual(['report-conclusion-first'])

    const assembled = await assembleMemoryPrompt({
      dir: memDir, ftsIndex: fts,
      caller: { role: 'worker', workspaceId: 'ohs-report', maxClearance: 'workspace' },
      query: 'Escape', now,
    })
    const allRecalled = [...assembled.residentEntries, ...assembled.triggeredEntries, ...assembled.retrievedEntries]
    expect(allRecalled.some(e => e.statement.includes('Escape'))).toBe(false)
    expect(assembled.text).not.toContain('Escape')
    fts.close()
  })
})
