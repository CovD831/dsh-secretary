/** 连接器 Agent 工具：总秘仅装配零明文只读/提示工具（connector_list / connector_read / connector_prompt_connect），Worker 装配执行工具。 */
import { randomBytes } from 'node:crypto'
import { defineTool } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { ConnectorGateway } from './gateway.ts'
import {
  CONNECTOR_PRESETS, deriveConnectorFromUrl, normalizeBaseUrl,
  type ConnectorAuthKind, type ConnectorHttpMethod, type ConnectorKind, type ConnectorPresetId,
} from './presets.ts'
import { buildConnectorExtraWorkerTools, type ConnectorWorkerContext } from './tools-exec.ts'

export interface ConnectorSecretaryToolOpts {
  readonly appendFeed?: (entry: { readonly id: string; readonly at: string; readonly role: 'system'; readonly kind: 'delivery'; readonly text: string; readonly meta: Record<string, unknown> }) => unknown
  readonly now?: () => Date
}

const toolFail = (error: string) => ({
  content: [{ type: 'text' as const, text: JSON.stringify({ ok: false, error }) }],
  details: { ok: false, error } as Record<string, unknown>,
})

function toSlug(raw: string, fallback = 'card'): string {
  let s = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  if (!/^[a-z]/.test(s)) s = `svc-${s || fallback}`
  return (s.length < 2 ? `${s}-01` : s).slice(0, 32)
}

