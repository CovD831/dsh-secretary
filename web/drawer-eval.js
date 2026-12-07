/** 工作流抽屉子模块：RSI 摩擦提案（只提案不自动安装）、在线 5 指标账本与配对回放报告。 */
import { api, el } from './api.js'

const REC_STYLE = {
  keep: ['建议保留', 'status-ok'],
  watch: ['需观察', 'status-warn'],
  prune_candidate: ['建议清理', 'status-err'],
}
const VERDICT_STYLE = {
  promote_candidate: ['建议晋升', 'status-ok'],
  reject_regression: ['回归驳回', 'status-err'],
  unmeasured: ['不可测 / 待补样本', 'status-warn'],
}

export function renderProposalsSection(state, ui, onAdoptStage, rerender) {
  const propData = state.proposals
  const items = propData?.proposals ?? []
  const sec = el('section', { className: 'drawer-section', dataset: { section: 'proposals' } },
    el('div', { className: 'section-head' },
      el('h2', null, `摩擦治理提案（${items.length}）`),
    ),
    el('div', { className: 'muted' }, '基于 M0 事件脊聚合高频拦截与驳回，仅提议由你审核拍板，绝不自动安装。'),
  )

  if (!propData) {
    sec.append(el('div', { className: 'muted' }, '正在扫描 M0 摩擦提案…'))
    return sec
  }
  if (items.length === 0) {
    sec.append(el('div', { className: 'muted' }, `已扫描 ${propData.totalM0Events ?? 0} 条 M0 事件，暂无达到阈值的规则晋升或沉淀提案。`))
    return sec
  }

  const list = el('div', { className: 'row-list' })
  for (const prop of items) {
    const isPromote = prop.kind === 'promote_module' && prop.moduleId && prop.suggestedStage
    const rsiMeta = !isPromote
      ? [prop.tier ? `分档：${prop.tier}` : '', prop.sharedLoci?.length ? `窄腰：${prop.sharedLoci.join(', ')}` : ''].filter(Boolean).join(' · ')
      : ''
    list.append(el('article', { className: 'list-row' },
      el('div', { className: 'row-between' },
        el('strong', null, isPromote ? `建议晋升 ${prop.moduleId}` : `沉淀候选 ${prop.key || ''}`),
        isPromote ? el('button', {
          className: 'btn btn-primary btn-sm', type: 'button',
          onClick: async () => { await onAdoptStage(prop.moduleId, prop.suggestedStage); rerender() },
        }, `切至 ${prop.suggestedStage}`) : null,
      ),
      el('div', { className: 'muted' }, prop.summary || ''),
      rsiMeta ? el('div', { className: 'muted mono' }, rsiMeta) : null,
      prop.sampleReasons?.length ? el('div', { className: 'muted mono' }, `样本：${prop.sampleReasons.join('；')}`) : null,
    ))
  }
  sec.append(list)
  return sec
}

export function renderLedgerAndReplaySection(state, ui, onRefreshEval) {
  const sec = el('section', { className: 'drawer-section', dataset: { section: 'ledger' } },
    el('div', { className: 'section-head' },
      el('h2', null, '在线 5 指标账本与配对回放'),
      el('button', { className: 'btn btn-sm', id: 'btn-refresh-eval', type: 'button', onClick: () => { void onRefreshEval() } }, '刷新评估'),
    ),
  )

  const ledger = state.ledger
  if (!ledger) {
    sec.append(el('div', { className: 'muted' }, '正在从 M0 事件脊聚合在线账本…'))
  } else if (!ledger.items?.length) {
    sec.append(el('div', { className: 'muted' }, `已扫描 ${ledger.totalEventsScanned} 条 M0 事件，尚无模块触发记录。`))
  } else {
    const tbl = el('table', { className: 'ledger-table' },
      el('thead', null, el('tr', null,
        el('th', null, '模块'), el('th', null, '触发'), el('th', null, '拦截/观测'),
        el('th', null, '驳回'), el('th', null, '不可测'), el('th', null, '均耗'), el('th', null, '建议'),
      )),
      el('tbody', null, ...ledger.items.map(row => {
        const [rLabel, rCls] = REC_STYLE[row.recommendation] ?? [row.recommendation, 'status-muted']
        return el('tr', { title: (row.reasons ?? []).join('；') },
          el('td', { className: 'mono' }, row.moduleId),
          el('td', null, String(row.triggers)),
          el('td', null, `${row.denyCount}/${row.wouldBlockCount}`),
          el('td', null, String(row.bossRejectCount)),
          el('td', null, String(row.unmeasuredCount)),
          el('td', null, `${row.avgDurationMs}ms`),
          el('td', null, el('span', { className: `status-text ${rCls}` }, rLabel)),
        )
      })),
    )
    sec.append(el('div', { className: 'muted' }, `已扫描 ${ledger.totalEventsScanned} 条 M0 事件`), el('div', { className: 'table-wrap' }, tbl))
  }

  const cases = state.evalCases ?? []
  const cleanCount = cases.filter(c => c.expected === 'clean').length
  const defectCount = cases.filter(c => c.expected === 'defect').length
  sec.append(el('div', { className: 'muted' }, `黄金回放用例：共 ${cases.length} 条（clean ${cleanCount} / defect ${defectCount}）`))
  if (ui.replayBanner) sec.append(el('div', { className: `inline-banner banner-${ui.replayBanner.kind}` }, ui.replayBanner.text))

  if (ui.replayReport) {
    const rep = ui.replayReport
    const [vLabel, vCls] = VERDICT_STYLE[rep.verdict] ?? [rep.verdict, 'status-muted']
    sec.append(el('article', { className: 'list-row', dataset: { replayReport: rep.moduleId } },
      el('div', { className: 'row-between' },
        el('strong', { className: 'mono' }, `回放报告 · ${rep.moduleId}`),
        el('span', { className: `status-text ${vCls}` }, vLabel),
      ),
      el('div', { className: 'muted' }, rep.reason),
      el('div', { className: 'muted mono' }, `用例 ${rep.totalCases} · 拦截增益 ${rep.catchGain >= 0 ? '+' : ''}${rep.catchGain} · 误拦变化 ${rep.falseBlockDelta >= 0 ? '+' : ''}${rep.falseBlockDelta} · 不可测变化 ${rep.unmeasuredDelta >= 0 ? '+' : ''}${rep.unmeasuredDelta} · 耗时 ${rep.latencyDeltaMs}ms`),
      rep.cases?.length ? el('details', { className: 'details-box' },
        el('summary', null, `逐条对比（${rep.cases.length} 条）`),
        ...rep.cases.map(c => el('div', { className: 'verify-row mono' },
          el('span', null, `${c.caseId} (${c.expected})`),
          el('span', null, `${c.baselineVerdict} -> ${c.candidateVerdict} (Δ${c.scoreDelta})`),
        )),
      ) : null,
    ))
  }
  return sec
}

export async function loadEvalBundle(state, ui, rerender) {
  ui.lastEvalFetch = Date.now()
  try {
    const [ledger, cases, proposals] = await Promise.all([api.evalLedger(), api.evalCases(), api.evalProposals(1)])
    state.ledger = ledger
    state.evalCases = cases.items ?? []
    state.proposals = proposals
  } catch (err) {
    ui.replayBanner = { kind: 'error', text: `读取评估数据失败：${err.message}` }
  }
  rerender()
}
