import { rmSync } from 'node:fs'
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { ApprovalMode } from '../../policy.ts'
import type { RuntimeEventBus } from '../event-bus.ts'
import type { RulingManager } from '../rulings.ts'
import {
  assertAllowedEgoUrl, assertSafeOutputPath, assertSafeUploadPath, buildEgoSpaceName, scrubEgoText,
  type EgoActionKind, type EgoBrowserRunner, type EgoElementMeta,
} from './runner.ts'

export const EGO_READONLY_TOOL_NAMES = new Set(['ego_open', 'ego_snapshot', 'ego_screenshot', 'ego_finish'])
export const EGO_WRITE_TOOL_NAMES = new Set(['ego_act', 'ego_upload', 'ego_handoff'])
export const HIGH_RISK_ACTION_RE = /(?:发布|发表|提交|支付|付款|购买|下单|转账|提现|删除|注销|确认|publish|submit|pay|payment|checkout|delete|confirm|buy|order|transfer|withdraw|remove\s+account|close\s+account)/i

export interface EgoBrowserWorkerToolsDeps {
  readonly taskId: string
  readonly taskTitle: string
  readonly workspaceId?: string
  readonly workDir: string
  readonly mode: 'readonly' | 'coding'
  readonly approvalMode?: ApprovalMode
  readonly runner: EgoBrowserRunner
  readonly rulings: RulingManager
  readonly bus?: RuntimeEventBus
  readonly setStatus?: (status: 'waiting_approval' | 'running') => void
  readonly onApprovalWait?: (waiting: boolean) => void
  readonly allowLocalhost?: boolean
  readonly blockedLocalPorts?: readonly number[]
  readonly lookupFn?: (hostname: string) => Promise<readonly { readonly address: string; readonly family?: number }[]>
  readonly getVaultSecrets?: () => readonly string[]
  readonly signal?: AbortSignal
}

export function assessEgoActionRisk(
  action: EgoActionKind,
  meta: EgoElementMeta | undefined,
): { readonly highRisk: boolean; readonly reason: string } {
  if (!meta || meta.known !== true) {
    return { highRisk: true, reason: `目标元素元数据不可读（${meta?.reason ?? 'unknown'}），按三态诚实视为高危动作` }
  }
  const typeAttr = (meta.type ?? '').toLowerCase()
  const tag = (meta.tagName ?? '').toLowerCase()
  if (typeAttr === 'password') return { highRisk: true, reason: '目标为密码输入控件' }
  if (typeAttr === 'submit') return { highRisk: true, reason: '目标为表单提交按钮 (type=submit)' }
  if (action === 'press' && (meta.inForm || meta.hasPasswordInput)) return { highRisk: true, reason: '在表单或含密码控件上下文中按键可能触发表单提交' }
  if (meta.hasPasswordInput && (action === 'click' || action === 'dblclick')) return { highRisk: true, reason: '目标所在表单或页面包含密码输入框' }
  const haystack = [tag, typeAttr, meta.role ?? '', meta.innerText ?? '', meta.ariaLabel ?? '', meta.name ?? '', meta.formAction ?? ''].join(' ')
  if (HIGH_RISK_ACTION_RE.test(haystack)) {
    return { highRisk: true, reason: `目标元素命中高危动作关键词（${(meta.innerText || meta.ariaLabel || meta.formAction || typeAttr).slice(0, 60)}）` }
  }
  if (meta.formAction && (action === 'click' || action === 'dblclick') && (tag === 'button' || tag === 'input' || tag === 'a')) {
    return { highRisk: true, reason: `目标元素关联表单提交地址 (${meta.formAction.slice(0, 80)})` }
  }
  return { highRisk: false, reason: '常规低风险交互' }
}

const okJson = (payload: Record<string, unknown>, extraText?: string) => ({
  content: [{ type: 'text' as const, text: extraText ? `${JSON.stringify(payload)}\n${extraText}` : JSON.stringify(payload) }],
  details: payload,
})
const failJson = (error: string) => ({ content: [{ type: 'text' as const, text: JSON.stringify({ ok: false, error }) }], details: { ok: false, error } as Record<string, unknown> })

