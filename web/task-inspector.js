/** 1380px 四页签按需任务审查大窗：Diff 审查 / 实时流 / 完整报告 / 无损轨迹。 */
import { renderDiffViewer } from './diff-viewer.js'
import { el, formatCost, formatDuration, formatTokens, keyedPatch } from './dom.js'
import { renderMarkdown } from './markdown.js'
import { highlightCode } from './vendor/hljs.js'

const TABS = [['diff', 'Diff 审查'], ['stream', '实时流'], ['report', '完整报告'], ['trace', '无损轨迹']]
const PHASES = ['provisioning', 'preparing', 'running', 'diff_review']
const PHASE_LABELS = { provisioning: '建沙箱', preparing: '准备环境', running: '执行中', diff_review: 'Diff 复核', waiting_quota: '限流退避', distilling: '提炼简报' }
const STATUS_LABELS = { queued: '排队中', running: '运行中', waiting_approval: '待拍板', waiting_quota: '限流退避', completed: '已完成', failed: '失败', cancelled: '已取消', interrupted: '已中断' }
const ACTIVE_STATUSES = new Set(['queued', 'running', 'waiting_approval', 'waiting_quota'])
const uiByTask = new Map()

const shellQuote = (raw) => (/^[A-Za-z0-9_./:-]+$/.test(String(raw ?? '')) ? String(raw) : `'${String(raw ?? '').replace(/'/g, `'\\''`)}'`)

export function buildCliResumeCommand(task) {
  if (!task?.externalSessionId || !task?.workDir) return ''
  const dir = shellQuote(task.workDir), sid = shellQuote(task.externalSessionId)
  return task.harness === 'codex' ? `cd ${dir} && codex resume ${sid}` : `cd ${dir} && claude --resume ${sid}`
}

export function resetInspectorState(taskId) {
  if (taskId) uiByTask.delete(taskId)
  else uiByTask.clear()
}

function getUi(task, initialTab) {
  let ui = uiByTask.get(task.id)
  if (!ui) {
    const def = (task.delivery?.patches?.length || (task.editMode === 'worktree' && task.branch)) ? 'diff' : (ACTIVE_STATUSES.has(task.status) ? 'stream' : 'report')
    ui = { activeTab: initialTab || def, task, lastStatus: task.status, trace: null, traceFetched: false, traceStale: false, traceLoading: false, traceError: '', steerText: '', steerMode: 'steer', retryHarness: '', banner: null, copiedCli: false }
    uiByTask.set(task.id, ui)
  } else {
    if (ACTIVE_STATUSES.has(ui.lastStatus) && !ACTIVE_STATUSES.has(task.status)) ui.traceFetched = false
    ui.task = task; ui.lastStatus = task.status
    if (initialTab && TABS.some(([id]) => id === initialTab)) ui.activeTab = initialTab
  }
  return ui
}

function renderPhasePills(task, container) {
  const curPhase = task.phase || (task.status === 'waiting_quota' ? 'waiting_quota' : (ACTIVE_STATUSES.has(task.status) ? 'running' : 'done'))
  const curIdx = PHASES.indexOf(curPhase)
  const nodes = PHASES.map((ph, idx) => el('span', {
    className: `phase-pill ${curPhase === 'done' || (curIdx > idx && curIdx >= 0) ? 'is-done' : (curPhase === ph ? 'is-active' : '')}`,
    dataset: { phasePill: ph },
  }, PHASE_LABELS[ph] || ph))
  if (task.status === 'waiting_quota' || curPhase === 'waiting_quota') {
    nodes.push(el('span', { className: 'phase-pill is-warn', dataset: { phasePill: 'waiting_quota' } }, `限流退避${task.nextRetryAt ? ` (${task.nextRetryAt})` : ''}`))
  }
  container.replaceChildren(...nodes)
}

function renderUsageCells(task, payload) {
  const t = payload?.tokens || task.tokens || task.delivery?.tokens || {}
  const inp = Number(t.input || 0), out = Number(t.output || 0), cr = Number(t.cacheRead || 0)
  const tot = Number(t.total || inp + out + cr), cost = payload?.costTotal ?? task.delivery?.costTotal
  const hitRate = inp + cr > 0 ? `${Math.round((cr / (inp + cr)) * 100)}%` : '—'
  return [
    el('span', { className: 'usage-cell mono' }, `输入 ${formatTokens(inp) || '0'}`),
    el('span', { className: 'usage-cell mono' }, `输出 ${formatTokens(out) || '0'}`),
    el('span', { className: 'usage-cell mono' }, `缓存 ${formatTokens(cr) || '0'} (${hitRate})`),
    el('span', { className: 'usage-cell mono' }, `总计 ${formatTokens(tot) || '0'}`),
    el('span', { className: 'usage-cell mono' }, `费用 ${formatCost(cost) || '—'}`),
  ]
}

function renderToolItems(listEl, tools) {
  keyedPatch(listEl, tools, (t, idx) => `${t.time || ''}:${t.toolName || ''}:${idx}`, t => el('div', { className: 'stream-tool-item mono' },
    el('span', { className: 'harness-tag' }, t.phase === 'end' || t.phase === 'result' ? '完成' : '执行'),
    el('span', null, `${t.toolName || 'tool'}${t.summary ? ` · ${t.summary}` : ''}`),
  ), (node, t) => {
    node.children[0].textContent = t.phase === 'end' || t.phase === 'result' ? '完成' : '执行'
    node.children[1].textContent = `${t.toolName || 'tool'}${t.summary ? ` · ${t.summary}` : ''}`
  })
}

function renderStreamTab(body, task, state, api, ui, ctx) {
  const phaseRow = el('div', { className: 'phase-bar', dataset: { streamPhases: task.id } })
  renderPhasePills(task, phaseRow)
  const usageRow = el('div', { className: 'usage-bar', dataset: { usageTable: task.id } }, ...renderUsageCells(task))
  const tools = state?.taskToolHistory?.get?.(task.id) || []
  const toolList = el('div', { className: 'stream-tools', dataset: { streamTools: task.id }, hidden: tools.length === 0 })
  renderToolItems(toolList, tools)
  const streamText = state?.taskStreamText?.get?.(task.id) || task.delivery?.summary || (ACTIVE_STATUSES.has(task.status) ? '等待模型输出…' : '暂无流式日志')
  const streamPre = el('pre', { className: 'diff-block stream-log', dataset: { streamLog: task.id } }, streamText)
  const isRunning = task.status === 'running' || task.status === 'queued' || task.status === 'waiting_approval'
  const controls = []

  if (isRunning && typeof api?.steerTask === 'function') {
    const submitSteer = async () => {
      const msg = ui.steerText.trim()
      if (!msg) return
      try { await api.steerTask(task.id, msg, ui.steerMode); ui.steerText = ''; ui.banner = { kind: 'ok', text: ui.steerMode === 'followUp' ? '已排入下轮纠偏' : '已实时插队发送' } }
      catch (err) { ui.banner = { kind: 'error', text: err?.message || '发送纠偏失败' } }
      ctx.rerender()
    }
    controls.push(el('div', { className: 'inspector-steer-bar' },
      el('input', { className: 'input', type: 'text', placeholder: '实时纠偏 / 补充指令 (Enter 发送)…', value: ui.steerText, onInput: e => { ui.steerText = e.target.value }, onKeydown: e => { if (e.key === 'Enter') { e.preventDefault(); void submitSteer() } } }),
      el('select', { className: 'select select-sm', value: ui.steerMode, onChange: e => { ui.steerMode = e.target.value } },
        el('option', { value: 'steer', selected: ui.steerMode === 'steer' }, '实时插队'),
        el('option', { value: 'followUp', selected: ui.steerMode === 'followUp' }, '下轮排队')),
      el('button', { className: 'btn btn-primary btn-sm', type: 'button', dataset: { steerSubmit: task.id }, onClick: () => void submitSteer() }, '发送'),
    ))
  }

  if (!isRunning || task.status === 'waiting_quota') {
    const harnesses = (state?.harnesses || []).filter(h => h.available !== false)
    if (!ui.retryHarness) ui.retryHarness = harnesses.find(h => h.id !== task.harness)?.id || task.harness || ''
    const runRetry = async (opts, okMsg) => {
      try {
        const next = await api.retryTask(task.id, opts)
        ui.banner = { kind: 'ok', text: `${okMsg} ${next?.id || ''}`.trim() }
        await ctx.onTaskUpdated?.(next)
        if (next?.id && next.id !== task.id && typeof ctx.onOpenTask === 'function') { ctx.onOpenTask(next.id, 'stream'); return }
      } catch (err) { ui.banner = { kind: 'error', text: err?.message || '重试失败' } }
      ctx.rerender()
    }
    const row = el('div', { className: 'card-actions inspector-recovery' })
    if (typeof api?.retryTask === 'function') {
      row.append(el('button', { className: 'btn btn-primary btn-sm', type: 'button', dataset: { retryTask: task.id }, onClick: () => void runRetry({}, '已发起重试') }, '重试'))
      if (harnesses.length > 0) {
        row.append(
          el('select', { className: 'select select-sm mono', value: ui.retryHarness, onChange: e => { ui.retryHarness = e.target.value } }, ...harnesses.map(h => el('option', { value: h.id, selected: h.id === ui.retryHarness }, h.label || h.id))),
          el('button', { className: 'btn btn-sm', type: 'button', dataset: { retryHarnessBtn: task.id }, onClick: () => void runRetry({ harness: ui.retryHarness }, `已切换 ${ui.retryHarness} 重试`) }, '换 Harness 重试'),
        )
      }
    }
    const cliCmd = buildCliResumeCommand(task)
    if (cliCmd) {
      row.append(el('button', {
        className: 'btn btn-ghost btn-sm mono', type: 'button', dataset: { copyCliResume: task.id }, title: cliCmd,
        onClick: async () => { try { await globalThis.navigator?.clipboard?.writeText?.(cliCmd) } catch { /* ignore */ } ui.copiedCli = true; ui.banner = { kind: 'ok', text: `已复制：${cliCmd}` }; ctx.rerender() },
      }, ui.copiedCli ? '已复制 CLI 续聊命令' : '复制 CLI 续聊命令'))
    }
    if (row.children.length > 0) controls.push(row)
  }

  body.replaceChildren(...[phaseRow, usageRow, ui.banner ? el('div', { className: `inline-banner banner-${ui.banner.kind}` }, ui.banner.text) : null, toolList, streamPre, ...controls].filter(Boolean))
}

function renderReportTab(body, task, api, ctx) {
  const nodes = []
  const dr = task.delivery?.diffReview
  if (dr) {
    const drCls = dr.kind === 'allow' ? 'status-ok' : (dr.kind === 'deny' ? 'status-err' : 'status-warn')
    nodes.push(el('div', { className: 'inspector-dr-pill row-between', dataset: { diffReviewTriState: dr.kind } },
      el('div', { className: 'meta-line' }, el('span', { className: `status-text ${drCls}` }, `Diff 复核：${dr.kind}`), el('span', { className: 'mono muted' }, `${dr.harness || 'pi'} · ${dr.mode || ''} · ${dr.tier || ''}`)),
      dr.cause || dr.detail ? el('span', { className: 'muted' }, [dr.cause, dr.detail].filter(Boolean).join(' — ')) : null,
    ))
  }
  const prUrl = String(task.prUrl || '').trim()
  if (prUrl) {
    nodes.push(el('div', { className: 'meta-line', dataset: { inspectorPr: task.id } }, el('span', { className: 'muted' }, 'PR：'),
      /^https?:\/\//i.test(prUrl) ? el('a', { className: 'btn btn-ghost btn-xs', href: prUrl, target: '_blank', rel: 'noopener noreferrer' }, prUrl) : el('span', { className: 'mono muted' }, prUrl)))
  }
  const summary = task.delivery?.summary || (task.error ? `**任务错误**：${task.error}` : '暂无完整报告输出。')
  nodes.push(el('section', { className: 'inspector-md' }, renderMarkdown(summary, { highlighter: highlightCode })))

  if (task.delivery?.verifyResults?.length) {
    const vBox = el('div', { className: 'details-box' }, el('strong', null, '校验命令输出'))
    for (const vr of task.delivery.verifyResults) {
      vBox.append(el('div', { className: 'verify-row' }, el('span', { className: 'mono' }, `$ ${vr.command}`), el('span', { className: `status-text ${vr.exitCode === 0 ? 'status-ok' : 'status-err'}` }, `exit ${vr.exitCode}`)))
      if (vr.outputTail?.trim()) vBox.append(el('details', null, el('summary', null, '查看输出'), el('pre', { className: 'diff-block' }, vr.outputTail)))
    }
    nodes.push(vBox)
  }
  if (task.prepareOutput?.trim()) {
    nodes.push(el('details', { className: 'details-box' }, el('summary', null, '环境准备输出 (prepareOutput)'), el('pre', { className: 'diff-block' }, task.prepareOutput)))
  }
  if (task.comments?.length) {
    const cBox = el('div', { className: 'details-box' }, el('strong', null, `历史批注 (${task.comments.length})`))
    for (const c of task.comments) {
      cBox.append(el('div', { className: `diff-comment-card${c.resolved ? ' is-resolved' : ''}` },
        el('div', { className: 'row-between' },
          el('span', { className: 'mono muted' }, `${c.path}:${c.line}${c.side ? ` (${c.side})` : ''}`),
          typeof api?.resolveTaskComment === 'function' ? el('button', { className: 'btn btn-ghost btn-xs', type: 'button', onClick: async () => { const u = await api.resolveTaskComment(task.id, c.id, !c.resolved); await ctx.onTaskUpdated?.(u); ctx.rerender(u) } }, c.resolved ? '标为未解决' : '标为已解决') : null,
        ),
        el('div', null, c.comment),
      ))
    }
    nodes.push(cBox)
  }
  body.replaceChildren(...nodes)
}

async function fetchTrace(task, api, ui, rerender, isCurrent = () => true) {
  const traceFn = api?.trace ?? api?.taskTrace
  if (typeof traceFn !== 'function' || ui.traceLoading) return
  ui.traceLoading = true; ui.traceError = ''; ui.traceFetched = true; if (isCurrent()) rerender()
  try {
    const res = await traceFn(task.id)
    const events = Array.isArray(res?.events) ? res.events : (Array.isArray(res) ? res : [])
    ui.trace = events
    ui.traceStale = ACTIVE_STATUSES.has(task.status) && events.length === 0
  } catch (err) { ui.traceError = err?.message || '读取轨迹失败'; ui.traceStale = true }
  finally { ui.traceLoading = false; if (isCurrent()) rerender() }
}

function renderTraceTab(body, task, api, ui, rerender, isCurrent) {
  if (!ui.traceFetched && !ui.traceLoading) void fetchTrace(task, api, ui, rerender, isCurrent)
  const head = el('div', { className: 'row-between' },
    el('strong', null, `无损轨迹（${ui.trace?.length ?? 0} 条）`),
    el('button', { className: 'btn btn-sm', type: 'button', dataset: { refreshTrace: task.id }, onClick: () => { ui.traceFetched = false; void fetchTrace(task, api, ui, rerender, isCurrent) } }, '刷新轨迹'),
  )
  if (ui.traceLoading) { body.replaceChildren(head, el('div', { className: 'muted' }, '正在读取无损轨迹…')); return }
  if (ui.traceError) { body.replaceChildren(head, el('div', { className: 'inline-banner banner-error' }, ui.traceError)); return }
  const events = ui.trace || [], list = el('div', { className: 'trace-list' })
  if (events.length === 0) list.append(el('div', { className: 'muted' }, '暂无轨迹事件。'))
  for (const ev of events) {
    const preview = JSON.stringify(ev.data ?? {})
    list.append(el('div', { className: 'trace-item' },
      el('div', { className: 'row-between' },
        el('span', { className: `mono${ev.type === 'trace/trace_tool_blocked' ? ' status-text status-err' : ''}` }, `#${ev.seq ?? ''} ${ev.type}`),
        el('span', { className: 'muted mono' }, ev.time ? new Date(ev.time).toLocaleTimeString('zh-CN', { hour12: false }) : ''),
      ),
      el('div', { className: 'mono muted' }, preview.length > 160 ? `${preview.slice(0, 160)}…` : preview),
    ))
  }
  body.replaceChildren(head, list)
}

