/** 受控桌面手眼 Pi Worker 工具（desktop_observe / desktop_act）：AX 树优先、四重硬门与单次审批。 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { ApprovalMode } from '../../policy.ts'
import { scrubSecretsFromText } from '../connectors/vault.ts'
import type { RuntimeEventBus } from '../event-bus.ts'
import type { RulingManager } from '../rulings.ts'
import type { DesktopDriver } from './driver.ts'
import {
  assertSafeDesktopOutputPath, assessDesktopActionSafety, assessDesktopWindowSafety, checkMouseDeadband,
  HIGH_RISK_DESKTOP_RE, wrapUntrustedDesktopSnapshot, type DesktopCursorAnchor,
} from './safety.ts'

export const DESKTOP_READONLY_TOOL_NAMES = new Set(['desktop_observe'])
export const DESKTOP_WRITE_TOOL_NAMES = new Set(['desktop_act'])

export interface DesktopWorkerToolsDeps {
  readonly taskId: string
  readonly taskTitle: string
  readonly workspaceId?: string
  readonly workDir: string
  readonly mode: 'readonly' | 'coding'
  readonly approvalMode?: ApprovalMode
  readonly driver: DesktopDriver
  readonly rulings: RulingManager
  readonly bus?: RuntimeEventBus
  readonly setStatus?: (status: 'waiting_approval' | 'running') => void
  readonly onApprovalWait?: (waiting: boolean) => void
  readonly getVaultSecrets?: () => readonly string[]
  readonly deadbandPx?: number
  readonly now?: () => number
  readonly signal?: AbortSignal
}

const okJson = (payload: Record<string, unknown>, extraText?: string) => ({
  content: [{ type: 'text' as const, text: extraText ? `${JSON.stringify(payload)}\n${extraText}` : JSON.stringify(payload) }],
  details: payload,
})
const failDetails = (payload: Record<string, unknown>) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
  details: payload,
  isError: true,
})

async function requestDesktopApproval(
  deps: DesktopWorkerToolsDeps,
  input: { readonly question: string; readonly reason: string; readonly inputSummary: string; readonly signal?: AbortSignal },
): Promise<{ readonly approved: boolean; readonly note?: string }> {
  const sig = input.signal ?? deps.signal
  deps.onApprovalWait?.(true); deps.setStatus?.('waiting_approval')
  deps.bus?.emit('task.updated', { id: deps.taskId, status: 'waiting_approval', toolName: 'desktop_act' })
  try {
    const res = await deps.rulings.requestApproval({
      question: input.question, taskId: deps.taskId, ...(deps.workspaceId ? { workspaceId: deps.workspaceId } : {}),
      toolName: 'desktop_act', rawScore: 0.94, reason: input.reason, inputSummary: input.inputSummary, maxGrantScope: 'once', signal: sig,
    })
    return { approved: res.decision === 'approve', ...(res.note ? { note: res.note } : {}) }
  } finally {
    deps.onApprovalWait?.(false)
    if (!sig?.aborted) { deps.setStatus?.('running'); deps.bus?.emit('task.updated', { id: deps.taskId, status: 'running' }) }
  }
}

export function buildDesktopWorkerTools(deps: DesktopWorkerToolsDeps): ToolDefinition[] {
  const now = deps.now ?? Date.now
  const scrub = (s: string) => scrubSecretsFromText(s, deps.getVaultSecrets?.() ?? [])
  let cursorAnchor: DesktopCursorAnchor | undefined
  let sessionTakeoverApproved = false

  const observeTool = defineTool({
    name: 'desktop_observe',
    label: 'Observe Desktop Frontmost Window',
    description: '只读获取当前前台桌面窗口元数据、无障碍控件树（优先用于精确坐标定位）与可选截图；敏感窗口硬拒绝，缺权限诚实返回 unmeasured。',
    parameters: Type.Object({
      includeScreenshot: Type.Optional(Type.Boolean()),
      maxElements: Type.Optional(Type.Number()),
      maxWidth: Type.Optional(Type.Number()),
      saveScreenshotPath: Type.Optional(Type.String()),
    }),
    execute: async (_id, params, signal) => {
      try {
        const sig = signal ?? deps.signal
        const obs = await deps.driver.observe({
          includeScreenshot: Boolean(params.includeScreenshot || params.saveScreenshotPath),
          maxElements: params.maxElements ?? 48,
          maxWidth: params.maxWidth ?? 1280,
          signal: sig,
        })
        if (!obs.ok) return failDetails({ ok: false, status: obs.status, error: scrub(obs.reason ?? '桌面观测不可用') })
        const winSafety = assessDesktopWindowSafety(obs.context)
        if (winSafety.decision === 'deny') return failDetails({ ok: false, status: 'deny', error: scrub(winSafety.reason ?? '敏感窗口禁止观测') })
        if (winSafety.decision === 'unmeasured') return failDetails({ ok: false, status: 'unmeasured', error: scrub(winSafety.reason ?? '窗口状态未实测') })

        cursorAnchor = obs.context.cursor ? { ...obs.context.cursor, atMs: now() } : undefined
        let savedPath: string | undefined
        if (params.saveScreenshotPath && obs.screenshotBase64) {
          savedPath = assertSafeDesktopOutputPath(params.saveScreenshotPath, deps.workDir)
          mkdirSync(dirname(savedPath), { recursive: true })
          writeFileSync(savedPath, Buffer.from(obs.screenshotBase64, 'base64'))
        }
        const secrets = deps.getVaultSecrets?.() ?? []
        const snapshot = wrapUntrustedDesktopSnapshot(JSON.stringify({ ...obs.context, elements: obs.elements }), secrets)
        return okJson({
          ok: true, status: 'ready', frontmostApp: scrub(obs.context.frontmostApp ?? ''),
          windowTitle: scrub(obs.context.windowTitle ?? ''), elementCount: obs.elements.length,
          ...(obs.context.cursor ? { cursor: obs.context.cursor } : {}),
          ...(savedPath ? { savedPath } : {}),
        }, snapshot)
      } catch (err) {
        return failDetails({ ok: false, status: 'unmeasured', error: scrub(err instanceof Error ? err.message : String(err)) })
      }
    },
  })

  if (deps.mode === 'readonly') return [observeTool]

  const actTool = defineTool({
    name: 'desktop_act',
    label: 'Controlled Desktop Input Action',
    description: '受控桌面键鼠操控（click/double_click/move/type/hotkey/scroll）；强制校验人手鼠标偏移熔断、敏感窗口与红线拦截，并在接管/通讯终端/高危操作前挂起等待老板审批。',
    parameters: Type.Object({
      kind: Type.Union([Type.Literal('click'), Type.Literal('double_click'), Type.Literal('move'), Type.Literal('type'), Type.Literal('hotkey'), Type.Literal('scroll')]),
      x: Type.Optional(Type.Number()), y: Type.Optional(Type.Number()),
      text: Type.Optional(Type.String()), keys: Type.Optional(Type.Array(Type.String())),
      deltaY: Type.Optional(Type.Number()), targetLabel: Type.Optional(Type.String()),
    }),
    execute: async (_id, params, signal) => {
      try {
        const sig = signal ?? deps.signal
        const ctx = await deps.driver.getContext(sig)
        const deadband = checkMouseDeadband(cursorAnchor, ctx.cursor, now(), deps.deadbandPx ?? 28)
        if (deadband.tripped) {
          cursorAnchor = undefined
          return failDetails({ ok: false, status: 'unmeasured', interruptedByHuman: true, distancePx: deadband.distancePx, error: deadband.reason })
        }
        const winSafety = assessDesktopWindowSafety(ctx)
        if (winSafety.decision !== 'allow') return failDetails({ ok: false, status: winSafety.decision, error: scrub(winSafety.reason ?? '窗口状态禁止桌面操控') })
        const actSafety = assessDesktopActionSafety(params, deps.workDir)
        if (actSafety.decision !== 'allow') return failDetails({ ok: false, status: 'deny', error: scrub(actSafety.reason ?? '动作命中桌面安全红线') })

        const highRiskLabel = HIGH_RISK_DESKTOP_RE.test(`${params.text ?? ''} ${params.targetLabel ?? ''}`)
        const needApproval = (!sessionTakeoverApproved && deps.approvalMode !== 'full-trust')
          || deps.approvalMode === 'always-ask' || winSafety.requiresApproval || highRiskLabel
        if (needApproval) {
          const reason = winSafety.requiresApproval ? (winSafety.reason ?? '敏感交互窗口确认')
            : highRiskLabel ? '目标或输入命中高危动作关键词'
              : (deps.approvalMode === 'always-ask' ? '当前处于 always-ask 审批模式' : '首次接管本机桌面需老板单次确认')
          const summary = `${params.kind}${params.x !== undefined ? ` @ (${params.x},${params.y})` : ''}${params.targetLabel ? ` [${params.targetLabel}]` : ''} · ${ctx.frontmostApp ?? ''}`
          const approval = await requestDesktopApproval(deps, {
            question: `任务「${deps.taskTitle}」请求操控桌面 (${ctx.frontmostApp ?? '未知应用'}): ${summary}`,
            reason, inputSummary: scrub(summary), signal: sig,
          })
          if (!approval.approved) {
            return failDetails({ ok: false, status: 'deny', rejectedByBoss: true, error: `老板拒绝了本次桌面操控动作${approval.note ? `：${scrub(approval.note)}` : ''}` })
          }
          sessionTakeoverApproved = true
        }

        const res = await deps.driver.act(params, sig)
        if (!res.ok) return failDetails({ ok: false, status: res.status ?? 'unmeasured', error: scrub(res.reason ?? '桌面操作执行失败') })
        cursorAnchor = res.cursor ? { ...res.cursor, atMs: now() } : undefined
        return okJson({
          ok: true, action: params.kind, frontmostApp: scrub(ctx.frontmostApp ?? ''),
          windowTitle: scrub(ctx.windowTitle ?? ''), ...(res.cursor ? { cursor: res.cursor } : {}), approved: needApproval,
        })
      } catch (err) {
        return failDetails({ ok: false, status: 'unmeasured', error: scrub(err instanceof Error ? err.message : String(err)) })
      }
    },
  })

  return [observeTool, actTool]
}
