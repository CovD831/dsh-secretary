/** 对话流双语义行内轻卡：区分「安全存储卡（TOKEN / TLS）」与「连接器接入卡（API / SSH）」。 */
import { FileKey, Globe, KeyRound, ShieldCheck, Terminal } from 'lucide-react'
import { extractOrigin } from '../../lib/connector-url'
import type { ConnectorKind, ConnectorPromptMeta, PublicConnectorView } from '../../types'

const KIND_LABELS: Record<ConnectorKind, string> = {
  http: 'API 连接器',
  ssh: 'SSH 连接器',
  token: '安全存储 · TOKEN',
  tls: '安全存储 · TLS',
}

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
  if (kind === 'tls') return prompt.serviceHint || 'X.509 双向证书'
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
  const isVault = kind === 'token' || kind === 'tls'
  const isDual = kind === 'http' && !matched?.secretRefId && (matched?.authKind === 'basic' || matched?.authKind === 'key_secret_headers')
  const connected = Boolean(
    matched && (
      kind === 'tls'
        ? (matched.secretConfigured && matched.secondaryConfigured)
        : kind === 'http'
          ? (matched.authKind === 'none' || matched.secretRefId || (matched.secretConfigured && (!isDual || matched.secondaryConfigured)))
          : (matched.secretRefId || matched.secretConfigured)
    ),
  )
  const target = promptTargetSummary(prompt, kind)
  const statusLabel = isVault
    ? (connected ? `已存入 · ${matched?.secretMasked ?? '已加密'}` : '待存入')
    : (connected ? `已连接 · ${matched?.secretMasked ?? (matched?.secretRefId ? '引用保险箱' : '免鉴权')}` : '待连接')
  const actionLabel = isVault
    ? (connected ? '更换凭据' : '存入保险箱')
    : (connected ? '配置连接' : '连接服务')

  return (
    <div className="delivery-receipt conn-prompt-card">
      <div className="delivery-receipt-head">
        <span className="topbar-group">
          <KindIcon kind={kind} />
          <span className={`pill ${isVault ? 'pill-sage' : 'pill-slate'}`}>{KIND_LABELS[kind]}</span>
          <strong>{prompt.name}</strong>
          <span className={`pill ${connected ? 'pill-sage' : 'pill-brass'}`}>
            {connected && <ShieldCheck size={11} />} {statusLabel}
          </span>
        </span>
        <button
          type="button"
          className={`btn btn-xs${connected ? ' btn-ghost' : ' btn-primary'}`}
          onClick={() => props.onConnect(prompt)}
        >
          {actionLabel}
        </button>
      </div>
      {(prompt.reason || prompt.permissionsHint) && (
        <div className="delivery-receipt-lead">{prompt.reason ?? prompt.permissionsHint}</div>
      )}
      <div className="nav-row-meta mono">
        {target && <span>{target}</span>}
        {kind !== 'tls' && prompt.readOnly !== false && <span>默认只读</span>}
      </div>
    </div>
  )
}
