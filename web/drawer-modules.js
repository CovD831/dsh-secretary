/** 抽屉 Tab 2：工作流模块（自建/可执行内置/宿主作用域分组展示）、快速新建声明式 Guard 或 Playbook、RSI 提案与在线账本。 */
import { api, el } from './api.js'
import { loadEvalBundle, renderLedgerAndReplaySection, renderProposalsSection } from './drawer-eval.js'

const STAGES = ['shadow', 'observe', 'active', 'enforce', 'disabled']
const CAP_LABEL = {
  executable: ['可执行拦截', 'status-ok'],
  playbook: ['提示词 Playbook', 'status-accent'],
  host_scope_only: ['仅宿主/外部作用域', 'status-muted'],
}

const ui = {
  lastEvalFetch: 0,
  capFilter: 'usable',
  createKind: 'guard',
  moduleErrors: new Map(),
  stageDrafts: new Map(),
  gId: '', gName: '', gIntent: '', gRuleType: 'path_rules', gStage: 'active',
  gForbidden: '', gAllowedPrefixes: '', gRequired: '', gForbidCmd: '',
  gMustAllow: [], gMustBlock: [], gRepairHint: '',
  pbId: '', pbName: '', pbDesc: '', pbStage: 'active', pbContent: '',
  createBanner: null, moduleBanner: null, inspected: {}, confirmDeleteId: null,
  confirmRejectModuleId: null, calibrationBanner: null, replayReport: null, replayBanner: null,
}
let activeRerender = null
const applyGuardDraft = (draft, src) => {
  const r = draft.rule || {}
  const fg = draft.forbiddenGlobs || r.forbiddenGlobs || [], ap = draft.allowedPrefixes || r.allowedPrefixes || []
  Object.assign(ui, {
    createKind: 'guard', gId: draft.id || '', gName: draft.name || '', gIntent: draft.intent || '',
    gRuleType: draft.ruleType || r.kind || (fg.length || ap.length ? 'path_rules' : 'command_check'),
    gStage: draft.stage || 'observe', gForbidden: fg.join(', '), gAllowedPrefixes: ap.join(', '),
    gForbidCmd: (draft.forbidPatterns || r.forbidPatterns || []).join(', '),
    gRequired: (draft.requiredCommands || r.requiredCommands || []).join(', '),
    gMustAllow: Array.isArray(draft.mustAllowSamples) ? [...draft.mustAllowSamples] : [],
    gMustBlock: Array.isArray(draft.mustBlockSamples) ? [...draft.mustBlockSamples] : [],
    gRepairHint: typeof draft.repairHint === 'string' ? draft.repairHint : '',
  })
  ui.createBanner = { kind: 'info', text: `已从来源预填 Guard 草案（${ui.gStage} 观察态），请审阅后点击创建${src ? `：${src}` : ''}` }
}
const applyPlaybookDraft = (draft, src) => {
  Object.assign(ui, { createKind: 'playbook', pbId: draft.id || '', pbName: draft.name || '', pbDesc: draft.description || draft.intent || '', pbStage: draft.stage || 'observe', pbContent: draft.content || draft.rubricBody || '' })
  ui.createBanner = { kind: 'info', text: `已从来源预填 Playbook 草案（${ui.pbStage} 观察态），请审阅后点击创建${src ? `：${src}` : ''}` }
}
window.addEventListener('eval-dirty', () => { ui.lastEvalFetch = 0 })
window.addEventListener('prefill-guard', (e) => { const d = e?.detail?.draft; if (d) { applyGuardDraft(d, e?.detail?.sourceLabel); activeRerender?.() } })

const field = (label, ctrl) => el('label', { className: 'field' }, label, ctrl)
const splitLinesOrComma = (raw) => raw.split(/[\n,]+/).map(s => s.trim()).filter(Boolean)

function renderInspectBlock(detail) {
  const lines = []
  if (typeof detail.casesCount === 'number') lines.push(`用例数：${detail.casesCount}`)
  const r = detail.rule
  if (r && typeof r === 'object') {
    for (const k of ['forbiddenGlobs', 'allowedPrefixes', 'maxChangedFiles', 'forbidPatterns', 'requiredCommands']) {
      if (r[k] !== undefined && (!Array.isArray(r[k]) || r[k].length > 0)) {
        lines.push(`${k}: ${Array.isArray(r[k]) ? r[k].join(', ') : String(r[k])}`)
      }
    }
  }
  const steps = detail.playbook?.steps
  if (Array.isArray(steps) && steps.length) lines.push(`playbook.steps: ${steps.join('；')}`)
  return el('div', { className: 'details-box', dataset: { moduleInspect: detail.info?.id || '' } },
    ...lines.map(l => el('div', { className: 'muted mono' }, l)),
    detail.markdownBody ? el('pre', { className: 'diff-block' }, detail.markdownBody) : null,
  )
}

