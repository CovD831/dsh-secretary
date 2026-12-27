/** 原生内置蜂群编排引擎：复用 DirectThreadManager 长会话、#seq 共享看板、@mention 门铃、防死循环熔断与零 Token 停滞巡检。 */
import { randomUUID } from 'node:crypto'
import type { DirectTurnOutcome, ThreadRecord, ThreadTurnOrigin } from '../direct-threads/types.ts'
import { cleanupWorktreeTask } from '../worktree-delivery.ts'
import {
  buildStallAlertText, buildSwarmTurnPrompt, buildWakeTimelineText, DEFAULT_STALL_THRESHOLD_MS, evaluateStallCandidate,
  extractBoardMessages, hasDoneTag, hasStatusTag, parseCitedSeqs, parseMentions, parseMemberSpec, scrubBoardText,
  threadAsTask, toSwarmMemberRecord, validateSwarmInput, type ParsedMemberSpec,
} from './helpers.ts'
import { SwarmStore } from './store.ts'
import type {
  CreateSwarmInput, CreateSwarmMemberInput, SwarmMember, SwarmOrchestratorDeps,
  SwarmPost, SwarmRecord, SwarmSummaryView, UpdateSwarmStatusInput,
} from './types.ts'

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })

export class SwarmOrchestrator {
  readonly store: SwarmStore
  private readonly now: () => Date
  private readonly stallThresholdMs: number
  private readonly toolPostedTurns = new Set<string>()
  private closed = false

  constructor(private readonly deps: SwarmOrchestratorDeps) {
    this.now = deps.now ?? (() => new Date())
    this.stallThresholdMs = deps.stallThresholdMs ?? DEFAULT_STALL_THRESHOLD_MS
    this.store = new SwarmStore(deps.store, this.now)
    this.store.reconcileWorkingOnBoot()
  }

  private appendSpine(swarmId: string, type: `${string}.${string}`, payload: Record<string, unknown>): void {
    this.deps.appender.append({ id: `sw:${swarmId}:${type}:${randomUUID().slice(0, 8)}`, at: this.now().toISOString(), stream: `swarm:${swarmId}`, type, source: { kind: 'system', ref: 'swarm-orchestrator' }, evidence: [], taint: 'trusted', payload })
  }
  private emitSwarmUpdated(swarmId: string): SwarmSummaryView {
    const view = this.store.getSummaryView(swarmId)
    if (!view) throw httpErr(404, `未找到蜂群: ${swarmId}`)
    this.deps.bus.emit('swarm.updated', view, this.now().toISOString())
    return view
  }

  private spawnMemberThread(swarmId: string, title: string, workspaceId: string, s: ParsedMemberSpec): Promise<ThreadRecord> {
    return this.deps.threads.create({
      title: `@${s.name} · ${title.slice(0, 32)}`, workspaceId, harness: s.harness,
      provider: s.provider, model: s.model, editMode: s.editMode, swarm: { swarmId, memberName: s.name, role: s.role },
    })
  }
  private saveNewMember(swarmId: string, s: ParsedMemberSpec, th: ThreadRecord, at: string): SwarmMember {
    return this.store.upsertMember(toSwarmMemberRecord(swarmId, s, th, at))
  }
  private appendBriefPost(swarmId: string, s: ParsedMemberSpec): SwarmPost {
    const text = scrubBoardText(`@${s.name} [brief] ${s.brief}`)
    const { post } = this.store.appendPost(swarmId, { channel: 'general', sender: 'coordinator', text, mentions: [s.name], createdAt: this.now().toISOString() })
    this.appendSpine(swarmId, 'swarm.posted', { swarmId, seq: post.seq, sender: post.sender, text, mentions: post.mentions })
    return post
  }
  listSwarms(): SwarmSummaryView[] { return this.store.listSummaryViews() }
  getSwarm(id: string, opts?: { readonly sinceSeq?: number; readonly limit?: number }) {
    const swarm = this.store.getSummaryView(id); if (!swarm) throw httpErr(404, `未找到蜂群: ${id}`)
    return { swarm, posts: this.store.listPosts(id, opts) }
  }
  isSwarmThread(threadId: string): boolean { return Boolean(this.store.getMemberByThreadId(threadId)) }

