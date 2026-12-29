/** 直连线程驱动工厂与单回合执行器：40ms 增量节流、结构化工具卡/思考块投影、M0 落账与队列续跑。 */
import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import type { InlineExtension, ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { PreToolGuardPolicy } from '../../modules/flywheel.ts'
import type { Settings } from '../../policy.ts'
import type { SpineAppender } from '../../spine/types.ts'
import type { ThreadStore } from '../../storage/thread-store.ts'
import { hasAcpFlag } from '../cli-adapters/acp-adapter.ts'
import type { ExternalHarnessId } from '../cli-adapters/types.ts'
import type { AssetPolicyStore } from '../asset-policy.ts'
import type { ConnectorProxyServer } from '../connectors/proxy.ts'
import type { RuntimeEventBus } from '../event-bus.ts'
import type { ProviderManager } from '../providers.ts'
import { capturePgidIdentity } from '../long-run-control.ts'
import type { RulingManager } from '../rulings.ts'
import type { SkillRegistry } from '../skill-registry.ts'
import { addTokenUsage, appendDirectThreadUsage, createTurnTelemetryClock } from '../turn-telemetry.ts'
import type { ToolRiskOracle } from '../worker-guard.ts'
import type { TaskTokenUsage } from '../worker-types.ts'
import { AcpDirectDriver } from './acp-driver.ts'
import { ClaudeDirectDriver } from './claude-driver.ts'
import { CodexAppServerDriver } from './codex-driver.ts'
import { ExternalDirectDriver } from './external-driver.ts'
import { PiDirectDriver } from './pi-driver.ts'
import type {
  AssistantMessageItem, DirectSessionDriver, DirectTurnInput, DirectTurnOutcome, ReasoningItem,
  ThreadRecord, ThreadTimelineItem, ThreadTurnOrigin, ToolCallItem,
} from './types.ts'

export interface CreateDriverDeps {
  readonly stateDir: string; readonly sessionsDir: string; readonly memoryDir?: string; readonly providers: ProviderManager; readonly connectorProxy?: ConnectorProxyServer
  readonly bus: RuntimeEventBus; readonly appender: SpineAppender; readonly rulings: RulingManager; readonly assetPolicy?: AssetPolicyStore; readonly skills?: SkillRegistry; readonly getSettings: () => Settings
  readonly getExtraExtensions?: (ctx: { readonly mode: 'coding'; readonly taskId: string; readonly workDir: string }) => readonly InlineExtension[]
  readonly getExtraSkillPaths?: (ctx: { readonly workDir: string; readonly mode: 'coding' }) => readonly string[]
  readonly getExtraWorkerTools?: (ctx?: { readonly taskId: string; readonly workspaceId?: string }) => readonly ToolDefinition[]
  readonly getRiskOracle?: () => ToolRiskOracle | undefined; readonly getPreToolPolicy?: () => PreToolGuardPolicy | undefined
  readonly createDriverOverride?: (rec: ThreadRecord) => DirectSessionDriver
}

const ACP_DIRECT_HARNESSES = new Set(['mcode', 'omp', 'opencode', 'agy', 'gemini'])

export function createDirectSessionDriver(rec: ThreadRecord, deps: CreateDriverDeps): DirectSessionDriver {
  if (deps.createDriverOverride) return deps.createDriverOverride(rec)
  if (rec.harness === 'pi') {
    return new PiDirectDriver({ thread: rec, stateDir: deps.stateDir, sessionsDir: deps.sessionsDir, providers: deps.providers, connectorProxy: deps.connectorProxy, bus: deps.bus, appender: deps.appender, rulings: deps.rulings, assetPolicy: deps.assetPolicy, skills: deps.skills, getSettings: deps.getSettings, getExtraExtensions: deps.getExtraExtensions, getExtraSkillPaths: deps.getExtraSkillPaths, getExtraWorkerTools: deps.getExtraWorkerTools, getRiskOracle: deps.getRiskOracle })
  }
  if (rec.harness === 'claude') {
    return new ClaudeDirectDriver({ thread: rec, stateDir: deps.stateDir, memoryDir: deps.memoryDir, getSettings: deps.getSettings, providers: deps.providers, connectorProxy: deps.connectorProxy, skills: deps.skills, rulings: deps.rulings, assetPolicy: deps.assetPolicy, getRiskOracle: deps.getRiskOracle, getPreToolPolicy: deps.getPreToolPolicy })
  }
  if (rec.harness === 'codex') {
    return new CodexAppServerDriver({ thread: rec, stateDir: deps.stateDir, memoryDir: deps.memoryDir, getSettings: deps.getSettings, providers: deps.providers, connectorProxy: deps.connectorProxy, rulings: deps.rulings, skills: deps.skills, assetPolicy: deps.assetPolicy, getPreToolPolicy: deps.getPreToolPolicy, getRiskOracle: deps.getRiskOracle })
  }
  if (ACP_DIRECT_HARNESSES.has(rec.harness) || (rec.harness === 'dsh' && hasAcpFlag(deps.getSettings().harnesses?.overrides?.dsh?.extraArgs))) {
    return new AcpDirectDriver({ thread: rec, harness: rec.harness as ExternalHarnessId, stateDir: deps.stateDir, memoryDir: deps.memoryDir, getSettings: deps.getSettings, providers: deps.providers, connectorProxy: deps.connectorProxy, rulings: deps.rulings, skills: deps.skills, assetPolicy: deps.assetPolicy, getPreToolPolicy: deps.getPreToolPolicy, getRiskOracle: deps.getRiskOracle })
  }
  return new ExternalDirectDriver({ thread: rec, harness: rec.harness as ExternalHarnessId, stateDir: deps.stateDir, getSettings: deps.getSettings, providers: deps.providers, connectorProxy: deps.connectorProxy })
}

export interface ExecuteDirectTurnDeps {
  readonly rec: ThreadRecord; readonly driver: DirectSessionDriver; readonly input: DirectTurnInput
  readonly origin?: ThreadTurnOrigin; readonly threadStore: ThreadStore; readonly bus: RuntimeEventBus
  readonly appender: SpineAppender; readonly now: () => Date; readonly isClosed: () => boolean
  readonly isCurrentTurn?: () => boolean; readonly getThread: (id: string) => ThreadRecord | undefined
  readonly emitUpdated: (rec: ThreadRecord) => ThreadRecord
  readonly appendAndEmit: (threadId: string, item: ThreadTimelineItem) => ThreadTimelineItem
  readonly onTurnEnded?: (rec: ThreadRecord, outcome: DirectTurnOutcome) => void; readonly onDrainNext: (threadId: string) => void
}

export async function executeDirectTurn(deps: ExecuteDirectTurnDeps): Promise<void> {
  const threadId = deps.rec.id
  const turnId = `trn-${randomUUID().slice(0, 10)}`
  const origin: ThreadTurnOrigin = deps.origin ?? 'boss'
  let assistantId = `a-${randomUUID().slice(0, 10)}`
  let reasoningId = `r-${randomUUID().slice(0, 10)}`
  let assistantItem: AssistantMessageItem | undefined, lastSealedAssistant: AssistantMessageItem | undefined
  let reasoningItem: ReasoningItem | undefined, reasoningStartMs = 0
  const toolItems = new Map<string, ToolCallItem>()
  const toolSummaries: string[] = []
  let streamedAssistant = '', sealedLen = 0
  let deltaBuf = '', reasonBuf = '', flushTimer: ReturnType<typeof setTimeout> | undefined
  let lastAssistantDbMs = 0, lastReasoningDbMs = 0, assistantDirty = false, reasoningDirty = false
  let lastAppendedItemId: string | undefined
  let turnTokens: TaskTokenUsage | undefined
  let turnCostTotal = 0
  const startedAtMs = Date.now(), telemetryClock = createTurnTelemetryClock(startedAtMs)
  const DB_FLUSH_INTERVAL_MS = 500
  const unsubItem = deps.bus.subscribe(ev => {
    if (ev.type === 'thread.item' && ev.data && typeof ev.data === 'object') {
      const d = ev.data as { threadId?: string; item?: { id?: string; kind?: string; delivery?: unknown } }
      if (d.threadId === threadId && d.item?.id && !(d.item.kind === 'user_message' && d.item.delivery === 'steer')) {
        lastAppendedItemId = d.item.id
      }
    }
  })

  const appendLocal = (item: ThreadTimelineItem) => {
    lastAppendedItemId = item.id
    return deps.appendAndEmit(threadId, item)
  }

  const flushDirtyItems = () => {
    const nowMs = Date.now()
    if (reasoningDirty && reasoningItem) {
      deps.threadStore.updateItem(threadId, reasoningItem)
      reasoningDirty = false
      lastReasoningDbMs = nowMs
    }
    if (assistantDirty && assistantItem) {
      deps.threadStore.updateItem(threadId, assistantItem)
      assistantDirty = false
      lastAssistantDbMs = nowMs
    }
  }

  const sealActiveAssistant = () => {
    if (!assistantItem) return
    assistantDirty = false
    const finalItem: AssistantMessageItem = { ...assistantItem, streaming: false, updatedAt: deps.now().toISOString() }
    deps.threadStore.updateItem(threadId, finalItem); deps.bus.emit('thread.item', { threadId, seq: 0, item: finalItem })
    lastSealedAssistant = finalItem; sealedLen = streamedAssistant.length
    assistantItem = undefined; assistantId = `a-${randomUUID().slice(0, 10)}`; lastAssistantDbMs = 0
  }

  const flushDeltas = () => {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = undefined }
    if (deps.isClosed()) return
    const nowMs = Date.now()
    if (reasonBuf) {
      const chunk = reasonBuf; reasonBuf = ''
      if (!reasoningItem) {
        reasoningStartMs = nowMs; reasoningItem = { id: reasoningId, kind: 'reasoning', createdAt: deps.now().toISOString(), text: chunk, streaming: true }
        appendLocal(reasoningItem)
        lastReasoningDbMs = nowMs
        reasoningDirty = false
      } else {
        reasoningItem = { ...reasoningItem, text: reasoningItem.text + chunk }
        deps.bus.emit('thread.delta', { threadId, itemId: reasoningId, kind: 'reasoning', delta: chunk })
        if (nowMs - lastReasoningDbMs >= DB_FLUSH_INTERVAL_MS) {
          deps.threadStore.updateItem(threadId, reasoningItem)
          lastReasoningDbMs = nowMs
          reasoningDirty = false
        } else {
          reasoningDirty = true
        }
      }
    }
    if (deltaBuf) {
      const chunk = deltaBuf; deltaBuf = ''
      if (assistantItem && lastAppendedItemId && lastAppendedItemId !== assistantItem.id) {
        sealActiveAssistant()
      }
      if (!assistantItem) {
        assistantItem = {
          id: assistantId, kind: 'assistant_message', createdAt: deps.now().toISOString(),
          text: chunk, streaming: true, harness: deps.rec.harness, model: deps.getThread(threadId)?.model,
        }
        appendLocal(assistantItem)
        lastAssistantDbMs = nowMs
        assistantDirty = false
      } else {
        assistantItem = { ...assistantItem, text: assistantItem.text + chunk }
        deps.bus.emit('thread.delta', { threadId, itemId: assistantId, kind: 'assistant_message', delta: chunk })
        if (nowMs - lastAssistantDbMs >= DB_FLUSH_INTERVAL_MS) {
          deps.threadStore.updateItem(threadId, assistantItem)
          lastAssistantDbMs = nowMs
          assistantDirty = false
        } else {
          assistantDirty = true
        }
      }
    }
  }
  const scheduleFlush = () => { if (!flushTimer) { flushTimer = setTimeout(flushDeltas, 40); flushTimer.unref?.() } }

  let result
  try {
    result = await deps.driver.sendTurn(deps.input, {
      onSessionMeta: meta => {
        const cur = deps.getThread(threadId)
        if (!cur) return
        deps.emitUpdated({
          ...cur,
          ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
          ...(meta.sessionFile ? { sessionFile: meta.sessionFile } : {}),
          ...(meta.externalSessionId ? { externalSessionId: meta.externalSessionId } : {}),
          ...(meta.provider && !cur.provider ? { provider: meta.provider } : {}),
          ...(meta.model ? { model: meta.model } : {}),
        })
      },
      onPgid: pgid => {
        const cur = deps.getThread(threadId)
        if (!cur) return
        const id = pgid ? capturePgidIdentity(pgid) : undefined
        deps.threadStore.upsertThread({
          ...cur,
          activePgid: pgid ?? undefined,
          activePgidIdentity: id ? { lstart: id.lstart, comm: id.comm } : undefined,
        })
      },
      onAssistantDelta: d => {
        if (!(streamedAssistant === '' && turnTokens !== undefined)) telemetryClock.onChunk(d)
        streamedAssistant += d; deltaBuf += d; scheduleFlush()
      },
      onAssistantMessageEnd: () => { if (deps.isClosed()) return; flushDeltas(); sealActiveAssistant() },
      onAssistantRetryReset: () => {
        if (deps.isClosed()) return
        if (flushTimer) { clearTimeout(flushTimer); flushTimer = undefined }
        deltaBuf = ''; reasonBuf = ''; streamedAssistant = streamedAssistant.slice(0, sealedLen); assistantDirty = false; reasoningDirty = false
        if (assistantItem) { assistantItem = { ...assistantItem, text: '' }; deps.threadStore.updateItem(threadId, assistantItem); deps.bus.emit('thread.item', { threadId, seq: 0, item: assistantItem }) }
        if (reasoningItem) { reasoningItem = { ...reasoningItem, text: '' }; deps.threadStore.updateItem(threadId, reasoningItem); deps.bus.emit('thread.item', { threadId, seq: 0, item: reasoningItem }) }
      },
      onReasoningDelta: d => { telemetryClock.onChunk(d); reasonBuf += d; scheduleFlush() },
      onToolStart: t => {
        flushDeltas()
        sealActiveAssistant()
        flushDirtyItems()
        const existing = toolItems.get(t.callId)
        const item: ToolCallItem = existing
          ? { ...existing, summary: t.summary ?? existing.summary, inputPreview: t.inputPreview ?? existing.inputPreview, updatedAt: deps.now().toISOString() }
          : { id: `tc-${t.callId}`, kind: 'tool_call', createdAt: deps.now().toISOString(), callId: t.callId, name: t.name, category: t.category, status: 'running', summary: t.summary, inputPreview: t.inputPreview }
        toolItems.set(t.callId, item)
        appendLocal(item)
      },
      onToolEnd: t => {
        flushDeltas()
        flushDirtyItems()
        const existing = toolItems.get(t.callId)
        const item: ToolCallItem = existing
          ? { ...existing, status: t.status, outputPreview: t.outputPreview, diffPreview: t.diffPreview, durationMs: t.durationMs, updatedAt: deps.now().toISOString() }
          : { id: `tc-${t.callId || randomUUID().slice(0, 8)}`, kind: 'tool_call', createdAt: deps.now().toISOString(), callId: t.callId, name: t.name, category: 'other', status: t.status, outputPreview: t.outputPreview, diffPreview: t.diffPreview, durationMs: t.durationMs }
        toolItems.set(t.callId, item)
        appendLocal(item)
        if (toolSummaries.length < 12) {
          const detail = item.summary ? `(${item.summary.slice(0, 60)})` : ''
          toolSummaries.push(`${item.name}${detail}:${t.status}`)
        }
      },
      onUsage: (tokens, costTotal) => {
        turnTokens = addTokenUsage(turnTokens, tokens)
        turnCostTotal += costTotal ?? 0
        const cur = deps.isClosed() ? undefined : deps.getThread(threadId)
        if (cur) deps.emitUpdated({ ...cur, tokens: addTokenUsage(cur.tokens, tokens), costTotal: (cur.costTotal ?? 0) + (costTotal ?? 0) })
      },
      onWaitingApproval: waiting => {
        if (deps.isClosed()) return
        const cur = deps.getThread(threadId)
        if (cur && cur.status !== (waiting ? 'waiting_approval' : 'running')) {
          deps.emitUpdated({ ...cur, status: waiting ? 'waiting_approval' : 'running' })
        }
      },
    })
  } catch (err) {
    result = { assistantText: streamedAssistant, error: err instanceof Error ? err.message : String(err) }
  } finally {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = undefined }
    unsubItem()
  }

  if (deps.isClosed()) return
  flushDeltas()
  sealActiveAssistant()
  flushDirtyItems()
  const turnTelemetry = telemetryClock.finalize({ model: deps.getThread(threadId)?.model, tokens: turnTokens, costTotal: turnCostTotal })
  if (!result.aborted && lastSealedAssistant && lastSealedAssistant.text.trim()) {
    const stamped: AssistantMessageItem = { ...lastSealedAssistant, telemetry: turnTelemetry }
    deps.threadStore.updateItem(threadId, stamped)
    deps.bus.emit('thread.item', { threadId, seq: 0, item: stamped })
  }
  const endToolStatus: ToolCallItem['status'] = result.aborted ? 'canceled' : result.error ? 'failed' : 'completed'
  for (const tc of toolItems.values()) {
    if (tc.status === 'running') appendLocal({ ...tc, status: endToolStatus, updatedAt: deps.now().toISOString() })
  }
  if (reasoningItem) { reasoningDirty = false; appendLocal({ ...reasoningItem, streaming: false, ...(reasoningStartMs ? { durationMs: Math.max(0, Date.now() - reasoningStartMs) } : {}) }) }
  const errMsg = result.aborted ? undefined : result.error
  if (errMsg) appendLocal({ id: `err-${randomUUID().slice(0, 8)}`, kind: 'error', createdAt: deps.now().toISOString(), message: errMsg })
  const latest = deps.getThread(threadId)
  if (!latest || deps.isClosed()) return
  const isCurrent = deps.isCurrentTurn ? deps.isCurrentTurn() : true
  const shouldRecordLastTelemetry = !result.aborted && (!errMsg || turnTelemetry.ttftMs !== undefined || (turnTelemetry.tokens?.total ?? 0) > 0)
  const settled = isCurrent ? deps.emitUpdated({
    ...latest, status: latest.blockedPrereq ? 'blocked_prereq' : (errMsg ? 'error' : 'idle'), lastError: latest.blockedPrereq ? undefined : errMsg,
    ...(shouldRecordLastTelemetry ? { lastTelemetry: turnTelemetry } : {}),
    ...(result.aborted && latest.queuedMessages?.length ? { queueHeld: true } : {}),
    activePgid: undefined, activePgidIdentity: undefined,
  }) : latest
  const endedAt = deps.now().toISOString()
  const sid = settled.sessionId ?? (settled.sessionFile ? basename(settled.sessionFile, '.jsonl') : undefined)
  const sessionEv = sid ? [{ kind: 'event' as const, ref: `session:${sid}` }] : []
  deps.appender.append({
    id: `thread-turn:${threadId}:${turnId}`, at: endedAt, stream: `thread:${threadId}`,
    type: 'thread.turn_ended', source: { kind: 'system', ref: 'direct-threads' }, evidence: sessionEv, taint: 'trusted',
    payload: { threadId, turnId, origin, harness: settled.harness, workspaceId: settled.workspaceId, ...(sid ? { sessionId: sid } : {}), aborted: Boolean(result.aborted), error: errMsg },
  })
  if (turnTokens && turnTokens.total > 0) {
    appendDirectThreadUsage(deps.appender, { thread: settled, turnId, endedAt, sessionEv, tokens: turnTokens, costTotal: turnCostTotal, durationMs: turnTelemetry.durationMs })
  }
  if (!isCurrent) return
  deps.onTurnEnded?.(settled, {
    turnId, origin, prompt: deps.input.prompt, assistantText: result.assistantText.trim() || streamedAssistant.trim(),
    toolSummaries, ...(errMsg ? { error: errMsg } : {}), ...(result.aborted ? { aborted: true } : {}), endedAt,
  })
  if (!result.aborted && !errMsg && !settled.blockedPrereq && !settled.queueHeld && (settled.queuedMessages?.length ?? 0) > 0) {
    deps.onDrainNext(threadId)
  }
}
