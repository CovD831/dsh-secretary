/** Worker 专用零明文执行工具：connector_ssh（受控远端 SSH）与 connector_exec_env（受控子进程环境变量注入）。 */
import { defineTool } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { ConnectorGateway } from './gateway.ts'

export interface ConnectorWorkerContext {
  readonly taskId?: string
  readonly workspaceId?: string
  readonly workDir?: string
  readonly appendThreadPrompt?: (card: Record<string, unknown>, reason: string) => void
}

const toolFail = (error: string) => ({
  content: [{ type: 'text' as const, text: JSON.stringify({ ok: false, error }) }],
  details: { ok: false, error } as Record<string, unknown>,
})

export function buildConnectorExtraWorkerTools(
  getGateway: () => ConnectorGateway | undefined,
  ctx?: ConnectorWorkerContext,
) {
  const baseCtx = {
    ...(ctx?.taskId ? { taskId: ctx.taskId } : {}),
    ...(ctx?.workspaceId ? { workspaceId: ctx.workspaceId } : {}),
    ...(ctx?.workDir ? { workDir: ctx.workDir } : {}),
  }
  return [
    defineTool({
      name: 'connector_ssh',
      label: 'Run SSH Connector Command',
      description: '通过零明文 SSH 安全卡在远端服务器执行命令（只读探测命令静默放行；变更命令走审批门禁，高危破坏命令强制单次确认；私钥/密码绝不进入上下文）。',
      parameters: Type.Object({
        connectorId: Type.String({ description: 'SSH 安全卡连接器 ID' }),
        command: Type.String({ description: '在远端主机执行的 shell 命令' }),
        timeoutMs: Type.Optional(Type.Number({ description: '超时时间（毫秒，默认 15000）' })),
        reason: Type.Optional(Type.String({ description: '执行变更命令时的简短用途说明（展示给审批卡）' })),
      }),
      execute: async (_id, params, signal) => {
        const gw = getGateway()
        if (!gw) return toolFail('连接器网关未就绪')
        try {
          const res = await gw.execSsh(
            {
              connectorId: params.connectorId,
              command: params.command,
              ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
              ...(params.reason ? { reason: params.reason } : {}),
            },
            { ...baseCtx, signal },
          )
          return {
            content: [{ type: 'text' as const, text: `exitCode=${res.exitCode} ok=${res.ok} latency=${res.latencyMs}ms\n${res.wrapped}` }],
            details: { ok: res.ok, exitCode: res.exitCode, connectorId: res.connectorId } as Record<string, unknown>,
          }
        } catch (err) {
          return toolFail(err instanceof Error ? err.message : String(err))
        }
      },
    }),
    defineTool({
      name: 'connector_exec_env',
      label: 'Run Command With Vault Env',
      description: '将 Token 安全卡中的密文临时注入受控子进程环境变量并执行本地 CLI（强制审批确认，输出全程脱敏擦除，明文 Token 绝不进入上下文）。',
      parameters: Type.Object({
        connectorId: Type.String({ description: 'Token/HTTP 安全卡连接器 ID' }),
        command: Type.String({ description: '要执行的本地可执行文件或 CLI 名称（不使用 shell 拼接）' }),
        args: Type.Optional(Type.Array(Type.String(), { description: '命令行参数数组' })),
        envVarName: Type.Optional(Type.String({ description: '覆盖注入的环境变量名（如 VERCEL_TOKEN）' })),
        reason: Type.Optional(Type.String({ description: '用途说明（展示给审批卡）' })),
      }),
      execute: async (_id, params, signal) => {
        const gw = getGateway()
        if (!gw) return toolFail('连接器网关未就绪')
        try {
          const res = await gw.execEnv(
            {
              connectorId: params.connectorId,
              command: params.command,
              ...(params.args ? { args: params.args } : {}),
              ...(params.envVarName ? { envVarName: params.envVarName } : {}),
              ...(params.reason ? { reason: params.reason } : {}),
            },
            { ...baseCtx, signal },
          )
          return {
            content: [{ type: 'text' as const, text: `exitCode=${res.exitCode} ok=${res.ok} latency=${res.latencyMs}ms\n${res.wrapped}` }],
            details: { ok: res.ok, exitCode: res.exitCode, connectorId: res.connectorId } as Record<string, unknown>,
          }
        } catch (err) {
          return toolFail(err instanceof Error ? err.message : String(err))
        }
      },
    }),
  ]
}