async function runWithSingleApproval(
  deps: EgoBrowserWorkerToolsDeps,
  input: { readonly toolName: string; readonly question: string; readonly reason: string; readonly inputSummary?: string; readonly signal?: AbortSignal },
): Promise<{ readonly approved: boolean; readonly note?: string }> {
  const sig = input.signal ?? deps.signal
  deps.onApprovalWait?.(true)
  deps.setStatus?.('waiting_approval')
  deps.bus?.emit('task.updated', { id: deps.taskId, status: 'waiting_approval', toolName: input.toolName })
  try {
    const res = await deps.rulings.requestApproval({
      question: input.question,
      taskId: deps.taskId,
      ...(deps.workspaceId ? { workspaceId: deps.workspaceId } : {}),
      toolName: input.toolName,
      rawScore: 0.95,
      reason: input.reason,
      ...(input.inputSummary ? { inputSummary: input.inputSummary } : {}),
      maxGrantScope: 'once',
      signal: sig,
    })
    return { approved: res.decision === 'approve', ...(res.note ? { note: res.note } : {}) }
  } finally {
    deps.onApprovalWait?.(false)
    if (!sig?.aborted) {
      deps.setStatus?.('running')
      deps.bus?.emit('task.updated', { id: deps.taskId, status: 'running' })
    }
  }
}