  async createSwarm(input: CreateSwarmInput): Promise<{ readonly swarm: SwarmSummaryView; readonly posts: SwarmPost[] }> {
    const { title, workspaceId, specs, maxAutoTurns } = validateSwarmInput(input, this.deps.getSettings().workspaces)
    const ws = this.deps.getSettings().workspaces.find(w => w.id === workspaceId)!
    const swarmId = `sw-${randomUUID().slice(0, 10)}`, nowIso = this.now().toISOString()
    const createdThreads: ThreadRecord[] = []
    try {
      for (const s of specs) createdThreads.push(await this.spawnMemberThread(swarmId, title, workspaceId, s))
    } catch (err) {
      for (const th of createdThreads) {
        if (th.editMode === 'worktree') await cleanupWorktreeTask(threadAsTask(th), ws, true).catch(() => undefined)
        await this.deps.threads.delete(th.id).catch(() => undefined)
      }
      throw err
    }

    const rec: SwarmRecord = {
      id: swarmId, title, workspaceId, ...(input.goal?.trim() ? { goal: input.goal.trim() } : {}),
      status: 'active', headSeq: 0, autoTurnsSinceHuman: 0, maxAutoTurns, createdAt: nowIso, updatedAt: nowIso,
    }
    this.store.upsertSwarm(rec)
    specs.forEach((s, i) => this.saveNewMember(swarmId, s, createdThreads[i]!, nowIso))
    this.appendSpine(swarmId, 'swarm.created', { swarmId, title, workspaceId, members: specs.map(s => ({ name: s.name, role: s.role, harness: s.harness })) })

    const posts = specs.map(s => this.appendBriefPost(swarmId, s))
    const headSeq = posts.at(-1)?.seq ?? 0
    for (const s of specs) if (!s.wakeOnStart) {
      const cur = this.store.getMember(swarmId, s.name)!
      this.store.upsertMember({ ...cur, lastReadSeq: headSeq, updatedAt: this.now().toISOString() })
    }
    const summary = this.emitSwarmUpdated(swarmId)
    for (const p of posts) this.deps.bus.emit('swarm.posted', { swarmId, post: p, swarm: summary }, p.createdAt)
    for (const s of specs) if (s.wakeOnStart) void this.dispatchWake(swarmId, s.name)
    return { swarm: this.store.getSummaryView(swarmId) ?? summary, posts }
  }

  async addMember(swarmId: string, input: CreateSwarmMemberInput): Promise<{ readonly swarm: SwarmSummaryView; readonly member: SwarmMember }> {
    const swarm = this.store.getSwarm(swarmId)
    if (!swarm) throw httpErr(404, `未找到蜂群: ${swarmId}`)
    if (swarm.status === 'completed') throw httpErr(409, '蜂群已结项，无法增派成员')
    const spec = parseMemberSpec(input)
    if (this.store.getMember(swarmId, spec.name)) throw httpErr(409, `蜂群内已存在成员 @${spec.name}`)
    if (!this.deps.getSettings().workspaces.find(w => w.id === swarm.workspaceId)) throw httpErr(400, `找不到工作区: ${swarm.workspaceId}`)

    const th = await this.spawnMemberThread(swarmId, swarm.title, swarm.workspaceId, spec)
    let member = this.saveNewMember(swarmId, spec, th, this.now().toISOString())
    this.appendSpine(swarmId, 'swarm.member_added', { swarmId, name: spec.name, role: spec.role, harness: spec.harness, threadId: th.id })
    const post = this.appendBriefPost(swarmId, spec)
    if (!spec.wakeOnStart) member = this.store.upsertMember({ ...member, lastReadSeq: post.seq, updatedAt: this.now().toISOString() })
    const summary = this.emitSwarmUpdated(swarmId)
    this.deps.bus.emit('swarm.posted', { swarmId, post, swarm: summary }, post.createdAt)
    if (spec.wakeOnStart && swarm.status === 'active') await this.dispatchWake(swarmId, spec.name)
    return { swarm: this.store.getSummaryView(swarmId) ?? summary, member: this.store.getMember(swarmId, spec.name) ?? member }
  }

