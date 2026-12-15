/** 多模型并行赛马调度器：同题多 Worktree 隔离开跑、结构化 Diff/预检/验收横向对比、胜出合入与淘汰清理。 */
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { WorkerHarnessIdSchema, type Settings } from '../../policy.ts'
import type { SpineAppender } from '../../spine/types.ts'
import type { WorkerHarnessId } from '../cli-adapters/types.ts'
import {
  checkMergePreflight, collectStructuredTaskDiff,
  type MergePreflightResult, type StructuredTaskDiff,
} from '../git-delivery-ops.ts'
import type { AcceptanceReport } from '../work-item-acceptance.ts'
import type { TaskRecord } from '../worker-guard.ts'
import { cleanupWorktreeTask, mergeWorktreeTask, type MergeWorktreeOutcome } from '../worktree-delivery.ts'
import type { DirectThreadManager } from './manager.ts'
import type { PersistentThreadController } from './persistent-controller.ts'
import type { ThreadRecord } from './types.ts'

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const EMPTY_DIFF: StructuredTaskDiff = { forkPoint: null, baseBranch: null, totalAdditions: 0, totalDeletions: 0, files: [] }

export interface RaceContenderInput {
  readonly harness: WorkerHarnessId; readonly provider?: string; readonly model?: string
  readonly profileId?: string; readonly effort?: string; readonly label?: string
}

export interface StartRaceInput {
  readonly workspaceId: string; readonly prompt: string; readonly title?: string
  readonly files?: readonly string[]; readonly attachmentIds?: readonly string[]
  readonly persistent?: {
    readonly enabled?: boolean; readonly goal?: string; readonly commands?: readonly string[]
    readonly protectedPaths?: readonly string[]; readonly maxRounds?: number
  }
  readonly contenders: readonly RaceContenderInput[]
}

export interface RaceContenderComparison {
  readonly thread: ThreadRecord; readonly diff: StructuredTaskDiff
  readonly preflight: MergePreflightResult | null; readonly acceptanceReport?: AcceptanceReport
}

export interface RaceCompareResult {
  readonly raceId: string; readonly prompt: string; readonly contenders: readonly RaceContenderComparison[]
}

export interface PickRaceInput {
  readonly winnerThreadId: string; readonly action?: 'merge' | 'keep'; readonly cleanupLosers?: boolean
}

export interface PickRaceResult {
  readonly ok: true; readonly raceId: string; readonly winnerThreadId: string
  readonly merged?: MergeWorktreeOutcome; readonly discardedThreadIds: readonly string[]
}

export interface ThreadRaceManagerDeps {
  readonly appender: SpineAppender; readonly getSettings: () => Settings
  readonly threads: DirectThreadManager; readonly persistent?: PersistentThreadController; readonly now?: () => Date
}

function threadAsTask(th: ThreadRecord): TaskRecord {
  return {
    id: th.id, title: th.title, mode: 'coding', status: th.status === 'running' ? 'running' : 'completed',
    harness: th.harness, workspaceId: th.workspaceId, workDir: th.workDir, editMode: th.editMode,
    branch: th.branch, prompt: '', createdAt: th.createdAt, worktreeMergedAt: th.worktreeMergedAt, worktreeCleanedAt: th.worktreeCleanedAt,
  }
}

export class ThreadRaceManager {
  private readonly now: () => Date

  constructor(private readonly deps: ThreadRaceManagerDeps) {
    this.now = deps.now ?? (() => new Date())
  }