export function buildEgoBrowserWorkerTools(deps: EgoBrowserWorkerToolsDeps): ToolDefinition[] {
  const scrub = (text: string) => scrubEgoText(text, deps.getVaultSecrets?.() ?? [])
  const safeErr = (err: unknown) => failJson(scrub(err instanceof Error ? err.message : String(err)))
  const spaceFor = (slug?: string) => buildEgoSpaceName(deps.taskId, slug ?? 'default')

  const readonlyTools: ToolDefinition[] = [
    defineTool({
      name: 'ego_open',
      label: 'Open Page in Controlled Ego Space',
      description: '在 Agent 专属 TaskSpace (`dsh:<taskId>:<slug>`) 中打开 http/https URL，执行双阶段 SSRF 校验并返回脱敏且 nonce 包裹的快照。',
      parameters: Type.Object({
        url: Type.String({ description: '目标 http/https URL' }),
        slug: Type.Optional(Type.String()), tab: Type.Optional(Type.String()),
        scope: Type.Optional(Type.Union([Type.Literal('viewport'), Type.Literal('full_page')])),
      }),
      execute: async (_id, params, signal) => {
        try {
          const sig = signal ?? deps.signal, spaceName = spaceFor(params.slug)
          await assertAllowedEgoUrl(params.url, { allowLocalhost: deps.allowLocalhost, blockedLocalPorts: deps.blockedLocalPorts, lookupFn: deps.lookupFn })
          const res = await deps.runner.execute('open', { spaceName, url: params.url, ...(params.tab ? { tab: params.tab } : {}), ...(params.scope ? { scope: params.scope } : {}) }, sig)
          const checkedUrl = await deps.runner.enforceUrlSafety(spaceName, res.url, res.tab, sig)
          return okJson({ ok: true, spaceName, url: checkedUrl.toString(), title: scrub(res.title ?? ''), tab: res.tab }, deps.runner.formatSnapshot(String(res.data?.snapshot ?? '')))
        } catch (err) { return safeErr(err) }
      },
    }),
    defineTool({
      name: 'ego_snapshot',
      label: 'Snapshot Controlled Ego Page',
      description: '读取 Agent 专属空间当前页面的无障碍快照（禁止读取 (user) 标签页，返回脱敏+nonce 包裹内容）。',
      parameters: Type.Object({ slug: Type.Optional(Type.String()), tab: Type.Optional(Type.String()), scope: Type.Optional(Type.Union([Type.Literal('viewport'), Type.Literal('full_page')])) }),
      execute: async (_id, params, signal) => {
        try {
          const sig = signal ?? deps.signal, spaceName = spaceFor(params.slug)
          const res = await deps.runner.execute('snapshot', { spaceName, ...(params.tab ? { tab: params.tab } : {}), ...(params.scope ? { scope: params.scope } : {}) }, sig)
          const checkedUrl = await deps.runner.enforceUrlSafety(spaceName, res.url, res.tab, sig)
          return okJson({ ok: true, spaceName, url: checkedUrl.toString(), title: scrub(res.title ?? ''), tab: res.tab }, deps.runner.formatSnapshot(String(res.data?.snapshot ?? '')))
        } catch (err) { return safeErr(err) }
      },
    }),
    defineTool({
      name: 'ego_screenshot',
      label: 'Screenshot Controlled Ego Page',
      description: '将当前 Agent 标签页截图保存至工作目录内指定路径（严格校验父目录 realpath 与软链防逃逸）。',
      parameters: Type.Object({ path: Type.String(), slug: Type.Optional(Type.String()), tab: Type.Optional(Type.String()) }),
      execute: async (_id, params, signal) => {
        try {
          const sig = signal ?? deps.signal, spaceName = spaceFor(params.slug), safeTarget = assertSafeOutputPath(params.path, deps.workDir)
          const res = await deps.runner.execute('screenshot', { spaceName, path: safeTarget, ...(params.tab ? { tab: params.tab } : {}) }, sig)
          try {
            const checkedUrl = await deps.runner.enforceUrlSafety(spaceName, res.url, res.tab, sig)
            return okJson({ ok: true, spaceName, url: checkedUrl.toString(), path: safeTarget, tab: res.tab })
          } catch (ssrfErr) { rmSync(safeTarget, { force: true }); throw ssrfErr }
        } catch (err) { return safeErr(err) }
      },
    }),
    defineTool({
      name: 'ego_finish',
      label: 'Finish Controlled Ego Space',
      description: '结束并清理 Agent 自创的 TaskSpace（严禁关闭或接管用户空间）。',
      parameters: Type.Object({ slug: Type.Optional(Type.String()) }),
      execute: async (_id, params, signal) => {
        try {
          const spaceName = spaceFor(params.slug)
          await deps.runner.execute('finish', { spaceName }, signal ?? deps.signal)
          return okJson({ ok: true, spaceName, finished: true })
        } catch (err) { return safeErr(err) }
      },
    }),
  ]

  if (deps.mode === 'readonly') return readonlyTools

  const writeTools: ToolDefinition[] = [
    defineTool({
      name: 'ego_act',
      label: 'Interact With Controlled Ego Page',
      description: '在 Agent 专属标签页执行受控 DOM 动作；执行前自动探测目标元素元数据，命中高危关键词/提交/密码表单或无法探测时一律强制单次审批（full-trust 不可豁免）。',
      parameters: Type.Object({
        action: Type.Union([Type.Literal('click'), Type.Literal('dblclick'), Type.Literal('fill'), Type.Literal('selectOption'), Type.Literal('hover'), Type.Literal('focus'), Type.Literal('press')]),
        target: Type.String(), value: Type.Optional(Type.String()), slug: Type.Optional(Type.String()), tab: Type.Optional(Type.String()),
        scope: Type.Optional(Type.Union([Type.Literal('viewport'), Type.Literal('full_page')])),
      }),
      execute: async (_id, params, signal) => {
        try {
          const sig = signal ?? deps.signal, spaceName = spaceFor(params.slug)
          const inspected = await deps.runner.execute('inspect', { spaceName, target: params.target, ...(params.tab ? { tab: params.tab } : {}) }, sig)
          await deps.runner.enforceUrlSafety(spaceName, inspected.url, inspected.tab, sig)
          const assessment = assessEgoActionRisk(params.action, inspected.data?.meta as EgoElementMeta | undefined)
          const needApproval = assessment.highRisk || deps.approvalMode === 'always-ask'
          if (needApproval) {
            const reason = assessment.highRisk ? assessment.reason : '当前处于 always-ask 审批模式'
            const approval = await runWithSingleApproval(deps, {
              toolName: 'ego_act',
              question: `任务「${deps.taskTitle}」请求在浏览器执行 ${params.action}(${params.target})：${reason}`,
              reason, inputSummary: `${params.action} ${params.target} @ ${inspected.url ?? ''}`, signal: sig,
            })
            if (!approval.approved) return failJson(`老板拒绝了高危浏览器操作 ego_act(${params.action})${approval.note ? `：${scrub(approval.note)}` : ''}`)
          }
          const res = await deps.runner.execute('act', {
            spaceName, action: params.action, target: params.target, ...(params.value !== undefined ? { value: params.value } : {}),
            ...(params.tab ? { tab: params.tab } : {}), ...(params.scope ? { scope: params.scope } : {}),
          }, sig)
          const checkedUrl = await deps.runner.enforceUrlSafety(spaceName, res.url, res.tab, sig)
          return okJson({ ok: true, spaceName, url: checkedUrl.toString(), title: scrub(res.title ?? ''), tab: res.tab, approved: needApproval }, deps.runner.formatSnapshot(String(res.data?.snapshot ?? '')))
        } catch (err) { return safeErr(err) }
      },
    }),
    defineTool({
      name: 'ego_upload',
      label: 'Upload Workspace File via Controlled Ego',
      description: '向网页文件控件上传工作目录内受检普通文件（硬拒 .env*/.key/.pem/.git 与软链越界；每次强制单次审批，full-trust 不可豁免）。',
      parameters: Type.Object({ target: Type.String(), files: Type.Array(Type.String(), { minItems: 1 }), slug: Type.Optional(Type.String()), tab: Type.Optional(Type.String()) }),
      execute: async (_id, params, signal) => {
        try {
          const sig = signal ?? deps.signal, spaceName = spaceFor(params.slug)
          const safeFiles = params.files.map(f => assertSafeUploadPath(f, deps.workDir))
          const approval = await runWithSingleApproval(deps, {
            toolName: 'ego_upload',
            question: `任务「${deps.taskTitle}」请求上传 ${safeFiles.length} 个本地文件至网页控件 ${params.target}`,
            reason: '向外部网页上传本地文件始终需要单次人工确认', inputSummary: safeFiles.join(', '), signal: sig,
          })
          if (!approval.approved) return failJson(`老板拒绝了文件上传 ego_upload${approval.note ? `：${scrub(approval.note)}` : ''}`)
          const res = await deps.runner.execute('upload', { spaceName, target: params.target, files: safeFiles, ...(params.tab ? { tab: params.tab } : {}) }, sig)
          const checkedUrl = await deps.runner.enforceUrlSafety(spaceName, res.url, res.tab, sig)
          return okJson({ ok: true, spaceName, url: checkedUrl.toString(), tab: res.tab, uploadedCount: safeFiles.length }, deps.runner.formatSnapshot(String(res.data?.snapshot ?? '')))
        } catch (err) { return safeErr(err) }
      },
    }),
    defineTool({
      name: 'ego_handoff',
      label: 'Hand Off Ego Page to User',
      description: '挂起当前浏览器空间交由老板在真实窗口完成扫码/验证码/确认，审批期间暂停 Watchdog，确认后收回控制并返回最新快照。',
      parameters: Type.Object({ reason: Type.String(), slug: Type.Optional(Type.String()), tab: Type.Optional(Type.String()) }),
      execute: async (_id, params, signal) => {
        try {
          const sig = signal ?? deps.signal, spaceName = spaceFor(params.slug)
          await deps.runner.execute('handoff', { spaceName }, sig)
          const approval = await runWithSingleApproval(deps, {
            toolName: 'ego_handoff',
            question: `任务「${deps.taskTitle}」需要你在浏览器空间 ${spaceName} 人工操作：${scrub(params.reason)}`,
            reason: '人工接力（登录/扫码/滑块/确认）', inputSummary: scrub(params.reason), signal: sig,
          })
          if (!approval.approved) return failJson(`老板取消或拒绝了人工接力 ego_handoff${approval.note ? `：${scrub(approval.note)}` : ''}`)
          const res = await deps.runner.execute('takeover', { spaceName, ...(params.tab ? { tab: params.tab } : {}) }, sig)
          const checkedUrl = await deps.runner.enforceUrlSafety(spaceName, res.url, res.tab, sig)
          return okJson({ ok: true, spaceName, url: checkedUrl.toString(), title: scrub(res.title ?? ''), tab: res.tab, resumed: true }, deps.runner.formatSnapshot(String(res.data?.snapshot ?? '')))
        } catch (err) { return safeErr(err) }
      },
    }),
  ]
  return [...readonlyTools, ...writeTools]
}