function buildHeadMeta(task) {
  return [
    el('span', { className: 'harness-tag' }, task.harness || task.mode || 'task'),
    el('span', { className: 'status-text', dataset: { inspectorStatus: task.id } }, STATUS_LABELS[task.status] || task.status),
    task.workspaceId ? el('span', { className: 'mono muted' }, task.workspaceId) : null,
    task.delivery?.durationMs !== undefined ? el('span', { className: 'mono muted', dataset: { liveElapsed: task.id } }, formatDuration(task.delivery.durationMs)) : null,
    task.reworkCount > 0 ? el('span', { className: 'status-text status-warn', dataset: { inspectorRework: task.id } }, `返工 ×${task.reworkCount}`) : null,
  ]
}

export function renderTaskInspector(container, { task, state, api, initialTab, onTabChange, onTaskUpdated, onOpenTask } = {}) {
  if (!container || !task) return
  let curTask = task
  const ui = getUi(task, initialTab), isCurrent = () => container.dataset?.inspectorTaskId === curTask.id
  const reuseDiffBody = container.dataset?.inspectorTaskId === task.id && container.dataset?.inspectorTab === 'diff' && ui.activeTab === 'diff'
    ? container.querySelector?.(`[data-inspector-body="${task.id}"]`) : null
  container.dataset.inspectorTaskId = task.id
  container.dataset.inspectorTab = ui.activeTab
  const resolveTask = (next) => { if (next && next.id === task.id) { curTask = next; ui.task = next; return next } return state?.tasks?.find?.(t => t.id === task.id) || ui.task || curTask }
  const ctx = {
    onTaskUpdated: async (u) => { if (u && u.id === task.id) { curTask = u; ui.task = u } return onTaskUpdated?.(u) },
    onOpenTask,
    rerender: (next) => renderTaskInspector(container, { task: resolveTask(next), state, api, onTabChange, onTaskUpdated, onOpenTask }),
  }

  const head = el('header', { className: 'inspector-head', dataset: { inspectorHead: task.id } },
    el('div', { className: 'meta-line', dataset: { inspectorMeta: task.id } }, ...buildHeadMeta(task)),
  )
  const tabBar = el('nav', { className: 'sheet-tabs', role: 'tablist' }, ...TABS.map(([id, label]) => el('button', {
    className: `rail-tab${ui.activeTab === id ? ' active' : ''}`, type: 'button', role: 'tab', dataset: { tab: id },
    onClick: () => { ui.activeTab = id; if (id === 'trace' && ui.traceStale) ui.traceFetched = false; onTabChange?.(id); ctx.rerender() },
  }, label)))
  const body = reuseDiffBody || el('div', { className: 'inspector-body', dataset: { inspectorBody: task.id } })
  container.replaceChildren(head, tabBar, body)

  if (ui.activeTab === 'diff') renderDiffViewer(body, { task, state, api, onTaskUpdated: ctx.onTaskUpdated })
  else if (ui.activeTab === 'stream') renderStreamTab(body, task, state, api, ui, ctx)
  else if (ui.activeTab === 'report') renderReportTab(body, task, api, ctx)
  else renderTraceTab(body, task, api, ui, ctx.rerender, isCurrent)
}

