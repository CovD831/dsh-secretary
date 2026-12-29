/** 推送通知设置面板：飞书 / Telegram / Webhook 渠道管理、SSRF 内网锁、连通测试与最近投递日志。 */
import { BellRing, PlugZap, Plus, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { p1Api } from '../../lib/api-p1'
import type {
  NotificationChannelKind,
  NotificationDeliveryLog,
  NotificationEventKind,
  PublicNotificationChannel,
} from '../../types'

const KIND_LABELS: Record<NotificationChannelKind, string> = { feishu: '飞书', telegram: 'Telegram', generic: 'Webhook' }

const EVENT_OPTIONS: readonly { readonly id: NotificationEventKind; readonly label: string }[] = [
  { id: 'ruling_queued', label: '待拍板审批' },
  { id: 'acceptance_halted', label: '验收熔断' },
  { id: 'thread_needs_boss', label: '子会话需拍板' },
  { id: 'watch_triggered', label: '追踪触发' },
  { id: 'inbound_signal', label: '群聊高优信号' },
]

const EVENT_LABELS: Record<NotificationEventKind | 'test', string> = {
  ruling_queued: '待拍板审批',
  acceptance_halted: '验收熔断',
  thread_needs_boss: '子会话需拍板',
  watch_triggered: '追踪触发',
  inbound_signal: '群聊高优信号',
  test: '连通测试',
}

const DEFAULT_EVENTS: NotificationEventKind[] = ['ruling_queued', 'acceptance_halted', 'thread_needs_boss', 'watch_triggered']

export function SettingsNotificationsPanel(props: { readonly onMessage: (msg: string) => void }) {
  const [items, setItems] = useState<PublicNotificationChannel[]>([])
  const [logs, setLogs] = useState<NotificationDeliveryLog[]>([])
  const [formOpen, setFormOpen] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [armedDeleteId, setArmedDeleteId] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const [id, setId] = useState('')
  const [name, setName] = useState('')
  const [kind, setKind] = useState<NotificationChannelKind>('feishu')
  const [webhookUrl, setWebhookUrl] = useState('')
  const [secret, setSecret] = useState('')
  const [chatId, setChatId] = useState('')
  const [allowPrivateHost, setAllowPrivateHost] = useState(false)
  const [events, setEvents] = useState<NotificationEventKind[]>(DEFAULT_EVENTS)

  const reload = useCallback(async () => {
    const res = await p1Api.listNotifications()
    setItems(Array.isArray(res?.items) ? res.items : [])
    setLogs(Array.isArray(res?.logs) ? res.logs : [])
  }, [])

  useEffect(() => {
    void reload().catch(e => props.onMessage(e instanceof Error ? e.message : String(e)))
  }, [reload, props.onMessage])

  const resetForm = () => {
    setId(''); setName(''); setKind('feishu'); setWebhookUrl('')
    setSecret(''); setChatId(''); setAllowPrivateHost(false); setEvents(DEFAULT_EVENTS)
  }

  const loadForEdit = (c: PublicNotificationChannel) => {
    setId(c.id); setName(c.name); setKind(c.kind); setWebhookUrl('')
    setSecret(''); setChatId(c.chatId ?? ''); setAllowPrivateHost(c.allowPrivateHost)
    setEvents([...c.events]); setFormOpen(true)
  }

  const toggleEvent = (ev: NotificationEventKind) => {
    setEvents(prev => (prev.includes(ev) ? prev.filter(x => x !== ev) : [...prev, ev]))
  }

  const handleSave = async () => {
    const cleanId = id.trim().toLowerCase()
    if (!cleanId) { props.onMessage('请填写渠道 ID'); return }
    setSaving(true); props.onMessage('')
    try {
      const res = await p1Api.saveNotification(cleanId, {
        name: name.trim() || cleanId,
        kind,
        allowPrivateHost,
        events,
        ...(webhookUrl.trim() ? { webhookUrl: webhookUrl.trim() } : {}),
        ...(kind === 'telegram' && chatId.trim() ? { chatId: chatId.trim() } : {}),
        ...(kind !== 'telegram' && secret.trim() ? { secret: secret.trim() } : {}),
      })
      setItems(Array.isArray(res?.items) ? res.items : [])
      setWebhookUrl(''); setSecret(''); setFormOpen(false)
      props.onMessage(`已保存推送渠道「${res.channel.name}」`)
    } catch (e) {
      props.onMessage(e instanceof Error ? e.message : String(e))
    } finally { setSaving(false) }
  }

  const toggleEnabled = async (c: PublicNotificationChannel) => {
    props.onMessage('')
    try {
      const res = await p1Api.saveNotification(c.id, { kind: c.kind, events: c.events, enabled: !c.enabled })
      setItems(Array.isArray(res?.items) ? res.items : [])
      props.onMessage(`已${c.enabled ? '停用' : '启用'}推送渠道「${c.name}」`)
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
  }

  const handleTest = async (targetId: string) => {
    setBusyId(targetId); props.onMessage('')
    try {
      const r = await p1Api.testNotification(targetId)
      props.onMessage(
        r.ok
          ? `渠道「${targetId}」测试投递成功：HTTP ${r.status ?? 200}（${r.latencyMs}ms）`
          : `渠道「${targetId}」测试投递失败：${r.error ?? `HTTP ${r.status ?? '?'}`}（${r.latencyMs}ms）`,
      )
      await reload()
    } catch (e) {
      props.onMessage(e instanceof Error ? e.message : String(e))
    } finally { setBusyId(null) }
  }

  const handleDelete = async (targetId: string) => {
    if (armedDeleteId !== targetId) { setArmedDeleteId(targetId); return }
    setArmedDeleteId(null); props.onMessage('')
    try {
      const res = await p1Api.deleteNotification(targetId)
      setItems(Array.isArray(res?.items) ? res.items : [])
      props.onMessage(`已删除推送渠道「${targetId}」`)
    } catch (e) { props.onMessage(e instanceof Error ? e.message : String(e)) }
  }

  const existing = items.find(c => c.id === id.trim().toLowerCase())

  return (
    <>
      <div className="gov-section-head">
        <span className="field-label">推送通知渠道 ({items.length}) · 审批/熔断/追踪触发时自动推送</span>
        <button type="button" className={`btn btn-xs${formOpen ? ' btn-ghost' : ' btn-primary'}`} onClick={() => { if (!formOpen) resetForm(); setFormOpen(v => !v) }}>
          <Plus size={12} /> {formOpen ? '收起表单' : '添加渠道'}
        </button>
      </div>

      {formOpen && (
        <div className="gov-card">
          <div className="field-row">
            <input className="input mono" aria-label="渠道 ID" value={id} onChange={e => setId(e.target.value)} placeholder="渠道 ID（如 feishu-boss）" />
            <input className="input" aria-label="显示名称" value={name} onChange={e => setName(e.target.value)} placeholder="显示名称（如 飞书老板群）" />
            <select className="select" aria-label="渠道类型" value={kind} onChange={e => setKind(e.target.value as NotificationChannelKind)}>
              <option value="feishu">飞书机器人</option>
              <option value="telegram">Telegram Bot</option>
              <option value="generic">通用 Webhook</option>
            </select>
          </div>
          <div className="field-row">
            <input
              className="input mono"
              type="password"
              aria-label="Webhook URL"
              value={webhookUrl}
              onChange={e => setWebhookUrl(e.target.value)}
              placeholder={existing?.urlConfigured ? `留空保持已加密地址（${existing.urlMasked}）` : 'Webhook / Bot API URL'}
            />
            {kind === 'telegram' ? (
              <input className="input mono" aria-label="Chat ID" value={chatId} onChange={e => setChatId(e.target.value)} placeholder="Telegram Chat ID（如 -100123456）" />
            ) : (
              <input
                className="input mono"
                type="password"
                aria-label="签名密钥"
                value={secret}
                onChange={e => setSecret(e.target.value)}
                placeholder={existing?.secretConfigured ? '留空保持已有签名密钥' : '可选签名密钥（飞书校验用）'}
              />
            )}
          </div>
          <div className="topbar-group">
            {EVENT_OPTIONS.map(ev => (
              <label key={ev.id} className="check-label">
                <input type="checkbox" checked={events.includes(ev.id)} onChange={() => toggleEvent(ev.id)} />
                {ev.label}
              </label>
            ))}
          </div>
          <div className="topbar-group">
            <label className="check-label">
              <input type="checkbox" checked={allowPrivateHost} onChange={e => setAllowPrivateHost(e.target.checked)} />
              允许内网主机
            </label>
            <span className="btn-grow" />
            <button type="button" className="btn btn-primary btn-sm" disabled={saving} onClick={() => void handleSave()}>
              <BellRing size={13} /> {saving ? '保存中…' : '保存渠道'}
            </button>
          </div>
        </div>
      )}

      <div className="gov-list">
        {items.length === 0 ? (
          <div className="muted">尚未配置推送通知渠道。点击右上角「添加渠道」绑定飞书、Telegram 或通用 Webhook。</div>
        ) : items.map(c => (
          <div key={c.id} className="gov-row">
            <div className="gov-row-main">
              <span className="gov-row-title">
                <span className="pill">{KIND_LABELS[c.kind]}</span> {c.name}
                {!c.enabled && <span className="pill pill-rust">已停用</span>}
                {c.allowPrivateHost && <span className="pill pill-slate">允许内网</span>}
              </span>
              <span className="gov-row-sub mono">
                {c.urlMasked ?? '未设 URL'} · {c.events.map(ev => EVENT_LABELS[ev]).join(' / ') || '无订阅事件'}
              </span>
              {(c.lastSentAt || c.lastError) && (
                <span className="gov-row-sub">
                  {c.lastSentAt ? `上次发送：${new Date(c.lastSentAt).toLocaleString()}` : ''}
                  {c.lastError ? ` · 失败：${c.lastError}` : ''}
                </span>
              )}
            </div>
            <div className="topbar-group">
          <button
            type="button"
            className="btn btn-sm"
            disabled={busyId === c.id}
            onClick={() => void handleTest(c.id)}
          ><PlugZap size={12} /> {busyId === c.id ? '发送中…' : '测连通'}</button>
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => void toggleEnabled(c)}>
                {c.enabled ? '停用' : '启用'}
              </button>
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => loadForEdit(c)}>编辑</button>
              <button
                type="button"
                className={`btn btn-xs ${armedDeleteId === c.id ? 'btn-danger' : 'btn-ghost'}`}
                onClick={() => void handleDelete(c.id)}
                onBlur={() => setArmedDeleteId(prev => (prev === c.id ? null : prev))}
              >
                <Trash2 size={12} /> {armedDeleteId === c.id ? '确认删除?' : ''}
              </button>
            </div>
          </div>
        ))}
      </div>

      <details className="gov-details">
        <summary>最近投递日志 ({logs.length})</summary>
        <div className="gov-details-body">
          {logs.length === 0 ? (
            <div className="muted">暂无投递记录。</div>
          ) : logs.map(lg => (
            <div key={lg.id} className="gov-row">
              <div className="gov-row-main">
                <span className="gov-row-title">
                  <span className={`pill ${lg.ok ? 'pill-sage' : 'pill-rust'}`}>{lg.ok ? '成功' : '失败'}</span>
                  {lg.channelName} · {EVENT_LABELS[lg.event]}
                </span>
                <span className="gov-row-sub mono">
                  {new Date(lg.at).toLocaleString()} · {lg.latencyMs}ms{lg.error ? ` · ${lg.error}` : ''}
                </span>
              </div>
            </div>
          ))}
        </div>
      </details>
    </>
  )
}
