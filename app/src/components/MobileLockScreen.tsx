/** 远程手机未鉴权锁屏页：Calm Atelier 居中配对卡片（支持 6 位 PIN 与设备备注）。 */
import { Lock, Smartphone } from 'lucide-react'
import { useState, type FormEvent } from 'react'

interface MobileLockScreenProps {
  readonly claiming: boolean
  readonly claimError: string
  readonly onClaimPin: (pin: string, deviceName?: string) => Promise<void>
}

export function MobileLockScreen({ claiming, claimError, onClaimPin }: MobileLockScreenProps) {
  const [pin, setPin] = useState('')
  const [deviceName, setDeviceName] = useState('')

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault()
    if (claiming || pin.length !== 6) return
    void onClaimPin(pin, deviceName)
  }

  return (
    <div className="mobile-lock-shell">
      <form className="mobile-lock-card" onSubmit={handleSubmit}>
        <div className="mobile-lock-head">
          <span className="mobile-lock-icon" aria-hidden="true">
            <Smartphone size={20} />
          </span>
          <div className="mobile-lock-titles">
            <h1 className="mobile-lock-title">dsh-secretary 手机指挥台</h1>
            <p className="mobile-lock-sub">
              <Lock size={12} /> 在电脑端左下角点击「手机」生成配对二维码或输入 6 位配对码
            </p>
          </div>
        </div>

        {claimError && <div className="banner-err" role="alert">{claimError}</div>}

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
            autoFocus
          />
        </label>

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

        <button type="submit" className="btn btn-primary mobile-lock-cta" disabled={claiming || pin.length !== 6}>
          {claiming ? '正在验证配对…' : '配对连接'}
        </button>
      </form>
    </div>
  )
}