export function updateInspectorLive(container, { task, state, eventType, payload } = {}) {
  if (!container || !task || container.dataset?.inspectorTaskId !== task.id) return
  const metaEl = container.querySelector?.(`[data-inspector-meta="${task.id}"]`)
  if (metaEl) metaEl.replaceChildren(...buildHeadMeta(task).filter(Boolean))
  else {
    const statusEl = container.querySelector?.(`[data-inspector-status="${task.id}"]`)
    if (statusEl) statusEl.textContent = STATUS_LABELS[task.status] || task.status
  }
  // 绝不销毁或折起用户正在看的 Diff 审查页签
  if (container.dataset?.inspectorTab !== 'stream') return
  const phaseEl = container.querySelector?.(`[data-stream-phases="${task.id}"]`)
  if (phaseEl) renderPhasePills(task, phaseEl)
  const usageEl = container.querySelector?.(`[data-usage-table="${task.id}"]`)
  if (usageEl && (eventType === 'task.usage' || payload?.tokens || task.tokens)) usageEl.replaceChildren(...renderUsageCells(task, payload))
  const toolsEl = container.querySelector?.(`[data-stream-tools="${task.id}"]`)
  const tools = state?.taskToolHistory?.get?.(task.id)
  if (toolsEl && Array.isArray(tools)) { toolsEl.hidden = tools.length === 0; renderToolItems(toolsEl, tools) }
  const logEl = container.querySelector?.(`[data-stream-log="${task.id}"]`)
  const nextText = state?.taskStreamText?.get?.(task.id)
  if (logEl && typeof nextText === 'string' && logEl.textContent !== nextText) logEl.textContent = nextText
}