function renderModuleRow(mod, state, onApplyStage, actions, rerender) {
  const selectedStage = ui.stageDrafts.get(mod.id) ?? mod.stage
  const [capText, capCls] = CAP_LABEL[mod.runtimeCapability] ?? [mod.kind, 'status-muted']
  const stageSel = el('select', {
    className: 'select mono', dataset: { stageSelect: mod.id },
    onChange: e => { ui.stageDrafts.set(mod.id, e.target.value) },
  }, ...STAGES.map(st => el('option', { value: st, selected: selectedStage === st }, st)))

  const applyBtn = el('button', {
    className: 'btn btn-sm', type: 'button', dataset: { applyStage: mod.id },
    onClick: async () => { await onApplyStage(mod.id, ui.stageDrafts.get(mod.id) ?? stageSel.value); rerender() },
  }, '应用阶段')

  const canReplay = !mod.error && (mod.kind === 'sidecar' || (mod.kind === 'deposit' && mod.runtimeCapability === 'executable'))
  const replayBtn = canReplay ? el('button', {
    className: 'btn btn-sm btn-primary', type: 'button', dataset: { replayModule: mod.id },
    onClick: async () => {
      ui.replayBanner = { kind: 'info', text: `正在对 ${mod.id} 运行配对回放…` }; rerender()
      try { ui.replayReport = await api.evalReplay(mod.id); ui.replayBanner = null }
      catch (err) { ui.replayBanner = { kind: 'error', text: `配对回放失败：${err.message}` } }
      rerender()
    },
  }, '配对回放') : null

  const inspectOpen = Boolean(ui.inspected[mod.id])
  const inspectBtn = el('button', {
    className: 'btn btn-sm', type: 'button', dataset: { inspectModule: mod.id },
    onClick: async () => {
      if (ui.inspected[mod.id]) { delete ui.inspected[mod.id]; rerender(); return }
      ui.moduleErrors.delete(mod.id)
      try { ui.inspected[mod.id] = await api.inspectModule(mod.id) } catch (err) { ui.moduleErrors.set(mod.id, err.message) }
      rerender()
    },
  }, inspectOpen ? '收起' : '详情')

  const confirmingDel = ui.confirmDeleteId === mod.id
  const deleteBtns = mod.builtin ? [] : (confirmingDel ? [
    el('button', {
      className: 'btn btn-sm btn-danger', type: 'button', dataset: { confirmDeleteModule: mod.id },
      onClick: async () => {
        ui.confirmDeleteId = null; ui.moduleErrors.delete(mod.id)
        try {
          const res = await api.removeModule(mod.id)
          if (!res.ok) ui.moduleErrors.set(mod.id, res.reason || '删除失败')
          else { delete ui.inspected[mod.id]; state.modules = res.items ?? state.modules.filter(m => m.id !== mod.id); ui.moduleBanner = { kind: 'ok', text: `已删除模块 ${mod.id}` }; actions.renderAll({ onlyTab: 'modules', preserveFocus: true }) }
        } catch (err) { ui.moduleErrors.set(mod.id, err.message) }
        rerender()
      },
    }, '确认删除'),
    el('button', { className: 'btn btn-sm', type: 'button', onClick: () => { ui.confirmDeleteId = null; rerender() } }, '取消'),
  ] : [el('button', { className: 'btn btn-sm btn-danger', type: 'button', dataset: { deleteModule: mod.id }, onClick: () => { ui.confirmDeleteId = mod.id; rerender() } }, '删除')])

  const errMsg = ui.moduleErrors.get(mod.id)
  const metaParts = [mod.builtin ? '内置' : '用户沉淀', mod.kind, `阶段 ${mod.stage}`, mod.hasCases ? '含红绿用例' : '无用例']
  return el('article', { className: 'list-row', dataset: { moduleCard: mod.id } },
    el('div', { className: 'row-between' },
      el('div', { className: 'meta-line' },
        el('strong', null, mod.name || mod.id),
        el('span', { className: `status-text ${capCls}` }, capText),
      ),
      el('div', { className: 'card-actions' }, inspectBtn, replayBtn, ...deleteBtns),
    ),
    el('div', { className: 'meta-line' }, metaParts.join(' · ')),
    mod.description ? el('div', { className: 'muted' }, mod.description) : null,
    mod.runtimeNote ? el('div', { className: 'muted' }, mod.runtimeNote) : null,
    mod.hooks?.length ? el('div', { className: 'muted mono' }, `hooks: ${mod.hooks.join(', ')}`) : null,
    mod.error ? el('div', { className: 'inline-banner banner-error' }, `加载错误：${mod.error}`) : null,
    el('div', { className: 'inline-action-row' }, stageSel, applyBtn),
    ui.inspected[mod.id] ? renderInspectBlock(ui.inspected[mod.id]) : null,
    errMsg ? el('div', { className: 'inline-banner banner-error', dataset: { moduleError: mod.id } }, errMsg) : null,
  )
}