function resolvePromptCard(p: {
  kind?: string; preset?: string; connectorId?: string; name?: string; baseUrl?: string; authKind?: string; reason?: string; readOnly?: boolean
  sshHost?: string; sshPort?: number; sshUser?: string; sshAuthType?: string; envVarName?: string; tokenFormat?: string; serviceHint?: string
}): { error?: string; card?: Record<string, unknown> } {
  const kind = (p.kind ?? 'http') as ConnectorKind
  const reason = p.reason?.trim()
  const readOnly = p.readOnly ?? false
  const serviceHint = p.serviceHint?.trim().slice(0, 120) || undefined
  if (kind === 'ssh') {
    const sshHost = p.sshHost?.trim() ?? ''
    if (!/^[a-zA-Z0-9._:-]{1,253}$/.test(sshHost) || sshHost.startsWith('-')) return { error: 'SSH 安全卡必须提供合法的 sshHost' }
    const sshUser = p.sshUser?.trim() || 'root'
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(sshUser) || sshUser.startsWith('-')) return { error: 'sshUser 非法' }
    const sshPort = p.sshPort ?? 22
    if (!Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) return { error: 'sshPort 须为 1–65535 整数' }
    const sshAuthType = p.sshAuthType === 'password' ? 'password' : 'private_key'
    const id = p.connectorId?.trim() || toSlug(`ssh-${sshHost}`)
    const name = p.name?.trim() || `SSH · ${sshUser}@${sshHost}`
    return {
      card: {
        id, name, kind, preset: 'custom', baseUrl: `ssh://${sshUser}@${sshHost}:${sshPort}`, authKind: 'none',
        readOnly, allowPrivateHost: false, sshHost, sshPort, sshUser, sshAuthType,
        ...(serviceHint ? { serviceHint } : {}), ...(reason ? { reason } : {}),
        tokenHint: sshAuthType === 'password' ? '填入 SSH 登录密码（仅本地 AES-256-GCM 加密）' : '粘贴 SSH 私钥（PEM / OpenSSH，仅本地 AES-256-GCM 加密）',
      },
    }
  }
  if (kind === 'token') {
    const envVarName = p.envVarName?.trim() || undefined
    if (envVarName && !/^[A-Z_][A-Z0-9_]{1,63}$/.test(envVarName)) return { error: '环境变量名须为大写字母/数字/下划线' }
    const id = p.connectorId?.trim() || toSlug(envVarName || serviceHint || 'token-card')
    let baseUrl = `vault://token/${id}`
    if (p.baseUrl?.trim()) { try { baseUrl = normalizeBaseUrl(p.baseUrl) } catch (e) { return { error: e instanceof Error ? e.message : String(e) } } }
    const tokenFormat = p.tokenFormat === 'json' ? 'json' : 'token'
    const name = p.name?.trim() || serviceHint || envVarName || id
    return {
      card: {
        id, name, kind, preset: 'custom', baseUrl, authKind: (p.authKind as ConnectorAuthKind | undefined) ?? 'bearer',
        readOnly, allowPrivateHost: false, ...(envVarName ? { envVarName } : {}), tokenFormat,
        ...(serviceHint ? { serviceHint } : {}), ...(reason ? { reason } : {}),
        tokenHint: tokenFormat === 'json' ? '粘贴 JSON 格式凭据（本地 AES-256-GCM 加密）' : '填入 Token / API Key（本地 AES-256-GCM 加密）',
      },
    }
  }
  if (kind === 'tls') {
    const id = p.connectorId?.trim() || toSlug(serviceHint || 'tls-cert')
    const name = p.name?.trim() || serviceHint || 'TLS 客户端证书'
    return {
      card: {
        id, name, kind, preset: 'custom', baseUrl: `vault://tls/${id}`, authKind: 'none', readOnly, allowPrivateHost: false,
        ...(serviceHint ? { serviceHint } : {}), ...(reason ? { reason } : {}),
        tokenHint: '分别填入 PEM 私钥与 X.509 证书（本地 AES-256-GCM 加密）',
      },
    }
  }
  const derived = p.baseUrl ? deriveConnectorFromUrl(p.baseUrl) : undefined
  const lockedId: ConnectorPresetId | undefined = (p.preset && p.preset !== 'custom') ? (p.preset as ConnectorPresetId) : (derived && derived.preset !== 'custom' ? derived.preset : undefined)
  const presetObj = CONNECTOR_PRESETS.find(item => item.id === (lockedId ?? 'custom'))!
  if (!lockedId && !derived) return { error: '自定义连接器必须提供合法的 http/https baseUrl（严禁内嵌账号密码）' }
  const preset: ConnectorPresetId = lockedId ? presetObj.id : 'custom'
  const baseUrl = lockedId ? (presetObj.baseUrl || derived?.baseUrl || '') : derived!.baseUrl
  if (!baseUrl) return { error: `${presetObj.name} 必须提供有效的部署 Base URL` }
  return {
    card: {
      id: p.connectorId?.trim() || (lockedId ? presetObj.id : derived!.id),
      name: p.name?.trim() || (lockedId ? presetObj.name : derived!.name),
      kind: 'http', preset, baseUrl,
      authKind: (p.authKind as ConnectorAuthKind | undefined) ?? (lockedId ? presetObj.authKind : derived!.authKind),
      readOnly, allowPrivateHost: derived ? derived.allowPrivateHost : false,
      ...(serviceHint ? { serviceHint } : {}), ...(reason ? { reason } : {}),
      tokenHint: presetObj.tokenHint,
      ...(presetObj.permissionsHint ? { permissionsHint: presetObj.permissionsHint } : {}),
    },
  }
}

function buildListTool(getGateway: () => ConnectorGateway | undefined) {
  return defineTool({
    name: 'connector_list',
    label: 'List Connectors',
    description: '列出已配置的外部网站/服务器安全卡连接器（HTTP / SSH / Token / TLS），仅返回公开配置与脱敏指纹，绝不返回明文凭据。',
    parameters: Type.Object({}),
    execute: async () => {
      const gw = getGateway()
      const items = (gw?.listPublic() ?? []).map(c => ({
        id: c.id, name: c.name, kind: c.kind, preset: c.preset, baseUrl: c.baseUrl, authKind: c.authKind,
        enabled: c.enabled, readOnly: c.readOnly, secretConfigured: c.secretConfigured,
        ...(c.secondaryConfigured !== undefined ? { secondaryConfigured: c.secondaryConfigured } : {}),
        ...(c.secretMasked ? { secretMasked: c.secretMasked } : {}),
        ...(c.sshHost ? { sshHost: c.sshHost, sshPort: c.sshPort, sshUser: c.sshUser } : {}),
        ...(c.envVarName ? { envVarName: c.envVarName } : {}),
        ...(c.serviceHint ? { serviceHint: c.serviceHint } : {}),
      }))
      return { content: [{ type: 'text' as const, text: JSON.stringify({ connectors: items }) }], details: { count: items.length } }
    },
  })
}