  private async cleanupMemberWorktree(member: SwarmMember, workspaceId: string): Promise<void> {
    if (member.editMode !== 'worktree') return
    const th = this.deps.threads.get(member.threadId), ws = this.deps.getSettings().workspaces.find(w => w.id === workspaceId)
    if (!th || !ws || th.worktreeCleanedAt) return
    await cleanupWorktreeTask(threadAsTask(th), ws, true).catch(() => undefined)
    this.deps.threads.emitUpdated({ ...th, worktreeCleanedAt: this.now().toISOString() })
  }

  async killMember(swarmId: string, name: string, cleanupWorktree = true): Promise<{ readonly ok: true; readonly swarm: SwarmSummaryView }> {
    const swarm = this.store.getSwarm(swarmId)
    if (!swarm) throw httpErr(404, `未找到蜂群: ${swarmId}`)
    const member = this.store.getMember(swarmId, name.trim())
    if (!member) throw httpErr(404, `未找到成员: @${name}`)
    if (member.state !== 'killed') {
      this.store.upsertMember({ ...member, state: 'killed', pendingWake: false, killedAt: this.now().toISOString(), updatedAt: this.now().toISOString() })
      await this.deps.threads.abort(member.threadId).catch(() => undefined)
      this.appendSpine(swarmId, 'swarm.status_changed', { swarmId, memberName: member.name, memberState: 'killed' })
    }
    if (cleanupWorktree) await this.cleanupMemberWorktree(member, swarm.workspaceId)
    return { ok: true, swarm: this.emitSwarmUpdated(swarmId) }
  }

  async postToBoard(swarmId: string, input: { readonly text: string; readonly channel?: string; readonly sender?: string; readonly isStall?: boolean; readonly isStatus?: boolean }): Promise<{ readonly post: SwarmPost; readonly swarm: SwarmSummaryView }> {
    const cur = this.store.getSwarm(swarmId)
    if (!cur) throw httpErr(404, `未找到蜂群: ${swarmId}`)
    const cleanText = scrubBoardText(typeof input.text === 'string' ? input.text : '')
    if (!cleanText) throw httpErr(400, '看板消息不能为空')
    const sender = input.sender?.trim() || 'boss', isHuman = sender === 'boss' || sender === 'coordinator'
    const members = this.store.listMembers(swarmId)
    const mentions = parseMentions(cleanText, new Set(members.filter(m => m.state !== 'killed').map(m => m.name)))
    const isDone = hasDoneTag(cleanText), isStatus = !isDone && Boolean(input.isStatus || hasStatusTag(cleanText)), nowIso = this.now().toISOString()
    const { post, swarm: afterAppend } = this.store.appendPost(swarmId, {
      channel: input.channel?.trim() || 'general', sender, text: cleanText, mentions,
      ...(isDone ? { isDone: true } : {}), ...(isStatus ? { isStatus: true } : {}), ...(input.isStall ? { isStall: true } : {}), createdAt: nowIso,
    })
    let nextSwarm = afterAppend
    if (isHuman) {
      nextSwarm = this.store.upsertSwarm({ ...afterAppend, autoTurnsSinceHuman: 0, ...(afterAppend.status === 'paused' ? { status: 'active' } : {}), updatedAt: nowIso })
    } else {
      const sm = members.find(m => m.name === sender)
      if (sm) this.store.upsertMember({ ...sm, lastPostSeq: post.seq, stallNudges: 0, updatedAt: nowIso })
    }
    this.appendSpine(swarmId, 'swarm.posted', { swarmId, seq: post.seq, sender, mentions, ...(isDone ? { isDone: true } : {}), ...(isStatus ? { isStatus: true } : {}), ...(input.isStall ? { isStall: true } : {}), text: cleanText })
    let summary = this.emitSwarmUpdated(swarmId)
    this.deps.bus.emit('swarm.posted', { swarmId, post, swarm: summary }, nowIso)

    if (!isHuman && !isStatus && (mentions.includes('coordinator') || (isDone && (mentions.includes('boss') || mentions.length === 0)))) {
      this.deps.appendFeed({
        id: `sw-feed-${swarmId}-${post.seq}`, at: nowIso, role: 'system', kind: 'delivery',
        text: `【蜂群进展】${nextSwarm.title} · @${sender} (#${post.seq})：${cleanText.slice(0, 220)}`, meta: { swarmId, seq: post.seq, sender, isDone },
      })
    }
    if (nextSwarm.status === 'active' && !this.closed && !isStatus) {
      const targets = mentions.includes('all') ? members.filter(m => m.state !== 'killed' && m.name !== sender) : members.filter(m => m.state !== 'killed' && m.name !== sender && mentions.includes(m.name))
      for (const t of targets) await this.tryWakeMember(swarmId, t.name, isHuman ? 'human' : 'agent')
      summary = this.store.getSummaryView(swarmId) ?? summary
    }
    return { post, swarm: summary }
  }