function renderModulesSection(state, onApplyStage, actions, rerender) {
  const customCount = state.modules.filter(m => !m.builtin).length
  const usableCount = state.modules.filter(m => !m.builtin || m.runtimeCapability !== 'host_scope_only').length
  const hostCount = state.modules.filter(m => m.runtimeCapability === 'host_scope_only').length

  const filtered = state.modules.filter(m => {
    if (ui.capFilter === 'usable') return !m.builtin || m.runtimeCapability !== 'host_scope_only'
    if (ui.capFilter === 'custom') return !m.builtin
    if (ui.capFilter === 'host_scope_only') return m.runtimeCapability === 'host_scope_only'
    return true
  })

  const sorted = [...filtered].sort((a, b) => Number(Boolean(a.builtin)) - Number(Boolean(b.builtin)) || a.id.localeCompare(b.id))
  const filterTabs = el('div', { className: 'segmented', role: 'tablist' },
    ...[['usable', `可用 ${usableCount}`], ['custom', `自建 ${customCount}`], ['host_scope_only', `宿主域 ${hostCount}`], ['all', `全部 ${state.modules.length}`]].map(([k, label]) => el('button', {
      className: `seg-btn${ui.capFilter === k ? ' active' : ''}`, type: 'button', role: 'tab',
      onClick: () => { ui.capFilter = k; rerender() },
    }, label)))

  const sec = el('section', { className: 'drawer-section' },
    el('div', { className: 'section-head' },
      el('h2', null, '已挂载工作流模块'),
      el('button', {
        className: 'btn btn-sm', id: 'btn-reload-modules', type: 'button',
        onClick: async () => {
          const res = await api.reloadModules()
          state.modules = res.items ?? []; state.moduleDirs = res.moduleDirs ?? []
          ui.moduleErrors.clear(); ui.stageDrafts.clear(); rerender()
        },
      }, '热重载'),
    ),
    el('div', { className: 'muted' }, '提示：除了在下方手动表单创建，你也可以直接在主对话里口述规则，由秘书自动拆分并完成红绿自测挂载。'),
    ui.moduleBanner ? el('div', { className: `inline-banner banner-${ui.moduleBanner.kind}` }, ui.moduleBanner.text) : null,
    filterTabs,
  )
  sec.append(sorted.length === 0 ? el('div', { className: 'muted' }, '当前分组暂无模块。') : el('div', { className: 'row-list' }, ...sorted.map(m => renderModuleRow(m, state, onApplyStage, actions, rerender))))
  return sec
}

