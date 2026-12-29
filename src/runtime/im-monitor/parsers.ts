/** macOS usernoted 通知与 NapCat OneBot 11 入站消息纯解析器（兼容 NSKeyedArchiver、未读前缀与结构诊断）。 */
import { createHash } from 'node:crypto'
import { parseBplist } from './bplist.ts'

export type ImPlatform = 'wechat' | 'qq' | 'telegram' | 'muse' | 'custom'
export type ImMessageSource = 'usernoted' | 'onebot11' | 'simulate'

export interface ImRawMessage {
  readonly eventId: string
  readonly platform: ImPlatform
  readonly source: ImMessageSource
  readonly chatId: string
  readonly chatName: string
  readonly isGroup: boolean
  readonly sender: string
  readonly text: string
  readonly timestamp: number
  readonly truncated: boolean
  readonly mediaTypes: readonly string[]
  readonly urls: readonly string[]
  readonly rawMeta: Readonly<Record<string, unknown>>
}

const COCOA_EPOCH_OFFSET = 978_307_200
const URL_RE = /https?:\/\/[^\s<>\"'\]）]+/g
const CQ_RE = /\[CQ:([a-zA-Z0-9_-]+)(?:,([^\]]+))?\]/g
const UNREAD_PREFIX_RE = /^\[(\d+)条\]\s*/
const SENDER_COLON_RE = /^([^:：\n]{1,48}):\s+([\s\S]+)$/

const BUNDLE_TO_PLATFORM: Readonly<Record<string, ImPlatform>> = {
  'com.tencent.xinwechat': 'wechat',
  'com.tencent.qq': 'qq',
  'ru.keepcoder.telegram': 'telegram',
  'org.telegram.desktop': 'telegram',
  'com.meta.muse': 'muse',
  'com.facebook.muse': 'muse',
  'ai.meta.muse': 'muse',
}

const MEDIA_PATTERNS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['image', ['[图片]', '[图像]']],
  ['voice', ['[语音]']],
  ['sticker', ['[动画表情]', '[表情]']],
  ['video', ['[视频]']],
  ['file', ['[文件]']],
  ['link', ['[链接]']],
  ['forward', ['[聊天记录]']],
]

const asRec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) && !Buffer.isBuffer(v) ? (v as Record<string, unknown>) : {})
const extractUrls = (text: string): string[] => [...new Set(text.match(URL_RE) ?? [])]

function resolveUid(objs: readonly unknown[], v: unknown, depth: number, seen: Set<number>): unknown {
  if (depth > 16 || v === null || v === undefined) return v
  const rec = asRec(v)
  const uid = rec['CF$UID']
  if (typeof uid === 'number' && Number.isInteger(uid) && uid >= 0 && uid < objs.length) {
    if (seen.has(uid)) return null
    seen.add(uid)
    const target = resolveUid(objs, objs[uid], depth + 1, seen)
    seen.delete(uid)
    return target
  }
  if (Array.isArray(v)) return v.map(x => resolveUid(objs, x, depth + 1, seen))
  if (!Object.keys(rec).length) return v
  if (typeof rec['NS.string'] === 'string') return rec['NS.string']
  if (Buffer.isBuffer(rec['NS.data'])) return rec['NS.data']
  if (Array.isArray(rec['NS.keys']) && Array.isArray(rec['NS.objects'])) {
    const out: Record<string, unknown> = {}
    const ks = rec['NS.keys'] as unknown[], vs = rec['NS.objects'] as unknown[]
    for (let i = 0; i < Math.min(ks.length, vs.length); i++) {
      const k = String(resolveUid(objs, ks[i], depth + 1, seen) ?? '')
      if (k && k !== '__proto__') out[k] = resolveUid(objs, vs[i], depth + 1, seen)
    }
    return out
  }
  const out: Record<string, unknown> = {}
  for (const [k, val] of Object.entries(rec)) {
    if (k !== '$class') out[k] = resolveUid(objs, val, depth + 1, seen)
  }
  return out
}

function normalizePlistDoc(raw: unknown): Record<string, unknown> {
  const rec = asRec(raw)
  if (rec['$archiver'] === 'NSKeyedArchiver' && Array.isArray(rec['$objects'])) {
    const top = asRec(rec['$top'])
    const rootRef = top.root ?? (rec['$objects'].length > 1 ? { CF$UID: 1 } : undefined)
    if (rootRef) return asRec(resolveUid(rec['$objects'], rootRef, 0, new Set()))
  }
  return rec
}

function decodeMaybeBplist(v: unknown): Record<string, unknown> {
  if (Buffer.isBuffer(v) && v.length >= 40 && v.subarray(0, 8).toString('ascii') === 'bplist00') {
    try { return normalizePlistDoc(parseBplist(v)) } catch { return {} }
  }
  return normalizePlistDoc(v)
}