  async startRace(input: StartRaceInput): Promise<{ readonly raceId: string; readonly threads: ThreadRecord[] }> {
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : ''
    if (!prompt) throw httpErr(400, '赛马提示词 prompt 不能为空')
    if (!Array.isArray(input.contenders) || input.contenders.length < 2 || input.contenders.length > 4) {
      throw httpErr(400, '赛马需要 2 到 4 名选手 (contenders)')
    }
    const parsedContenders = input.contenders.map((c, idx) => {
      const h = WorkerHarnessIdSchema.safeParse(c?.harness)
      if (!h.success) throw httpErr(400, `第 ${idx + 1} 位选手执行器 harness 非法`)
      return { ...c, harness: h.data }
    })

    const settings = this.deps.getSettings()
    const wsId = input.workspaceId?.trim()
    const ws = wsId ? settings.workspaces.find(w => w.id === wsId) : undefined
    if (!ws) throw httpErr(400, `找不到已注册工作区: ${wsId || '(空)'}`)

    const raceId = `rc-${randomUUID().slice(0, 10)}`
    const baseTitle = input.title?.trim() || prompt.replace(/\s+/g, ' ').slice(0, 32)
    const labels = parsedContenders.map(c => c.label?.trim() || `${c.harness}${c.model ? `/${c.model}` : ''}`)
    const created: ThreadRecord[] = []
    let withRace: ThreadRecord[] = []
    const wantPersistent = input.persistent?.enabled === true
      || (input.persistent?.enabled !== false && (input.persistent?.commands?.length ?? 0) > 0)
    if (wantPersistent && !this.deps.persistent) throw httpErr(500, '持续模式控制器未就绪')

    try {
      for (let i = 0; i < parsedContenders.length; i++) {
        const c = parsedContenders[i]!, label = labels[i]!
        created.push(await this.deps.threads.create({
          title: `${baseTitle} · ${label}`, workspaceId: ws.id, editMode: 'worktree',
          harness: c.harness, provider: c.provider, model: c.model, profileId: c.profileId, effort: c.effort,
        }))
      }
      const allIds = created.map(t => t.id)
      withRace = created.map((th, i) => this.deps.threads.emitUpdated({
        ...th,
        race: { raceId, label: labels[i]!, prompt, peerThreadIds: allIds.filter(id => id !== th.id), outcome: 'running' },
      }))
      if (wantPersistent) {
        const p = input.persistent!
        const res = await Promise.allSettled(withRace.map(th => this.deps.persistent!.configure(th.id, {
          enabled: true, goal: p.goal?.trim() || prompt,
          ...(p.commands ? { commands: p.commands } : {}),
          ...(p.protectedPaths ? { protectedPaths: p.protectedPaths } : {}),
          ...(p.maxRounds !== undefined ? { maxRounds: p.maxRounds } : {}),
        })))
        const failed = res.find((r): r is PromiseRejectedResult => r.status === 'rejected')
        if (failed) throw failed.reason
      }
    } catch (err) {
      for (const th of created) {
        await cleanupWorktreeTask(threadAsTask(th), ws, true).catch(() => undefined)
        await this.deps.threads.delete(th.id).catch(() => undefined)
      }
      throw err
    }
    const allIds = created.map(t => t.id)

    this.deps.appender.append({
      id: `race:${raceId}:started`, at: this.now().toISOString(),
      stream: `race:${raceId}`, type: 'race.started',
      source: { kind: 'human', ref: 'race-manager' }, evidence: [], taint: 'trusted',
      payload: {
        raceId, workspaceId: ws.id, prompt, threadIds: allIds,
        contenders: withRace.map(t => ({ threadId: t.id, harness: t.harness, model: t.model, label: t.race?.label })),
      },
    })

    await Promise.all(withRace.map(th => this.deps.threads.sendMessage(th.id, {
      text: prompt,
      ...(input.files?.length ? { files: input.files } : {}),
      ...(input.attachmentIds?.length ? { attachmentIds: input.attachmentIds } : {}),
    })))
    return { raceId, threads: withRace.map(th => this.deps.threads.get(th.id) ?? th) }
  }

