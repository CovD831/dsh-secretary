/** 抽屉 Tab 1：任务过滤与手动派发、Pi 无损轨迹查看器与一键脱敏采集为黄金回放用例。 */
import { api, el, formatDuration, formatTime } from './api.js'
import { renderMarkdown } from './markdown.js'

const STATUS_STYLE = {
  queued: ['排队中', 'status-accent'],
  running: ['运行中', 'status-accent'],
  waiting_approval: ['待审批', 'status-warn'],
  completed: ['已完成', 'status-ok'],
  failed: ['失败', 'status-err'],
  cancelled: ['已取消', 'status-muted'],
}

const ui = {
  filter: 'all',
  traces: new Map(),
  loadingTrace: null,
  captureBanners: new Map(),
  captureDrafts: new Map(),
  startBanner: null,
  dispatchOpen: false,
  newMode: 'coding',
  newWs: '',
  newTitle: '',
  newPrompt: '',
  newVerify: '',
  newMaxTokens: '',
}

function summarizeTraceEvent(ev) {
  const d = ev.data && typeof ev.data === 'object' ? ev.data : {}
  if (ev.type === 'tool/call') return `${d.name || 'tool'}(${JSON.stringify(d.arguments ?? {}).slice(0, 120)})`
  if (ev.type === 'trace/trace_tool_blocked') return `已拦截 ${d.toolName || ''} · ${d.reason || ''} · input=${JSON.stringify(d.input ?? {}).slice(0, 100)}`
  if (ev.type === 'tool/result') {
    const msg = d.message && typeof d.message === 'object' ? d.message : d
    return `${msg.toolName || 'result'} ${msg.isError ? '[ERROR]' : '[OK]'}`
  }
  const preview = JSON.stringify(d)
  return preview.length > 140 ? `${preview.slice(0, 140)}…` : preview
}

async function loadTrace(taskId, rerender) {
  ui.loadingTrace = taskId
  rerender()
  try { ui.traces.set(taskId, await api.taskTrace(taskId)) }
  catch (err) { ui.traces.set(taskId, { error: err.message, events: [] }) }
  finally { if (ui.loadingTrace === taskId) ui.loadingTrace = null }
  rerender()
}

function renderManualDispatch(state, actions, rerender) {
  const details = el('details', { className: 'details-box', open: ui.dispatchOpen, onToggle: e => { ui.dispatchOpen = Boolean(e.currentTarget.open) } },
    el('summary', null, '手动派发后台任务'),
  )
  const wsList = state.settings.workspaces ?? []
  if (!ui.newWs && wsList[0]) ui.newWs = wsList[0].id
  if (ui.newWs && !wsList.some(w => w.id === ui.newWs)) ui.newWs = wsList[0]?.id ?? ''
  const modeSel = el('select', { className: 'select', id: 'task-new-mode', onChange: e => { ui.newMode = e.target.value } },
    el('option', { value: 'coding', selected: ui.newMode === 'coding' }, 'coding（编码重轨）'),
    el('option', { value: 'readonly', selected: ui.newMode === 'readonly' }, 'readonly（只读轻轨）'),
  )
  const wsSel = el('select', { className: 'select mono', id: 'task-new-ws', onChange: e => { ui.newWs = e.target.value } },
    ...(wsList.length
      ? wsList.map(w => el('option', { value: w.id, selected: ui.newWs === w.id }, `${w.id} (${w.editMode || 'worktree'})`))
      : [el('option', { value: '', selected: true }, '未配置工作区')]),
  )
  const titleIn = el('input', { className: 'input', id: 'task-new-title', placeholder: '简短任务标题', value: ui.newTitle, onInput: e => { ui.newTitle = e.target.value } })
  const promptIn = el('textarea', { className: 'textarea', id: 'task-new-prompt', placeholder: '任务目标说明', value: ui.newPrompt, onInput: e => { ui.newPrompt = e.target.value } })
  const verifyIn = el('input', { className: 'input mono', id: 'task-new-verify', placeholder: '如 node --test 或 pnpm test', value: ui.newVerify, onInput: e => { ui.newVerify = e.target.value } })
  const maxTokIn = el('input', { className: 'input mono', id: 'task-new-max-tokens', type: 'number', placeholder: '可选 Token 上限', value: ui.newMaxTokens, onInput: e => { ui.newMaxTokens = e.target.value } })

  const submitBtn = el('button', {
    className: 'btn btn-primary btn-sm', id: 'btn-start-task', type: 'button',
    onClick: async () => {
      const prompt = ui.newPrompt.trim()
      if (!prompt) { ui.startBanner = { kind: 'error', text: '请先填写任务目标说明' }; rerender(); return }
      try {
        const verifyCommands = ui.newVerify.trim() ? [ui.newVerify.trim()] : undefined
        const maxTokens = Number(ui.newMaxTokens) > 0 ? Math.floor(Number(ui.newMaxTokens)) : undefined
        const rec = await api.startTask({
          mode: ui.newMode, title: ui.newTitle.trim() || prompt.slice(0, 32) || '后台任务', prompt,
          ...(ui.newWs ? { workspaceId: ui.newWs } : {}),
          ...(verifyCommands ? { verifyCommands } : {}),
          ...(maxTokens ? { maxTokens } : {}),
        })
        Object.assign(ui, { newTitle: '', newPrompt: '', newVerify: '', newMaxTokens: '', startBanner: { kind: 'ok', text: `已启动任务 ${rec.id}` } })
        await actions.refreshAll()
      } catch (err) { ui.startBanner = { kind: 'error', text: `启动失败：${err.message}` } }
      rerender()
    },
  }, '启动任务')

  details.append(el('div', { className: 'drawer-section' },
    el('div', { className: 'field-row' }, el('label', { className: 'field' }, '模式', modeSel), el('label', { className: 'field' }, '工作区', wsSel)),
    el('label', { className: 'field' }, '标题', titleIn),
    el('label', { className: 'field' }, '任务说明', promptIn),
    el('div', { className: 'field-row' }, el('label', { className: 'field' }, '结单验证命令（可选）', verifyIn), el('label', { className: 'field' }, 'Token 预算（可选）', maxTokIn)),
    el('div', { className: 'card-actions' }, submitBtn),
    ui.startBanner ? el('div', { className: `inline-banner banner-${ui.startBanner.kind}` }, ui.startBanner.text) : null,
  ))
  return details
}

