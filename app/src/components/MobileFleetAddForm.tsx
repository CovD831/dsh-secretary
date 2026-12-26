/** 添加另一台电脑的嵌入式表单：支持粘贴配对链接（含 #pair=）与服务器地址 + 6 位 PIN 两种方式。 */
import { Link2 } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { api } from '../lib/api'
import { parsePairInput } from '../lib/fleet-store'
import type { FleetDeviceEntry } from '../types'

interface MobileFleetAddFormProps {
  readonly onAdded: (entry: FleetDeviceEntry) => void
  readonly onToast: (msg: string) => void
  readonly onDone: () => void
}

export function MobileFleetAddForm({ onAdded, onToast, onDone }: MobileFleetAddFormProps) {
  const [addMode, setAddMode] = useState<'link' | 'pin'>('link')
  const [linkInput, setLinkInput] = useState('')
  const [serverInput, setServerInput] = useState('')
  const [pinInput, setPinInput] = useState('')
  const [deviceName, setDeviceName] = useState('')
  const [adding, setAdding] = useState(false)
  const [error, setError] = useState('')

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (adding) return
    setError('')
    setAdding(true)
    try {
      const parsed = parsePairInput(addMode === 'link' ? linkInput : serverInput)
      if (!parsed) { setError(addMode === 'link' ? '请粘贴包含 #pair= 或 ?pair= 的完整配对链接' : '请输入合法的电脑/隧道/中继地址'); return }
      const cleanPin = pinInput.replace(/\D+/g, '').slice(0, 6)
      if (addMode === 'link' && !parsed.token) { setError('配对链接中缺少 #pair= 一次性令牌'); return }
      if (addMode === 'pin' && cleanPin.length !== 6) { setError('请输入 6 位数字配对码'); return }

      const res = await api.claimRemotePairAt(parsed.baseUrl, {
        ...(addMode === 'link' ? { token: parsed.token } : { pin: cleanPin }),
        ...(deviceName.trim() ? { deviceName: deviceName.trim() } : {}),
      }, parsed.e2eKey ? { nodeId: parsed.nodeId, e2eKey: parsed.e2eKey } : undefined)
      const nodeId = res.node?.nodeId ?? parsed.nodeId ?? parsed.baseUrl
      const entry: FleetDeviceEntry = {
        key: nodeId, nodeId, nodeName: res.node?.nodeName || parsed.nodeId || parsed.baseUrl,
        platform: res.node?.platform, baseUrl: parsed.baseUrl, sessionToken: res.sessionToken,
        ...(parsed.e2eKey ? { e2eKey: parsed.e2eKey } : {}), deviceId: res.device?.id, via: parsed.via, lastSeenAt: new Date().toISOString(),
      }
      onAdded(entry)
      onToast(`已接管「${entry.nodeName}」`)
      onDone()
    } catch (err) {
      setError(err instanceof Error ? err.message : '配对连接失败')
    } finally {
      setAdding(false)
    }
  }

  return (
    <form className="fleet-add-form" onSubmit={e => void handleSubmit(e)}>
      <div className="mobile-mode-tabs">
        <button type="button" className={`btn btn-xs${addMode === 'link' ? ' is-active' : ' btn-ghost'}`} onClick={() => setAddMode('link')}>
          <Link2 size={12} /> 粘贴配对链接
        </button>
        <button type="button" className={`btn btn-xs${addMode === 'pin' ? ' is-active' : ' btn-ghost'}`} onClick={() => setAddMode('pin')}>
          地址 + 6 位配对码
        </button>
      </div>
      {error && <div className="banner-err">{error}</div>}
      {addMode === 'link' ? (
        <label className="field">
          <span className="field-label">配对链接（含 #pair=）</span>
          <input type="url" className="input mono" placeholder="https://xxxx.trycloudflare.com/#pair=..." value={linkInput} onChange={e => setLinkInput(e.target.value)} disabled={adding} />
        </label>
      ) : (
        <div className="field-row">
          <label className="field">
            <span className="field-label">服务器或隧道地址</span>
            <input type="text" className="input mono" placeholder="https://xxxx.trycloudflare.com" value={serverInput} onChange={e => setServerInput(e.target.value)} disabled={adding} />
          </label>
          <label className="field">
            <span className="field-label">6 位配对码</span>
            <input type="text" className="input mono tabular" inputMode="numeric" maxLength={6} placeholder="000000" value={pinInput} onChange={e => setPinInput(e.target.value.replace(/\D+/g, '').slice(0, 6))} disabled={adding} />
          </label>
        </div>
      )}
      <label className="field">
        <span className="field-label">手机备注（可选）</span>
        <input type="text" className="input" maxLength={40} placeholder="例如：iPhone / 公司随身手机" value={deviceName} onChange={e => setDeviceName(e.target.value)} disabled={adding} />
      </label>
      <button type="submit" className="btn btn-brass btn-sm" disabled={adding}>
        {adding ? '正在验证并接入…' : addMode === 'link' ? '立即配对并接管' : '验证并接管'}
      </button>
    </form>
  )
}