function renderCreateSection(state, actions, rerender) {
  const modeTabs = el('div', { className: 'segmented', role: 'tablist' },
    el('button', { className: `seg-btn${ui.createKind === 'guard' ? ' active' : ''}`, type: 'button', role: 'tab', onClick: () => { ui.createKind = 'guard'; ui.createBanner = null; rerender() } }, '新建硬约束 Guard'),
    el('button', { className: `seg-btn${ui.createKind === 'playbook' ? ' active' : ''}`, type: 'button', role: 'tab', onClick: () => { ui.createKind = 'playbook'; ui.createBanner = null; rerender() } }, '新建软习惯 Playbook'),
  )

  const sec = el('section', { className: 'drawer-section' },
    el('div', { className: 'section-head' }, el('h2', null, '手动沉淀工作流模块')),
    modeTabs,
  )

  if (ui.createKind === 'guard') {
    const idIn = el('input', { className: 'input mono', id: 'guard-id', placeholder: '如 no-pkg-edit', value: ui.gId, onInput: e => { ui.gId = e.target.value } })
    const nameIn = el('input', { className: 'input', id: 'guard-name', placeholder: '简明中文名', value: ui.gName, onInput: e => { ui.gName = e.target.value } })
    const intentIn = el('input', { className: 'input', id: 'guard-intent', placeholder: '一句话说明要拦截什么风险', value: ui.gIntent, onInput: e => { ui.gIntent = e.target.value } })
    const clearSamples = () => { ui.gMustAllow = []; ui.gMustBlock = [] }
    const typeSel = el('select', { className: 'select mono', id: 'guard-rule-type', onChange: e => { ui.gRuleType = e.target.value; clearSamples(); rerender() } },
      el('option', { value: 'path_rules', selected: ui.gRuleType === 'path_rules' }, 'path_rules（禁改文件/通配符）'),
      el('option', { value: 'command_check', selected: ui.gRuleType === 'command_check' }, 'command_check（禁跑命令/必跑测试）'),
    )
    const stageSel = el('select', { className: 'select mono', id: 'guard-stage', onChange: e => { ui.gStage = e.target.value } },
      ...['active', 'enforce', 'observe'].map(s => el('option', { value: s, selected: ui.gStage === s }, s)),
    )
    const extraFields = ui.gRuleType === 'path_rules'
      ? [
          field('禁止修改的路径/通配符（逗号分隔）', el('input', { className: 'input mono', id: 'guard-forbidden', placeholder: 'package.json, *.lock', value: ui.gForbidden, onInput: e => { ui.gForbidden = e.target.value; clearSamples() } })),
          field('仅允许目录前缀（可选，逗号分隔）', el('input', { className: 'input mono', id: 'guard-allowed-prefixes', placeholder: 'src/auth/, docs/', value: ui.gAllowedPrefixes, onInput: e => { ui.gAllowedPrefixes = e.target.value; clearSamples() } })),
        ]
      : [
          field('结单必跑命令子串（逗号分隔）', el('input', { className: 'input mono', id: 'guard-required', placeholder: 'node --test, pnpm test', value: ui.gRequired, onInput: e => { ui.gRequired = e.target.value; clearSamples() } })),
          field('禁止执行的命令正则（可选）', el('input', { className: 'input mono', id: 'guard-forbid-cmd', placeholder: '\\|\\|\\s*true', value: ui.gForbidCmd, onInput: e => { ui.gForbidCmd = e.target.value; clearSamples() } })),
        ]
    const submitBtn = el('button', {
      className: 'btn btn-primary btn-sm', id: 'btn-create-guard', type: 'button',
      onClick: async () => {
        try {
          const ap = splitLinesOrComma(ui.gAllowedPrefixes)
          const payload = {
            id: ui.gId.trim(), name: ui.gName.trim(), intent: ui.gIntent.trim() || ui.gName.trim(),
            ruleType: ui.gRuleType, stage: ui.gStage,
            ...(ui.gRuleType === 'path_rules'
              ? { forbiddenGlobs: splitLinesOrComma(ui.gForbidden), ...(ap.length ? { allowedPrefixes: ap } : {}) }
              : { requiredCommands: splitLinesOrComma(ui.gRequired), forbidPatterns: splitLinesOrComma(ui.gForbidCmd) }),
            ...(ui.gMustAllow.length ? { mustAllowSamples: ui.gMustAllow } : {}),
            ...(ui.gMustBlock.length ? { mustBlockSamples: ui.gMustBlock } : {}),
            ...(ui.gRepairHint.trim() ? { repairHint: ui.gRepairHint.trim() } : {}),
          }
          const res = await api.createGuard(payload)
          if (!res.ok) { ui.createBanner = { kind: 'error', text: res.error || '自测未通过' } }
          else {
            state.modules = res.items ?? state.modules
            ui.createBanner = { kind: 'ok', text: `已沉淀 ${res.module?.id}（红绿自测 ${res.selfTest?.passed}/${res.selfTest?.total}，变异通过）` }
            Object.assign(ui, { gId: '', gName: '', gIntent: '', gForbidden: '', gAllowedPrefixes: '', gRequired: '', gForbidCmd: '', gMustAllow: [], gMustBlock: [], gRepairHint: '' })
            actions.renderAll({ onlyTab: 'modules', preserveFocus: true })
          }
        } catch (err) { ui.createBanner = { kind: 'error', text: `创建失败：${err.message}` } }
        rerender()
      },
    }, '自测并热挂载 Guard')

    sec.append(...[
      el('div', { className: 'field-row' }, field('规则 ID', idIn), field('中文名称', nameIn)),
      el('div', { className: 'field-row' }, field('规则类型', typeSel), field('生效阶段', stageSel)),
      field('规则意图', intentIn),
      ...extraFields,
      el('div', { className: 'card-actions' }, submitBtn),
      ui.createBanner ? el('div', { className: `inline-banner banner-${ui.createBanner.kind}` }, ui.createBanner.text) : null,
    ].filter(Boolean))
    return sec
  }

  const idIn = el('input', { className: 'input mono', id: 'pb-id', placeholder: '如 report-impact', value: ui.pbId, onInput: e => { ui.pbId = e.target.value } })
  const nameIn = el('input', { className: 'input', id: 'pb-name', placeholder: '显示名称（可选）', value: ui.pbName, onInput: e => { ui.pbName = e.target.value } })
  const descIn = el('input', { className: 'input', id: 'pb-desc', placeholder: '一句话用途说明（可选）', value: ui.pbDesc, onInput: e => { ui.pbDesc = e.target.value } })
  const stageSel = el('select', { className: 'select mono', id: 'pb-stage', onChange: e => { ui.pbStage = e.target.value } },
    ...['active', 'observe', 'shadow', 'disabled'].map(s => el('option', { value: s, selected: ui.pbStage === s }, s)),
  )
  const bodyIn = el('textarea', { className: 'textarea', id: 'pb-content', placeholder: '输入要注入到 Worker 与秘书的行为约定或汇报格式', value: ui.pbContent, onInput: e => { ui.pbContent = e.target.value } })
  const createBtn = el('button', {
    className: 'btn btn-primary btn-sm', id: 'btn-create-playbook', type: 'button',
    onClick: async () => {
      try {
        const res = await api.createPlaybook({ id: ui.pbId.trim(), name: ui.pbName.trim(), description: ui.pbDesc.trim(), stage: ui.pbStage, content: ui.pbContent.trim() })
        state.modules = res.items ?? state.modules
        state.moduleDirs = res.moduleDirs ?? state.moduleDirs
        ui.createBanner = { kind: 'ok', text: `已创建并热加载 Playbook：${res.module?.id || ui.pbId.trim()}` }
        Object.assign(ui, { pbId: '', pbName: '', pbDesc: '', pbContent: '' })
        actions.renderAll({ onlyTab: 'modules', preserveFocus: true })
      } catch (err) { ui.createBanner = { kind: 'error', text: `创建失败：${err.message}` } }
      rerender()
    },
  }, '创建并热加载 Playbook')

  sec.append(...[
    el('div', { className: 'field-row' }, field('Playbook ID', idIn), field('初始阶段', stageSel)),
    el('div', { className: 'field-row' }, field('名称', nameIn), field('简介', descIn)),
    field('规则正文', bodyIn),
    el('div', { className: 'card-actions' }, createBtn),
    ui.createBanner ? el('div', { className: `inline-banner banner-${ui.createBanner.kind}` }, ui.createBanner.text) : null,
  ].filter(Boolean))
  return sec
}