  private async tryWakeMember(swarmId: string, memberName: string, triggeredBy: 'human' | 'agent'): Promise<void> {
    const swarm = this.store.getSwarm(swarmId), member = this.store.getMember(swarmId, memberName)
    if (!swarm || swarm.status !== 'active' || !member || member.state === 'killed' || this.closed) return
    if (member.state === 'working') {
      if (!member.pendingWake) { this.store.upsertMember({ ...member, pendingWake: true, updatedAt: this.now().toISOString() }); this.emitSwarmUpdated(swarmId) }
      return
    }
    if (triggeredBy === 'agent') {
      if (swarm.autoTurnsSinceHuman >= swarm.maxAutoTurns) {
        this.store.upsertMember({ ...member, pendingWake: true, updatedAt: this.now().toISOString() })
        await this.tripCircuitBreaker(swarmId); return
      }
      this.store.upsertSwarm({ ...swarm, autoTurnsSinceHuman: swarm.autoTurnsSinceHuman + 1, updatedAt: this.now().toISOString() })
    }
    await this.dispatchWake(swarmId, memberName)
  }

  private async tripCircuitBreaker(swarmId: string): Promise<void> {
    const cur = this.store.getSwarm(swarmId)
    if (!cur || cur.status !== 'active') return
    const nowIso = this.now().toISOString(), text = '[paused] 已达连续自动交接上限，等待老板或总控确认继续'
    this.store.upsertSwarm({ ...cur, status: 'paused', updatedAt: nowIso })
    this.appendSpine(swarmId, 'swarm.status_changed', { swarmId, status: 'paused', reason: 'max_auto_turns' })
    const { post } = this.store.appendPost(swarmId, { channel: 'general', sender: 'system', text, mentions: [], createdAt: nowIso })
    this.appendSpine(swarmId, 'swarm.posted', { swarmId, seq: post.seq, sender: 'system', text, mentions: [] })
    const summary = this.emitSwarmUpdated(swarmId)
    this.deps.bus.emit('swarm.posted', { swarmId, post, swarm: summary }, nowIso)
  }

  private async dispatchWake(swarmId: string, memberName: string): Promise<void> {
    const member = this.store.getMember(swarmId, memberName)
    if (!member || member.state !== 'waiting' || this.closed) return
    const unread = this.store.listPosts(swarmId, { sinceSeq: member.lastReadSeq, limit: 100 })
    const wakeText = buildWakeTimelineText(member, unread)
    this.store.upsertMember({ ...member, state: 'working', pendingWake: false, updatedAt: this.now().toISOString() })
    this.emitSwarmUpdated(swarmId)
    try { await this.deps.threads.sendMessage(member.threadId, { text: wakeText, delivery: 'queue', origin: 'swarm' }) }
    catch (err) {
      const fresh = this.store.getMember(swarmId, memberName)
      if (fresh?.state === 'working') { this.store.upsertMember({ ...fresh, state: 'waiting', updatedAt: this.now().toISOString() }); this.emitSwarmUpdated(swarmId) }
      this.deps.appendFeed({ id: `sw-err-${swarmId}-${Date.now()}`, at: this.now().toISOString(), role: 'system', kind: 'delivery', text: `【蜂群异常】@${memberName} 唤醒失败：${err instanceof Error ? err.message : String(err)}`, meta: { swarmId, memberName } })
    }
  }

