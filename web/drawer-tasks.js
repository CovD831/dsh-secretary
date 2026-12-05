/** 抽屉 Tab 1：任务列表过滤/取消/手动派发、Pi 无损轨迹查看器与一键脱敏采集为黄金回放用例。 */
import { api, el, formatDuration, formatTime } from './api.js'

const STATUS_BADGE = {
  queued: ['排队中', 'badge-info'],
  running: ['运行中', 'badge-info'],
  waiting_approval: ['待审批', 'badge-warn'],
  completed: ['已完成', 'badge-ok'],
  failed: ['失败', 'badge-err'],
  cancelled: ['已取消', ''],
}

const ui = {
  filter: 'all',
  traces: new Map(),
  loadingTrace: null,
  captureBanners: new Map(),
  startBanner: null,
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
  try {
    const data = await api.taskTrace(taskId)
    ui.traces.set(taskId, data)
  } catch (err) {
    ui.traces.set(taskId, { error: err.message, events: [] })
  } finally {
    if (ui.loadingTrace === taskId) ui.loadingTrace = null
  }
  rerender()
}

function renderManualDispatch(state, actions, rerender) {
  const details = el('details', { className: 'details-box' }, el('summary', null, '直接派发后台任务（可选）'))
  const modeSel = el('select', { className: 'select', id: 'task-new-mode' },
    el('option', { value: 'coding' }, 'coding（编码重轨）'),
    el('option', { value: 'readonly' }, 'readonly（只读轻轨）'),
  )
  const wsSel = el('select', { className: 'select mono', id: 'task-new-ws' },
    ...(state.settings.workspaces?.length
      ? state.settings.workspaces.map(w => el('option', { value: w.id }, `${w.id} (${w.editMode || 'worktree'})`))
      : [el('option', { value: '' }, '未配置工作区')]),
  )
  const titleIn = el('input', { className: 'input', id: 'task-new-title', placeholder: '任务标题' })
  const promptIn = el('textarea', { className: 'textarea', id: 'task-new-prompt', placeholder: '任务目标说明…' })
  const verifyIn = el('input', { className: 'input mono', id: 'task-new-verify', placeholder: '可选结单验证命令（如 pnpm test）' })

  const submitBtn = el('button', {
    className: 'btn btn-primary btn-sm', id: 'btn-start-task', type: 'button',
    onClick: async () => {
      try {
        const verifyCommands = verifyIn.value.trim() ? [verifyIn.value.trim()] : undefined
        const rec = await api.startTask({
          mode: modeSel.value,
          title: titleIn.value.trim() || promptIn.value.trim().slice(0, 32) || '后台任务',
          prompt: promptIn.value.trim(),
          ...(wsSel.value ? { workspaceId: wsSel.value } : {}),
          ...(verifyCommands ? { verifyCommands } : {}),
        })
        ui.startBanner = { kind: 'ok', text: `已启动任务 ${rec.id}` }
        await actions.refreshAll()
      } catch (err) {
        ui.startBanner = { kind: 'error', text: `启动失败：${err.message}` }
      }
      rerender()
    },
  }, '启动任务')

  details.append(
    el('div', { className: 'section-card' },
      el('div', { className: 'field-row' }, el('label', { className: 'field' }, '模式', modeSel), el('label', { className: 'field' }, '工作区', wsSel)),
      el('label', { className: 'field' }, '标题', titleIn),
      el('label', { className: 'field' }, '任务说明', promptIn),
      el('label', { className: 'field' }, '验证命令（可选）', verifyIn),
      el('div', { className: 'card-actions' }, submitBtn),
      ui.startBanner ? el('div', { className: `inline-banner banner-${ui.startBanner.kind}` }, ui.startBanner.text) : null,
    ),
  )
  return details
}