export function buildConnectorSecretaryTools(getGateway: () => ConnectorGateway | undefined, opts?: ConnectorSecretaryToolOpts) {
  return [
    buildListTool(getGateway),
    defineTool({
      name: 'connector_read',
      label: 'Read External Connector (GET/HEAD)',
      description: '通过零明文连接器网关对已配置 HTTP API 发起只读查询（严格限定 GET/HEAD，响应已脱敏且视为不可信数据）。非 HTTP 安全卡请派发工位子会话或后台任务执行。',
      parameters: Type.Object({
        connectorId: Type.String({ description: '连接器 ID（可先调 connector_list 查看）' }),
        path: Type.String({ description: '相对 API 路径（如 /repos/owner/repo/pulls 或 /zones）' }),
        method: Type.Optional(Type.Union([Type.Literal('GET'), Type.Literal('HEAD')])),
        query: Type.Optional(Type.Record(Type.String(), Type.Union([Type.String(), Type.Number(), Type.Boolean()]))),
      }),
      execute: async (_id, params, signal) => {
        const gw = getGateway()
        if (!gw) return toolFail('连接器网关未就绪')
        const pub = gw.getPublic(params.connectorId.trim())
        if (pub && pub.kind !== 'http') {
          return toolFail(`连接器「${pub.name}」为 ${pub.kind} 安全卡，不能通过 connector_read 发起 HTTP 查询；如需在远端执行 SSH 或 CLI 操作，请派发工位子会话或后台任务。`)
        }
        try {
          const res = await gw.call(
            { connectorId: params.connectorId, method: (params.method ?? 'GET') as ConnectorHttpMethod, path: params.path, ...(params.query ? { query: params.query } : {}) },
            { readOnlyOnly: true, signal },
          )
          return {
            content: [{ type: 'text' as const, text: `status=${res.status ?? 'err'} ok=${res.ok} latency=${res.latencyMs}ms\n${res.wrapped}` }],
            details: { ok: res.ok, status: res.status, connectorId: res.connectorId } as Record<string, unknown>,
          }
        } catch (err) {
          return toolFail(err instanceof Error ? err.message : String(err))
        }
      },
    }),
    ...(opts?.appendFeed ? [defineTool({
      name: 'connector_prompt_connect',
      label: 'Prompt Safe Connector Card',
      description: '在对话流中向老板展示安全连接卡片（支持 http / ssh / token / tls 四种安全卡，点击「连接」在本地加密弹窗填写凭据，严禁在聊天框发明文）。',
      parameters: Type.Object({
        kind: Type.Optional(Type.Union([Type.Literal('http'), Type.Literal('ssh'), Type.Literal('token'), Type.Literal('tls')])),
        preset: Type.Optional(Type.Union([Type.Literal('github'), Type.Literal('gitee'), Type.Literal('zentao'), Type.Literal('cloudflare'), Type.Literal('vercel'), Type.Literal('custom')])),
        connectorId: Type.Optional(Type.String()),
        name: Type.Optional(Type.String()),
        baseUrl: Type.Optional(Type.String()),
        authKind: Type.Optional(Type.Union([Type.Literal('bearer'), Type.Literal('header'), Type.Literal('query'), Type.Literal('basic'), Type.Literal('key_secret_headers')])),
        sshHost: Type.Optional(Type.String()),
        sshPort: Type.Optional(Type.Number()),
        sshUser: Type.Optional(Type.String()),
        sshAuthType: Type.Optional(Type.Union([Type.Literal('private_key'), Type.Literal('password')])),
        envVarName: Type.Optional(Type.String()),
        tokenFormat: Type.Optional(Type.Union([Type.Literal('token'), Type.Literal('json')])),
        serviceHint: Type.Optional(Type.String()),
        reason: Type.Optional(Type.String()),
        readOnly: Type.Optional(Type.Boolean()),
      }),
      execute: async (_id, params) => {
        const resolved = resolvePromptCard(params)
        if (resolved.error || !resolved.card) return toolFail(resolved.error ?? '安全卡参数非法')
        const card = resolved.card, id = String(card['id']), baseUrl = String(card['baseUrl']), name = String(card['name'])
        const alreadyConnected = Boolean(getGateway()?.getPublic(id)?.secretConfigured)
        const at = (opts?.now ?? (() => new Date()))().toISOString()
        opts.appendFeed!({
          id: `conn-prompt-${Date.now()}-${randomBytes(3).toString('hex')}`,
          at, role: 'system', kind: 'delivery',
          text: params.reason?.trim() || `请连接 ${name}`,
          meta: { connectorPrompt: card },
        })
        const out = {
          ok: true, prompted: true, connectorId: id, kind: card['kind'], baseUrl, alreadyConnected,
          hint: '已在对话中展示安全连接卡片，请提醒老板点击卡片上的「连接」按钮在本地加密弹窗填写凭据，切勿把明文密钥或 Token 直接发在聊天框。',
        }
        return { content: [{ type: 'text' as const, text: JSON.stringify(out) }], details: out as Record<string, unknown> }
      },
    })] : []),
  ]
}

