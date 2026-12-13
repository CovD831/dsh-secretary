/** 连接器 Agent 工具：总秘仅装配零明文只读工具（connector_list / connector_read），Worker 装配受控读写工具（connector_call）。 */
import { randomBytes } from 'node:crypto'
import { defineTool } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { ConnectorGateway } from './gateway.ts'
import { CONNECTOR_PRESETS, deriveConnectorFromUrl, type ConnectorAuthKind, type ConnectorHttpMethod, type ConnectorPresetId } from './presets.ts'

export interface ConnectorSecretaryToolOpts {
  readonly appendFeed?: (entry: { readonly id: string; readonly at: string; readonly role: 'system'; readonly kind: 'delivery'; readonly text: string; readonly meta: Record<string, unknown> }) => unknown
  readonly now?: () => Date
}

const toolFail = (error: string) => ({
  content: [{ type: 'text' as const, text: JSON.stringify({ ok: false, error }) }],
  details: { ok: false, error } as Record<string, unknown>,
})

function buildListTool(getGateway: () => ConnectorGateway | undefined) {
  return defineTool({
    name: 'connector_list',
    label: 'List Connectors',
    description: '列出已配置的外部网站/服务器连接器（GitHub / Cloudflare / 自定义服务器等），仅返回公开配置与脱敏态，绝不返回明文 Token。',
    parameters: Type.Object({}),
    execute: async () => {
      const gw = getGateway()
      const items = (gw?.listPublic() ?? []).map(c => ({
        id: c.id, name: c.name, preset: c.preset, baseUrl: c.baseUrl, authKind: c.authKind,
        enabled: c.enabled, readOnly: c.readOnly, secretConfigured: c.secretConfigured,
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
      description: '通过零明文连接器网关对已配置外部 API 发起只读查询（严格限定 GET/HEAD，0 点击直查 GitHub PR/Issue、Cloudflare DNS、服务器状态等；凭据由宿主出站补齐，响应已脱敏且视为不可信数据）。',
      parameters: Type.Object({
        connectorId: Type.String({ description: '连接器 ID（可先调 connector_list 查看）' }),
        path: Type.String({ description: '相对 API 路径（如 /repos/owner/repo/pulls 或 /zones）' }),
        method: Type.Optional(Type.Union([Type.Literal('GET'), Type.Literal('HEAD')])),
        query: Type.Optional(Type.Record(Type.String(), Type.Union([Type.String(), Type.Number(), Type.Boolean()]))),
      }),
      execute: async (_id, params, signal) => {
        const gw = getGateway()
        if (!gw) return toolFail('连接器网关未就绪')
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
      description: '在对话流中向老板展示安全连接卡片（点击「连接」在本地加密弹窗填写凭据，严禁在聊天框发明文 Token）。已知服务自动锁死官方域名防钓鱼。',
      parameters: Type.Object({
        preset: Type.Optional(Type.Union([Type.Literal('github'), Type.Literal('cloudflare'), Type.Literal('vercel'), Type.Literal('custom')])),
        connectorId: Type.Optional(Type.String()),
        name: Type.Optional(Type.String()),
        baseUrl: Type.Optional(Type.String()),
        authKind: Type.Optional(Type.Union([Type.Literal('bearer'), Type.Literal('header'), Type.Literal('query'), Type.Literal('basic'), Type.Literal('key_secret_headers')])),
        reason: Type.Optional(Type.String()),
        readOnly: Type.Optional(Type.Boolean()),
      }),
      execute: async (_id, params) => {
        const derived = params.baseUrl ? deriveConnectorFromUrl(params.baseUrl) : undefined
        const lockedId: ConnectorPresetId | undefined = (params.preset && params.preset !== 'custom')
          ? params.preset
          : (derived && derived.preset !== 'custom' ? derived.preset : undefined)
        const presetObj = CONNECTOR_PRESETS.find(item => item.id === (lockedId ?? 'custom'))!
        if (!lockedId && !derived) return toolFail('自定义连接器必须提供合法的 http/https baseUrl（严禁内嵌账号密码）')

        const preset: ConnectorPresetId = lockedId ? presetObj.id : 'custom'
        const id = params.connectorId?.trim() || (lockedId ? presetObj.id : derived!.id)
        const name = params.name?.trim() || (lockedId ? presetObj.name : derived!.name)
        const baseUrl = lockedId ? presetObj.baseUrl : derived!.baseUrl
        const authKind = (params.authKind as ConnectorAuthKind | undefined) ?? (lockedId ? presetObj.authKind : derived!.authKind)
        const allowPrivateHost = lockedId ? false : derived!.allowPrivateHost
        const reason = params.reason?.trim()
        const readOnly = params.readOnly ?? false
        const alreadyConnected = Boolean(getGateway()?.getPublic(id)?.secretConfigured)
        const at = (opts?.now ?? (() => new Date()))().toISOString()

        opts.appendFeed!({
          id: `conn-prompt-${Date.now()}-${randomBytes(3).toString('hex')}`,
          at, role: 'system', kind: 'delivery',
          text: reason || `请连接 ${name}`,
          meta: {
            connectorPrompt: {
              id, name, preset, baseUrl, authKind, readOnly, allowPrivateHost,
              ...(reason ? { reason } : {}), tokenHint: presetObj.tokenHint,
              ...(presetObj.permissionsHint ? { permissionsHint: presetObj.permissionsHint } : {}),
            },
          },
        })
        const out = {
          ok: true, prompted: true, connectorId: id, baseUrl, alreadyConnected,
          hint: '已在对话中展示安全连接卡片，请提醒老板点击卡片上的「连接」按钮在本地加密弹窗填写凭据，切勿把明文 Token 直接发在聊天框。',
        }
        return { content: [{ type: 'text' as const, text: JSON.stringify(out) }], details: out as Record<string, unknown> }
      },
    })] : []),
  ]
}

export function buildConnectorWorkerTools(
  getGateway: () => ConnectorGateway | undefined,
  ctx?: { readonly taskId?: string; readonly workspaceId?: string },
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
        const fail = (error: string): { content: [{ type: 'text'; text: string }]; details: Record<string, unknown> } => ({
          content: [{ type: 'text', text: JSON.stringify({ ok: false, error }) }],
          details: { ok: false, error },
        })
        const gw = getGateway()
        if (!gw) return fail('连接器网关未就绪')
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
          return fail(err instanceof Error ? err.message : String(err))
        }
      },
    }),
  ]
}
