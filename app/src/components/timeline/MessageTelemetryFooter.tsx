/** 消息底部静默遥测页脚与一键复制按钮（历史无遥测消息仅保留复制）。 */
import { Check, Copy } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { formatMessageTelemetryParts } from '../../lib/context-telemetry'
import type { TurnTelemetrySnapshot } from '../../types'

export interface MessageTelemetryFooterProps {
  readonly text: string
  readonly telemetry?: TurnTelemetrySnapshot
  readonly model?: string
  readonly onToast?: (msg: string) => void
}

export function MessageTelemetryFooter(props: MessageTelemetryFooterProps) {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const parts = formatMessageTelemetryParts(props.telemetry, props.model)

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current)
  }, [])

  const handleCopy = async () => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(props.text)
      } else {
        throw new Error('clipboard_unavailable')
      }
      setCopied(true)
      if (timerRef.current) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => setCopied(false), 1600)
    } catch {
      props.onToast?.('当前环境无法访问剪贴板，请手动选中复制')
    }
  }

  return (
    <div className="msg-telemetry-foot" data-testid="msg-telemetry-foot">
      {parts.length > 0 ? (
        <span className="msg-telemetry-stats mono tabular">{parts.join(' · ')}</span>
      ) : (
        <span />
      )}
      <button
        type="button"
        className={`msg-copy-btn${copied ? ' is-copied' : ''}`}
        data-testid="msg-copy-btn"
        aria-label={copied ? '已复制' : '复制'}
        title={copied ? '已复制回复内容' : '复制回复内容'}
        onClick={() => void handleCopy()}
      >
        {copied ? <Check size={12} /> : <Copy size={12} />}
        <span>{copied ? '已复制' : '复制'}</span>
      </button>
    </div>
  )
}