function renderTracePanel(task, rerender) {
  const cached = ui.traces.get(task.id)
  if (!cached && ui.loadingTrace !== task.id) { void loadTrace(task.id, rerender); return el('div', { className: 'muted' }, '正在读取无损轨迹…') }
  if (ui.loadingTrace === task.id) return el('div', { className: 'muted' }, '正在读取无损轨迹…')
  if (cached?.error) return el('div', { className: 'inline-banner banner-error' }, `读取轨迹失败：${cached.error}`)

  const events = cached?.events ?? []
  const capDraft = ui.captureDrafts.get(task.id) ?? { caseId: `case-${task.id}`, expected: 'clean' }
  ui.captureDrafts.set(task.id, capDraft)
  const expectedSel = el('select', { className: 'select', dataset: { captureExpected: task.id }, onChange: e => { capDraft.expected = e.target.value } },
    el('option', { value: 'clean', selected: capDraft.expected === 'clean' }, 'clean（正常放行样本）'),
    el('option', { value: 'defect', selected: capDraft.expected === 'defect' }, 'defect（应拦截缺陷样本）'),
  )
  const caseIdIn = el('input', { className: 'input mono', value: capDraft.caseId, dataset: { captureCaseId: task.id }, onInput: e => { capDraft.caseId = e.target.value } })
  const capBtn = el('button', {
    className: 'btn btn-primary btn-sm', type: 'button', dataset: { captureBtn: task.id },
    onClick: async () => {
      try {
        const rec = await api.evalCapture({ taskId: task.id, caseId: caseIdIn.value.trim() || `case-${task.id}`, expected: expectedSel.value, family: task.mode || 'general' })
        ui.captureBanners.set(task.id, { kind: 'ok', text: `已采集用例 ${rec.id}（${rec.expected}，${rec.toolCalls?.length ?? 0} 步工具调用，已脱敏）` })
      } catch (err) { ui.captureBanners.set(task.id, { kind: 'error', text: `采集失败：${err.message}` }) }
      rerender()
    },
  }, '采集为回放用例')

  const capBanner = ui.captureBanners.get(task.id)
  const list = el('div', { className: 'trace-list' })
  if (events.length === 0) {
    list.append(el('div', { className: 'muted' }, '暂无落盘轨迹事件。'))
  } else {
    for (const ev of events) {
      const isBlocked = ev.type === 'trace/trace_tool_blocked'
      list.append(el('div', { className: 'trace-item' },
        el('div', { className: 'row-between' },
          el('span', { className: `mono ${isBlocked ? 'status-text status-err' : ''}` }, `#${ev.seq} ${ev.type}`),
          el('span', { className: 'muted' }, ev.time ? formatTime(new Date(ev.time).toISOString()) : ''),
        ),
        el('div', { className: 'mono muted' }, summarizeTraceEvent(ev)),
      ))
    }
  }

  const rawOutput = task.delivery?.summary
    ? el('details', { className: 'details-box', open: true, dataset: { rawOutput: task.id } },
        el('summary', null, '完整分析输出'), renderMarkdown(task.delivery.summary),
      )
    : (task.error ? el('div', { className: 'inline-banner banner-error' }, `任务错误：${task.error}`) : null)

  return el('div', { className: 'drawer-section', dataset: { tracePanel: task.id } }, ...[
    rawOutput,
    el('div', { className: 'row-between' },
      el('strong', null, `无损轨迹（${events.length} 条）`),
      el('button', { className: 'btn btn-sm', type: 'button', onClick: () => { void loadTrace(task.id, rerender) } }, '刷新轨迹'),
    ),
    el('div', { className: 'muted' }, '工作目录：', el('span', { className: 'mono' }, task.workDir)),
    el('div', { className: 'field-row' }, el('label', { className: 'field' }, '用例 ID', caseIdIn), el('label', { className: 'field' }, '样本标签', expectedSel)),
    el('div', { className: 'card-actions' }, capBtn),
    capBanner ? el('div', { className: `inline-banner banner-${capBanner.kind}` }, capBanner.text) : null,
    list,
  ].filter(Boolean))
}