function extractPlistParts(blob: Buffer | Uint8Array): {
  rawTop: Record<string, unknown>; pl: Record<string, unknown>; req: Record<string, unknown>
  title: string; subtitle: string; rawBody: string; cleanBody: string; threadId: string; notifId: string; usda: Record<string, unknown>
} | null {
  if (!blob || blob.length === 0) return null
  const rawTop = asRec(parseBplist(blob))
  if (!Object.keys(rawTop).length) return null
  const pl = normalizePlistDoc(rawTop)
  const reqRaw = pl.req !== undefined ? decodeMaybeBplist(pl.req) : {}
  const req = Object.keys(reqRaw).length ? reqRaw : pl
  const content = decodeMaybeBplist(req.content)
  const usda = decodeMaybeBplist(req.usda)
  const title = String(req.titl ?? req.title ?? content.__kNCContentKeyTitle ?? pl.titl ?? pl.title ?? '').trim()
  const subtitle = String(req.subt ?? req.subtitle ?? content.__kNCContentKeySubtitle ?? pl.subt ?? '').trim()
  const rawBody = String(req.body ?? content.__kNCContentKeyBody ?? pl.body ?? '').trim()
  const cleanBody = rawBody.replace(UNREAD_PREFIX_RE, '').trim()
  const threadId = String(req.thrd ?? req.thre ?? content.__kNCContentKeyThreadIdentifier ?? pl.thrd ?? '').trim()
  const notifId = String(req.iden ?? pl.iden ?? '').trim()
  return { rawTop, pl, req, title, subtitle, rawBody, cleanBody, threadId, notifId, usda }
}

function maskIdenPattern(iden: string): string {
  if (!iden) return 'empty'
  if (/^[0-9a-f]{8}-[0-9a-f-]{12,}$/i.test(iden)) return 'uuid'
  if (iden.includes('@chatroom')) return iden.replace(/^[^_@]+/, '*') .replace(/_\d+/g, '_d')
  const parts = iden.split('_')
  if (parts.length >= 3 && /^\d+$/.test(parts[parts.length - 1]!) && /^\d+$/.test(parts[parts.length - 2]!)) return '*_d_d'
  return `str:${iden.slice(0, 12).replace(/[0-9]/g, 'd')}`
}

export function buildFallbackEventId(platform: string, chatId: string, sender: string, text: string, timestamp: number): string {
  const digest = createHash('sha256').update(`${platform}|${chatId}|${sender}|${text}|${Math.floor(timestamp)}`, 'utf8').digest('hex').slice(0, 20)
  return `${platform}:${digest}`
}

export function parseUsernotedRow(recId: number, bundleId: string, deliveredDate: number | null | undefined, blob: Buffer | Uint8Array): ImRawMessage | null {
  const bid = (bundleId || '').toLowerCase()
  const platform = BUNDLE_TO_PLATFORM[bid]
  if (!platform) return null
  const parts = extractPlistParts(blob)
  if (!parts || (!parts.title && !parts.cleanBody)) return null

  const { title, subtitle, cleanBody, threadId, notifId, usda } = parts
  let ts = typeof deliveredDate === 'number' && Number.isFinite(deliveredDate) ? deliveredDate + COCOA_EPOCH_OFFSET : Date.now() / 1000
  let chatId = title || bid, isGroup = false, sender = title, text = cleanBody, msgSeq: number | null = null
  const chatName = title || bid

  if (platform === 'wechat') {
    const segs = notifId ? notifId.split('_') : []
    const seqStr = segs.length >= 3 ? segs[segs.length - 1]! : '', tsStr = segs.length >= 3 ? segs[segs.length - 2]! : ''
    const hasTsSeq = segs.length >= 3 && /^\d+$/.test(tsStr) && /^\d+$/.test(seqStr)
    if (hasTsSeq) {
      chatId = segs.slice(0, -2).join('_'); ts = Number(tsStr); msgSeq = Number(seqStr)
      if (chatId.endsWith('@chatroom')) isGroup = true
    } else if (notifId.includes('@chatroom') || threadId.includes('@chatroom')) {
      chatId = notifId.includes('@chatroom') ? notifId : threadId
      isGroup = true
    } else if (subtitle || (title && title !== '微信' && title !== 'WeChat' && SENDER_COLON_RE.test(cleanBody))) {
      isGroup = true
      if (threadId) chatId = threadId
      else if (notifId) chatId = notifId
    }
    if (isGroup) {
      if (subtitle) sender = subtitle
      else {
        const m = SENDER_COLON_RE.exec(cleanBody)
        if (m) { sender = m[1]!.trim(); text = m[2]!.trim() } else sender = ''
      }
    }
  } else if (platform === 'qq') {
    if (subtitle) { isGroup = true; sender = subtitle }
    else {
      const m = SENDER_COLON_RE.exec(cleanBody)
      if (m && !title.startsWith('新邮件')) { isGroup = true; sender = m[1]!.trim(); text = m[2]!.trim() }
    }
  }

  const mediaTypes = MEDIA_PATTERNS.filter(([, markers]) => markers.some(m => text.includes(m))).map(([kind]) => kind)
  const truncated = Buffer.byteLength(cleanBody, 'utf8') >= 188
  const eventId = notifId ? `${platform}:un:${notifId}` : `${platform}:un:rec:${recId}`
  return {
    eventId, platform, source: 'usernoted', chatId, chatName, isGroup, sender, text, timestamp: ts,
    truncated, mediaTypes, urls: extractUrls(text),
    rawMeta: { recId, notifId, threadId, msgSeq, usdaKeys: Object.keys(usda) },
  }
}