function renderTracePanel(task, rerender) {
  const box = el('div', { className: 'section-card', dataset: { tracePanel: task.id } })
  const cached = ui.traces.get(task.id)
  if (!cached && ui.loadingTrace !== task.id) {
    void loadTrace(task.id, rerender)
    return el('div', { className: 'muted' }, '正在读取无损轨迹…')
  }
  if (ui.loadingTrace === task.id) return el('div', { className: 'muted' }, '正在读取无损轨迹…')
  if (cached?.error) return el('div', { className: 'inline-banner banner-error' }, `读取轨迹失败：${cached.error}`)

  const events = cached?.events ?? []
  const expectedSel = el('select', { className: 'select', dataset: { captureExpected: task.id } },
    el('option', { value: 'clean' }, 'clean（正常放行样本）'),
    el('option', { value: 'defect' }, 'defect（应拦截缺陷样本）'),
  )
  const caseIdIn = el('input', { className: 'input mono', value: `case-${task.id}`, dataset: { captureCaseId: task.id } })
  const capBtn = el('button', {
    className: 'btn btn-primary btn-sm', type: 'button', dataset: { captureBtn: task.id },
    onClick: async () => {
      try {
        const rec = await api.evalCapture({
          taskId: task.id,
          caseId: caseIdIn.value.trim() || `case-${task.id}`,
          expected: expectedSel.value,
          family: task.mode || 'general',
        })
        ui.captureBanners.set(task.id, { kind: 'ok', text: `已采集用例 ${rec.id}（${rec.expected}，${rec.toolCalls?.length ?? 0} 步工具调用，已脱敏）` })
      } catch (err) {
        ui.captureBanners.set(task.id, { kind: 'error', text: `采集失败：${err.message}` })
      }
      rerender()
    },
  }, '采集为回放用例')

  const capBanner = ui.captureBanners.get(task.id)
  const list = el('div', { className: 'trace-list' })
  if (events.length === 0) {
    list.append(el('div', { className: 'muted' }, '暂无落盘轨迹事件（可能尚未产生工具或模型交互）。'))
  } else {
    for (const ev of events) {
      const isBlocked = ev.type === 'trace/trace_tool_blocked'
      list.append(el('div', { className: 'trace-item' },
        el('div', { className: 'row-between' },
          el('span', { className: `badge mono ${isBlocked ? 'badge-err' : ''}` }, `#${ev.seq} ${ev.type}`),
          el('span', { className: 'muted' }, ev.time ? formatTime(new Date(ev.time).toISOString()) : ''),
        ),
        el('div', { className: 'mono muted' }, summarizeTraceEvent(ev)),
      ))
    }
  }

  box.append(
    el('div', { className: 'row-between' },
      el('strong', null, `无损轨迹（${events.length} 条）`),
      el('button', { className: 'btn btn-sm', type: 'button', onClick: () => { void loadTrace(task.id, rerender) } }, '刷新轨迹'),
    ),
    el('div', { className: 'muted mono' }, `工作目录：${task.workDir}`),
    el('div', { className: 'field-row' },
      el('label', { className: 'field' }, '用例 ID', caseIdIn),
      el('label', { className: 'field' }, '标签期望', expectedSel),
    ),
    el('div', { className: 'card-actions' }, capBtn),
    capBanner ? el('div', { className: `inline-banner banner-${capBanner.kind}` }, capBanner.text) : null,
    list,
  )
  return box
}

export function renderTasksDrawer(container, state, actions) {
  const rerender = () => renderTasksDrawer(container, state, actions)
  const filterBar = el('div', { className: 'row-between' },
    el('div', { className: 'chip-wrap' }, ...[
      ['all', '全部'], ['active', '运行中'], ['completed', '已完成'], ['failed', '失败'],
    ].map(([key, label]) => el('button', {
      className: `chip${ui.filter === key ? ' selected' : ''}`, type: 'button',
      onClick: () => { ui.filter = key; rerender() },
    }, label))),
    el('button', { className: 'btn btn-sm', type: 'button', onClick: async () => { await actions.refreshAll(); rerender() } }, '刷新'),
  )

  const filtered = [...state.tasks].reverse().filter(t => {
    if (ui.filter === 'active') return t.status === 'running' || t.status === 'queued' || t.status === 'waiting_approval'
    if (ui.filter === 'completed') return t.status === 'completed'
    if (ui.filter === 'failed') return t.status === 'failed' || t.status === 'cancelled'
    return true
  })

  const nodes = [filterBar, renderManualDispatch(state, actions, rerender)]
  if (filtered.length === 0) {
    nodes.push(el('div', { className: 'muted' }, '当前过滤条件下暂无任务记录。'))
  }

  for (const task of filtered) {
    const [stLabel, stCls] = STATUS_BADGE[task.status] ?? [task.status, '']
    const isActive = task.status === 'running' || task.status === 'queued' || task.status === 'waiting_approval'
    const expanded = state.selectedTaskId === task.id
    const card = el('article', { className: 'card', dataset: { taskItem: task.id } },
      el('div', { className: 'row-between' },
        el('div', { className: 'tag-row' },
          el('span', { className: `badge ${stCls}` }, stLabel),
          el('strong', null, task.title),
        ),
        el('div', { className: 'card-actions' },
          isActive ? el('button', {
            className: 'btn btn-sm btn-danger', type: 'button',
            onClick: async () => { await api.cancelTask(task.id); await actions.refreshAll() },
          }, '取消') : null,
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
      el('div', { className: 'muted mono' },
        [task.id, task.mode, task.editMode, task.delivery?.durationMs !== undefined ? formatDuration(task.delivery.durationMs) : '', formatTime(task.createdAt)].filter(Boolean).join(' · '),
      ),
    )
    if (expanded) card.append(renderTracePanel(task, rerender))
    nodes.push(card)
  }

  container.replaceChildren(...nodes)
}
