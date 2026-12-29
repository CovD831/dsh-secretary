/** 吸底审批卡纯逻辑状态机：键盘放行/驳回分流、600ms 防误触冷却与 IME 保护。 */
import type { ApprovalGrantScope, RulingItem } from '../types.ts'

export const RULING_DOCK_COOLDOWN_MS = 600

export interface RulingDockSeen {
  readonly rulingId: string
  readonly shownAt: number
  readonly carried: boolean
}

export type RulingDockIgnoreWhy = 'repeat' | 'cooldown' | 'covered' | 'high_risk' | 'options' | 'prereq' | 'proposal'

export type RulingDockDecision =
  | { readonly action: 'passthrough' }
  | { readonly action: 'approve'; readonly grantScope?: ApprovalGrantScope }
  | { readonly action: 'reject'; readonly note: string }
  | { readonly action: 'ignore'; readonly why: RulingDockIgnoreWhy }

export interface RulingDockDecisionInput {
  readonly text: string
  readonly hasAttachments: boolean
  readonly seen: RulingDockSeen | null
  readonly now: number
  readonly repeat: boolean
  readonly modEnter: boolean
  readonly covered: boolean
}

/** 判定是否处于输入法组字态（含 Safari/WebKit keyCode 229 与 Process 键边缘坑）。 */
export function isImeComposing(ev: {
  readonly isComposing?: boolean
  readonly keyCode?: number
  readonly key?: string
}): boolean {
  return Boolean(ev.isComposing || ev.keyCode === 229 || ev.key === 'Process')
}

export function isToolLikeApproval(ruling: RulingItem): boolean {
  if (ruling.kind === 'secretary_ask' || ruling.kind === 'blocked_prereq' || ruling.kind === 'proposal') return false
  if (ruling.kind === 'tool_approval') return true
  return ruling.toolName === 'workflow.gate' || !(ruling.options && ruling.options.length > 0)
}

/** 仅普通 scoped 工具审批允许空 Enter 快速放行；高危 once、工作流门禁与提问卡一律禁止空 Enter。 */
export function canApproveWithEmptyEnter(ruling: RulingItem): boolean {
  return ruling.kind === 'tool_approval'
    && ruling.toolName !== 'workflow.gate'
    && (ruling.maxGrantScope === 'thread' || ruling.maxGrantScope === 'persistent')
}

export function canApproveWithModEnter(ruling: RulingItem): boolean {
  return isToolLikeApproval(ruling)
}

/** 仅识别形如 `/cmd` 的显式指令，避免 `/usr/bin/rm` 等路径文本被误判成斜杠指令。 */
export function isExplicitSlashCommand(trimmed: string): boolean {
  return /^\/[A-Za-z][\w:-]*(?:\s|$)/.test(trimmed)
}

export function decideRulingDockAction(
  ruling: RulingItem | undefined,
  input: RulingDockDecisionInput,
): RulingDockDecision {
  if (!ruling) return { action: 'passthrough' }
  if (input.repeat) return { action: 'ignore', why: 'repeat' }
  if (input.covered) return { action: 'ignore', why: 'covered' }

  const trimmed = input.text.trim()
  if (trimmed.length > 0) {
    if (isExplicitSlashCommand(trimmed)) return { action: 'passthrough' }
    if (input.seen && input.seen.rulingId === ruling.id && input.seen.carried) {
      return { action: 'passthrough' }
    }
    if (!isToolLikeApproval(ruling)) return { action: 'passthrough' }
    return { action: 'reject', note: trimmed }
  }

  if (input.hasAttachments) return { action: 'passthrough' }

  const elapsed = input.seen && input.seen.rulingId === ruling.id ? (input.now - input.seen.shownAt) : 0
  if (elapsed < RULING_DOCK_COOLDOWN_MS) return { action: 'ignore', why: 'cooldown' }
  if (ruling.kind === 'blocked_prereq') return { action: 'ignore', why: 'prereq' }
  if (ruling.kind === 'proposal') return { action: 'ignore', why: 'proposal' }
  if (ruling.kind !== 'tool_approval' && ruling.options && ruling.options.length > 0) {
    return { action: 'ignore', why: 'options' }
  }
  if (input.modEnter) {
    if (canApproveWithModEnter(ruling)) {
      return { action: 'approve', ...(ruling.toolName === 'workflow.gate' ? {} : { grantScope: 'once' as const }) }
    }
    return { action: 'ignore', why: 'options' }
  }
  if (canApproveWithEmptyEnter(ruling)) return { action: 'approve', grantScope: 'once' as const }
  return { action: 'ignore', why: 'high_risk' }
}

export function rulingDockIdleHint(ruling: RulingItem, carried: boolean, hasPostDraft: boolean): string {
  if (hasPostDraft) {
    return ruling.toolName === 'workflow.gate' ? '按 Enter 附带这段理由中止' : '按 Enter 附带这段理由拒绝'
  }
  if (carried) return '卡片出现前已写好的内容，按 Enter 照常发送/排队'
  if (ruling.kind === 'blocked_prereq') return '缺件阻塞：请点击上方卡片补齐后点已补齐续跑'
  if (ruling.kind === 'proposal') return '异步建议：请在上方或收件箱中点击采纳或忽略'
  if (ruling.kind !== 'tool_approval' && ruling.options && ruling.options.length > 0) {
    return '请在上方卡片直接点击一个选项'
  }
  if (ruling.toolName === 'workflow.gate') return '输入理由按 Enter 中止；⌘/Ctrl+Enter 拍板放行'
  if (canApproveWithEmptyEnter(ruling)) return '空着按 Enter 允许本次；输入理由按 Enter 拒绝'
  return '高危或单次审批：输入理由按 Enter 拒绝，⌘/Ctrl+Enter 允许本次'
}

export function rulingDockIgnoreHint(why: RulingDockIgnoreWhy): string {
  switch (why) {
    case 'repeat': return '长按连发已忽略，请松手后再确认'
    case 'cooldown': return '审批卡刚就绪，请稍候半秒再按 Enter 防误触'
    case 'covered': return '当前有浮层遮挡，请先关闭弹窗后再操作'
    case 'high_risk': return '高危或单次审批需点击按钮或按 ⌘/Ctrl+Enter 确认'
    case 'options': return '多选提问请直接点击上方选项按钮'
    case 'prereq': return '缺件阻塞需点击上方卡片补齐后点已补齐续跑'
    case 'proposal': return '异步建议请在收件箱中点击采纳或忽略'
  }
}
