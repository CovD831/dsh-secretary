/** 对话内「连接」卡片：复用交付回执风格，实时反映连接器凭据状态并一键唤起极简连接弹窗。 */
import { KeyRound, ShieldCheck } from 'lucide-react'
import { extractOrigin } from '../../lib/connector-url'
import type { ConnectorPromptMeta, PublicConnectorView } from '../../types'

export function ConnectorPromptCard(props: {
  readonly prompt: ConnectorPromptMeta
  readonly connectors: readonly PublicConnectorView[]
  readonly onConnect: (prompt: ConnectorPromptMeta) => void
}) {
  const { prompt, connectors } = props
  const matched = connectors.find(c => c.id === prompt.id || (prompt.preset !== 'custom' && c.preset === prompt.preset))
  const isDual = matched?.authKind === 'basic' || matched?.authKind === 'key_secret_headers'
  const connected = Boolean(matched && (matched.authKind === 'none' || (matched.secretConfigured && (!isDual || matched.secondaryConfigured))))
  const origin = extractOrigin(prompt.baseUrl) || prompt.baseUrl

  return (
    <div className="delivery-receipt conn-prompt-card">
      <div className="delivery-receipt-head">
        <span className="topbar-group">
          <KeyRound size={14} />
          <strong>{prompt.name}</strong>
          {connected ? (
            <span className="pill pill-sage">
              <ShieldCheck size={11} /> 已连接 · {matched?.secretMasked ?? '免鉴权'}
            </span>
          ) : (
            <span className="pill pill-brass">未连接</span>
          )}
        </span>
        <button
          type="button"
          className={`btn btn-xs${connected ? ' btn-ghost' : ' btn-primary'}`}
          onClick={() => props.onConnect(prompt)}
        >
          {connected ? '更换凭据' : '连接'}
        </button>
      </div>
      {(prompt.reason || prompt.permissionsHint) && (
        <div className="delivery-receipt-lead">{prompt.reason ?? prompt.permissionsHint}</div>
      )}
      <div className="nav-row-meta mono">
        <span>{origin}</span>
        {prompt.readOnly !== false && <span>默认只读</span>}
      </div>
    </div>
  )
}