export function summarizeUsernotedRowDiag(recId: number, bundleId: string, deliveredDate: number | null | undefined, blob: Buffer | Uint8Array): Record<string, unknown> {
  try {
    const p = extractPlistParts(blob), parsed = parseUsernotedRow(recId, bundleId, deliveredDate, blob)
    return {
      recId, bundleId,
      deliveredAt: typeof deliveredDate === 'number' && Number.isFinite(deliveredDate) ? new Date((deliveredDate + COCOA_EPOCH_OFFSET) * 1000).toISOString() : null,
      topKeys: p ? Object.keys(p.rawTop).slice(0, 10) : [], reqKeys: p ? Object.keys(p.req).slice(0, 14) : [],
      archiver: Boolean(p && p.rawTop['$archiver']),
      hasTitle: Boolean(p?.title), titleGeneric: p?.title === '微信' || p?.title === 'WeChat',
      hasSubtitle: Boolean(p?.subtitle), hasBody: Boolean(p?.rawBody), bodyLen: p?.rawBody.length ?? 0,
      hasUnreadPrefix: Boolean(p && UNREAD_PREFIX_RE.test(p.rawBody)),
      hasColonPrefix: Boolean(p && SENDER_COLON_RE.test(p.cleanBody)),
      idenPattern: p ? maskIdenPattern(p.notifId) : 'none', threadHasChatroom: Boolean(p?.threadId.includes('@chatroom')),
      parsedPlatform: parsed?.platform ?? null, parsedIsGroup: parsed?.isGroup ?? null,
    }
  } catch (err) {
    return { recId, bundleId, parseError: err instanceof Error ? err.message : String(err) }
  }
}

export function parseOneBotEvent(raw: unknown, groupNameCache?: ReadonlyMap<string, string>): ImRawMessage | null {
  const payload = asRec(raw)
  if (payload.post_type !== 'message') return null
  const isGroup = payload.message_type === 'group'
  const senderObj = asRec(payload.sender)
  const sender = String(senderObj.card || senderObj.nickname || payload.user_id || '').trim()
  const chatId = String(isGroup ? (payload.group_id ?? '') : (payload.user_id ?? ''))
  const chatName = isGroup ? String(payload.group_name || groupNameCache?.get(chatId) || `QQ群:${chatId}`) : (sender || `QQ:${chatId}`)
  const rawMsg = payload.message, parts: string[] = [], mediaTypes: string[] = [], urls: string[] = []
  let replyId: string | null = null
  if (Array.isArray(rawMsg)) {
    for (const segRaw of rawMsg) {
      const seg = asRec(segRaw), stype = String(seg.type ?? ''), data = asRec(seg.data)
      if (stype === 'text') { const t = String(data.text ?? ''); if (t) { parts.push(t); urls.push(...extractUrls(t)) } }
      else if (stype === 'at') parts.push(`@${String(data.name || data.qq || '')}`)
      else if (stype === 'image') { mediaTypes.push('image'); const u = String(data.url ?? ''); if (u.startsWith('http')) urls.push(u); parts.push('[图片]') }
      else if (stype === 'record') { mediaTypes.push('voice'); parts.push('[语音]') }
      else if (stype === 'video') { mediaTypes.push('video'); parts.push('[视频]') }
      else if (stype === 'file') { mediaTypes.push('file'); const fn = String(data.name || data.file || ''); parts.push(fn ? `[文件:${fn}]` : '[文件]') }
      else if (stype === 'reply') replyId = String(data.id ?? '')
      else if (stype === 'json') {
        mediaTypes.push('link'); const rj = String(data.data ?? ''); urls.push(...extractUrls(rj))
        try { const card = asRec(JSON.parse(rj)); parts.push(String(card.prompt || card.desc || '[卡片链接]')) } catch { parts.push('[卡片链接]') }
      } else if (stype === 'face') mediaTypes.push('sticker')
    }
  } else {
    const rawStr = String(payload.raw_message ?? rawMsg ?? '')
    urls.push(...extractUrls(rawStr))
    for (const m of rawStr.matchAll(CQ_RE)) if (['image', 'record', 'video', 'file'].includes(m[1]!)) mediaTypes.push(m[1]!)
    parts.push(rawStr.replace(CQ_RE, (_, t: string) => `[${t}]`))
  }
  const text = parts.join('').trim()
  if (!text) return null
  const msgId = String(payload.message_id ?? '')
  const ts = typeof payload.time === 'number' && Number.isFinite(payload.time) ? payload.time : Date.now() / 1000
  return {
    eventId: msgId ? `qq:ob11:${msgId}` : buildFallbackEventId('qq', chatId, sender, text, ts),
    platform: 'qq', source: 'onebot11', chatId, chatName, isGroup, sender, text, timestamp: ts,
    truncated: false, mediaTypes: [...new Set(mediaTypes)], urls: [...new Set(urls)],
    rawMeta: { messageId: msgId, userId: payload.user_id ?? null, replyId },
  }
}