export function renderModulesDrawer(container, state, actions) {
  const rerender = () => renderModulesDrawer(container, state, actions)
  activeRerender = rerender
  const onPrefillGuard = (draft, src) => { applyGuardDraft(draft, src); rerender() }
  const onPrefillPlaybook = (draft, src) => { applyPlaybookDraft(draft, src); rerender() }
  const onApplyStage = async (modId, targetStage) => {
    ui.moduleErrors.delete(modId)
    try {
      const res = await api.setModuleStage(modId, targetStage)
      if (res.ok && res.module) {
        state.modules = state.modules.map(m => m.id === modId ? res.module : m)
        ui.stageDrafts.delete(modId)
        await loadEvalBundle(state, ui, rerender)
        actions.renderAll({ onlyTab: 'modules', preserveFocus: true })
      } else ui.moduleErrors.set(modId, res.reason || '切换阶段失败')
    } catch (err) { ui.moduleErrors.set(modId, err.body?.reason || err.message) }
  }
  if (state.evalDirty || Date.now() - ui.lastEvalFetch > 15000) {
    state.evalDirty = false
    void loadEvalBundle(state, ui, rerender)
  }
  container.replaceChildren(
    renderModulesSection(state, onApplyStage, actions, rerender),
    renderCreateSection(state, actions, rerender),
    renderProposalsSection(state, ui, onApplyStage, rerender, onPrefillGuard),
    renderLedgerAndReplaySection(state, ui, () => loadEvalBundle(state, ui, rerender), rerender, { onPrefillGuard, onPrefillPlaybook }),
  )
}
