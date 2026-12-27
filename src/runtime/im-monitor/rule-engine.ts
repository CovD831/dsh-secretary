/** 0-Token 群聊降噪、P0/P1 关键词/@我/行动线索/VIP/分群档位与突发脉冲检测引擎。 */
import type { ImRawMessage } from './parsers.ts'

export type ImRulePriority = 'P0' | 'P1' | 'P2' | 'DROP'
export type ImChatTier = 'watch' | 'digest_only' | 'ignore'
export type ImActionDirection = 'assign_in' | 'assign_out' | 'sync'

export interface ImKeywordRule {
  readonly name: string
  readonly patterns: readonly string[]
  readonly priority: 'P0' | 'P1' | 'P2'
  readonly regex?: boolean
  readonly platforms?: readonly string[]
}

export interface ImRulesConfig {
  readonly whitelistChats: readonly string[]
  readonly blacklistChats: readonly string[]
  readonly vipSenders: readonly string[]
  readonly selfAliases?: readonly string[]
  readonly chatTiers?: Readonly<Record<string, ImChatTier>>
  readonly keywordRules: readonly ImKeywordRule[]
  readonly noiseExact: readonly string[]
  readonly burstEnabled: boolean
  readonly burstWindowSeconds: number
  readonly burstThreshold: number
  readonly burstCooldownSeconds: number
}

export interface ImRuleEvaluation {
  readonly priority: ImRulePriority
  readonly matchedRules: readonly string[]
  readonly isNoise: boolean
  readonly triggerImmediate: boolean
  readonly burstCount: number
  readonly chatTier: ImChatTier | 'default'
  readonly suppressSignal: boolean
  readonly isSelfMention: boolean
  readonly hasActionCue: boolean
  readonly actionDirection?: ImActionDirection
}

export const DEFAULT_IM_RULES: ImRulesConfig = {
  whitelistChats: [],
  blacklistChats: [],
  vipSenders: [],
  selfAliases: [],
  chatTiers: {},
  keywordRules: [
    { name: 'urgent_ops', patterns: ['线上挂了', '报错', '告警', '紧急', '加急', '故障', 'prometheus', '@所有人'], priority: 'P0' },
    { name: 'action_request', patterns: ['请确认', '审批', '麻烦看下', '截止', 'DDL'], priority: 'P1' },
  ],
  noiseExact: ['收到', '好的', '好', '行', '嗯', '哦', 'ok', '[ok]', '+1', '哈哈', '哈哈哈', '谢谢', '[动画表情]', '[表情]'],
  burstEnabled: true,
  burstWindowSeconds: 180,
  burstThreshold: 15,
  burstCooldownSeconds: 600,
}

const ACTION_CUE_RE = /(?:今天|今晚|明天|明早|后天|本周|下周|周[一二三四五六日天末]|月底|\d{1,2}\s*[点时]|\d{1,2}:\d{2}|\d+\s*(?:分钟|小时|天)内|下班前|晚点|稍后|尽快).{0,14}(?:前|之前|发|回|确认|给|交|上线|同步|处理|看下|答复)|(?:截止|DDL|排期|报价单?|发我一份|催一下)/i
const ASSIGN_IN_RE = /(?:请你|麻烦你|辛苦你|帮我看|帮看下|帮我查|请确认|请审批|发我一份|给我发|麻烦看下)/i
const ASSIGN_OUT_RE = /(?:你跟进|你负责|你处理|交给\S+|派给\S+|弄完发我|搞定同步我)/i
const PRIORITY_RANK: Record<ImRulePriority, number> = { P0: 0, P1: 1, P2: 2, DROP: 3 }
const higherPriority = (a: ImRulePriority, b: ImRulePriority): ImRulePriority => (PRIORITY_RANK[a] <= PRIORITY_RANK[b] ? a : b)
const matchesAny = (value: string, targets: readonly string[]): boolean => {
  if (!value || !targets.length) return false
  const low = value.toLowerCase()
  return targets.some(t => Boolean(t) && low.includes(t.toLowerCase()))
}

export function resolveChatTier(
  msg: Pick<ImRawMessage, 'platform' | 'chatId' | 'chatName'>,
  chatTiers?: Readonly<Record<string, ImChatTier>>,
): ImChatTier | 'default' {
  if (!chatTiers) return 'default'
  const fullKey = `${msg.platform}:${msg.chatId}`
  const exact = chatTiers[fullKey]
  if (exact) return exact
  const fullLow = fullKey.toLowerCase()
  const nameLow = msg.chatName.trim().toLowerCase()
  for (const [k, tier] of Object.entries(chatTiers)) {
    const kl = k.trim().toLowerCase()
    if (kl === fullLow || (nameLow && kl === nameLow)) return tier
  }
  return 'default'
}

function detectSelfMention(text: string, aliases?: readonly string[]): boolean {
  if (!text || !aliases?.length) return false
  const low = text.toLowerCase()
  for (const raw of aliases) {
    const clean = raw.trim()
    if (!clean) continue
    const cl = clean.toLowerCase()
    if (low.includes(`@${cl}`) || low.includes(`＠${cl}`) || low.includes(cl)) return true
  }
  return false
}

export function inferImActionDirection(
  msg: Pick<ImRawMessage, 'sender' | 'text'>,
  opts: { readonly isSelfMention: boolean; readonly hasActionCue: boolean; readonly selfAliases?: readonly string[] },
): ImActionDirection | undefined {
  const clean = msg.text.trim()
  if (!clean) return undefined
  const senderClean = msg.sender.trim().toLowerCase()
  const senderIsSelf = Boolean(senderClean && opts.selfAliases?.some(a => a.trim().toLowerCase() === senderClean))
  if (senderIsSelf && (opts.hasActionCue || /[@＠]\S+/.test(clean) || ASSIGN_OUT_RE.test(clean))) return 'assign_out'
  if (!opts.isSelfMention && ASSIGN_OUT_RE.test(clean)) return 'assign_out'
  if (opts.isSelfMention || ASSIGN_IN_RE.test(clean)) return 'assign_in'
  if (opts.hasActionCue) return 'sync'
  return undefined
}

