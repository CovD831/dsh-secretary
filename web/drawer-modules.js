/** 抽屉 Tab 2：四类热插拔模块阶段控制、零阻力新建 .md Playbook、在线 5 指标账本与 With/Without 配对回放。 */
import { api, el } from './api.js'

const STAGES = ['shadow', 'observe', 'active', 'enforce', 'disabled']
const REC_BADGE = {
  keep: ['建议保留', 'badge-ok'],
  watch: ['需观察', 'badge-warn'],
  prune_candidate: ['建议清理', 'badge-err'],
}
const VERDICT_BADGE = {
  promote_candidate: ['建议晋升', 'badge-ok'],
  reject_regression: ['回归驳回', 'badge-err'],
  unmeasured: ['不可测 / 待补样本', 'badge-warn'],
}

const ui = {
  lastEvalFetch: 0,
  moduleErrors: new Map(),
  stageDrafts: new Map(),
  pbId: '', pbName: '', pbDesc: '', pbStage: 'active', pbContent: '',
  pbBanner: null,
  replayReport: null,
  replayBanner: null,
}

async function refreshEval(state, rerender) {
  ui.lastEvalFetch = Date.now()
  try {
    const [ledger, cases] = await Promise.all([api.evalLedger(), api.evalCases()])
    state.ledger = ledger
    state.evalCases = cases.items ?? []
  } catch (err) {
    ui.replayBanner = { kind: 'error', text: `读取评估数据失败：${err.message}` }
  }
  rerender()
}

function renderModulesSection(state, actions, rerender) {
  const sec = el('section', { className: 'section-card' },
    el('div', { className: 'section-head' },
      el('h3', null, `已加载模块（${state.modules.length}）`),
      el('button', {
        className: 'btn btn-sm', id: 'btn-reload-modules', type: 'button',
        onClick: async () => {
          const res = await api.reloadModules()
          state.modules = res.items ?? []
          state.moduleDirs = res.moduleDirs ?? []
          ui.moduleErrors.clear()
          ui.stageDrafts.clear()
          rerender()
        },
      }, '热重载模块'),
    ),
    state.moduleDirs.length ? el('div', { className: 'muted mono' }, `扫描目录：${state.moduleDirs.join(' ; ')}`) : null,
  )

  if (state.modules.length === 0) {
    sec.append(el('div', { className: 'muted' }, '当前目录暂无热插拔模块，可在下方直接创建 .md Playbook 或向目录放入 .ts / Sidecar。'))
  }

  for (const mod of state.modules) {
    const selectedStage = ui.stageDrafts.get(mod.id) ?? mod.stage
    const stageSel = el('select', {
      className: 'select mono', dataset: { stageSelect: mod.id },
      onChange: e => { ui.stageDrafts.set(mod.id, e.target.value) },
    },
      ...STAGES.map(st => el('option', { value: st, selected: selectedStage === st }, st)),
    )
    const applyBtn = el('button', {
      className: 'btn btn-sm', type: 'button', dataset: { applyStage: mod.id },
      onClick: async () => {
        const targetStage = ui.stageDrafts.get(mod.id) ?? stageSel.value
        ui.moduleErrors.delete(mod.id)
        try {
          const res = await api.setModuleStage(mod.id, targetStage)
          if (res.ok && res.module) {
            state.modules = state.modules.map(m => m.id === mod.id ? res.module : m)
            ui.stageDrafts.delete(mod.id)
          } else {
            ui.moduleErrors.set(mod.id, res.reason || '切换阶段失败')
          }
        } catch (err) {
          ui.moduleErrors.set(mod.id, err.body?.reason || err.message)
        }
        rerender()
      },
    }, '应用阶段')

    const replayBtn = mod.kind === 'sidecar' && !mod.error ? el('button', {
      className: 'btn btn-sm btn-primary', type: 'button', dataset: { replayModule: mod.id },
      onClick: async () => {
        ui.replayBanner = { kind: 'info', text: `正在对 ${mod.id} 运行 With vs Without 配对回放…` }
        rerender()
        try {
          ui.replayReport = await api.evalReplay(mod.id)
          ui.replayBanner = null
        } catch (err) {
          ui.replayBanner = { kind: 'error', text: `配对回放失败：${err.message}` }
        }
        rerender()
      },
    }, '配对回放') : null

    const errMsg = ui.moduleErrors.get(mod.id)
    sec.append(el('article', { className: 'card', dataset: { moduleCard: mod.id } },
      el('div', { className: 'row-between' },
        el('div', { className: 'tag-row' },
          el('strong', null, mod.name || mod.id),
          el('span', { className: 'badge mono' }, mod.kind),
          el('span', { className: `badge ${mod.stage === 'disabled' ? '' : 'badge-info'}` }, mod.stage),
          el('span', { className: `badge ${mod.hasCases ? 'badge-ok' : ''}` }, mod.hasCases ? '含 cases/' : '无 cases/'),
        ),
        replayBtn,
      ),
      mod.description ? el('div', { className: 'muted' }, mod.description) : null,
      mod.hooks?.length ? el('div', { className: 'muted mono' }, `hooks: ${mod.hooks.join(', ')}`) : null,
      mod.error ? el('div', { className: 'inline-banner banner-error' }, `加载错误：${mod.error}`) : null,
      el('div', { className: 'field-row' }, stageSel, applyBtn),
      errMsg ? el('div', { className: 'inline-banner banner-error', dataset: { moduleError: mod.id } }, errMsg) : null,
    ))
  }
  return sec
}

