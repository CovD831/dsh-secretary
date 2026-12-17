import { createServer, type Server } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  computeFocusBadge, isProposalSnoozed, proposalSnoozeKey, selectVisibleProposal, SNOOZE_MS, snoozeProposal,
} from '../app/src/lib/focus-count.ts'
import type { EvalProposalItem, MemoryAttentionView } from '../app/src/types.ts'
import {
  createSecretaryMemoryPolicy, EpochMemoryInjector, MemoryFtsIndex, MemoryWriter, type RecalledMemorySummary,
} from '../src/memory/index.ts'
import { createSecretaryMemoryExtension } from '../src/runtime/secretary-context.ts'
import { SecretaryHost } from '../src/runtime/secretary-host.ts'
import { createGitShardSink, createSpineAppender, ensureSpineSchema } from '../src/spine/index.ts'
import { StateStore } from '../src/storage/state-store.ts'

const tempDirs: string[] = []
const servers: Server[] = []
afterEach(async () => {
  while (servers.length) {
    const s = servers.pop()!
    s.closeAllConnections?.()
    await new Promise<void>(r => s.close(() => r()))
  }
  while (tempDirs.length) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('v6 Phase 2: honest memory recall whisper, M6 triage & guardrail proposal', () => {
  it('EpochMemoryInjector.prepareTurnDelta populates includedEntries ONLY for triggered/retrieved (never resident), capped at 5 & 80 chars', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-v6-whisper-'))
    tempDirs.push(dir)
    const now = new Date('2026-12-17T12:00:00.000Z')
    const memDir = join(dir, 'memory')
    const store = new StateStore(join(dir, 'state.sqlite'))
    ensureSpineSchema(store.db)
    const sink = createGitShardSink({ dir: memDir })
    const appender = createSpineAppender(store, { kick: () => {} })
    const writer = new MemoryWriter({ dir: memDir, lock: sink.lock, now: () => now })
    const ftsIndex = new MemoryFtsIndex({ memoryDir: memDir, dbPath: join(dir, 'fts.sqlite'), now: () => now })
    const policy = createSecretaryMemoryPolicy('secretary-main')
    const injector = new EpochMemoryInjector({
      memoryDir: memDir, memoryRepoLock: sink.lock, policy, ftsIndex, memory: writer, appender, now: () => now,
    })

    try {
      const emptyDelta = await injector.prepareTurnDelta('deploy')
      expect(emptyDelta.includedEntries).toEqual([])

      await writer.init()
      await ftsIndex.open()
      const ref = appender.append({
        id: 'ev-1', stream: 'session:sec', type: 'trigger.received',
        source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted', payload: {},
      })

      const resWrite = await writer.propose({
        layer: 'm2', scope: 'global', sourceType: 'user_direct', sourceRef: ref, author: 'user',
        statement: 'Always keep deploy notes concise and factual', resident: true,
      })
      if (resWrite.kind !== 'accepted') throw new Error('expected resident write accepted')

      const longStmt = `deploy checklist requires smoke verification ${'x'.repeat(80)}`
      for (let i = 0; i < 3; i++) {
        await writer.propose({
          layer: 'm1', slug: `trig-${i}`, scope: 'global', sourceType: 'user_direct', sourceRef: ref, author: 'user',
          statement: i === 0 ? longStmt : `triggered deploy rule #${i}`,
          triggerKeys: { primary: ['deploy'] },
        })
      }
      for (let i = 0; i < 4; i++) {
        await writer.propose({
          layer: 'm1', slug: `ret-${i}`, scope: 'global', sourceType: 'session', sourceRef: ref, author: 'secretary',
          statement: `retrieved deploy context note #${i}`,
        })
      }
      await ftsIndex.rebuild()
      await injector.refreshResidentCache()

      const delta = await injector.prepareTurnDelta('deploy pipeline check')
      const entries = delta.includedEntries ?? []
      expect(entries).toHaveLength(5)
      expect(entries.some(e => e.id === resWrite.entry.id)).toBe(false)
      expect(entries.filter(e => e.source === 'triggered')).toHaveLength(3)
      expect(entries.filter(e => e.source === 'retrieved')).toHaveLength(2)
      expect(entries[0]!.statement.length).toBeLessThanOrEqual(80)
      expect(entries.every(e => e.layer === 'm1')).toBe(true)
    } finally {
      ftsIndex.close()
      store.close()
    }
  })

  it('computeFocusBadge counts ONLY conflict and ruling M6 attention items (pending/asked)', () => {
    const attention: MemoryAttentionView[] = [
      { id: 'a1', kind: 'conflict', status: 'pending', question: 'conflict 1' },
      { id: 'a2', kind: 'ruling', status: 'asked', question: 'ruling 1' },
      { id: 'a3', kind: 'verification', status: 'pending', question: 'verify 1' },
      { id: 'a4', kind: 'deposit-proposal', status: 'pending', question: 'deposit 1' },
      { id: 'a5', kind: 'conflict', status: 'approved', question: 'resolved' },
      { id: 'a6', kind: 'ruling', status: 'dismissed', question: 'dismissed' },
    ]
    const count = computeFocusBadge({ rulings: [], watches: [], threads: [], runs: [], memoryAttention: attention })
    expect(count).toBe(2)
  })

  it('selectVisibleProposal enforces deposit_candidate + evidenceCount >= 3, secBusy hide, and 7-day snooze', () => {
    const mem = new Map<string, string>()
    const storage = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => { mem.set(k, v) },
    }
    const items: EvalProposalItem[] = [
      { kind: 'promote_module', moduleId: 'g1', evidenceCount: 9, summary: 'promote only' },
      { kind: 'deposit_candidate', key: 'low', evidenceCount: 2, summary: 'too few observations' },
      { kind: 'deposit_candidate', key: 'ready-1', evidenceCount: 3, summary: 'repeat rm -rf block' },
      { kind: 'deposit_candidate', key: 'ready-2', evidenceCount: 5, summary: 'second candidate' },
    ]

    expect(selectVisibleProposal(items, true, 1_000_000, storage)).toBeUndefined()
    const picked = selectVisibleProposal(items, false, 1_000_000, storage)
    expect(picked?.key).toBe('ready-1')

    const key = proposalSnoozeKey(picked!)
    snoozeProposal(key, 1_000_000, storage)
    expect(isProposalSnoozed(key, 1_000_000 + SNOOZE_MS - 1, storage)).toBe(true)
    expect(selectVisibleProposal(items, false, 1_000_000 + 60_000, storage)?.key).toBe('ready-2')
    expect(isProposalSnoozed(key, 1_000_000 + SNOOZE_MS + 1, storage)).toBe(false)
    expect(selectVisibleProposal(items, false, 1_000_000 + SNOOZE_MS + 1, storage)?.key).toBe('ready-1')
  })

  it('SecretaryFeed uses honest "参考了" wording (not "已沿用") and restricts whisper to finished secretary messages', () => {
    const feedSrc = readFileSync(join(process.cwd(), 'app/src/components/timeline/SecretaryFeed.tsx'), 'utf8')
    expect(feedSrc).toContain('参考了')
    expect(feedSrc).not.toContain('已沿用')
    expect(feedSrc).toMatch(/entry\.role === 'secretary' && entry\.kind === 'message'.*extractRecalledMemories/)

    const cardSrc = readFileSync(join(process.cwd(), 'app/src/components/dock/FocusMemoryProposalCards.tsx'), 'utf8')
    expect(cardSrc).toContain('检测到记忆冲突，是否采纳新记录？')
    expect(cardSrc).toContain('需要你确认一条规则判断')
    expect(cardSrc).toContain('待核实一条记忆是否仍然准确')
    expect(cardSrc).toContain('我注意到一条可记作长期习惯的规律')
    expect(cardSrc).toContain('要不要把这条反复出现的经验存为自动护栏？先静默观察确认不误拦再自动拦截')
  })

  it('createSecretaryMemoryExtension forwards non-empty includedEntries to onTurnRecall and skips empty/internal notices', async () => {
    const store = new StateStore(':memory:')
    const recalledLog: Array<readonly RecalledMemorySummary[]> = []
    let nextEntries: readonly RecalledMemorySummary[] = [{ id: 'mem-m1-1', layer: 'm1', statement: 'Rule A', source: 'triggered' }]
    try {
      const ext = createSecretaryMemoryExtension({
        epochInjector: {
          residentSection: () => '',
          prepareTurnDelta: async () => ({ text: '[Memory delta]\n- Rule A', includedIds: nextEntries.map(e => e.id), includedEntries: nextEntries, droppedIds: [], timedOut: false, latencyMs: 1 }),
          onCompactionEnded: async () => ({ residentText: '', anchorText: '', epoch: 1 }),
        },
        store,
        tasks: { get: () => undefined, list: () => [] },
        rulings: { list: () => [] },
        waitForPendingDistill: async () => undefined,
        getWorkspaces: () => [],
        getSessionId: () => 's1',
        onTurnRecall: entries => recalledLog.push(entries),
      })
      const handlers = new Map<string, (ev: unknown) => Promise<unknown>>()
      ;(typeof ext === 'function' ? ext : ext.factory)({ on: (n: string, cb: (ev: unknown) => Promise<unknown>) => handlers.set(n, cb) } as never)
      const beforeStart = handlers.get('before_agent_start')!
      await beforeStart({ messageType: 'user', prompt: 'hello' })
      expect(recalledLog).toHaveLength(1)
      expect(recalledLog[0]![0]!.id).toBe('mem-m1-1')
      nextEntries = []
      await beforeStart({ messageType: 'user', prompt: 'hello 2' })
      await beforeStart({ messageType: 'user', prompt: '[系统通知：done]' })
      expect(recalledLog).toHaveLength(1)
    } finally {
      store.close()
    }
  })

  it('SecretaryHost.chat writes meta.recalledMemories for triggered memory and clears it on next turn', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-v6-host-recall-'))
    tempDirs.push(dir)
    const srv = createServer((req, res) => {
      let raw = ''
      req.on('data', c => { raw += c })
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { model?: string }
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        const emit = (delta: Record<string, unknown>, finish: string | null = null) => {
          res.write(`data: ${JSON.stringify({ id: 'm', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
        }
        emit({ role: 'assistant', content: '收到，已确认。' })
        emit({}, 'stop')
        res.write('data: [DONE]\n\n')
        res.end()
      })
    })
    servers.push(srv)
    const port = await new Promise<number>(r => srv.listen(0, '127.0.0.1', () => r((srv.address() as { port: number }).port)))

    const host = await SecretaryHost.create({ stateDir: join(dir, 'state') })
    try {
      host.providers.upsertProvider({ id: 'local', name: 'Local', api: 'openai-completions', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-test-1234', models: [{ id: 'sec-m', name: 'Sec' }] })
      host.updateSettings({ models: { secretary: { provider: 'local', model: 'sec-m' } }, workspaces: [] })
      const ref = host.appender.append({ id: 'ev-host-1', stream: 'session:sec', type: 'trigger.received', source: { kind: 'human', ref: 'boss' }, evidence: [], taint: 'trusted', payload: {} })
      await host.memory.propose({ layer: 'm1', slug: 'deploy-smoke', scope: 'global', sourceType: 'user_direct', sourceRef: ref, author: 'user', statement: 'Deploy requires smoke check', triggerKeys: { primary: ['deploy'] } })
      await host.ftsIndex.rebuild()

      const r1 = await host.chat('check deploy pipeline')
      expect(r1.replyEntry.meta?.recalledMemories).toEqual([
        expect.objectContaining({ layer: 'm1', statement: 'Deploy requires smoke check', source: 'triggered' }),
      ])

      const r2 = await host.chat('hello world')
      expect(r2.replyEntry.meta?.recalledMemories).toBeUndefined()
    } finally {
      await host.close()
    }
  })
})
