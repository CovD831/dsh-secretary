/** 移动端 PWA 安装引导条：Android 支持一键安装 WebAPK，iPhone Safari 提供添加主屏幕指引。 */
import { Download, Smartphone, X } from 'lucide-react'
import { usePwaInstall } from '../hooks/usePwaInstall'

interface MobileInstallBarProps {
  readonly className?: string
}

export function MobileInstallBar({ className }: MobileInstallBarProps) {
  const { isStandalone, canAndroidInstall, showIosHint, installing, promptInstall, dismiss } = usePwaInstall()
  if (isStandalone || (!canAndroidInstall && !showIosHint)) return null

  const rootClass = className ? `mobile-install-bar ${className}` : 'mobile-install-bar'

  if (canAndroidInstall) {
    return (
      <div className={rootClass}>
        <button
          type="button"
          className="btn btn-brass mobile-install-btn"
          disabled={installing}
          onClick={() => void promptInstall()}
        >
          <Download size={15} />
          <span>{installing ? '正在唤醒安装…' : '📲 安装独立手机客户端 (App)'}</span>
        </button>
      </div>
    )
  }

  return (
    <div className={`${rootClass} is-ios`} role="note">
      <div className="mobile-install-ios-copy">
        <Smartphone size={15} className="mobile-install-ios-ico" />
        <span>
          📲 安装到 iPhone 桌面：点击浏览器底部「分享」→「添加到主屏幕」，即可作为独立全屏 App 扫码管多机
        </span>
      </div>
      <button
        type="button"
        className="btn btn-ghost btn-xs mobile-install-close"
        aria-label="关闭安装提示"
        onClick={dismiss}
      >
        <X size={14} />
      </button>
    </div>
  )
}