export class ImRuleEngine {
  readonly config: ImRulesConfig
  private readonly noiseExact: Set<string>
  private readonly compiled: Array<{ readonly rule: ImKeywordRule; readonly regexes?: readonly RegExp[]; readonly needles?: readonly string[] }>
  private readonly burstWindows = new Map<string, number[]>()
  private readonly burstLastFired = new Map<string, number>()

  constructor(config: ImRulesConfig) {
    this.config = config
    this.noiseExact = new Set(config.noiseExact.map(s => s.trim().toLowerCase()).filter(Boolean))
    this.compiled = config.keywordRules.map(rule => {
      if (rule.regex) {
        const regexes = rule.patterns.map(p => {
          if (p.length > 160) throw Object.assign(new Error(`正则规则过长 (>160): ${rule.name}`), { statusCode: 400 })
          try { return new RegExp(p, 'i') } catch (e) { throw Object.assign(new Error(`规则 ${rule.name} 正则非法: ${e instanceof Error ? e.message : String(e)}`), { statusCode: 400 }) }
        })
        return { rule, regexes }
      }
      return { rule, needles: rule.patterns.map(p => p.toLowerCase()).filter(Boolean) }
    })
  }

  evaluate(msg: ImRawMessage): ImRuleEvaluation {
    const configuredTier = resolveChatTier(msg, this.config.chatTiers)
    const isBlacklisted = matchesAny(msg.chatId, this.config.blacklistChats) || matchesAny(msg.chatName, this.config.blacklistChats)
    if (configuredTier === 'ignore' || isBlacklisted) {
      return {
        priority: 'DROP', matchedRules: [isBlacklisted ? 'blacklist_chat' : 'ignore_tier'], isNoise: true,
        triggerImmediate: false, burstCount: 0, chatTier: 'ignore', suppressSignal: true, isSelfMention: false, hasActionCue: false,
      }
    }

    const clean = msg.text.trim(), low = clean.toLowerCase()
    let burstCount = 0, burstTriggered = false
    if (this.config.burstEnabled && clean) {
      const key = `${msg.platform}:${msg.chatId}`, now = msg.timestamp || Date.now() / 1000
      const win = this.burstWindows.get(key) ?? []
      win.push(now)
      const cutoff = now - this.config.burstWindowSeconds
      while (win.length && win[0]! < cutoff) win.shift()
      this.burstWindows.set(key, win)
      burstCount = win.length
      const last = this.burstLastFired.get(key) ?? 0
      if (burstCount >= this.config.burstThreshold && (now - last) >= this.config.burstCooldownSeconds) {
        this.burstLastFired.set(key, now)
        burstTriggered = true
      }
    }

    const matched: string[] = []
    let priority: ImRulePriority = 'P2', triggerImmediate = false

    for (const item of this.compiled) {
      const { rule, regexes, needles } = item
      if (rule.platforms?.length && !rule.platforms.includes(msg.platform)) continue
      const hit = regexes ? regexes.some(rx => rx.test(clean)) : Boolean(needles?.some(n => low.includes(n)))
      if (hit) {
        matched.push(`keyword:${rule.name}`)
        priority = higherPriority(priority, rule.priority)
        if (rule.priority === 'P0') triggerImmediate = true
      }
    }
    const isSelfMention = detectSelfMention(clean, this.config.selfAliases)
    if (isSelfMention) {
      matched.push('self_mention'); priority = higherPriority(priority, 'P1'); triggerImmediate = true
    }
    const hasActionCue = Boolean(clean && ACTION_CUE_RE.test(clean))
    if (hasActionCue) {
      matched.push('action_cue'); priority = higherPriority(priority, 'P1')
    }
    const actionDirection = inferImActionDirection(msg, {
      isSelfMention, hasActionCue, ...(this.config.selfAliases ? { selfAliases: this.config.selfAliases } : {}),
    })
    if (msg.sender && matchesAny(msg.sender, this.config.vipSenders)) {
      matched.push('vip_sender'); priority = higherPriority(priority, 'P1')
    }
    if (configuredTier === 'watch') {
      matched.push('watch_tier'); priority = higherPriority(priority, 'P1')
    } else if (matchesAny(msg.chatId, this.config.whitelistChats) || matchesAny(msg.chatName, this.config.whitelistChats)) {
      matched.push('whitelist_chat'); priority = higherPriority(priority, 'P1')
    }
    if (burstTriggered) {
      matched.push(`burst_spike:${burstCount}_in_${this.config.burstWindowSeconds}s`)
      priority = higherPriority(priority, 'P0'); triggerImmediate = true
    }
    const suppressSignal = configuredTier === 'digest_only'
    if (suppressSignal) triggerImmediate = false
    if (!matched.length && (!clean || this.noiseExact.has(low))) {
      return {
        priority: 'DROP', matchedRules: ['noise_drop'], isNoise: true, triggerImmediate: false,
        burstCount, chatTier: configuredTier, suppressSignal, isSelfMention: false, hasActionCue: false,
      }
    }
    return {
      priority, matchedRules: matched, isNoise: false, triggerImmediate, burstCount,
      chatTier: configuredTier, suppressSignal, isSelfMention, hasActionCue,
      ...(actionDirection ? { actionDirection } : {}),
    }
  }
}
