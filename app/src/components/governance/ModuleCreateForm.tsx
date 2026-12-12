/** 手动沉淀工作流模块表单：支持声明式 Guard（红绿自测热挂载）与 Playbook，接收 RSI/SOP 草案预填。 */
import { Plus } from 'lucide-react'
import { useEffect, useState } from 'react'
import { govApi } from '../../lib/api-gov'
import type { GuardDraftPrefill, LoadedModuleInfo, ModuleStage, PlaybookDraftPrefill } from '../../types'

export type CreatePrefill =
  | { readonly kind: 'guard'; readonly draft: GuardDraftPrefill; readonly sourceLabel: string }
  | { readonly kind: 'playbook'; readonly draft: PlaybookDraftPrefill; readonly sourceLabel: string }

const splitTokens = (raw: string) => raw.split(/[\n,]+/).map(s => s.trim()).filter(Boolean)

export function ModuleCreateForm(props: {
  readonly prefill: CreatePrefill | null
  readonly onConsumePrefill: () => void
  readonly onCreated: (items?: LoadedModuleInfo[]) => void
  readonly onMessage: (msg: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [kind, setKind] = useState<'guard' | 'playbook'>('guard')
  const [gId, setGId] = useState('')
  const [gName, setGName] = useState('')
  const [gIntent, setGIntent] = useState('')
  const [gRuleType, setGRuleType] = useState<'path_rules' | 'command_check'>('path_rules')
  const [gStage, setGStage] = useState<ModuleStage>('active')
  const [gForbidden, setGForbidden] = useState('')
  const [gAllowedPrefixes, setGAllowedPrefixes] = useState('')
  const [gRequired, setGRequired] = useState('')
  const [gForbidCmd, setGForbidCmd] = useState('')
  const [gMustAllow, setGMustAllow] = useState<string[]>([])
  const [gMustBlock, setGMustBlock] = useState<string[]>([])
  const [gRepairHint, setGRepairHint] = useState('')

  const [pbId, setPbId] = useState('')
  const [pbName, setPbName] = useState('')
  const [pbDesc, setPbDesc] = useState('')
  const [pbStage, setPbStage] = useState<ModuleStage>('active')
  const [pbContent, setPbContent] = useState('')
  const [banner, setBanner] = useState<{ kind: 'ok' | 'err' | 'info'; text: string } | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const pf = props.prefill
    if (!pf) return
    setOpen(true)
    if (pf.kind === 'guard') {
      const d = pf.draft
      const r = (d.rule ?? {}) as Record<string, unknown>
      const fg = d.forbiddenGlobs ?? (Array.isArray(r.forbiddenGlobs) ? r.forbiddenGlobs as string[] : [])
      const ap = d.allowedPrefixes ?? (Array.isArray(r.allowedPrefixes) ? r.allowedPrefixes as string[] : [])
      const fp = d.forbidPatterns ?? (Array.isArray(r.forbidPatterns) ? r.forbidPatterns as string[] : [])
      const rc = d.requiredCommands ?? (Array.isArray(r.requiredCommands) ? r.requiredCommands as string[] : [])
      setKind('guard')
      setGId(d.id ?? ''); setGName(d.name ?? ''); setGIntent(d.intent ?? '')
      setGRuleType(d.ruleType ?? (r.kind === 'command_check' ? 'command_check' : (fg.length || ap.length ? 'path_rules' : 'command_check')))
      setGStage(d.stage ?? 'observe')
      setGForbidden(fg.join(', ')); setGAllowedPrefixes(ap.join(', '))
      setGForbidCmd(fp.join(', ')); setGRequired(rc.join(', '))
      setGMustAllow(d.mustAllowSamples ? [...d.mustAllowSamples] : [])
      setGMustBlock(d.mustBlockSamples ? [...d.mustBlockSamples] : [])
      setGRepairHint(d.repairHint ?? '')
      setBanner({ kind: 'info', text: `已预填 Guard 草案（${d.stage ?? 'observe'} 观察态），请审阅后挂载：${pf.sourceLabel}` })
    } else {
      const d = pf.draft
      setKind('playbook')
      setPbId(d.id ?? ''); setPbName(d.name ?? ''); setPbDesc(d.description ?? '')
      setPbStage(d.stage ?? 'observe'); setPbContent(d.content ?? '')
      setBanner({ kind: 'info', text: `已预填 Playbook 草案（${d.stage ?? 'observe'} 观察态）：${pf.sourceLabel}` })
    }
    props.onConsumePrefill()
  }, [props.prefill, props.onConsumePrefill])

  const submitGuard = async () => {
    setBusy(true); setBanner(null)
    try {
      const ap = splitTokens(gAllowedPrefixes)
      const payload: Record<string, unknown> = {
        id: gId.trim(), name: gName.trim(), intent: gIntent.trim() || gName.trim(),
        ruleType: gRuleType, stage: gStage,
        ...(gRuleType === 'path_rules'
          ? { forbiddenGlobs: splitTokens(gForbidden), ...(ap.length ? { allowedPrefixes: ap } : {}) }
          : { requiredCommands: splitTokens(gRequired), forbidPatterns: splitTokens(gForbidCmd) }),
        ...(gMustAllow.length ? { mustAllowSamples: gMustAllow } : {}),
        ...(gMustBlock.length ? { mustBlockSamples: gMustBlock } : {}),
        ...(gRepairHint.trim() ? { repairHint: gRepairHint.trim() } : {}),
      }
      const res = await govApi.createGuard(payload)
      if (!res.ok) { setBanner({ kind: 'err', text: res.error || '红绿自测未通过' }); return }
      const text = `已沉淀 ${res.module?.id ?? gId}（红绿自测 ${res.selfTest?.passed ?? 0}/${res.selfTest?.total ?? 0}）`
      setBanner({ kind: 'ok', text }); props.onMessage(text)
      setGId(''); setGName(''); setGIntent(''); setGForbidden(''); setGAllowedPrefixes('')
      setGRequired(''); setGForbidCmd(''); setGMustAllow([]); setGMustBlock([]); setGRepairHint('')
      props.onCreated(res.items)
    } catch (e) { setBanner({ kind: 'err', text: `创建失败：${e instanceof Error ? e.message : String(e)}` }) }
    finally { setBusy(false) }
  }

  const submitPlaybook = async () => {
    setBusy(true); setBanner(null)
    try {
      const res = await govApi.createPlaybook({
        id: pbId.trim(), name: pbName.trim(), description: pbDesc.trim(), stage: pbStage, content: pbContent.trim(),
      })
      const text = `已创建并热加载 Playbook：${res.module?.id ?? pbId.trim()}`
      setBanner({ kind: 'ok', text }); props.onMessage(text)
      setPbId(''); setPbName(''); setPbDesc(''); setPbContent('')
      props.onCreated(res.items)
    } catch (e) { setBanner({ kind: 'err', text: `创建失败：${e instanceof Error ? e.message : String(e)}` }) }
    finally { setBusy(false) }
  }

  const clearSamples = () => { setGMustAllow([]); setGMustBlock([]) }

  return (
    <details className="gov-details" open={open} onToggle={e => setOpen(e.currentTarget.open)}>
      <summary>手动沉淀工作流模块（声明式 Guard / 软习惯 Playbook）</summary>
      <div className="gov-details-body">
        <div className="topbar-group">
          <button type="button" className={`btn btn-xs${kind === 'guard' ? ' btn-primary' : ' btn-ghost'}`} onClick={() => { setKind('guard'); setBanner(null) }}>
            新建硬约束 Guard
          </button>
          <button type="button" className={`btn btn-xs${kind === 'playbook' ? ' btn-primary' : ' btn-ghost'}`} onClick={() => { setKind('playbook'); setBanner(null) }}>
            新建软习惯 Playbook
          </button>
        </div>

        {kind === 'guard' ? (
          <>
            <div className="field-row">
              <label className="field"><span className="field-label">规则 ID</span><input className="input mono" value={gId} onChange={e => setGId(e.target.value)} placeholder="如 no-pkg-edit" /></label>
              <label className="field"><span className="field-label">中文名称</span><input className="input" value={gName} onChange={e => setGName(e.target.value)} placeholder="简明中文名" /></label>
            </div>
            <div className="field-row">
              <label className="field">
                <span className="field-label">规则类型</span>
                <select className="select mono" value={gRuleType} onChange={e => { setGRuleType(e.target.value as 'path_rules' | 'command_check'); clearSamples() }}>
                  <option value="path_rules">path_rules（禁改文件/通配符）</option>
                  <option value="command_check">command_check（禁跑命令/必跑测试）</option>
                </select>
              </label>
              <label className="field">
                <span className="field-label">初始阶段</span>
                <select className="select mono" value={gStage} onChange={e => setGStage(e.target.value as ModuleStage)}>
                  <option value="active">active</option>
                  <option value="enforce">enforce</option>
                  <option value="observe">observe</option>
                </select>
              </label>
            </div>
            <label className="field"><span className="field-label">规则意图</span><input className="input" value={gIntent} onChange={e => setGIntent(e.target.value)} placeholder="一句话说明要拦截什么风险" /></label>
            {gRuleType === 'path_rules' ? (
              <div className="field-row">
                <label className="field"><span className="field-label">禁止修改的路径/通配符（逗号分隔）</span><input className="input mono" value={gForbidden} onChange={e => { setGForbidden(e.target.value); clearSamples() }} placeholder="package.json, *.lock" /></label>
                <label className="field"><span className="field-label">仅允许目录前缀（可选）</span><input className="input mono" value={gAllowedPrefixes} onChange={e => { setGAllowedPrefixes(e.target.value); clearSamples() }} placeholder="src/auth/, docs/" /></label>
              </div>
            ) : (
              <div className="field-row">
                <label className="field"><span className="field-label">结单必跑命令子串（逗号分隔）</span><input className="input mono" value={gRequired} onChange={e => { setGRequired(e.target.value); clearSamples() }} placeholder="pnpm test, tsc" /></label>
                <label className="field"><span className="field-label">禁止执行的命令正则（可选）</span><input className="input mono" value={gForbidCmd} onChange={e => { setGForbidCmd(e.target.value); clearSamples() }} placeholder="\\|\\|\\s*true" /></label>
              </div>
            )}
            <div className="topbar-group">
              <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void submitGuard()}>
                <Plus size={13} /> 自测并热挂载 Guard
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="field-row">
              <label className="field"><span className="field-label">Playbook ID</span><input className="input mono" value={pbId} onChange={e => setPbId(e.target.value)} placeholder="如 report-impact" /></label>
              <label className="field">
                <span className="field-label">初始阶段</span>
                <select className="select mono" value={pbStage} onChange={e => setPbStage(e.target.value as ModuleStage)}>
                  <option value="active">active</option>
                  <option value="observe">observe</option>
                  <option value="shadow">shadow</option>
                  <option value="disabled">disabled</option>
                </select>
              </label>
            </div>
            <div className="field-row">
              <label className="field"><span className="field-label">名称</span><input className="input" value={pbName} onChange={e => setPbName(e.target.value)} placeholder="显示名称（可选）" /></label>
              <label className="field"><span className="field-label">简介</span><input className="input" value={pbDesc} onChange={e => setPbDesc(e.target.value)} placeholder="一句话用途说明（可选）" /></label>
            </div>
            <label className="field">
              <span className="field-label">规则正文</span>
              <textarea className="gov-textarea" rows={4} value={pbContent} onChange={e => setPbContent(e.target.value)} placeholder="输入要注入到 Worker 与秘书的行为约定或汇报格式" />
            </label>
            <div className="topbar-group">
              <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void submitPlaybook()}>
                <Plus size={13} /> 创建并热加载 Playbook
              </button>
            </div>
          </>
        )}

        {banner && (
          <div className={banner.kind === 'err' ? 'banner-err' : banner.kind === 'ok' ? 'gov-banner-ok' : 'banner-info'}>
            {banner.text}
          </div>
        )}
      </div>
    </details>
  )
}
