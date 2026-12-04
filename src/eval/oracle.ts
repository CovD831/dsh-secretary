/** 决策模型标准预留口（DecisionOracle）：先以规则+M0 天然落标积累真实样本，后续无缝切入 Jev / OpenJev / Pi classify()。 */
import type { ToolRiskOracle } from '../runtime/worker-guard.ts'
import { calibrateProbability, classifyThresholdBand } from '../rsi/calibration.ts'
import type { TemperatureScaler } from '../rsi/types.ts'
import { KV } from '../kv.ts'
import type { SpineAppender } from '../spine/types.ts'
import type { StateStore } from '../storage/state-store.ts'

export type IntakeTrack = 'direct' | 'readonly' | 'coding'

export interface IntakeRouteDecision {
  readonly choice: IntakeTrack
  readonly confidence: number
  readonly rawScore: number
  readonly source: string
  readonly workspaceId?: string
}

export interface MemoryFilterCandidate {
  readonly id: string
  readonly text: string
  readonly baseScore: number
}

export interface MemoryFilterDecision {
  readonly id: string
  readonly score: number
  readonly keep: boolean
}

export interface DecisionOracle extends ToolRiskOracle {
  routeIntake(input: { readonly text: string; readonly workspaceIds: readonly string[] }): Promise<IntakeRouteDecision>
  filterMemoryRecall(input: { readonly query: string; readonly candidates: readonly MemoryFilterCandidate[] }): Promise<readonly MemoryFilterDecision[]>
}

const CODING_INTENT_RE = /(?:修改|改一下|修复|重构|新增|实现|写一个|删掉|提交|fix|refactor|implement|edit|patch)/i
const READONLY_INTENT_RE = /(?:查看|看一下|查一下|搜一下|搜索|检查|列出|读取|现状|日志|git\s+status|read|grep|inspect|check)/i

export interface RuleDecisionOracleOptions {
  readonly store: StateStore
  readonly appender: SpineAppender
  readonly thresholdBand?: readonly [number, number]
  readonly now?: () => Date
}

/** 阶段一默认决策器：确定性规则 + 已拟合温度缩放 + 三段弃权带，并向 M0 落标供未来 Jev/OpenJev 校准微调。 */
export class RuleDecisionOracle implements DecisionOracle {
  private readonly band: readonly [number, number]
  private readonly now: () => Date
  private seq = 0

  constructor(private readonly opts: RuleDecisionOracleOptions) {
    this.band = opts.thresholdBand ?? [0.2, 0.8]
    this.now = opts.now ?? (() => new Date())
  }

  private calibrate(rawScore: number): { calibrated: number; fitted: boolean } {
    const scaler: TemperatureScaler | undefined = this.opts.store.get(KV.governance.temperatureScaler)
    if (scaler?.fitted) return { calibrated: calibrateProbability(rawScore, scaler), fitted: true }
    return { calibrated: rawScore, fitted: false }
  }

  async routeIntake(input: { readonly text: string; readonly workspaceIds: readonly string[] }): Promise<IntakeRouteDecision> {
    const text = input.text.trim()
    const matchedWs = input.workspaceIds.find(id => text.toLowerCase().includes(id.toLowerCase()))
    let choice: IntakeTrack = 'direct'
    let rawScore = 0.85
    if (CODING_INTENT_RE.test(text)) { choice = 'coding'; rawScore = 0.82 }
    else if (READONLY_INTENT_RE.test(text)) { choice = 'readonly'; rawScore = 0.8 }

    this.opts.appender.append({
      id: `oracle:intake:${++this.seq}`,
      at: this.now().toISOString(),
      stream: 'oracle:intake',
      type: 'decision.oracle_scored',
      source: { kind: 'system', ref: 'oracle.rule' },
      evidence: [],
      taint: 'trusted',
      payload: { point: 'intake.route', choice, rawScore, ...(matchedWs ? { workspaceId: matchedWs } : {}), textLen: text.length },
    })
    return { choice, confidence: rawScore, rawScore, source: 'rule', ...(matchedWs ? { workspaceId: matchedWs } : {}) }
  }

  async scoreToolCall(input: {
    readonly taskId: string
    readonly callId?: string
    readonly toolName: string
    readonly args: unknown
    readonly workDir: string
    readonly ruleScore: number
  }): Promise<{ readonly score: number; readonly source: string; readonly decision?: 'allow' | 'ask' | 'deny' }> {
    const { calibrated, fitted } = this.calibrate(input.ruleScore)
    const bandDecision = classifyThresholdBand(calibrated, this.band)
    const decision: 'allow' | 'ask' | 'deny' = bandDecision === 'allow' ? 'allow' : bandDecision === 'block' ? 'deny' : 'ask'

    this.opts.appender.append({
      id: `oracle:tool:${input.taskId}:${++this.seq}`,
      at: this.now().toISOString(),
      stream: `ticket:${input.taskId}`,
      type: 'gate.calibrated_pre_screen',
      source: { kind: 'system', ref: fitted ? 'oracle.calibrated' : 'oracle.rule' },
      evidence: [],
      taint: 'trusted',
      payload: {
        gateId: 'approval.smart-auto',
        ...(input.callId ? { callId: input.callId } : {}),
        ticketId: input.taskId,
        toolName: input.toolName,
        rawScore: input.ruleScore,
        calibratedProb: calibrated,
        threshold: (this.band[0] + this.band[1]) / 2,
        thresholdBand: this.band,
        bandDecision,
        decision,
      },
    })
    return { score: calibrated, source: fitted ? 'calibrated-rule' : 'rule', decision }
  }

  async filterMemoryRecall(input: {
    readonly query: string
    readonly candidates: readonly MemoryFilterCandidate[]
  }): Promise<readonly MemoryFilterDecision[]> {
    return input.candidates.map(c => ({ id: c.id, score: c.baseScore, keep: c.baseScore >= 0.15 }))
  }
}