export function buildConnectorWorkerTools(
  getGateway: () => ConnectorGateway | undefined,
  ctx?: ConnectorWorkerContext,
) {
  return [
    buildListTool(getGateway),
    defineTool({
      name: 'connector_call',
      label: 'Call External Connector',
      description: '通过零明文连接器网关调用已配置的外部服务 API（GET/HEAD 静默放行；POST/PUT/PATCH 走三档审批门禁；DELETE 与敏感接口强制单次确认；明文 Token 绝不进入上下文）。',
      parameters: Type.Object({
        connectorId: Type.String({ description: '连接器 ID' }),
        method: Type.Union([Type.Literal('GET'), Type.Literal('HEAD'), Type.Literal('POST'), Type.Literal('PUT'), Type.Literal('PATCH'), Type.Literal('DELETE')]),
        path: Type.String({ description: '相对 API 路径（严禁传完整 URL 或 ..）' }),
        query: Type.Optional(Type.Record(Type.String(), Type.Union([Type.String(), Type.Number(), Type.Boolean()]))),
        body: Type.Optional(Type.Unknown()),
        reason: Type.Optional(Type.String({ description: '写/删操作时的简短用途说明（展示给审批卡）' })),
      }),
      execute: async (_id, params, signal) => {
        const gw = getGateway()
        if (!gw) return toolFail('连接器网关未就绪')
        try {
          const res = await gw.call(
            {
              connectorId: params.connectorId, method: params.method as ConnectorHttpMethod, path: params.path,
              ...(params.query ? { query: params.query } : {}),
              ...(params.body !== undefined ? { body: params.body } : {}),
              ...(params.reason ? { reason: params.reason } : {}),
            },
            { ...(ctx?.taskId ? { taskId: ctx.taskId } : {}), ...(ctx?.workspaceId ? { workspaceId: ctx.workspaceId } : {}), signal },
          )
          return {
            content: [{ type: 'text' as const, text: `status=${res.status ?? 'err'} ok=${res.ok} latency=${res.latencyMs}ms\n${res.wrapped}` }],
            details: { ok: res.ok, status: res.status, connectorId: res.connectorId } as Record<string, unknown>,
          }
        } catch (err) {
          return toolFail(err instanceof Error ? err.message : String(err))
        }
      },
    }),
    ...buildConnectorExtraWorkerTools(getGateway, ctx),
  ]
}