  async compareRace(raceId: string): Promise<RaceCompareResult> {
    const matched = this.deps.threads.list({ includeArchived: true, limit: 500 })
      .filter(t => t.race?.raceId === raceId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    if (!matched.length) throw httpErr(404, `未找到赛马会话: ${raceId}`)

    const workspaces = this.deps.getSettings().workspaces
    const contenders = await Promise.all(matched.map(async th => {
      const ws = workspaces.find(w => w.id === th.workspaceId)
      const hasDir = Boolean(th.workDir && existsSync(th.workDir))
      const liveWt = hasDir && th.editMode === 'worktree' && Boolean(th.branch) && !th.worktreeMergedAt && !th.worktreeCleanedAt && Boolean(ws)
      const [diff, preflight] = await Promise.all([
        hasDir ? collectStructuredTaskDiff(th.workDir, th.baseBranch).catch(() => EMPTY_DIFF) : Promise.resolve(EMPTY_DIFF),
        liveWt ? checkMergePreflight(threadAsTask(th), ws!).catch(() => null) : Promise.resolve(null),
      ])
      const acceptanceReport = th.persistent?.latestAcceptanceReport
      return { thread: th, diff, preflight, ...(acceptanceReport ? { acceptanceReport } : {}) }
    }))
    return { raceId, prompt: matched[0]!.race!.prompt, contenders }
  }

  async pickWinner(raceId: string, input: PickRaceInput): Promise<PickRaceResult> {
    const matched = this.deps.threads.list({ includeArchived: true, limit: 500 }).filter(t => t.race?.raceId === raceId)
    if (!matched.length) throw httpErr(404, `未找到赛马会话: ${raceId}`)
    const winnerId = input.winnerThreadId?.trim()
    const winner = matched.find(t => t.id === winnerId)
    if (!winner) throw httpErr(400, `线程 ${winnerId || '(空)'} 不属于赛马会话 ${raceId}`)
    if (winner.status === 'running' || winner.status === 'waiting_approval') {
      throw httpErr(409, '请等待胜出选手完成当前回复后再选定')
    }
    if (winner.race?.outcome === 'discarded') throw httpErr(409, '该选手已被淘汰，无法选为胜出')

    const action = input.action === 'keep' ? 'keep' : 'merge'
    let merged: MergeWorktreeOutcome | undefined
    if (action === 'merge') {
      const rep = winner.persistent?.latestAcceptanceReport
      if (winner.persistent?.acceptance && (rep?.overall === 'fail' || (rep?.tamperBlockers?.length ?? 0) > 0)) {
        throw httpErr(409, rep?.tamperBlockers?.length ? `验收文件曾被篡改，禁止合并：${rep.tamperBlockers.join('；')}` : '验收尚未通过，禁止合并到目标分支')
      }
      const ws = this.deps.getSettings().workspaces.find(w => w.id === winner.workspaceId)
      if (!ws) throw httpErr(400, '找不到该线程对应的工作区配置')
      merged = await mergeWorktreeTask(threadAsTask(winner), ws)
    }

    const nowIso = this.now().toISOString()
    const freshWinner = this.deps.threads.get(winner.id) ?? winner
    const nextPersistent = freshWinner.persistent
      ? (() => { const { rest: _r, ...p } = freshWinner.persistent; return action === 'merge' ? { ...p, enabled: false } : p })()
      : undefined
    this.deps.threads.emitUpdated({
      ...freshWinner,
      ...(freshWinner.status === 'resting' && action === 'merge' ? { status: 'idle' as const } : {}),
      ...(nextPersistent ? { persistent: nextPersistent } : {}),
      ...(merged ? { worktreeMergedAt: nowIso, ...(merged.worktreeRemoved ? { worktreeCleanedAt: nowIso } : {}) } : {}),
      race: { ...freshWinner.race!, outcome: 'winner' },
    })

    const discardedThreadIds: string[] = []
    if (input.cleanupLosers !== false) {
      for (const loser of matched) {
        if (loser.id === winner.id) continue
        await this.deps.threads.abort(loser.id).catch(() => false)
        const ws = this.deps.getSettings().workspaces.find(w => w.id === loser.workspaceId)
        if (loser.editMode === 'worktree' && !loser.worktreeMergedAt && !loser.worktreeCleanedAt && ws) {
          await cleanupWorktreeTask(threadAsTask(loser), ws, true).catch(() => undefined)
        }
        const fresh = this.deps.threads.get(loser.id) ?? loser
        this.deps.threads.emitUpdated({
          ...fresh,
          status: fresh.status === 'running' || fresh.status === 'waiting_approval' || fresh.status === 'resting' ? 'idle' : fresh.status,
          archivedAt: fresh.archivedAt ?? nowIso,
          worktreeCleanedAt: fresh.worktreeCleanedAt ?? nowIso,
          race: { ...fresh.race!, outcome: 'discarded' },
        })
        discardedThreadIds.push(loser.id)
      }
    }

    this.deps.appender.append({
      id: `race:${raceId}:picked:${randomUUID().slice(0, 8)}`,
      at: nowIso, stream: `race:${raceId}`, type: 'race.picked',
      source: { kind: 'human', ref: 'race-manager' },
      evidence: merged ? [{ kind: 'commit', ref: merged.mergedCommit }] : [],
      taint: 'trusted',
      payload: {
        raceId, winnerThreadId: winner.id, action,
        ...(merged ? { branch: merged.branch, baseBranch: merged.baseBranch, mergedCommit: merged.mergedCommit } : {}),
        discardedThreadIds,
      },
    })
    return { ok: true, raceId, winnerThreadId: winner.id, ...(merged ? { merged } : {}), discardedThreadIds }
  }
}
