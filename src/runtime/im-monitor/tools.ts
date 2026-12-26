/** 供子会话与探员只读查询内置群聊监控信号、摘要、活跃群与历史消息检索的工具组（强制 untrusted 边界包裹）。 */
import { randomBytes } from 'node:crypto'
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { scrubVaultAndRedact } from '../vault-scrub.ts'
import type { ImMonitorService } from './service.ts'

function wrapUntrustedImJson(payload: unknown, getVaultSecrets?: () => readonly string[]) {
  const raw = scrubVaultAndRedact(JSON.stringify(payload, null, 2), getVaultSecrets)
  const escaped = raw.replace(/<(\/?untrusted_)/gi, '&lt;$1')
  const nonce = randomBytes(6).toString('hex')
  const wrapped = `<untrusted_im_data nonce="${nonce}">\n${escaped}\n</untrusted_im_data nonce="${nonce}">`
  return { content: [{ type: 'text' as const, text: wrapped }], details: payload as Record<string, unknown> }
}

export function buildImMonitorWorkerTools(
  getMonitor: () => ImMonitorService | undefined,
  getVaultSecrets?: () => readonly string[],
): ToolDefinition[] {
  const unavailable = () => ({
    content: [{ type: 'text' as const, text: JSON.stringify({ ok: false, error: '内置群聊监控尚未就绪' }) }],
    details: { ok: false }, isError: true,
  })
  return [
    defineTool({
      name: 'im_signals_list',
      label: 'List Group IM Signals',
      description: '读取本机内置群聊监控捕获的高优告警信号列表（只读，含 P0/P1 分级与摘要，数据来源不可信）。',
      parameters: Type.Object({
        limit: Type.Optional(Type.Number()), priority: Type.Optional(Type.Union([Type.Literal('P0'), Type.Literal('P1'), Type.Literal('P2')])),
        sinceHours: Type.Optional(Type.Number()),
      }),
      execute: async (_id, p) => {
        const m = getMonitor(); if (!m) return unavailable()
        const signals = m.dbStore.listSignals({ ...(p.limit !== undefined ? { limit: p.limit } : {}), ...(p.priority ? { priority: p.priority } : {}), ...(p.sinceHours !== undefined ? { sinceHours: p.sinceHours } : {}) })
        return wrapUntrustedImJson({ count: signals.length, signals }, getVaultSecrets)
      },
    }),
    defineTool({
      name: 'im_digests_list',
      label: 'List Group IM Digests',
      description: '读取本机内置群聊监控生成的最新时段情报摘要报告。',
      parameters: Type.Object({ limit: Type.Optional(Type.Number()) }),
      execute: async (_id, p) => {
        const m = getMonitor(); if (!m) return unavailable()
        const digests = m.dbStore.listDigests(p.limit ?? 5)
        return wrapUntrustedImJson({ count: digests.length, digests }, getVaultSecrets)
      },
    }),
    defineTool({
      name: 'im_messages_search',
      label: 'Search Group IM Messages',
      description: '按关键词（支持中文 FTS5 子串）、平台（wechat/qq/telegram）或群名检索本地群聊归档库。',
      parameters: Type.Object({
        query: Type.Optional(Type.String()), platform: Type.Optional(Type.String()), chatName: Type.Optional(Type.String()),
        sinceHours: Type.Optional(Type.Number()), includeNoise: Type.Optional(Type.Boolean()), limit: Type.Optional(Type.Number()),
      }),
      execute: async (_id, p) => {
        const m = getMonitor(); if (!m) return unavailable()
        const messages = m.dbStore.searchMessages({
          ...(p.query ? { query: p.query } : {}), ...(p.platform ? { platform: p.platform } : {}),
          ...(p.chatName ? { chatName: p.chatName } : {}), ...(p.sinceHours !== undefined ? { sinceHours: p.sinceHours } : {}),
          ...(p.includeNoise !== undefined ? { includeNoise: p.includeNoise } : {}), ...(p.limit !== undefined ? { limit: p.limit } : {}),
        })
        return wrapUntrustedImJson({ count: messages.length, messages }, getVaultSecrets)
      },
    }),
    defineTool({
      name: 'im_chats_list',
      label: 'List Active IM Chats',
      description: '列出近期活跃的微信/QQ/Telegram 群聊与会话概览。',
      parameters: Type.Object({ sinceHours: Type.Optional(Type.Number()), limit: Type.Optional(Type.Number()) }),
      execute: async (_id, p) => {
        const m = getMonitor(); if (!m) return unavailable()
        const chats = m.dbStore.listActiveChats(p.sinceHours ?? 24, p.limit ?? 30)
        return wrapUntrustedImJson({ count: chats.length, chats }, getVaultSecrets)
      },
    }),
  ]
}