  prepareTurn(rec: ThreadRecord, text: string, origin: ThreadTurnOrigin): { readonly rec: ThreadRecord; readonly prompt: string } {
    this.toolPostedTurns.delete(rec.id)
    if (origin !== 'swarm' || !rec.swarm) return { rec, prompt: text }
    const swarm = this.store.getSwarm(rec.swarm.swarmId), member = this.store.getMember(rec.swarm.swarmId, rec.swarm.memberName)
    if (!swarm || !member) return { rec, prompt: text }
    const members = this.store.listMembers(swarm.id), unread = this.store.listPosts(swarm.id, { sinceSeq: member.lastReadSeq, limit: 100 })
    const unreadSeqs = new Set(unread.map(p => p.seq))
    const cited = this.store.getPostsBySeqs(swarm.id, unread.flatMap(p => parseCitedSeqs(p.text)).filter(n => !unreadSeqs.has(n)))
    const prompt = buildSwarmTurnPrompt({ swarm, member, members, unread, cited, userText: text })
    const nextReadSeq = unread.at(-1)?.seq ?? swarm.headSeq
    if (nextReadSeq > member.lastReadSeq) this.store.upsertMember({ ...member, lastReadSeq: nextReadSeq, updatedAt: this.now().toISOString() })
    return { rec, prompt }
  }

  async postFromWorkerTool(threadId: string, text: string, channel?: string, isStatus?: boolean) {
    const member = this.store.getMemberByThreadId(threadId)
    if (!member) return { ok: false, error: '当前线程不属于任何蜂群' }
    if (member.state === 'killed') return { ok: false, error: '当前成员已被撤除' }
    this.toolPostedTurns.add(threadId)
    const res = await this.postToBoard(member.swarmId, { text, channel, sender: member.name, ...(isStatus ? { isStatus: true } : {}) })
    return { ok: true, seq: res.post.seq, mentions: res.post.mentions }
  }

  readFromWorkerTool(threadId: string, opts?: { readonly since?: number; readonly seqs?: readonly number[]; readonly limit?: number }) {
    const member = this.store.getMemberByThreadId(threadId)
    if (!member) return { ok: false as const, error: '当前线程不属于任何蜂群' }
    const swarm = this.store.getSwarm(member.swarmId)!
    const posts = opts?.seqs?.length ? this.store.getPostsBySeqs(swarm.id, opts.seqs) : this.store.listPosts(swarm.id, { sinceSeq: opts?.since, limit: Math.min(50, opts?.limit ?? 20) })
    return { ok: true as const, swarmId: swarm.id, headSeq: swarm.headSeq, posts }
  }

  async onThreadTurnEnded(rec: ThreadRecord, outcome: DirectTurnOutcome): Promise<void> {
    const didToolPost = this.toolPostedTurns.delete(rec.id)
    if (this.closed || !rec.swarm || outcome.origin !== 'swarm') return
    const member = this.store.getMember(rec.swarm.swarmId, rec.swarm.memberName)
    if (!member || member.state === 'killed') return
    this.store.upsertMember({ ...member, state: 'waiting', updatedAt: this.now().toISOString() })
    if (!didToolPost && !outcome.aborted && !outcome.error) {
      const validNames = new Set(this.store.listMembers(member.swarmId).filter(m => m.state !== 'killed').map(m => m.name))
      for (const msg of extractBoardMessages(outcome.assistantText, validNames)) await this.postToBoard(member.swarmId, { text: msg, sender: member.name })
    }
    const freshSwarm = this.store.getSwarm(member.swarmId), freshMember = this.store.getMember(member.swarmId, member.name)
    if (!freshSwarm || !freshMember || freshMember.state !== 'waiting') return
    if (freshSwarm.status === 'active') {
      const unreadMentions = this.store.listPosts(freshSwarm.id, { sinceSeq: freshMember.lastReadSeq, limit: 100 })
        .filter(p => p.sender !== freshMember.name && (p.mentions.includes(freshMember.name) || p.mentions.includes('all')))
      if (freshMember.pendingWake || unreadMentions.length > 0) {
        this.store.upsertMember({ ...freshMember, pendingWake: false, updatedAt: this.now().toISOString() })
        await this.tryWakeMember(freshSwarm.id, freshMember.name, unreadMentions.some(p => p.sender === 'boss' || p.sender === 'coordinator') ? 'human' : 'agent')
        return
      }
    }
    this.emitSwarmUpdated(freshSwarm.id)
  }

