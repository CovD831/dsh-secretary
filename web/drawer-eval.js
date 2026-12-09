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

export function renderProposalsSection(state, ui, onAdoptStage, rerender, onPrefillGuard) {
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
    const isDeposit = prop.kind === 'deposit_candidate'
    const rsiMeta = !isPromote
      ? [prop.tier ? `分档：${prop.tier}` : '', prop.sharedLoci?.length ? `窄腰：${prop.sharedLoci.join(', ')}` : ''].filter(Boolean).join(' · ')
      : ''
    const actionBtn = isPromote ? el('button', {
      className: 'btn btn-primary btn-sm', type: 'button',
      onClick: async () => { await onAdoptStage(prop.moduleId, prop.suggestedStage); rerender() },
    }, `切至 ${prop.suggestedStage}`) : (isDeposit ? el('button', {
      className: 'btn btn-sm', type: 'button', dataset: { prefillProposal: prop.key || '' },
      onClick: async () => {
        try {
          const res = await api.draftGuardFromProposal({
            key: prop.key, rootKind: prop.rootKind, category: prop.category,
            loci: prop.loci, sharedLoci: prop.sharedLoci, summary: prop.summary,
          })
          const draft = res?.draft || res
          if (!draft) return
          const sourceLabel = `RSI 提案 ${prop.key || ''}`
          if (typeof onPrefillGuard === 'function') onPrefillGuard(draft, sourceLabel)
          else globalThis.window?.dispatchEvent?.(new CustomEvent('prefill-guard', { detail: { draft, sourceLabel } }))
        } catch (err) {
          ui.replayBanner = { kind: 'error', text: `起草 Guard 失败：${err.message}` }
          rerender()
        }
      },
    }, '预填沉淀 Guard') : null)
    list.append(el('article', { className: 'list-row' },
      el('div', { className: 'row-between' },
        el('strong', null, isPromote ? `建议晋升 ${prop.moduleId}` : `沉淀候选 ${prop.key || ''}`),
        actionBtn,
      ),
      el('div', { className: 'muted' }, prop.summary || ''),
      rsiMeta ? el('div', { className: 'muted mono' }, rsiMeta) : null,
      prop.sampleReasons?.length ? el('div', { className: 'muted mono' }, `样本：${prop.sampleReasons.join('；')}`) : null,
    ))
  }
  sec.append(list)
  return sec
}

function renderCalibrationAndSopBlock(state, ui, onRefreshEval, rerender, cb) {
  const cal = state.calibration
  const scaler = cal?.currentScaler
  const eceRep = cal?.eceReport
  const statusText = !cal
    ? '正在读取校准状态…'
    : (scaler?.fitted ? `已拟合 T=${Number(scaler.temperature).toFixed(2)}` : '未拟合 / 样本不足')
  const sampleLine = cal
    ? `样本 ${cal.labeledCount ?? 0}（clean ${cal.cleanCount ?? 0} / defect ${cal.defectCount ?? 0} / 阈值 ${cal.minSamples ?? 20}）`
    : ''
  const eceLine = !cal ? '' : (eceRep?.state === 'measured' && typeof eceRep.ece === 'number'
    ? `ECE ${eceRep.ece.toFixed(3)}${typeof eceRep.rawEce === 'number' ? `（前 ${eceRep.rawEce.toFixed(3)}）` : ''}`
    : `ECE unmeasured${eceRep?.reason ? `（${eceRep.reason}）` : ''}`)

  const fitBtn = el('button', {
    className: 'btn btn-sm', id: 'btn-fit-calibration', type: 'button',
    onClick: async () => {
      try {
        const res = await api.fitCalibration({})
        if (res?.ok) {
          const tVal = typeof res.scaler?.temperature === 'number' ? `T=${res.scaler.temperature.toFixed(2)}` : ''
          const eceInfo = typeof res.eceAfter?.ece === 'number' ? ` · ECE ${res.eceAfter.ece.toFixed(4)}` : ''
          ui.calibrationBanner = { kind: 'ok', text: `温度校准完成 ${tVal}${eceInfo}` }
          const fresh = await api.evalCalibration?.().catch(() => null)
          if (fresh) state.calibration = fresh
        } else {
          ui.calibrationBanner = { kind: 'warn', text: res?.reason || '样本不足，暂无法拟合' }
        }
      } catch (err) {
        ui.calibrationBanner = { kind: 'error', text: `校准失败：${err.message}` }
      }
      rerender?.()
    },
  }, '运行温度校准')

  const sop = state.sopDrafts
  const drafts = sop?.drafts ?? []
  const sopNode = !sop
    ? el('div', { className: 'muted' }, '正在扫描会话工具链 SOP 草案…')
    : (drafts.length === 0
      ? el('div', { className: 'muted' }, `已扫描 ${sop.scannedEvents ?? 0} 条 M0 事件 · ${sop.scannedSessions ?? 0} 个会话，暂无 SOP 草案。`)
      : el('div', { className: 'row-list' }, ...drafts.map(d => el('article', { className: 'list-row', dataset: { sopDraft: d.id } },
        el('div', { className: 'row-between' },
          el('strong', null, d.name || d.id),
          el('div', { className: 'card-actions' },
            el('button', {
              className: 'btn btn-xs', type: 'button', dataset: { prefillSopGuard: d.id },
              onClick: () => {
                const r = d.rule || {}
                const guardDraft = {
                  id: d.id, name: d.name, intent: d.intent, stage: 'observe',
                  ruleType: r.kind || (r.forbiddenGlobs?.length || r.allowedPrefixes?.length ? 'path_rules' : 'command_check'),
                  requiredCommands: r.requiredCommands, forbidPatterns: r.forbidPatterns,
                  forbiddenGlobs: r.forbiddenGlobs, allowedPrefixes: r.allowedPrefixes,
                }
                cb.onPrefillGuard?.(guardDraft, `SOP 草案 ${d.id}`)
              },
            }, '预填为 Guard'),
            el('button', {
              className: 'btn btn-xs btn-ghost', type: 'button', dataset: { prefillSopPlaybook: d.id },
              onClick: () => cb.onPrefillPlaybook?.({
                id: d.id, name: d.name, description: d.intent, stage: 'observe', content: d.rubricBody || d.intent || '',
              }, `SOP 草案 ${d.id}`),
            }, '预填为 Playbook'),
          ),
        ),
        d.intent ? el('div', { className: 'muted' }, d.intent) : null,
      ))))

  return el('div', { className: 'calibration-box', dataset: { section: 'calibration-sop' } },
    el('div', { className: 'row-between' },
      el('strong', null, '信任自校准与 SOP 草案'),
      fitBtn,
    ),
    el('div', { className: 'meta-line' },
      el('span', { className: `status-text ${scaler?.fitted ? 'status-ok' : 'status-warn'}` }, statusText),
      sampleLine ? el('span', { className: 'mono' }, sampleLine) : null,
      eceLine ? el('span', { className: 'mono' }, eceLine) : null,
    ),
    ui.calibrationBanner ? el('div', { className: `inline-banner banner-${ui.calibrationBanner.kind}` }, ui.calibrationBanner.text) : null,
    sopNode,
  )
}

