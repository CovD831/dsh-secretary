/** 逐条验收报告卡：确定性命令与独立模型核验分开计数，未测 / 无区分力 / 篡改高亮，就地改验收单并重跑。 */
import { ChevronDown, Pencil, RefreshCw, ShieldAlert, ShieldCheck } from 'lucide-react'
import { useState } from 'react'
import { api } from '../../lib/api'
import { HALT_LABELS, STATUS_META, countTone, haltTone, ratio } from '../../lib/acceptance-format'
import type { AcceptanceItemVerdict, TaskRecord, WorkItemRecord } from '../../types'
import { AcceptanceEditForm } from './AcceptanceEditForm'

function VerdictRow({ v }: { readonly v: AcceptanceItemVerdict }) {
  const meta = STATUS_META[v.status]
  return (
    <li className={`acc-item is-${v.status}`}>
      <div className="acc-item-head">
        <span className={`pill pill-${meta.tone} mono`}>{meta.label}</span>
        <span className="pill pill-slate">{v.kind === 'deterministic' ? (v.browserCheckUrl ? '浏览器' : '命令') : '模型'}</span>
        <span className="acc-item-text">{v.criterion}</span>
      </div>
      {v.command && <code className="mono acc-item-cmd">{v.command}</code>}
      {v.browserCheckUrl && <code className="mono acc-item-cmd">{v.browserCheckUrl}</code>}
      {v.screenshotUrl && (
        <a className="acc-shot-link" href={v.screenshotUrl} target="_blank" rel="noreferrer">
          <img className="acc-shot-img" src={v.screenshotUrl} alt="浏览器验收截图" loading="lazy" />
        </a>
      )}
      {v.fixInstruction && v.status !== 'pass' && <div className="acc-fix"><strong>修复指引：</strong>{v.fixInstruction}</div>}
      {v.evidence && (
        <details className="acc-evidence">
          <summary>查看证据</summary>
          <pre className="tool-pre">{v.evidence}</pre>
        </details>
      )}
    </li>
  )
}

