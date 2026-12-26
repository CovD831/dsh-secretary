/** 群聊监控过滤词表、本地协议与模拟自测区块（遵循 DESIGN.md 即改即存，失焦/回车自动保存并失败回滚）。 */
import { useEffect, useRef, useState } from 'react'
import { Play, ShieldCheck } from 'lucide-react'
import {
  imMonitorApi,
  type ImMonitorConfigPatch,
  type ImMonitorConfigView,
  type ImMonitorPlatform,
  type ImMonitorStatusView,
  type UsernotedProbeResultView,
} from '../../lib/api-inbound-signals'
import { SegmentedControl, type SegmentedOption } from './SegmentedControl'

const SIM_PLATFORM_OPTIONS: readonly SegmentedOption<ImMonitorPlatform>[] = [
  { value: 'wechat', label: '微信' },
  { value: 'qq', label: 'QQ' },
  { value: 'telegram', label: 'Telegram' },
]
const splitCsv = (s: string): string[] => s.split(/[,，\n]/).map(x => x.trim()).filter(Boolean)
const joinCsv = (arr?: readonly string[]): string => (arr ?? []).join(', ')

type DraftKey = 'kwP0' | 'kwP1' | 'selfAliases' | 'regexRaw' | 'whitelist' | 'blacklist' | 'vip' | 'dbPath' | 'wsUrl'
type RulesDraft = Record<DraftKey, string>

function toDraft(c: ImMonitorConfigView): RulesDraft {
  const kws = c.rules?.keywordRules ?? []
  return {
    kwP0: joinCsv(kws.filter(r => !r.regex && r.priority === 'P0').flatMap(r => r.patterns)),
    kwP1: joinCsv(kws.filter(r => !r.regex && r.priority === 'P1').flatMap(r => r.patterns)),
    selfAliases: joinCsv(c.rules?.selfAliases),
    regexRaw: joinCsv(kws.filter(r => Boolean(r.regex)).flatMap(r => r.patterns)),
    whitelist: joinCsv(c.rules?.whitelistChats),
    blacklist: joinCsv(c.rules?.blacklistChats),
    vip: joinCsv(c.rules?.vipSenders),
    dbPath: c.usernoted.dbPath,
    wsUrl: c.onebot.wsUrl,
  }
}

const TOAST_BY_KEY: Record<DraftKey, string> = {
  kwP0: '已自动保存紧急告警关键词',
  kwP1: '已自动保存重点关注关键词',
  selfAliases: '已自动保存点名昵称',
  regexRaw: '已自动保存正则规则',
  whitelist: '已自动保存必看群白名单',
  blacklist: '已自动保存屏蔽群黑名单',
  vip: '已自动保存关键发送人',
  dbPath: '已更新通知库路径',
  wsUrl: '已更新 QQ 本地协议地址',
}

