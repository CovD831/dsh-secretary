/** 对话内 4 形态安全卡：支持 API / SSH / Token / TLS 实时指纹展示并一键唤起对应表单弹窗。 */
import { FileKey, Globe, KeyRound, ShieldCheck, Terminal } from 'lucide-react'
import { extractOrigin } from '../../lib/connector-url'
import type { ConnectorKind, ConnectorPromptMeta, PublicConnectorView } from '../../types'

const KIND_LABELS: Record<ConnectorKind, string> = { http: 'API', ssh: 'SSH', token: 'TOKEN', tls: 'TLS' }

function KindIcon(props: { readonly kind: ConnectorKind }) {
  if (props.kind === 'ssh') return <Terminal size={14} />
  if (props.kind === 'tls') return <FileKey size={14} />
  if (props.kind === 'token') return <KeyRound size={14} />
  return <Globe size={14} />
}

function promptTargetSummary(prompt: ConnectorPromptMeta, kind: ConnectorKind): string {
  if (kind === 'ssh') return `${prompt.sshUser ?? 'root'}@${prompt.sshHost ?? ''}:${prompt.sshPort ?? 22}`
  if (kind === 'token') {
    return [prompt.envVarName ? `env: ${prompt.envVarName}` : null, prompt.serviceHint].filter(Boolean).join(' · ') || '本地加密凭据'
  }
  if (kind === 'tls') return prompt.serviceHint || 'TLS 证书 + 私钥对'
  return prompt.baseUrl ? (extractOrigin(prompt.baseUrl) || prompt.baseUrl) : ''
}

export function ConnectorPromptCard(props: {
  readonly prompt: ConnectorPromptMeta
  readonly connectors: readonly PublicConnectorView[]
  readonly onConnect: (prompt: ConnectorPromptMeta) => void
}) {
  const { prompt, connectors } = props
  const matched = connectors.find(
    c => c.id === prompt.id || (prompt.preset && prompt.preset !== 'custom' && c.preset === prompt.preset),
  )
  const kind: ConnectorKind = prompt.kind ?? matched?.kind ?? 'http'
  const isDual = kind === 'http' && (matched?.authKind === 'basic' || matched?.authKind === 'key_secret_headers')
  const connected = Boolean(
    matched && (
      kind === 'tls'
        ? (matched.secretConfigured && matched.secondaryConfigured)
        : kind === 'http'
          ? (matched.authKind === 'none' || (matched.secretConfigured && (!isDual || matched.secondaryConfigured)))
          : matched.secretConfigured
    ),
  )
  const target = promptTargetSummary(prompt, kind)

  return (
    <div className="delivery-receipt conn-prompt-card">
      <div className="delivery-receipt-head">
        <span className="topbar-group">
          <KindIcon kind={kind} />
          <span className="pill">{KIND_LABELS[kind]}</span>
          <strong>{prompt.name}</strong>
          {connected ? (
            <span className="pill pill-sage">
              <ShieldCheck size={11} /> 已存入 · {matched?.secretMasked ?? '免鉴权'}
            </span>
          ) : (
            <span className="pill pill-brass">待填入</span>
          )}
        </span>
        <button
          type="button"
          className={`btn btn-xs${connected ? ' btn-ghost' : ' btn-primary'}`}
          onClick={() => props.onConnect(prompt)}
        >
          {connected ? '更换凭据' : '填入凭据'}
        </button>
      </div>
      {(prompt.reason || prompt.permissionsHint) && (
        <div className="delivery-receipt-lead">{prompt.reason ?? prompt.permissionsHint}</div>
      )}
      <div className="nav-row-meta mono">
        {target && <span>{target}</span>}
        {prompt.readOnly !== false && <span>默认只读</span>}
      </div>
    </div>
  )
}
