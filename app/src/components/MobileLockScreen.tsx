/** 远程手机未鉴权锁屏页：支持扫码配对、6 位 PIN、Relay Hub 在线电脑选择、配对链接直连与多设备切换。 */
import { Camera, Laptop, Link2, Lock, Smartphone } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import type { MobileNodeIdentityView, RelayNodeSummaryView } from '../types'
import { MobileInstallBar } from './MobileInstallBar'
import { MobileQrScannerModal } from './MobileQrScannerModal'

interface MobileLockScreenProps {
  readonly claiming: boolean
  readonly claimError: string
  readonly node?: MobileNodeIdentityView
  readonly isRelayHub?: boolean
  readonly relayNodes?: readonly RelayNodeSummaryView[]
  readonly fleetCount: number
  readonly onSelectRelayNode: (nodeId: string) => void
  readonly onClaimPin: (pin: string, deviceName?: string) => Promise<void>
  readonly onClaimPairUrl: (rawUrl: string, deviceName?: string) => Promise<void>
  readonly onOpenFleetDrawer: () => void
}

export function MobileLockScreen(props: MobileLockScreenProps) {
  const [mode, setMode] = useState<'pin' | 'link'>('pin')
  const [pin, setPin] = useState('')
  const [pairUrl, setPairUrl] = useState('')
  const [deviceName, setDeviceName] = useState('')
  const [showScanner, setShowScanner] = useState(false)
  const { claiming, claimError, node, isRelayHub, relayNodes = [], fleetCount } = props

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault()
    if (claiming) return
    if (mode === 'link') {
      if (pairUrl.trim()) void props.onClaimPairUrl(pairUrl, deviceName)
      return
    }
    if (pin.length !== 6) return
    void props.onClaimPin(pin, deviceName)
  }

  const needsNodePick = Boolean(isRelayHub && !node)

  return (
    <div className="mobile-lock-shell">
      <form className="mobile-lock-card" onSubmit={handleSubmit}>
        <div className="mobile-lock-head">
          <span className="mobile-lock-icon" aria-hidden="true">
            <Smartphone size={20} />
          </span>
          <div className="mobile-lock-titles">
            <h1 className="mobile-lock-title">
              {node ? `连接「${node.nodeName}」` : 'dsh-secretary 手机指挥台'}
            </h1>
            <p className="mobile-lock-sub">
              <Lock size={12} />
              {needsNodePick
                ? '可直接扫码连接，或先选择一台在线电脑并输入 6 位配对码'
                : '在电脑端左下角点击「手机」生成配对二维码或输入 6 位配对码'}
            </p>
          </div>
        </div>

        {claimError && <div className="banner-err" role="alert">{claimError}</div>}

        <button
          type="button"
          className="btn btn-primary mobile-lock-cta"
          disabled={claiming}
          onClick={() => setShowScanner(true)}
        >
          <Camera size={16} aria-hidden="true" /> 扫一扫电脑二维码配对
        </button>

        {relayNodes.length > 0 && (
          <div className="mobile-relay-pick">
            <span className="field-label">中继在线电脑 ({relayNodes.length})</span>
            <div className="mobile-relay-node-list">
              {relayNodes.map(rn => (
                <button
                  key={rn.nodeId}
                  type="button"
                  className={`btn btn-sm mobile-relay-node-btn${node?.nodeId === rn.nodeId ? ' is-active' : ''}`}
                  disabled={!rn.online || claiming}
                  onClick={() => props.onSelectRelayNode(rn.nodeId)}
                >
                  <Laptop size={13} />
                  <span>{rn.nodeName}</span>
                  <span className={`pill ${rn.online ? 'pill-sage' : 'pill-rust'}`}>
                    {rn.online ? '在线' : '离线'}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="mobile-mode-tabs">
          <button
            type="button"
            className={`btn btn-xs${mode === 'pin' ? ' is-active' : ' btn-ghost'}`}
            onClick={() => setMode('pin')}
          >
            6 位配对码
          </button>
          <button
            type="button"
            className={`btn btn-xs${mode === 'link' ? ' is-active' : ' btn-ghost'}`}
            onClick={() => setMode('link')}
          >
            <Link2 size={12} /> 粘贴配对链接
          </button>
        </div>

        {mode === 'pin' ? (
          <label className="field">
            <span className="field-label">6 位配对码</span>
            <input
              type="text"
              className="input mobile-pin-input mono tabular"
              inputMode="numeric"
              pattern="[0-9]*"
              maxLength={6}
              autoComplete="one-time-code"
              placeholder="000000"
              value={pin}
              onChange={e => setPin(e.target.value.replace(/\D+/g, '').slice(0, 6))}
              disabled={claiming}
            />
          </label>
        ) : (
          <label className="field">
            <span className="field-label">完整配对链接</span>
            <input
              type="url"
              className="input mono"
              placeholder="https://xxxx.trycloudflare.com/#pair=..."
              value={pairUrl}
              onChange={e => setPairUrl(e.target.value)}
              disabled={claiming}
              autoFocus
            />
          </label>
        )}

        <label className="field">
          <span className="field-label">设备备注（可选）</span>
          <input
            type="text"
            className="input"
            maxLength={40}
            placeholder="例如：iPhone / 随身手机"
            value={deviceName}
            onChange={e => setDeviceName(e.target.value)}
            disabled={claiming}
          />
        </label>

        <button
          type="submit"
          className="btn mobile-lock-cta"
          disabled={claiming || (mode === 'pin' ? (pin.length !== 6 || needsNodePick) : !pairUrl.trim())}
        >
          {claiming ? '正在验证配对…' : '配对连接'}
        </button>

        <button type="button" className="btn btn-ghost btn-sm mobile-lock-switch" onClick={props.onOpenFleetDrawer}>
          <Laptop size={13} /> 切换 / 添加其他设备{fleetCount > 0 ? ` (${fleetCount})` : ''}
        </button>

        <MobileInstallBar />
      </form>

      {showScanner && (
        <MobileQrScannerModal
          onClose={() => setShowScanner(false)}
          onDecoded={async rawUrl => {
            setShowScanner(false)
            await props.onClaimPairUrl(rawUrl, deviceName)
          }}
          busy={claiming}
        />
      )}
    </div>
  )
}
