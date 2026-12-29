/** 同群滚动连发聚合、macOS 原生 P0 横幅冷却通知与时段摘要构造器。 */
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { promisify } from 'node:util'
import type { TextCompletionFn } from '../../memory/dreamer-llm.ts'
import type { ImRawMessage } from './parsers.ts'
import type { ImRuleEvaluation } from './rule-engine.ts'
import type { ImDigestItem, ImDigestReport, ImProcessedSignal } from './store.ts'

export type ImDeliveryMode = 'inbox' | 'inbox_notify' | 'feed'
export type DesktopNotifyFn = (input: { readonly title: string; readonly body: string; readonly chatKey: string }) => Promise<void> | void

const execFileAsync = promisify(execFile)
const PLAT_ZH: Record<string, string> = { wechat: '微信', qq: 'QQ', telegram: 'Telegram', muse: 'Muse', custom: '外部源' }
const PRIO_ORD: Record<string, number> = { P0: 0, P1: 1, P2: 2 }

function safeParseJsonObj(raw: string): Record<string, unknown> | undefined {
  let txt = raw.trim()
  if (txt.startsWith('```')) txt = txt.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
  try {
    const v = JSON.parse(txt)
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
  } catch { return undefined }
}

const higherSigPrio = (a?: 'P0' | 'P1' | 'P2', b?: 'P0' | 'P1' | 'P2'): 'P0' | 'P1' | 'P2' => {
  const pa = a ?? 'P2', pb = b ?? 'P2'
  return (PRIO_ORD[pa] ?? 2) <= (PRIO_ORD[pb] ?? 2) ? pa : pb
}

function buildSuggestedAction(flags: {
  readonly priority: 'P0' | 'P1' | 'P2'
  readonly truncated: boolean
  readonly mediaTypes: readonly string[]
  readonly hasDdl: boolean
  readonly isMention: boolean
}): string {
  const tips: string[] = []
  if (flags.truncated) tips.push('原文较长已被系统通知截断，建议回原群查看全文')
  if (flags.mediaTypes.length > 0) tips.push('含图片/文件等附件，通知仅显示占位')
  if (flags.hasDdl) tips.push('识别到时间或待办线索，可一键转为追踪提醒')
  if (flags.isMention) tips.push('群内直接提及你，建议确认是否需回复')
  if (!tips.length && flags.priority === 'P0') tips.push('建议抽空查看原群上下文')
  return tips.slice(0, 3).join('；')
}

export async function sendMacDesktopNotification(input: { readonly title: string; readonly body: string }): Promise<void> {
  if (process.platform !== 'darwin' || process.env['VITEST']) return
  const title = input.title.replace(/[\r\n]+/g, ' ').trim().slice(0, 80) || '总秘群聊紧急信号'
  const body = input.body.replace(/[\r\n]+/g, ' ').trim().slice(0, 180)
  if (!body) return
  try {
    await execFileAsync('/usr/bin/osascript', [
      '-e', 'on run argv',
      '-e', 'display notification (item 2 of argv) with title (item 1 of argv)',
      '-e', 'end run',
      '--', title, body,
    ], { timeout: 3000 })
  } catch { /* ignore system notification failure */ }
}

export class ImIncidentAggregator {
  private readonly activeByChat = new Map<string, { signalId: string; lastTs: number; notifiedP0: boolean }>()
  private readonly lastDesktopNotifyAt = new Map<string, number>()

  findMergeTarget(
    chatKey: string,
    msgTs: number,
    mergeWindowSeconds: number,
    getSignal: (id: string) => ImProcessedSignal | undefined,
  ): { readonly prev: ImProcessedSignal; readonly notifiedP0: boolean } | undefined {
    if (mergeWindowSeconds <= 0) return undefined
    const slot = this.activeByChat.get(chatKey)
    if (!slot || Math.abs(msgTs - slot.lastTs) > mergeWindowSeconds) return undefined
    const prev = getSignal(slot.signalId)
    if (!prev || prev.read_at != null) return undefined
    return { prev, notifiedP0: slot.notifiedP0 }
  }

