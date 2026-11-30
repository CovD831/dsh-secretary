/** 桌面私人秘书 L0 封闭集秒回与 L1 真实库事实瞬时预回执（纯函数，零副作用）。 */
import { ticketStage, type Ticket } from '../../core/index.ts'
import type { WorkspaceDef } from '../../workspaces/index.ts'
import type { RulingItem } from '../ruling-queue.ts'
import type { SecretaryExpression } from './secretary-core.ts'

export interface SecretaryFastState {
  readonly openTickets: readonly Ticket[]
  readonly pendingRulings: readonly RulingItem[]
  readonly workspaces: readonly WorkspaceDef[]
  readonly now: Date
}

export interface FastReplyResult {
  readonly intent: 'greeting' | 'status'
  readonly text: string
  readonly expression: SecretaryExpression
}

const COMPLEX_GUARD = /帮我|排查|修复|修改|实现|检查|看看|看下|分析|重构|记住|以后|不要|别|派|写|删|为什么|怎么(?!样)|上次|之前|记得|你是谁|介绍|做什么|能干嘛/
const GREETING_RE = /^(?:你好(?:呀|啊|呢)?|您好|嗨|哈喽|hello|hi|hey|在吗|在不在|在么|早|早安|早上好|上午好|中午好|下午好|晚上好|晚安)(?:[\s]*(?:秘书|小秘))?$/i
const STATUS_RE = /^(?:现在|目前|当前)?(?:有(?:什么|啥|哪些|没有)?(?:工单|任务|进度|待办|待拍板|待处理)(?:吗|么|呢)?|(?:工单|任务|整体)?(?:进度|状态)(?:怎么样|如何|呢)?|查(?:一下|查|看)?(?:进度|状态|工单|待办)(?:吗|呢)?)$/
const MEMORY_INTENT_RE = /记得|记住|上次|之前|偏好|习惯|手账|备忘|提到|说过/

function countOpen(state: SecretaryFastState) {
  let working = 0
  let waitingPerson = 0
  for (const t of state.openTickets) {
    const stage = ticketStage(t).stage
    if (stage === 'working') working += 1
    else if (stage === 'person') waitingPerson += 1
  }
  return { working, waitingPerson, pendingRulings: state.pendingRulings.length }
}

function greetingPrefix(text: string, now: Date): string {
  if (/^(?:早|早安|早上好)/.test(text)) return '早安，老板！'
  if (/^上午好/.test(text)) return '上午好，老板！'
  if (/^中午好/.test(text)) return '中午好，老板！'
  if (/^下午好/.test(text)) return '下午好，老板！'
  if (/^(?:晚上好|晚安)/.test(text)) return '晚上好，老板！'
  if (/^(?:在吗|在不在|在么)/.test(text)) return '在的，老板！'
  const hour = now.getHours()
  if (hour >= 5 && hour < 11) return '早安，老板！'
  if (hour >= 11 && hour < 14) return '中午好，老板！'
  if (hour >= 14 && hour < 19) return '下午好，老板！'
  return '在的，老板！'
}

/** 仅对极窄封闭集纯寒暄/纯状态快查返回秒回结果；任一复杂或夹带诉求均返回 undefined 交给大模型。 */
export function trySecretaryFastReply(rawText: string, state: SecretaryFastState): FastReplyResult | undefined {
  const s = rawText.trim().replace(/[。！!？?～~，,\s]+$/g, '').trim()
  if (!s || s.length > 24 || /[，,；;\n]/.test(s) || COMPLEX_GUARD.test(s)) return undefined

  const { working, waitingPerson, pendingRulings } = countOpen(state)
  if (GREETING_RE.test(s)) {
    const head = greetingPrefix(s, state.now)
    const extra = waitingPerson > 0 ? `、${waitingPerson} 个待人工回复` : ''
    return {
      intent: 'greeting',
      expression: 'happy',
      text: `${head}目前有 ${working} 个在跑工单${extra}、${pendingRulings} 项待您拍板，随时可以吩咐。`,
    }
  }
  if (STATUS_RE.test(s)) {
    if (working === 0 && waitingPerson === 0 && pendingRulings === 0) {
      return {
        intent: 'status',
        expression: 'happy',
        text: '目前有 0 个在跑工单，也没有待您拍板的事项，随时可吩咐新任务。',
      }
    }
    const parts = [`${working} 个在跑`]
    if (waitingPerson > 0) parts.push(`${waitingPerson} 个待人工回复`)
    parts.push(`${pendingRulings} 项待拍板`)
    const titles = state.openTickets.slice(0, 3).map(t => `「${t.title}」`).join('、')
    const suffix = titles ? `：${titles}${state.openTickets.length > 3 ? ' 等' : ''}` : ''
    return {
      intent: 'status',
      expression: pendingRulings > 0 ? 'concerned' : working > 0 ? 'neutral' : 'happy',
      text: `当前有 ${parts.join('、')}${suffix}。`,
    }
  }
  return undefined
}

/** 判断指令是否涉及回忆、习惯、纠偏或记忆手账线索。 */
export function hasMemoryIntent(text: string): boolean {
  return MEMORY_INTENT_RE.test(text)
}

/** 根据本地真实状态生成 0~1.5s 首字前瞬态预回执（绝不猜答案、绝不写历史真源）。 */
export function buildInstantAck(
  text: string,
  state: SecretaryFastState & { readonly memoryHits?: number; readonly deepThink?: boolean },
): string {
  if (state.deepThink) return '收到，已开启深度思考模式，正在综合分析…'
  const { working, pendingRulings } = countOpen(state)
  if (hasMemoryIntent(text)) {
    const hits = state.memoryHits ?? 0
    return hits > 0
      ? `收到，正在翻看备忘手账（命中 ${hits} 条相关记录），马上结合上下文回复…`
      : '收到，正在翻看备忘手账核对相关记录…'
  }
  if (/工单|进度|状态|待办|拍板|阻塞|卡/.test(text)) {
    return `收到，正在核对当前 ${working} 个在跑工单、${pendingRulings} 项待拍板并整理答复…`
  }
  if (/帮我|排查|修复|修改|实现|检查|看看|看下|分析|重构|派|写|删/.test(text)) {
    return `收到，正在核对当前 ${Math.max(1, state.workspaces.length)} 个工作区配置与规则后回复…`
  }
  return '收到，正在整理回复…'
}