export function renderTasksDrawer(container, state, actions) {
  const rerender = () => renderTasksDrawer(container, state, actions)
  const filterTabs = el('div', { className: 'segmented', role: 'tablist' }, ...[
    ['all', '全部'], ['active', '运行中'], ['completed', '已完成'], ['failed', '失败'],
  ].map(([key, label]) => el('button', {
    className: `seg-btn${ui.filter === key ? ' active' : ''}`, type: 'button', role: 'tab',
    onClick: () => { ui.filter = key; rerender() },
  }, label)))

  const filtered = [...state.tasks].reverse().filter(t => {
    if (ui.filter === 'active') return t.status === 'running' || t.status === 'queued' || t.status === 'waiting_approval'
    if (ui.filter === 'completed') return t.status === 'completed'
    if (ui.filter === 'failed') return t.status === 'failed' || t.status === 'cancelled'
    return true
  })

  const sec = el('section', { className: 'drawer-section' },
    el('div', { className: 'section-head' },
      el('h2', null, `任务记录（${filtered.length}）`),
      el('button', { className: 'btn btn-sm', type: 'button', onClick: async () => { await actions.refreshAll(); rerender() } }, '刷新'),
    ),
    filterTabs,
    renderManualDispatch(state, actions, rerender),
  )

  if (filtered.length === 0) {
    sec.append(el('div', { className: 'muted' }, '当前过滤条件下暂无任务记录。'))
  } else {
    const list = el('div', { className: 'row-list' })
    for (const task of filtered) {
      const [stLabel, stCls] = STATUS_STYLE[task.status] ?? [task.status, 'status-muted']
      const isActive = task.status === 'running' || task.status === 'queued' || task.status === 'waiting_approval'
      const expanded = state.selectedTaskId === task.id
      const row = el('article', { className: 'list-row', dataset: { taskItem: task.id } },
        el('div', { className: 'row-between' },
          el('div', { className: 'meta-line' }, el('span', { className: `status-text ${stCls}` }, stLabel), el('strong', null, task.title)),
          el('div', { className: 'card-actions' },
            isActive ? el('button', { className: 'btn btn-sm btn-danger', type: 'button', onClick: async () => { await api.cancelTask(task.id); await actions.refreshAll() } }, '取消') : null,
            el('button', {
              className: 'btn btn-sm', type: 'button', dataset: { toggleTrace: task.id },
              onClick: () => {
                state.selectedTaskId = expanded ? null : task.id
                if (!expanded) void loadTrace(task.id, rerender)
                else rerender()
              },
            }, expanded ? '收起轨迹' : '查看轨迹'),
          ),
        ),
        el('div', { className: 'meta-line mono' },
          [task.id, task.mode, task.editMode, task.delivery?.durationMs !== undefined ? formatDuration(task.delivery.durationMs) : '', formatTime(task.createdAt)].filter(Boolean).join(' · '),
        ),
      )
      if (expanded) row.append(renderTracePanel(task, rerender))
      list.append(row)
    }
    sec.append(list)
  }

  container.replaceChildren(sec)
}