export function AcceptanceReportCard(props: {
  readonly task: TaskRecord
  readonly workItem?: WorkItemRecord
  readonly onTaskUpdated: () => void
  readonly onToast: (msg: string) => void
}) {
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState(true)

  const report = props.task.delivery?.acceptanceReport ?? props.workItem?.latestAcceptanceReport
  const contract = props.workItem?.acceptance
  const workItemId = props.workItem?.id ?? report?.workItemId ?? props.task.workItemId
  if (!report && !contract) return null

  const unmeasured = report ? report.deterministic.unmeasured + report.rubric.unmeasured : 0
  const nonDisc = report ? report.deterministic.nonDiscriminative + report.rubric.nonDiscriminative : 0
  const tamper = report?.tamperBlockers ?? []
  const weakProbes = (contract?.baselineProbes ?? []).filter(p => !p.discriminative)

  const reverify = async () => {
    if (!workItemId) return
    setBusy(true)
    try {
      await api.reverifyWorkItem(workItemId, props.task.id)
      props.onToast('已在同一 Worktree 发起重验')
      props.onTaskUpdated()
    } catch (e) { props.onToast(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }

  return (
    <section className={`acc-card${tamper.length > 0 || report?.overall === 'fail' ? ' is-bad' : report?.overall === 'pass' ? ' is-good' : ''}`}>
      <div className="acc-head">
        <button type="button" className="acc-title" aria-expanded={open} onClick={() => setOpen(v => !v)}>
          <ShieldCheck size={13} /> 逐条验收 <ChevronDown size={12} className={open ? 'acc-chev is-open' : 'acc-chev'} />
        </button>
        {report && (
          <span className="topbar-group">
            <span className="pill pill-slate mono">第 {report.round}/{report.maxRounds} 轮</span>
            {report.haltedReason && <span className={`pill pill-${haltTone(report.haltedReason)}`}>{HALT_LABELS[report.haltedReason]}</span>}
          </span>
        )}
      </div>

      {report && (
        <div className="acc-counts">
          <span className={`pill pill-${countTone(report.deterministic)} mono`} title="宿主实跑命令的退出码">确定性命令 {ratio(report.deterministic)}</span>
          <span className={`pill pill-${countTone(report.rubric)} mono`} title="独立模型对照验收标准的核验">独立核验 {ratio(report.rubric)}</span>
          {unmeasured > 0 && <span className="pill pill-brass mono">未测 {unmeasured}</span>}
          {nonDisc > 0 && <span className="pill pill-brass mono">无区分力 {nonDisc}</span>}
          {tamper.length > 0 && <span className="pill pill-rust mono">篡改 {tamper.length}</span>}
        </div>
      )}

      {tamper.length > 0 && (
        <div className="acc-alert is-rust">
          <ShieldAlert size={13} />
          <div>
            <strong>受保护文件被改动，验收已被拦截：</strong>
            <ul className="acc-alert-list">{tamper.map(t => <li key={t} className="mono">{t}</li>)}</ul>
          </div>
        </div>
      )}
      {(unmeasured > 0 || nonDisc > 0) && (
        <div className="acc-alert is-brass">
          <ShieldAlert size={13} />
          <div>
            {unmeasured > 0 && <div>有 {unmeasured} 项未能实测，不能视为通过。</div>}
            {nonDisc > 0 && <div>有 {nonDisc} 项验证无区分力（改动前也能通过），不构成有效证据。</div>}
          </div>
        </div>
      )}

      {open && (
        <>
          {report && report.items.length > 0 && <ul className="acc-items">{report.items.map(v => <VerdictRow key={v.id} v={v} />)}</ul>}
          {!report && contract && (
            <ul className="acc-items">
              {contract.items.map(i => (
                <li key={i.id} className="acc-item">
                  <div className="acc-item-head"><span className="pill pill-slate">{i.command ? '命令' : i.browserCheck ? '浏览器' : '模型'}</span><span className="acc-item-text">{i.criterion}</span></div>
                  {i.command && <code className="mono acc-item-cmd">{i.command}</code>}
                  {!i.command && i.browserCheck && <code className="mono acc-item-cmd">{i.browserCheck.url}</code>}
                </li>
              ))}
              <li className="muted acc-none">验收单已冻结，尚无验收报告。</li>
            </ul>
          )}
          {weakProbes.length > 0 && (
            <div className="acc-alert is-brass">
              <ShieldAlert size={13} />
              <div>基线红测无区分力：{weakProbes.map(p => <code key={p.command} className="mono acc-probe">{p.command}</code>)}</div>
            </div>
          )}
          {contract && <div className="muted mono acc-frozen">{contract.frozenHash ? `冻结 ${contract.frozenHash.slice(0, 10)}` : '待冻结'} · 受保护 {contract.protectedPaths.length} 路径 · 最多返工 {contract.maxReworkRounds} 轮</div>}
        </>
      )}

      {workItemId && (
        <div className="task-action-bar">
          <button type="button" className="btn btn-xs" disabled={busy} onClick={() => void reverify()}>
            <RefreshCw size={12} /> {busy ? '重验中…' : '立即重验'}
          </button>
          {props.workItem && (
            <button type="button" className={`btn btn-ghost btn-xs${editing ? ' is-active' : ''}`} onClick={() => setEditing(v => !v)}>
              <Pencil size={12} /> 修改验收单并重跑
            </button>
          )}
        </div>
      )}

      {editing && props.workItem && (
        <AcceptanceEditForm
          workItem={props.workItem}
          taskId={props.task.id}
          onToast={props.onToast}
          onCancel={() => setEditing(false)}
          onSaved={msg => { setEditing(false); props.onToast(msg); props.onTaskUpdated() }}
        />
      )}
    </section>
  )
}