export function ImMonitorRulesSection(props: {
  readonly cfg: ImMonitorConfigView
  readonly busy: boolean
  readonly onSavePatch: (patch: ImMonitorConfigPatch, toast: string) => Promise<boolean>
  readonly onProbeResult: (probe: UsernotedProbeResultView) => void
  readonly onStatusUpdate: (status: ImMonitorStatusView) => void
  readonly onMessage: (msg: string) => void
}) {
  const { cfg, busy } = props
  const [draft, setDraft] = useState<RulesDraft>(() => toDraft(cfg))
  const [onebotToken, setOnebotToken] = useState('')
  const [ruleErr, setRuleErr] = useState('')
  const [simPlatform, setSimPlatform] = useState<ImMonitorPlatform>('wechat')
  const [simChat, setSimChat] = useState('核心测试群')
  const [simText, setSimText] = useState('紧急告警：订单支付超时，请立即处理')
  const [simResult, setSimResult] = useState('')
  const savedRef = useRef<RulesDraft>(toDraft(cfg))
  const draftRef = useRef<RulesDraft>(draft)
  draftRef.current = draft

  useEffect(() => {
    const next = toDraft(cfg)
    savedRef.current = next
    draftRef.current = next
    setDraft(next)
  }, [cfg])

  const updateDraft = (key: DraftKey, val: string) => {
    draftRef.current = { ...draftRef.current, [key]: val }
    setDraft(d => ({ ...d, [key]: val }))
  }

  const commitField = async (key: DraftKey) => {
    const cur = draftRef.current
    if (cur[key].trim() === savedRef.current[key].trim()) return
    const prev = savedRef.current
    if (key === 'regexRaw') {
      for (const pat of splitCsv(cur.regexRaw)) {
        try { new RegExp(pat) } catch {
          setRuleErr(`正则表达式无效：${pat}`)
          draftRef.current = { ...draftRef.current, regexRaw: prev.regexRaw }
          setDraft(d => ({ ...d, regexRaw: prev.regexRaw }))
          return
        }
      }
    }
    setRuleErr('')
    let patch: ImMonitorConfigPatch
    if (key === 'dbPath') patch = { usernoted: { dbPath: cur.dbPath.trim() } }
    else if (key === 'wsUrl') patch = { onebot: { wsUrl: cur.wsUrl.trim() } }
    else if (key === 'whitelist') patch = { rules: { whitelistChats: splitCsv(cur.whitelist) } }
    else if (key === 'blacklist') patch = { rules: { blacklistChats: splitCsv(cur.blacklist) } }
    else if (key === 'vip') patch = { rules: { vipSenders: splitCsv(cur.vip) } }
    else if (key === 'selfAliases') patch = { rules: { selfAliases: splitCsv(cur.selfAliases) } }
    else {
      patch = {
        rules: {
          keywordRules: [
            ...(splitCsv(cur.kwP0).length ? [{ name: 'urgent_ops', patterns: splitCsv(cur.kwP0), priority: 'P0' as const }] : []),
            ...(splitCsv(cur.kwP1).length ? [{ name: 'action_request', patterns: splitCsv(cur.kwP1), priority: 'P1' as const }] : []),
            ...(splitCsv(cur.regexRaw).length ? [{ name: 'custom_regex', patterns: splitCsv(cur.regexRaw), priority: 'P0' as const, regex: true }] : []),
          ],
        },
      }
    }
    const ok = await props.onSavePatch(patch, TOAST_BY_KEY[key])
    if (!ok) {
      draftRef.current = { ...draftRef.current, [key]: prev[key] }
      setDraft(d => ({ ...d, [key]: prev[key] }))
    }
  }

  const commitOnebotToken = async () => {
    const clean = onebotToken.trim()
    if (!clean) return
    if (await props.onSavePatch({ onebot: { accessToken: clean } }, '已加密保存 QQ 协议令牌')) setOnebotToken('')
  }

  const renderAutoInput = (opts: { keyName: DraftKey; aria: string; placeholder: string; mono?: boolean }) => (
    <input
      className={`input input-sm ${opts.mono ? 'mono ' : ''}gov-pref-input-wide`}
      aria-label={opts.aria}
      value={draft[opts.keyName]}
      onChange={e => updateDraft(opts.keyName, e.target.value)}
      onBlur={() => void commitField(opts.keyName)}
      onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void commitField(opts.keyName) } }}
      placeholder={opts.placeholder}
    />
  )

  const runProbe = async () => {
    try {
      const res = await imMonitorApi.probeUsernoted(draft.dbPath.trim() || cfg.usernoted.dbPath)
      props.onProbeResult(res)
      props.onMessage(res.ok ? `通知库就绪，可读取 ${res.totalRecords ?? 0} 条记录` : (res.error || '通知库检测未通过'))
    } catch (err) { props.onMessage(err instanceof Error ? err.message : '检测失败') }
  }

  const runSimulate = async () => {
    if (!simText.trim()) return
    try {
      const res = await imMonitorApi.simulate({ platform: simPlatform, chatName: simChat.trim() || '测试群', text: simText.trim() })
      props.onStatusUpdate(res.status)
      const destLabel = cfg.deliveryMode === 'feed' ? '已命中规则并推入主线对话流' : '已命中规则并收入待处理收件箱'
      setSimResult(res.signal ? `${destLabel}（编号 ${String(res.signal.signal_id ?? '')}）` : '已入库并存入检索索引，未触发信号提醒')
      props.onMessage('模拟群消息自测完成')
    } catch (err) { props.onMessage(err instanceof Error ? err.message : '模拟自测失败') }
  }

  return (
    <>
      <section className="gov-section">
        <div className="gov-section-head">
          <h3 className="gov-section-title">过滤词表</h3>
          <span className="gov-row-sub">失焦或按回车自动保存</span>
        </div>
        {ruleErr && <div className="gov-inline-error" role="alert">{ruleErr}</div>}
        <div className="gov-pref-list">
          <div className="gov-pref-row">
            <div className="gov-pref-copy">
              <div className="gov-pref-title">紧急告警关键词</div>
              <div className="gov-pref-desc">命中即触发高优信号，多个词用逗号分隔。</div>
            </div>
            <div className="gov-pref-ctrl">{renderAutoInput({ keyName: 'kwP0', aria: 'P0 紧急关键词', placeholder: '如：紧急, 超时, 线上报错' })}</div>
          </div>
          <div className="gov-pref-row">
            <div className="gov-pref-copy">
              <div className="gov-pref-title">重点关注关键词</div>
              <div className="gov-pref-desc">纳入重点跟进并进入时段摘要，多个词用逗号分隔。</div>
            </div>
            <div className="gov-pref-ctrl">{renderAutoInput({ keyName: 'kwP1', aria: 'P1 重点关键词', placeholder: '如：确认, 报价, 发布' })}</div>
          </div>
          <div className="gov-pref-row">
            <div className="gov-pref-copy">
              <div className="gov-pref-title">我的群昵称与点名词</div>
              <div className="gov-pref-desc">被人 @ 或直接提及这些称呼时自动提权进收件箱。</div>
            </div>
            <div className="gov-pref-ctrl">{renderAutoInput({ keyName: 'selfAliases', aria: '我的群昵称', placeholder: '如：Jay, @CovD, 李工' })}</div>
          </div>
          <div className="gov-pref-row">
            <div className="gov-pref-copy">
              <div className="gov-pref-title">必看群白名单</div>
              <div className="gov-pref-desc">白名单内的群消息优先保留，多个群名用逗号分隔。</div>
            </div>
            <div className="gov-pref-ctrl">{renderAutoInput({ keyName: 'whitelist', aria: '群白名单', placeholder: '必保群名白名单' })}</div>
          </div>
        </div>
      </section>

      <details className="gov-details">
        <summary>进阶规则、本地协议与模拟自测</summary>
        <div className="gov-details-body">
          <div className="gov-pref-list">
            <div className="gov-pref-row">
              <div className="gov-pref-copy"><div className="gov-pref-title">屏蔽群黑名单</div></div>
              <div className="gov-pref-ctrl">{renderAutoInput({ keyName: 'blacklist', aria: '群黑名单', placeholder: '屏蔽群名，逗号分隔' })}</div>
            </div>
            <div className="gov-pref-row">
              <div className="gov-pref-copy"><div className="gov-pref-title">关键发送人</div></div>
              <div className="gov-pref-ctrl">{renderAutoInput({ keyName: 'vip', aria: 'VIP 发送者', placeholder: '关键人物昵称，逗号分隔' })}</div>
            </div>
            <div className="gov-pref-row">
              <div className="gov-pref-copy"><div className="gov-pref-title">正则匹配规则</div></div>
              <div className="gov-pref-ctrl">{renderAutoInput({ keyName: 'regexRaw', aria: '正则匹配规则', placeholder: '正则模式，逗号分隔', mono: true })}</div>
            </div>
            <div className="gov-pref-row">
              <div className="gov-pref-copy"><div className="gov-pref-title">系统通知库路径</div></div>
              <div className="gov-pref-ctrl">
                <input className="input input-sm mono gov-pref-input" aria-label="通知数据库路径" value={draft.dbPath}
                  onChange={e => updateDraft('dbPath', e.target.value)} onBlur={() => void commitField('dbPath')}
                  onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void commitField('dbPath') } }} />
                <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void runProbe()}>
                  <ShieldCheck size={12} /> 通知库权限自检
                </button>
              </div>
            </div>
            <div className="gov-pref-row">
              <div className="gov-pref-copy">
                <div className="gov-pref-title">QQ 本地协议接入</div>
                <div className="gov-pref-desc">可选连接本地 OneBot 11 服务端，地址与令牌失焦即存。</div>
              </div>
              <div className="gov-pref-ctrl">
                <label className="check-label">
                  <input type="checkbox" aria-label="启用 OneBot 协议" checked={cfg.onebot.enabled} disabled={busy}
                    onChange={e => void props.onSavePatch({ onebot: { enabled: e.target.checked } }, e.target.checked ? '已启用 QQ 协议连接' : '已停用 QQ 协议连接')} />
                  <span>启用</span>
                </label>
                <input className="input input-sm mono gov-pref-input" aria-label="OneBot 服务地址" value={draft.wsUrl}
                  onChange={e => updateDraft('wsUrl', e.target.value)} onBlur={() => void commitField('wsUrl')}
                  onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void commitField('wsUrl') } }} placeholder="ws://127.0.0.1:3001" />
                <input className="input input-sm mono gov-pref-input" type="password" aria-label="OneBot 访问令牌" value={onebotToken}
                  onChange={e => setOnebotToken(e.target.value)} onBlur={() => void commitOnebotToken()}
                  onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void commitOnebotToken() } }}
                  placeholder={cfg.onebotTokenConfigured ? `已存 ${cfg.onebotTokenMasked ?? '***'}` : '协议令牌，留空不变'} />
              </div>
            </div>
          </div>

          <div className="gov-inline-bar">
            <SegmentedControl size="xs" ariaLabel="模拟平台" options={SIM_PLATFORM_OPTIONS} value={simPlatform} onChange={setSimPlatform} />
            <input className="input input-sm" aria-label="模拟测试群名" value={simChat} onChange={e => setSimChat(e.target.value)} placeholder="测试群名" />
            <input className="input input-sm" aria-label="模拟消息内容" value={simText} onChange={e => setSimText(e.target.value)} placeholder="模拟消息内容" />
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void runSimulate()}>
              <Play size={12} /> 模拟群消息自测
            </button>
          </div>
          {simResult && <div className="harness-test-ok">{simResult}</div>}
        </div>
      </details>
    </>
  )
}