function renderPlaybookSection(state, rerender) {
  const idIn = el('input', { className: 'input mono', id: 'pb-id', placeholder: '如 code-review-checklist', value: ui.pbId, onInput: e => { ui.pbId = e.target.value } })
  const nameIn = el('input', { className: 'input', id: 'pb-name', placeholder: '显示名称（可选）', value: ui.pbName, onInput: e => { ui.pbName = e.target.value } })
  const descIn = el('input', { className: 'input', id: 'pb-desc', placeholder: '一句话用途说明（可选）', value: ui.pbDesc, onInput: e => { ui.pbDesc = e.target.value } })
  const stageSel = el('select', { className: 'select mono', id: 'pb-stage', onChange: e => { ui.pbStage = e.target.value } },
    ...['active', 'observe', 'shadow', 'disabled'].map(s => el('option', { value: s, selected: ui.pbStage === s }, s)),
  )
  const bodyIn = el('textarea', { className: 'textarea', id: 'pb-content', placeholder: '输入要注入到 Worker 的行为约定 / Playbook 规则正文…', value: ui.pbContent, onInput: e => { ui.pbContent = e.target.value } })
  const createBtn = el('button', {
    className: 'btn btn-primary btn-sm', id: 'btn-create-playbook', type: 'button',
    onClick: async () => {
      try {
        const res = await api.createPlaybook({
          id: ui.pbId.trim(), name: ui.pbName.trim(), description: ui.pbDesc.trim(),
          stage: ui.pbStage, content: ui.pbContent.trim(),
        })
        state.modules = res.items ?? state.modules
        state.moduleDirs = res.moduleDirs ?? state.moduleDirs
        ui.pbBanner = { kind: 'ok', text: `已创建并热加载 Playbook：${res.module?.id || ui.pbId.trim()}` }
        Object.assign(ui, { pbId: '', pbName: '', pbDesc: '', pbContent: '' })
      } catch (err) {
        ui.pbBanner = { kind: 'error', text: `创建失败：${err.message}` }
      }
      rerender()
    },
  }, '创建并热加载')

  return el('section', { className: 'section-card' },
    el('div', { className: 'section-head' }, el('h3', null, '新建 .md Playbook')),
    el('div', { className: 'field-row' }, el('label', { className: 'field' }, 'Playbook ID', idIn), el('label', { className: 'field' }, '初始阶段', stageSel)),
    el('div', { className: 'field-row' }, el('label', { className: 'field' }, '名称', nameIn), el('label', { className: 'field' }, '简介', descIn)),
    el('label', { className: 'field' }, '规则正文', bodyIn),
    el('div', { className: 'card-actions' }, createBtn),
    ui.pbBanner ? el('div', { className: `inline-banner banner-${ui.pbBanner.kind}` }, ui.pbBanner.text) : null,
  )
}