export function renderLedgerAndReplaySection(state, ui, onRefreshEval, rerender, callbacks) {
  const cb = typeof callbacks === 'function' ? { onPrefillGuard: callbacks } : (callbacks || {})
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
        el('th', null, '驳回'), el('th', null, '不可测'), el('th', null, '均耗'), el('th', null, '建议'), el('th', null, '操作'),
      )),
      el('tbody', null, ...ledger.items.map(row => {
        const [rLabel, rCls] = REC_STYLE[row.recommendation] ?? [row.recommendation, 'status-muted']
        const confirming = ui.confirmRejectModuleId === row.moduleId
        const rejectCtrl = confirming
          ? el('span', { className: 'card-actions' },
              el('button', {
                className: 'btn btn-xs btn-danger', type: 'button', dataset: { confirmRejectModule: row.moduleId },
                onClick: async () => {
                  ui.confirmRejectModuleId = null
                  try {
                    await api.rejectModuleOverride(row.moduleId, { reason: '老板在账本标记误拦' })
                    ui.replayBanner = { kind: 'ok', text: `已记录 ${row.moduleId} 误拦反馈` }
                    await onRefreshEval()
                  } catch (err) {
                    ui.replayBanner = { kind: 'error', text: `标记误拦失败：${err.message}` }
                    rerender?.()
                  }
                },
              }, '确认误拦'),
              el('button', { className: 'btn btn-xs', type: 'button', onClick: () => { ui.confirmRejectModuleId = null; rerender?.() } }, '取消'),
            )
          : el('button', {
              className: 'btn btn-xs btn-ghost', type: 'button', dataset: { rejectModule: row.moduleId },
              onClick: () => { ui.confirmRejectModuleId = row.moduleId; rerender?.() },
            }, '记误拦')
        return el('tr', { title: (row.reasons ?? []).join('；') },
          el('td', { className: 'mono' }, row.moduleId),
          el('td', null, String(row.triggers)),
          el('td', null, `${row.denyCount}/${row.wouldBlockCount}`),
          el('td', null, String(row.bossRejectCount)),
          el('td', null, String(row.unmeasuredCount)),
          el('td', null, `${row.avgDurationMs}ms`),
          el('td', null, el('span', { className: `status-text ${rCls}` }, rLabel)),
          el('td', null, rejectCtrl),
        )
      })),
    )
    sec.append(el('div', { className: 'muted' }, `已扫描 ${ledger.totalEventsScanned} 条 M0 事件`), el('div', { className: 'table-wrap' }, tbl))
  }

  sec.append(renderCalibrationAndSopBlock(state, ui, onRefreshEval, rerender, cb))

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
    const [ledger, cases, proposals, calibration, sopDrafts] = await Promise.all([
      api.evalLedger(),
      api.evalCases(),
      api.evalProposals(1),
      api.evalCalibration?.().catch(() => null) ?? Promise.resolve(null),
      api.evalSopDrafts?.().catch(() => null) ?? Promise.resolve(null),
    ])
    state.ledger = ledger
    state.evalCases = cases.items ?? []
    state.proposals = proposals
    if (calibration !== null) state.calibration = calibration
    if (sopDrafts !== null) state.sopDrafts = sopDrafts
  } catch (err) {
    ui.replayBanner = { kind: 'error', text: `读取评估数据失败：${err.message}` }
  }
  rerender()
}