  async updateStatus(swarmId: string, input: UpdateSwarmStatusInput): Promise<SwarmSummaryView> {
    const cur = this.store.getSwarm(swarmId); if (!cur) throw httpErr(404, `未找到蜂群: ${swarmId}`)
    const nowIso = this.now().toISOString()
    if (input.action === 'pause' || input.action === 'resume') {
      if (cur.status === 'completed') throw httpErr(409, '蜂群已结项，无法暂停或恢复')
      const nextStatus = input.action === 'pause' ? 'paused' : 'active'
      this.store.upsertSwarm({ ...cur, status: nextStatus, ...(nextStatus === 'active' ? { autoTurnsSinceHuman: 0 } : {}), updatedAt: nowIso })
      this.appendSpine(swarmId, 'swarm.status_changed', { swarmId, status: nextStatus, ...(nextStatus === 'active' ? { resumed: true } : {}) })
      const summary = this.emitSwarmUpdated(swarmId)
      if (nextStatus === 'active') for (const m of this.store.listMembers(swarmId)) if (m.state === 'waiting' && m.pendingWake) await this.dispatchWake(swarmId, m.name)
      return this.store.getSummaryView(swarmId) ?? summary
    }
    if (input.action !== 'complete') throw httpErr(400, `非法状态操作: ${String(input.action)}`)
    this.store.upsertSwarm({ ...cur, status: 'completed', ...(input.summary?.trim() ? { completedSummary: input.summary.trim() } : {}), updatedAt: nowIso })
    for (const m of this.store.listMembers(swarmId)) {
      if (m.state !== 'killed') this.store.upsertMember({ ...m, state: 'waiting', pendingWake: false, updatedAt: nowIso })
      if (m.state === 'working') await this.deps.threads.abort(m.threadId).catch(() => undefined)
      if (input.cleanupWorktrees) await this.cleanupMemberWorktree(m, cur.workspaceId)
    }
    this.appendSpine(swarmId, 'swarm.status_changed', { swarmId, status: 'completed', ...(input.summary?.trim() ? { summary: input.summary.trim() } : {}) })
    return this.emitSwarmUpdated(swarmId)
  }

  async tickStallMonitor(nowOverride?: Date): Promise<void> {
    if (this.closed) return
    const nowMs = (nowOverride ?? this.now()).getTime()
    for (const swarm of this.store.listSwarms()) {
      if (swarm.status !== 'active') continue
      const members = this.store.listMembers(swarm.id)
      const evalRes = evaluateStallCandidate({ swarm, members, posts: this.store.listPosts(swarm.id, { sinceSeq: 0, limit: 200 }), nowMs, stallThresholdMs: this.stallThresholdMs, hasPendingHumanHold: members.some(m => m.state !== 'killed' && this.deps.threads.get(m.threadId)?.status === 'waiting_approval') })
      if (!evalRes) continue
      if (evalRes.kind === 'nudge') {
        this.store.upsertMember({ ...evalRes.member, stallNudges: (evalRes.member.stallNudges ?? 0) + 1, updatedAt: new Date(nowMs).toISOString() })
        await this.postToBoard(swarm.id, { sender: 'monitor', isStall: true, text: `[stall] @${evalRes.member.name} #${evalRes.unansweredSeq} 尚未回复，请处理并回帖` })
      } else {
        const nowIso = new Date(nowMs).toISOString()
        this.store.upsertSwarm({ ...swarm, status: 'paused', updatedAt: nowIso })
        this.appendSpine(swarm.id, 'swarm.status_changed', { swarmId: swarm.id, status: 'paused', reason: evalRes.kind })
        this.emitSwarmUpdated(swarm.id)
        this.deps.appendFeed({ id: `sw-stall-${swarm.id}-${nowMs}`, at: nowIso, role: 'system', kind: 'delivery', text: buildStallAlertText(swarm.title, evalRes), meta: { swarmId: swarm.id, reason: evalRes.kind } })
      }
    }
  }

  close(): void { this.closed = true; this.toolPostedTurns.clear() }
}
