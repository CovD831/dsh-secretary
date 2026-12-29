/** 连接器 Agent 工具：总秘仅装配零明文只读/提示工具（connector_list / connector_read / connector_prompt_connect），Worker 装配执行工具。 */
import { randomBytes } from 'node:crypto'
import { defineTool } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { ConnectorGateway } from './gateway.ts'
import type { ConnectorHttpMethod } from './presets.ts'
import { resolvePromptCard } from './proxy-helpers.ts'
import { buildConnectorExtraWorkerTools, type ConnectorWorkerContext } from './tools-exec.ts'

export interface ConnectorSecretaryToolOpts {
  readonly appendFeed?: (entry: { readonly id: string; readonly at: string; readonly role: 'system'; readonly kind: 'delivery'; readonly text: string; readonly meta: Record<string, unknown> }) => unknown
  readonly now?: () => Date
}

const toolFail = (error: string) => ({
  content: [{ type: 'text' as const, text: JSON.stringify({ ok: false, error }) }],
  details: { ok: false, error } as Record<string, unknown>,
})

function buildPromptConnectTool(
  getGateway: () => ConnectorGateway | undefined,
  emitCard: (card: Record<string, unknown>, reason: string) => void,
  description: string,
) {
  return defineTool({
    name: 'connector_prompt_connect',
    label: 'Prompt Safe Connector Card',
    description,
    parameters: Type.Object({
      kind: Type.Optional(Type.Union([Type.Literal('http'), Type.Literal('ssh'), Type.Literal('token'), Type.Literal('tls')])),
      preset: Type.Optional(Type.Union([Type.Literal('github'), Type.Literal('gitee'), Type.Literal('zentao'), Type.Literal('cloudflare'), Type.Literal('vercel'), Type.Literal('relay'), Type.Literal('custom')])),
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
      const reason = params.reason?.trim() || `请连接 ${name}`
      emitCard(card, reason)
      const out = {
        ok: true, prompted: true, connectorId: id, kind: card['kind'], baseUrl, alreadyConnected,
        hint: '已在对话中展示安全连接卡片，请提醒老板点击卡片上的「连接」按钮在本地加密弹窗填写凭据，切勿把明文密钥或 Token 直接发在聊天框。',
      }
      return { content: [{ type: 'text' as const, text: JSON.stringify(out) }], details: out as Record<string, unknown> }
    },
  })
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
    ...(opts?.appendFeed ? [buildPromptConnectTool(
      getGateway,
      (card, reason) => opts.appendFeed!({
        id: `conn-prompt-${Date.now()}-${randomBytes(3).toString('hex')}`,
        at: (opts?.now ?? (() => new Date()))().toISOString(), role: 'system', kind: 'delivery',
        text: reason, meta: { connectorPrompt: card },
      }),
      '在对话流中向老板展示安全连接卡片（支持 http / ssh / token / tls 四种安全卡，点击「连接」在本地加密弹窗填写凭据，严禁在聊天框发明文）。',
    )] : []),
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
    ...(ctx?.appendThreadPrompt ? [buildPromptConnectTool(
      getGateway,
      ctx.appendThreadPrompt,
      '在当前工位时间线内向老板展示加密安全连接卡片（支持 http / ssh / token / tls），点击卡片按钮在本地加密填写凭据，严禁在聊天框索要明文 Key。',
    )] : []),
  ]
}
