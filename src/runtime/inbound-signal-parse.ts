/** 群聊入站信号解析、先脱敏后截断及伪造隔离标签转义纯逻辑。 */
import { randomBytes } from 'node:crypto'
import { scrubVaultAndRedact } from './vault-scrub.ts'

export type InboundPlatform = 'wechat' | 'qq' | 'telegram' | 'muse' | 'custom'
export type InboundPriority = 'P0' | 'P1' | 'P2'
export type InboundSourceKind = 'im-gateway' | 'generic'

export interface InboundDigestChatItem {
  readonly platform: InboundPlatform
  readonly chatName: string
  readonly messageCount: number
  readonly summary: string
  readonly keyPoints: readonly string[]
  readonly actionItems: readonly string[]
  readonly priority: InboundPriority
}

export type ParsedInboundEnvelope =
  | { readonly kind: 'ping' }
  | {
      readonly kind: 'signal'
      readonly extId: string
      readonly eventId: string
      readonly platform: InboundPlatform
      readonly priority: InboundPriority
      readonly chatName: string
      readonly sender: string
      readonly title: string
      readonly summary: string
      readonly suggestedAction: string
      readonly rawExcerpt: string
      readonly matchedRules: readonly string[]
      readonly actionNeeded: boolean
      readonly messageCount: number
      readonly truncated: boolean
      readonly mediaTypes: readonly string[]
      readonly hasDdl: boolean
      readonly isMention: boolean
    }
  | {
      readonly kind: 'digest'
      readonly extId: string
      readonly eventId: string
      readonly headline: string
      readonly markdown: string
      readonly messageCount: number
      readonly chatCount: number
      readonly items: readonly InboundDigestChatItem[]
    }

const PLATFORMS = new Set<InboundPlatform>(['wechat', 'qq', 'telegram', 'muse', 'custom'])
const PRIORITIES = new Set<InboundPriority>(['P0', 'P1', 'P2'])
export const PLATFORM_LABELS: Record<InboundPlatform, string> = { wechat: '微信', qq: 'QQ', telegram: 'Telegram', muse: 'Muse', custom: '外部源' }

const httpErr = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode })
const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v))
const normPlatform = (v: unknown): InboundPlatform => PLATFORMS.has(String(v).toLowerCase() as InboundPlatform) ? String(v).toLowerCase() as InboundPlatform : 'custom'
const normPriority = (v: unknown, fallback: InboundPriority): InboundPriority => PRIORITIES.has(String(v).toUpperCase() as InboundPriority) ? String(v).toUpperCase() as InboundPriority : fallback
const normNonNegInt = (v: unknown): number => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0

export function cleanUntrusted(val: unknown, maxLen: number, getVaultSecrets?: () => readonly string[]): string {
  if (typeof val !== 'string') return ''
  const stripped = val.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '')
  const scrubbed = scrubVaultAndRedact(stripped, getVaultSecrets)
  return scrubbed.replace(/<(\/?untrusted_)/gi, '&lt;$1').trim().slice(0, maxLen)
}

function cleanStrList(val: unknown, maxItems: number, maxItemLen: number, getVaultSecrets?: () => readonly string[]): string[] {
  if (!Array.isArray(val)) return []
  return val.slice(0, maxItems).map(x => cleanUntrusted(x, maxItemLen, getVaultSecrets)).filter(Boolean)
}

export function parseInboundEnvelope(rawBody: unknown, secrets?: () => readonly string[]): ParsedInboundEnvelope {
  if (!isRec(rawBody)) throw httpErr(400, '请求体必须为 JSON 对象')
  const rawType = rawBody.type
  if (rawType !== undefined && rawType !== 'signal' && rawType !== 'digest') throw httpErr(400, '仅支持 signal 或 digest 类型事件')
  const kind: 'signal' | 'digest' = rawType === 'digest' ? 'digest' : 'signal'
  const payloadObj = isRec(rawBody.payload) ? rawBody.payload : rawBody
  if (rawBody.test === true || (kind === 'signal' && payloadObj.signal_id === 'sig_test_ping')) return { kind: 'ping' }

  if (kind === 'signal') {
    const extId = cleanUntrusted(payloadObj.signal_id ?? payloadObj.event_id ?? payloadObj.id, 80, secrets)
    const platform = normPlatform(payloadObj.platform)
    const priority = normPriority(payloadObj.priority, 'P1')
    const chatName = cleanUntrusted(payloadObj.chat_name ?? payloadObj.chatName, 80, secrets)
    const sender = cleanUntrusted(payloadObj.sender, 64, secrets)
    const rawTitle = cleanUntrusted(payloadObj.title, 160, secrets)
    const rawSummary = cleanUntrusted(payloadObj.summary ?? payloadObj.text, 600, secrets)
    if (!rawTitle && !rawSummary) throw httpErr(400, 'signal 必须包含 title 或 summary')
    return {
      kind: 'signal', extId, eventId: extId || `sig_${randomBytes(6).toString('hex')}`,
      platform, priority, chatName, sender,
      title: rawTitle || rawSummary.slice(0, 80), summary: rawSummary || rawTitle,
      suggestedAction: cleanUntrusted(payloadObj.suggested_action ?? payloadObj.suggestedAction, 240, secrets),
      rawExcerpt: cleanUntrusted(payloadObj.raw_excerpt ?? payloadObj.rawExcerpt, 800, secrets),
      matchedRules: cleanStrList(payloadObj.matched_rules ?? payloadObj.matchedRules, 8, 40, secrets),
      actionNeeded: Boolean(payloadObj.action_needed ?? payloadObj.actionNeeded),
      messageCount: Math.max(1, normNonNegInt(payloadObj.message_count ?? payloadObj.messageCount)),
      truncated: Boolean(payloadObj.truncated),
      mediaTypes: cleanStrList(payloadObj.media_types ?? payloadObj.mediaTypes, 6, 24, secrets),
      hasDdl: Boolean(payloadObj.has_ddl ?? payloadObj.hasDdl),
      isMention: Boolean(payloadObj.is_mention ?? payloadObj.isMention),
    }
  }

  const extId = cleanUntrusted(payloadObj.digest_id ?? payloadObj.id, 80, secrets)
  const rawHeadline = cleanUntrusted(payloadObj.headline, 160, secrets)
  const markdown = cleanUntrusted(payloadObj.markdown, 2400, secrets)
  if (!rawHeadline && !markdown) throw httpErr(400, 'digest 必须包含 headline 或 markdown')
  const rawItems = Array.isArray(payloadObj.items) ? payloadObj.items.slice(0, 8) : []
  const items: InboundDigestChatItem[] = rawItems.filter(isRec).map(it => ({
    platform: normPlatform(it.platform),
    chatName: cleanUntrusted(it.chat_name ?? it.chatName, 80, secrets) || '未命名群聊',
    messageCount: normNonNegInt(it.message_count ?? it.messageCount),
    summary: cleanUntrusted(it.summary, 280, secrets),
    keyPoints: cleanStrList(it.key_points ?? it.keyPoints, 4, 120, secrets),
    actionItems: cleanStrList(it.action_items ?? it.actionItems, 4, 120, secrets),
    priority: normPriority(it.priority, 'P2'),
  }))
  return {
    kind: 'digest', extId, eventId: extId || `dig_${randomBytes(6).toString('hex')}`,
    headline: rawHeadline || '群聊时段摘要', markdown,
    messageCount: normNonNegInt(payloadObj.message_count ?? payloadObj.messageCount),
    chatCount: normNonNegInt(payloadObj.chat_count ?? payloadObj.chatCount),
    items,
  }
}
