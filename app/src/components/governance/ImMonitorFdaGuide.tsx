/** 免终端 macOS 完全磁盘访问权限悬浮拖入引导与重启生效行（严格对齐 .gov-pref-row 规范）。 */
import { useEffect, useState } from 'react'
import { RefreshCw, ShieldCheck } from 'lucide-react'
import {
  imMonitorApi,
  waitForBackendRestart,
  type ImMonitorSystemAction,
  type MacDesktopHostStatusView,
  type UsernotedProbeResultView,
} from '../../lib/api-inbound-signals'

export function ImMonitorFdaGuide(props: {
  readonly probe: UsernotedProbeResultView | null
  readonly macHost: MacDesktopHostStatusView | null
  readonly busy: boolean
  readonly onRefresh: () => Promise<void>
  readonly onMessage: (msg: string) => void
}) {
  const [actBusy, setActBusy] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [guideActive, setGuideActive] = useState(false)
  const [hintText, setHintText] = useState('')

  const { probe, macHost, onRefresh } = props

  useEffect(() => {
    if (!guideActive || !probe?.needsFda) return
    const timer = window.setInterval(() => { void onRefresh() }, 2000)
    return () => window.clearInterval(timer)
  }, [guideActive, probe?.needsFda, onRefresh])

  useEffect(() => {
    if (!probe?.needsFda && guideActive) setGuideActive(false)
  }, [probe?.needsFda, guideActive])

  if (!probe?.needsFda && macHost?.supported === false) return null

  const disabled = props.busy || actBusy || restarting
  const installed = Boolean(macHost?.installed)
  const needsFda = Boolean(probe?.needsFda)

  const triggerGuide = async (action: ImMonitorSystemAction) => {
    setActBusy(true)
    try {
      const res = await imMonitorApi.runSystemAction(action)
      if (action === 'open_fda') {
        setGuideActive(true)
        setHintText(
          res.guideLaunched
            ? '已并排打开系统设置与悬浮拖入卡片，把「总秘工作台.app」拖进左侧列表并打开开关即可。'
            : '已打开系统完全磁盘访问权限设置，添加或开启「总秘工作台」后点右侧重启生效。',
        )
        props.onMessage('已打开系统权限设置与悬浮拖入引导')
      }
      await props.onRefresh()
    } catch (err) {
      props.onMessage(err instanceof Error ? err.message : '打开系统权限引导失败')
    } finally {
      setActBusy(false)
    }
  }

  const triggerRestart = async () => {
    setRestarting(true)
    setHintText('后台正在重启并重新检测权限…')
    try {
      await imMonitorApi.runSystemAction('restart_service')
      const back = await waitForBackendRestart()
      if (back) {
        await props.onRefresh()
        setHintText('')
        props.onMessage('后台服务已重启并刷新权限状态')
      } else {
        props.onMessage('后台重启耗时较长，请稍候点击刷新状态')
      }
    } catch (err) {
      props.onMessage(err instanceof Error ? err.message : '触发重启失败')
    } finally {
      setRestarting(false)
    }
  }

  if (needsFda) {
    return (
      <div className="gov-pref-row" data-testid="im-monitor-fda-guide">
        <div className="gov-pref-copy">
          <div className="gov-pref-title">
            <span className="topbar-group">
              <span>完全磁盘访问权限</span>
              <span className="pill pill-brass">待授权</span>
            </span>
          </div>
          <div className="gov-pref-desc">
            {hintText || `${probe?.error ? `${probe.error} · ` : ''}点击「引导添加权限」自动打开系统设置并在旁侧显示可拖入的总秘工作台卡片；开关打开后点重启生效。`}
          </div>
        </div>
        <div className="gov-pref-ctrl">
          <button
            type="button" className="btn btn-primary btn-sm" disabled={disabled}
            onClick={() => void triggerGuide('open_fda')}
          >
            <ShieldCheck size={13} /> 引导添加权限
          </button>
          <button
            type="button" className="btn btn-sm" disabled={disabled}
            onClick={() => void triggerRestart()}
          >
            <RefreshCw size={13} /> {restarting ? '重启重连中…' : '重启生效'}
          </button>
        </div>
      </div>
    )
  }

  const wechatCount = probe?.matchedImApps?.find(a => a.identifier.includes('wechat'))?.count
  const readyDesc = probe?.ok
    ? `已可读取系统通知库 · 累计 ${probe.totalRecords ?? 0} 条记录${wechatCount ? `（微信 ${wechatCount} 条）` : ''}${installed && macHost ? ` · 宿主 ${macHost.appName}` : ''}`
    : (probe?.error || (installed && macHost ? `桌面启动器 ${macHost.appName} 运行中` : '待检测通知库访问权限'))

  return (
    <div className="gov-pref-row" data-testid="im-monitor-host-controls">
      <div className="gov-pref-copy">
        <div className="gov-pref-title">
          <span className="topbar-group">
            <span>完全磁盘访问权限</span>
            <span className={`pill ${probe?.ok ? 'pill-sage' : 'pill-slate'}`}>
              {probe?.ok ? '已授权' : '待检测'}
            </span>
          </span>
        </div>
        <div className="gov-pref-desc">{hintText || readyDesc}</div>
      </div>
      <div className="gov-pref-ctrl">
        <button
          type="button" className="btn btn-ghost btn-xs" disabled={disabled}
          onClick={() => void triggerGuide('open_fda')}
        >
          权限引导
        </button>
        <button
          type="button" className="btn btn-ghost btn-xs" disabled={disabled}
          onClick={() => void triggerRestart()}
        >
          <RefreshCw size={12} /> {restarting ? '重启中…' : '重启服务'}
        </button>
      </div>
    </div>
  )
}