function renderLedgerAndReplaySection(state, rerender) {
  const sec = el('section', { className: 'section-card' },
    el('div', { className: 'section-head' },
      el('h3', null, '在线 5 指标账本与配对回放'),
      el('button', { className: 'btn btn-sm', id: 'btn-refresh-eval', type: 'button', onClick: () => { void refreshEval(state, rerender) } }, '刷新账本'),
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
        const [rLabel, rCls] = REC_BADGE[row.recommendation] ?? [row.recommendation, '']
        return el('tr', { title: (row.reasons ?? []).join('；') },
          el('td', { className: 'mono' }, row.moduleId),
          el('td', null, String(row.triggers)),
          el('td', null, `${row.denyCount}/${row.wouldBlockCount}`),
          el('td', null, String(row.bossRejectCount)),
          el('td', null, String(row.unmeasuredCount)),
          el('td', { className: 'mono' }, `${row.avgDurationMs}ms`),
          el('td', null, el('span', { className: `badge ${rCls}` }, rLabel)),
        )
      })),
    )
    sec.append(el('div', { className: 'muted' }, `已扫描 ${ledger.totalEventsScanned} 条 M0 事件`), tbl)
  }

  const cases = state.evalCases ?? []
  const cleanCount = cases.filter(c => c.expected === 'clean').length
  const defectCount = cases.filter(c => c.expected === 'defect').length
  sec.append(el('div', { className: 'muted mono' }, `黄金回放用例：共 ${cases.length} 条（clean ${cleanCount} / defect ${defectCount}）`))
  if (ui.replayBanner) sec.append(el('div', { className: `inline-banner banner-${ui.replayBanner.kind}` }, ui.replayBanner.text))

  if (ui.replayReport) {
    const rep = ui.replayReport
    const [vLabel, vCls] = VERDICT_BADGE[rep.verdict] ?? [rep.verdict, '']
    sec.append(el('article', { className: 'card', dataset: { replayReport: rep.moduleId } },
      el('div', { className: 'row-between' },
        el('strong', { className: 'mono' }, `回放报告 · ${rep.moduleId}`),
        el('span', { className: `badge ${vCls}` }, vLabel),
      ),
      el('div', { className: 'muted' }, rep.reason),
      el('div', { className: 'muted mono' }, `用例 ${rep.totalCases} · 真拦截增益 ${rep.catchGain >= 0 ? '+' : ''}${rep.catchGain} · 误拦变化 ${rep.falseBlockDelta >= 0 ? '+' : ''}${rep.falseBlockDelta} · 不可测变化 ${rep.unmeasuredDelta >= 0 ? '+' : ''}${rep.unmeasuredDelta} · 耗时增量 ${rep.latencyDeltaMs}ms`),
      rep.cases?.length ? el('details', { className: 'details-box' },
        el('summary', null, `逐条对比（${rep.cases.length} 条）`),
        ...rep.cases.map(c => el('div', { className: 'verify-row mono' },
          el('span', null, `${c.caseId} (${c.expected})`),
          el('span', null, `${c.baselineVerdict} → ${c.candidateVerdict} (Δ${c.scoreDelta})`),
        )),
      ) : null,
    ))
  }
  return sec
}

export function renderModulesDrawer(container, state, actions) {
  const rerender = () => renderModulesDrawer(container, state, actions)
  if (Date.now() - ui.lastEvalFetch > 1500) {
    void refreshEval(state, rerender)
  }
  container.replaceChildren(
    renderModulesSection(state, actions, rerender),
    renderPlaybookSection(state, rerender),
    renderLedgerAndReplaySection(state, rerender),
  )
}