  async buildOrMergeSignal(input: {
    readonly msg: ImRawMessage
    readonly evalRes: ImRuleEvaluation
    readonly msgTs: number
    readonly nowSec: number
    readonly mergeTarget?: { readonly prev: ImProcessedSignal; readonly notifiedP0: boolean }
    readonly aiEnabled: boolean
    readonly completeFn?: TextCompletionFn
    readonly getRecentContext: (platform: string, chatId: string, limit: number) => Array<Record<string, unknown>>
  }): Promise<ImProcessedSignal> {
    const { msg, evalRes, msgTs, nowSec, mergeTarget } = input
    const chatKey = `${msg.platform}:${msg.chatId}`
    const chatLabel = msg.chatName || msg.chatId
    const platLabel = PLAT_ZH[msg.platform] ?? msg.platform
    const msgPrio: 'P0' | 'P1' | 'P2' = evalRes.priority === 'DROP' ? 'P2' : evalRes.priority
    const priority = mergeTarget ? higherSigPrio(mergeTarget.prev.priority, msgPrio) : msgPrio
    const isMention = Boolean(mergeTarget?.prev.is_mention || evalRes.isSelfMention)
    const hasDdl = Boolean(mergeTarget?.prev.has_ddl || evalRes.hasActionCue)
    const truncated = Boolean(mergeTarget?.prev.truncated || msg.truncated)
    const mediaTypes = [...new Set([...(mergeTarget?.prev.media_types ?? []), ...msg.mediaTypes])]
    const matchedRules = [...new Set([...(mergeTarget?.prev.matched_rules ?? []), ...evalRes.matchedRules])]
    let srcIds = [...new Set([...(mergeTarget?.prev.source_event_ids ?? []), msg.eventId])]
    const messageCount = mergeTarget ? (mergeTarget.prev.message_count ?? 1) + 1 : 1
    const line = `${msg.sender || '群成员'}: ${msg.text}`
    const prevLines = mergeTarget?.prev.raw_excerpt ? mergeTarget.prev.raw_excerpt.split('\n').filter(Boolean) : []
    const rawExcerpt = [...prevLines, line].slice(-6).join('\n').slice(-800)

    let title = `[${priority}] ${platLabel} · ${chatLabel}`
    let summary = evalRes.matchedRules.some(r => r.startsWith('burst_spike:'))
      ? `该群出现短时刷屏波动（${evalRes.burstCount} 条）：${line}`
      : messageCount > 1
        ? `连发 ${messageCount} 条上下文（最新 ${msg.sender || '群成员'}）：${msg.text}`
        : line
    let actionNeeded = priority === 'P0' || isMention || hasDdl
    let suggestedAction = buildSuggestedAction({ priority, truncated, mediaTypes, hasDdl, isMention })

    if (input.aiEnabled && input.completeFn) {
      const ctx = input.getRecentContext(msg.platform, msg.chatId, 10)
      const lines = ctx.map(c => `- ${String(c.sender || '成员')}: ${String(c.text || '')}`).join('\n')
      try {
        const res = await input.completeFn({
          system: '你是克制精准的私人信息分诊助手，只输出合法 JSON 对象。',
          user: `总结触发规则的群聊上下文，输出 {"title":"15字内标题","summary":"1-2句事实总结","action_needed":true/false,"suggested_action":"建议"}。\n群:${chatLabel}\n规则:${matchedRules.join(',')}\n上下文:\n${lines}`,
          maxTokens: 320, temperature: 0.1,
        })
        const parsed = res?.text ? safeParseJsonObj(res.text) : undefined
        if (parsed) {
          if (typeof parsed.title === 'string' && parsed.title.trim()) title = parsed.title.trim()
          if (typeof parsed.summary === 'string' && parsed.summary.trim()) summary = parsed.summary.trim()
          if (typeof parsed.action_needed === 'boolean') actionNeeded = parsed.action_needed
          if (typeof parsed.suggested_action === 'string' && parsed.suggested_action.trim()) suggestedAction = parsed.suggested_action.trim()
          if (ctx.length) srcIds = ctx.map(c => String(c.event_id))
        }
      } catch { /* fallback to deterministic summary */ }
    }

    const sig: ImProcessedSignal = {
      signal_id: mergeTarget ? mergeTarget.prev.signal_id : `sig_${randomBytes(6).toString('hex')}`,
      priority, platform: msg.platform, chat_id: msg.chatId, chat_name: chatLabel,
      sender: msg.sender, title, summary, action_needed: actionNeeded,
      suggested_action: suggestedAction, matched_rules: matchedRules, source_event_ids: srcIds,
      raw_excerpt: rawExcerpt, created_at: mergeTarget ? mergeTarget.prev.created_at : nowSec,
      updated_at: nowSec, read_at: null, message_count: messageCount, truncated,
      media_types: mediaTypes, has_ddl: hasDdl, is_mention: isMention,
    }
    this.activeByChat.set(chatKey, {
      signalId: sig.signal_id, lastTs: msgTs, notifiedP0: Boolean(mergeTarget?.notifiedP0),
    })
    return sig
  }

  async maybeNotifyDesktopP0(
    sig: ImProcessedSignal,
    mode: ImDeliveryMode,
    cooldownSec: number,
    nowSec: number,
    notifyFn?: DesktopNotifyFn,
  ): Promise<boolean> {
    if (mode !== 'inbox_notify' || sig.priority !== 'P0') return false
    const chatKey = `${sig.platform}:${sig.chat_id}`
    const last = this.lastDesktopNotifyAt.get(chatKey)
    if (last !== undefined && (nowSec - last) < cooldownSec) return false
    this.lastDesktopNotifyAt.set(chatKey, nowSec)
    const slot = this.activeByChat.get(chatKey)
    if (slot) slot.notifiedP0 = true
    const fn = notifyFn ?? (async ({ title, body }) => sendMacDesktopNotification({ title, body }))
    await fn({ title: sig.title, body: sig.summary, chatKey })
    return true
  }
}

export function buildDigestReport(msgs: ReadonlyArray<Record<string, unknown>>, nowSec: number): ImDigestReport {
  const grouped = new Map<string, Array<Record<string, unknown>>>()
  for (const m of msgs) {
    const k = `${String(m.platform)}::${String(m.chat_id)}`
    const list = grouped.get(k) ?? []; list.push(m); grouped.set(k, list)
  }
  const items: ImDigestItem[] = []
  for (const list of grouped.values()) {
    const last = list[list.length - 1]!, platform = String(last.platform), chatId = String(last.chat_id), chatName = String(last.chat_name || chatId)
    const prio: 'P0' | 'P1' | 'P2' = list.some(x => x.priority === 'P0') ? 'P0' : list.some(x => x.priority === 'P1') ? 'P1' : 'P2'
    const urls = [...new Set(list.flatMap(x => (Array.isArray(x.urls) ? x.urls.map(String) : [])))]
    const keyPoints = list.slice(-5).map(m => `${String(m.sender || '成员')}: ${String(m.text || '').slice(0, 120)}`)
    items.push({
      platform, chat_id: chatId, chat_name: chatName, message_count: list.length,
      summary: `共 ${list.length} 条有效消息，最新：${String(last.sender || '成员')} 提到「${String(last.text || '').slice(0, 70)}」`,
      key_points: keyPoints, action_items: [], urls, priority: prio,
    })
  }
  items.sort((a, b) => ((PRIO_ORD[a.priority] ?? 2) - (PRIO_ORD[b.priority] ?? 2)) || (b.message_count - a.message_count))
  const windowStart = Math.min(...msgs.map(m => Number(m.timestamp))), windowEnd = Math.max(...msgs.map(m => Number(m.timestamp)))
  const headline = `${items.length} 个活跃会话 · ${msgs.length} 条有效消息`
  const markdown = [`# ${headline}`, ...items.map(i => `## [${i.priority}] ${i.platform} · ${i.chat_name} (${i.message_count} 条)\n${i.summary}\n${i.key_points.map(k => `- ${k}`).join('\n')}`)].join('\n\n')
  return {
    digest_id: `dig_${randomBytes(6).toString('hex')}`, window_start: windowStart, window_end: windowEnd,
    message_count: msgs.length, chat_count: items.length, headline, markdown, items, created_at: nowSec, read_at: null,
  }
}