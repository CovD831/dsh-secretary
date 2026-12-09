/** Calm Atelier v3.2 前端协调根：Muse 输入台、增量分诊台、1380px 审查大窗与全局快捷键。 */
import { api, bindTwoStepConfirm, createConfirmController, el, EventStreamClient } from './api.js'
import { cancelStreamingBubbleUpdate, renderChatFeed, updateStreamingBubble } from './chat-feed.js'
import { createCmdkController, getAttentionTargets } from './cmdk.js'
import { mountComposer } from './composer.js'
import { jumpDiffHunk } from './diff-viewer.js'
import { StudioDioramaEngine } from './diorama-canvas.js'
import { projectLiveStudioState } from './diorama-plans.js'
import { setRootCssVar } from './dom.js'
import { renderMemoryDrawer } from './drawer-memory.js'
import { renderModulesDrawer } from './drawer-modules.js'
import { renderSettingsDrawer } from './drawer-settings.js'
import { renderTriageRail } from './rail-triage.js'
import { expandPendingRuling, renderRulingStrip } from './ruling-strip.js'
import { createStore, loadPref, savePref } from './store.js'
import { renderTaskInspector, updateInspectorLive, resetInspectorState } from './task-inspector.js'

const APPROVAL_ORDER = ['smart-auto', 'always-ask', 'full-trust']
const APPROVAL_LABELS = { 'always-ask': '每次审批', 'smart-auto': '智能自动', 'full-trust': '完全信任' }
const CONN_LABELS = { connecting: '连接中', live: '已连接', reconnecting: '重连中', offline: '已断开' }
const HARNESS_LABELS = { claude: 'Claude', codex: 'Codex', dsh: 'DSH', opencode: 'OpenCode', agy: 'agy', gemini: 'Gemini' }
const THEME_KEY = 'dsh-secretary-theme', RAIL_KEY = 'dsh-secretary-rail', READ_TASKS_KEY = 'dsh-secretary-read-tasks'
const MAX_TASK_STREAM_BYTES = 200 * 1024
const DOM_ALIASES = { dioCanvas: 'diorama-canvas', dioTip: 'diorama-tip', dioTipTitle: 'diorama-tip-title', dioTipSub: 'diorama-tip-sub', modalCanvas: 'diorama-modal-canvas' }
const dom = new Proxy({}, { get: (_, k) => document.getElementById(DOM_ALIASES[k] || String(k).replace(/[A-Z]/g, m => `-${m.toLowerCase()}`)) })
const topSheetButtons = [...document.querySelectorAll('[data-sheet-tab]')], sheetPanelButtons = [...document.querySelectorAll('[data-sheet-panel]')]
const loadReadTaskIds = () => { try { const r = JSON.parse(localStorage.getItem(READ_TASKS_KEY) || '[]'); return new Set(Array.isArray(r) ? r.map(String) : []) } catch { return new Set() } }
const saveReadTaskIds = (set) => { try { localStorage.setItem(READ_TASKS_KEY, JSON.stringify([...set].slice(-200))) } catch { /* ignore */ } }

const store = createStore({
  connStatus: 'connecting', theme: localStorage.getItem(THEME_KEY) === 'dark' ? 'dark' : 'light',
  railOpen: localStorage.getItem(RAIL_KEY) !== 'closed' && window.innerWidth > 960,
  dioramaCollapsed: Boolean(loadPref('dioramaCollapsed')), notifEnabled: Boolean(loadPref('notifEnabled')),
  activeWorkspaceId: loadPref('activeWorkspaceId') || '', sheetTab: null, reportTaskId: null, inspectorTab: 'diff',
  selectedTaskId: null, unreadDeliveryLabel: '', readTaskIds: loadReadTaskIds(), unreadTaskIds: new Set(),
  chatInFlight: false, streaming: null, feed: [], tasks: [], workItems: [], harnesses: [],
  taskTools: new Map(), taskStreamText: new Map(), taskToolHistory: new Map(), rulings: [],
  settings: { approvalMode: 'smart-auto', briefingMode: 'receipt', models: {}, workspaces: [] },
  providers: [], providerPresets: [], modules: [], moduleDirs: [], ledger: null, proposals: null, evalCases: [], memoryData: null, studio: null, badges: { m6AttentionCount: 0, rsiProposalCount: 0 },
})
const state = store.get(); state.store = store
const sheetRenderers = { modules: renderModulesDrawer, memory: renderMemoryDrawer, settings: renderSettingsDrawer }
const resetConfirm = createConfirmController()
const getActiveTasks = () => state.tasks.filter(t => t.status === 'running' || t.status === 'queued' || t.status === 'waiting_approval')
const findTask = (id) => state.tasks.find(t => t.id === id)
const showChatError = (msg) => { dom.chatError.textContent = msg || ''; dom.chatError.hidden = !msg }
const isEditingInside = (root) => { const a = document.activeElement; return Boolean(a && root.contains(a) && (['INPUT', 'TEXTAREA', 'SELECT'].includes(a.tagName) || a.isContentEditable)) }
const upsertById = (list, item) => { const i = list.findIndex(x => x.id === item.id); if (i >= 0) list[i] = { ...list[i], ...item }; else list.push(item) }
const applyRailWidth = (w, persist = false) => { const cw = Math.max(340, Math.min(640, Math.round(Number(w) || 400))); setRootCssVar('--rail-w', `${cw}px`); if (persist) savePref('railWidth', cw) }
const maybeNotify = (title, body) => { if (document.hidden && state.notifEnabled && globalThis.Notification?.permission === 'granted') try { new Notification(title, { body }) } catch { /* ignore */ } }

function applyTheme(next) { state.theme = next; document.documentElement.dataset.theme = next === 'dark' ? 'dark' : ''; dom.themeLabel.textContent = next === 'dark' ? '暖宣纸' : '夜灯暗色'; try { localStorage.setItem(THEME_KEY, next) } catch { /* ignore */ } }
function syncDioramaCollapse() { dom.maquetteBox.classList.toggle('is-collapsed', state.dioramaCollapsed); dom.dioCollapse.textContent = state.dioramaCollapsed ? '展开沙盘' : '收起沙盘'; miniDiorama.setPaused(!state.railOpen || state.dioramaCollapsed); savePref('dioramaCollapsed', state.dioramaCollapsed) }
function syncRailVisibility() {
  dom.studioRail.hidden = !state.railOpen; dom.railResizer.hidden = !state.railOpen; dom.collapsedStamp.hidden = state.railOpen
  dom.railBtnLabel.textContent = state.railOpen ? '收起工作室' : '展开工作室'; dom.btnToggleRail.classList.toggle('active', state.railOpen)
  miniDiorama.setPaused(!state.railOpen || state.dioramaCollapsed); renderWorkerDock()
  try { localStorage.setItem(RAIL_KEY, state.railOpen ? 'open' : 'closed') } catch { /* ignore */ }
}
function syncSheetVisibility() {
  const reportTask = state.reportTaskId ? findTask(state.reportTaskId) : null
  if (state.reportTaskId && !reportTask) state.reportTaskId = null
  const isReport = Boolean(reportTask), open = Boolean(state.sheetTab || isReport)
  dom.sheetBackdrop.hidden = !open; dom.sheetFrame.classList.toggle('is-wide', isReport); dom.sheetTabs.hidden = isReport; dom.sheetReportHead.hidden = !isReport
  if (reportTask) {
    const isFailed = reportTask.status === 'failed', tagBase = HARNESS_LABELS[reportTask.harness] || (reportTask.mode === 'readonly' ? '只读' : '编码')
    dom.sheetReportTag.className = `harness-tag ${isFailed ? 'is-err' : (reportTask.mode === 'readonly' ? 'is-dsh' : 'is-codex')}`
    dom.sheetReportTag.textContent = isFailed ? '失败' : tagBase
    dom.sheetReportTitle.textContent = reportTask.title || reportTask.id; dom.sheetReportMeta.textContent = reportTask.id
    dom.sheetReportRead.hidden = !state.unreadTaskIds.has(reportTask.id)
  } else dom.sheetReportRead.hidden = true
  for (const b of topSheetButtons) b.classList.toggle('active', !isReport && state.sheetTab === b.dataset.sheetTab)
  for (const b of sheetPanelButtons) { const a = !isReport && state.sheetTab === b.dataset.sheetPanel; b.classList.toggle('active', a); b.setAttribute('aria-selected', a ? 'true' : 'false') }
}
function renderWorkerDock() {
  const active = getActiveTasks()
  if (state.railOpen || !active.length) { dom.workerDock.hidden = true; dom.workerDock.replaceChildren(); return }
  const first = active[0], lt = state.taskTools.get(first.id), tag = HARNESS_LABELS[first.harness] || (first.mode === 'readonly' ? '只读' : '编码')
  dom.workerDock.hidden = false
  dom.workerDock.replaceChildren(
    el('div', { className: 'worker-dock-left' }, el('span', { className: 'status-dot dot-ok' }), el('span', { className: 'harness-tag is-dsh' }, tag),
      el('span', { className: 'worker-dock-text' }, `${first.title || first.id}${active.length > 1 ? ` 等 ${active.length} 个子进程` : ''}${lt ? ` · ${lt.phase === 'start' ? '执行' : '完成'} ${lt.toolName}` : ''}`)),
    el('button', { className: 'btn btn-ghost btn-xs', type: 'button', onClick: () => { state.railOpen = true; syncRailVisibility(); renderRail() } }, '查看分诊台'),
  )
}
function renderChrome() {
  dom.connDot.className = `status-dot ${state.connStatus === 'live' ? 'dot-ok' : state.connStatus === 'offline' ? 'dot-err' : 'dot-warn'}`
  dom.connLabel.textContent = CONN_LABELS[state.connStatus] ?? state.connStatus
  const pendingRulings = state.rulings.filter(r => r.status === 'pending').length, activeTasks = getActiveTasks().length
  const unreadReports = state.tasks.filter(t => state.unreadTaskIds.has(t.id) && (t.status === 'completed' || t.status === 'failed')).length
  for (const [node, cnt, lbl] of [[dom.badgeRulings, pendingRulings, `待裁 ${pendingRulings}`], [dom.badgeTasks, activeTasks, `运行中 ${activeTasks}`], [dom.badgeReports, unreadReports, `新汇报 ${unreadReports}`], [dom.badgeNavModules, state.badges.rsiProposalCount, String(state.badges.rsiProposalCount || 0)], [dom.badgeNavMemory, state.badges.m6AttentionCount, String(state.badges.m6AttentionCount || 0)]]) {
    node.hidden = !(cnt > 0); node.textContent = lbl
  }
  document.title = pendingRulings > 0 ? `(${pendingRulings}) 待拍板 · dsh-secretary` : (activeTasks > 0 ? `运行中 ${activeTasks} · dsh-secretary` : 'dsh-secretary')
  dom.notifLabel.textContent = state.notifEnabled ? '提醒开' : '提醒关'; dom.btnNotif.classList.toggle('active', state.notifEnabled)
  dom.setupBanner.hidden = state.providers.length > 0; dom.btnResetChat.disabled = state.chatInFlight
  if (state.chatInFlight) resetConfirm.disarm('reset-chat')
  dom.metaApproval.textContent = APPROVAL_LABELS[state.settings.approvalMode] ?? state.settings.approvalMode
  dom.metaRules.textContent = String(state.modules.filter(m => m.stage === 'active' || m.stage === 'enforce').length)
  composer.sync(state)
  const studio = projectLiveStudioState(state); state.studio = studio; miniDiorama.setSnapshot(studio); modalDiorama.setSnapshot(studio)
  const summary = studio.pendingCount > 0 ? `${studio.activeCount} 运行 · ${studio.pendingCount} 待拍板` : studio.activeCount > 0 ? `${studio.activeCount} 工位推进中` : studio.unmergedCount > 0 ? `${studio.unmergedCount} 项待合并` : '全员待命'
  dom.dioStat.textContent = summary; dom.dioDot.className = `status-dot ${studio.pendingCount > 0 ? 'dot-warn' : 'dot-ok'}`
  dom.cockpitSub.textContent = summary; dom.collapsedPortrait.src = studio.portrait; dom.collapsedText.textContent = summary
  dom.newActivityPill.hidden = !state.unreadDeliveryLabel; if (state.unreadDeliveryLabel) dom.newActivityPill.textContent = `${state.unreadDeliveryLabel} · 查看 ↓`
  syncSheetVisibility(); renderWorkerDock()
}

const inspectorApi = { ...api, store, markTaskRead: id => appActions.markTaskRead(id) }
const renderFeedOnly = (opts = {}) => { renderChrome(); renderRulingStrip(dom.rulingStrip, state, feedActions); return renderChatFeed(dom.feedList, state, feedActions, opts) }
const renderRail = (opts = {}) => { renderChrome(); if (state.railOpen && !(opts.preserveFocus && isEditingInside(dom.drawerBody))) renderTriageRail(dom.drawerBody, { state, api: inspectorApi, onOpenInspector: openTaskReport, onOpenRuling: focusRulingStrip, onRefresh: appActions.refreshAll }) }
function renderSheet(opts = {}) {
  syncSheetVisibility()
  if (state.reportTaskId) {
    if ((opts.onlyTab && opts.onlyTab !== 'report') || (opts.preserveFocus && isEditingInside(dom.sheetBody))) return
    const task = findTask(state.reportTaskId)
    if (task) renderTaskInspector(dom.sheetBody, { task, state, api: inspectorApi, initialTab: state.inspectorTab, onTabChange: t => { state.inspectorTab = t }, onTaskUpdated: t => { if (t?.id) { upsertById(state.tasks, t); if (t.worktreeMergedAt) { state.unreadTaskIds.delete(t.id); state.readTaskIds.add(t.id); saveReadTaskIds(state.readTaskIds) } renderRail({ preserveFocus: true }) } else void appActions.refreshAll() }, onClose: closeSheet, onOpenTask: openTaskReport })
    return
  }
  if (state.sheetTab && (!opts.onlyTab || state.sheetTab === opts.onlyTab) && !(opts.preserveFocus && document.activeElement && dom.sheetBody.contains(document.activeElement))) sheetRenderers[state.sheetTab]?.(dom.sheetBody, state, appActions)
}
const renderAll = (opts = {}) => {
  renderFeedOnly({ scrollPolicy: opts.scrollPolicy ?? 'auto' })
  if (!opts.onlyTab || opts.onlyTab === 'tasks') renderRail({ preserveFocus: opts.preserveFocus })
  if (!opts.onlyTab || opts.onlyTab !== 'tasks') renderSheet({ onlyTab: opts.onlyTab, preserveFocus: opts.preserveFocus })
  cmdk.updateSnapshot(state)
}
function handleChatEvent(type, data) {
  if (type === 'chat.started') {
    const src = data.source === 'briefing' ? 'briefing' : 'boss'; if (src === 'boss') state.chatInFlight = true
    state.streaming = { attemptId: data.attemptId, text: '', source: src, tools: [] }; renderFeedOnly({ scrollPolicy: src === 'boss' ? 'force' : 'auto' })
  } else if (type === 'chat.delta' || type === 'chat.retry' || type === 'chat.tool') {
    const src = data.source === 'briefing' ? 'briefing' : 'boss'; if (src === 'boss') state.chatInFlight = true
    const hadBubble = Boolean(state.streaming && dom.feedList.querySelector('[data-streaming="true"]'))
    if (!state.streaming || (data.attemptId && state.streaming.attemptId !== data.attemptId)) state.streaming = { attemptId: data.attemptId, text: '', source: src, tools: [] }
    if (type === 'chat.delta') { state.streaming.retryNotice = ''; state.streaming.text += String(data.delta ?? '') }
    else if (type === 'chat.retry') state.streaming.retryNotice = data.reason === 'hallucinated_dispatch' ? '正在核实工具执行并补充回复…' : '上游流波动，正在自动重试…'
    else { const tools = state.streaming.tools || (state.streaming.tools = []), i = data.toolCallId ? tools.findIndex(t => t.toolCallId === data.toolCallId) : -1; if (i >= 0) tools[i] = data; else { tools.push(data); if (tools.length > 6) tools.shift() } }
    if (!hadBubble) renderFeedOnly({ scrollPolicy: 'auto' })
    else updateStreamingBubble(dom.feedList, state.streaming.text, { ...state.streaming, ...(state.streaming.retryNotice ? { placeholder: state.streaming.retryNotice, authorLabel: '秘书 · 重试中' } : {}), onFallback: () => renderFeedOnly({ scrollPolicy: 'auto' }) })
  } else if (type === 'chat.steered') {
    upsertById(state.feed, { id: data.bossEntryId || `steer-${Date.now()}`, at: data.at || new Date().toISOString(), role: 'boss', kind: 'message', text: data.text || '', meta: { delivery: data.mode || 'steer', inFlight: true } }); renderFeedOnly({ scrollPolicy: 'auto' })
  } else {
    cancelStreamingBubbleUpdate(dom.feedList); if (data.source !== 'briefing') state.chatInFlight = false
    if (!data.attemptId || state.streaming?.attemptId === data.attemptId) state.streaming = null
    if (type === 'chat.error' && data.error) showChatError(`对话出错：${data.error}`)
    renderFeedOnly({ scrollPolicy: 'preserve' })
  }
}
function handleStreamEvent(ev) {
  const { type, data } = ev; if (!data || typeof data !== 'object') return
  if (type.startsWith('chat.')) { handleChatEvent(type, data); return }
  if (type === 'feed.appended') {
    const isNew = !state.feed.some(f => f.id === data.id); upsertById(state.feed, data)
    if (data.kind === 'message' && (data.role === 'secretary' || data.role === 'system')) {
      cancelStreamingBubbleUpdate(dom.feedList); if (!data.meta?.briefing && !data.meta?.rulingFollowup) state.chatInFlight = false
      if (!state.streaming || !data.meta?.attemptId || state.streaming.attemptId === data.meta.attemptId) state.streaming = null
      if (data.role === 'secretary') { void syncModulesQuietly(); void syncGovernanceBadges() }
    }
    const res = renderFeedOnly({ scrollPolicy: data.kind === 'delivery' ? 'preserve' : (data.role === 'boss' ? 'force' : 'auto') })
    if (isNew && data.kind === 'delivery' && !res.scrolledToBottom) { state.unreadDeliveryLabel = `新交付：${data.meta?.title || '后台任务'}`; renderChrome() }
  } else if (type === 'task.text') {
    const next = (state.taskStreamText.get(data.id) || '') + String(data.delta ?? '')
    state.taskStreamText.set(data.id, next.length > MAX_TASK_STREAM_BYTES ? next.slice(-MAX_TASK_STREAM_BYTES) : next)
    if (state.reportTaskId === data.id) updateInspectorLive(dom.sheetBody, { task: findTask(data.id), state, eventType: type, payload: data })
  } else if (type.startsWith('task.')) {
    if (type === 'task.tool') { state.taskTools.set(data.id, data); const h = state.taskToolHistory.get(data.id) || []; h.push(data); if (h.length > 200) h.shift(); state.taskToolHistory.set(data.id, h) }
    else if (type === 'task.phase') { const i = state.tasks.findIndex(t => t.id === data.id); if (i >= 0) state.tasks[i] = { ...state.tasks[i], phase: data.phase } }
    else if (type === 'task.usage') { const i = state.tasks.findIndex(t => t.id === data.id); if (i >= 0) state.tasks[i] = { ...state.tasks[i], ...(data.tokens ? { tokens: data.tokens } : {}), ...(data.costTotal !== undefined ? { costTotal: data.costTotal } : {}) } }
    else {
      upsertById(state.tasks, data)
      if (type === 'task.completed' || type === 'task.failed' || type === 'task.cancelled') state.taskTools.delete(data.id)
      if (type === 'task.completed' || type === 'task.failed') { state.readTaskIds.delete(data.id); state.unreadTaskIds.add(data.id); saveReadTaskIds(state.readTaskIds); maybeNotify(type === 'task.failed' ? '任务失败' : '任务已完工', data.title || data.id) }
      if (state.reportTaskId === data.id) renderSheet({ onlyTab: 'report', preserveFocus: true })
    }
    if (state.reportTaskId === data.id) updateInspectorLive(dom.sheetBody, { task: findTask(data.id), state, eventType: type, payload: data })
    renderRail({ preserveFocus: true })
  } else if (type === 'workitem.updated') { upsertById(state.workItems, data); renderRail({ preserveFocus: true }) }
  else if (type.startsWith('ruling.')) { upsertById(state.rulings, data); renderFeedOnly({ scrollPolicy: 'preserve' }); renderRail({ preserveFocus: true }); if (type === 'ruling.queued') maybeNotify('有新的待拍板事项', data.question || data.title || data.id) }
  else if (type === 'settings.updated') { const prevH = state.settings?.harnesses; state.settings = data; renderChrome(); renderSheet({ onlyTab: 'settings', preserveFocus: true }); if (JSON.stringify(prevH) !== JSON.stringify(data?.harnesses)) syncHarnessesInBackground(false) }
}

const syncGovernanceBadges = () => api.governanceBadges().then(b => { state.badges = b || state.badges; renderChrome() }).catch(() => undefined)
const syncModulesQuietly = () => api.modules().then(m => { state.modules = m.items ?? state.modules; state.moduleDirs = m.moduleDirs ?? state.moduleDirs; renderChrome(); if (state.sheetTab === 'modules') renderSheet({ onlyTab: 'modules', preserveFocus: true }) }).catch(() => undefined)
const syncHarnessesInBackground = (refresh = false) => void api.harnesses(refresh).then(r => { state.harnesses = r.items ?? []; renderChrome(); if (state.sheetTab === 'settings') renderSheet({ onlyTab: 'settings', preserveFocus: true }); if (state.railOpen) renderRail({ preserveFocus: true }) }).catch(() => undefined)

async function refreshSnapshot() {
  const [health, feed, tasks, rulings, settings, providers, mods, presets, workItems] = await Promise.all([
    api.health(), api.feed(120), api.tasks(), api.rulings(), api.settings(), api.providers(), api.modules(),
    api.providerPresets().catch(() => ({ items: [] })), api.workItems().catch(() => ({ items: [] })),
  ])
  state.chatInFlight = Boolean(health.chatInFlight); state.feed = feed.items ?? []; state.tasks = tasks.items ?? []
  const latestDone = [...state.tasks].reverse().find(t => t.status === 'completed' || t.status === 'failed')
  if (latestDone && !state.readTaskIds.has(latestDone.id)) {
    const endedMs = Date.parse(latestDone.endedAt || latestDone.createdAt || '')
    if (!Number.isFinite(endedMs) || Date.now() - endedMs < 24 * 60 * 60 * 1000) state.unreadTaskIds.add(latestDone.id)
  }
  state.workItems = workItems.items ?? []; state.rulings = rulings.items ?? []; state.settings = settings
  state.providers = providers.items ?? []; state.providerPresets = presets.items ?? []; state.modules = mods.items ?? []; state.moduleDirs = mods.moduleDirs ?? []
  return Number(feed.latestSeq ?? health.latestSeq ?? 0)
}

const focusRulingStrip = (rulingOrId) => { const id = typeof rulingOrId === 'string' ? rulingOrId : rulingOrId?.id; expandPendingRuling(id); renderRulingStrip(dom.rulingStrip, state, feedActions); dom.rulingStrip.classList.add('pulse'); setTimeout(() => dom.rulingStrip.classList.remove('pulse'), 800) }
const openSheet = (tab) => { state.reportTaskId = null; state.sheetTab = tab; syncSheetVisibility(); renderSheet() }
const openTaskReport = (taskId, tab = 'diff') => { state.sheetTab = null; state.reportTaskId = taskId; state.inspectorTab = tab; syncSheetVisibility(); renderSheet() }
const closeSheet = () => { const prev = state.reportTaskId; state.sheetTab = null; state.reportTaskId = null; if (prev) resetInspectorState(prev); syncSheetVisibility() }
const openLatestDiff = () => { const t = [...state.tasks].reverse().find(x => x.delivery?.patches?.length || (x.editMode === 'worktree' && x.branch && !x.worktreeMergedAt)) || [...state.tasks].reverse().find(x => x.mode === 'coding'); if (t) openTaskReport(t.id, 'diff') }
const toggleRail = () => { state.railOpen = !state.railOpen; syncRailVisibility(); if (state.railOpen) renderRail() }

const feedActions = {
  fillPrompt: t => composer.fillPrompt(t), openTaskTrace: id => openTaskReport(id, 'diff'), rerender: () => renderFeedOnly({ scrollPolicy: 'preserve' }),
  briefTask: async id => { showChatError(''); try { await api.briefTask(id) } catch (err) { showChatError(err.message); throw err } },
  cancelTask: async id => { try { await api.cancelTask(id) } catch (err) { showChatError(err.message) } },
  resolveRuling: async (id, payload) => { upsertById(state.rulings, await api.resolveRuling(id, payload)); renderAll({ scrollPolicy: 'preserve' }) },
  mergeWorktree: async id => { const r = await api.mergeTaskWorktree(id); if (r.task) upsertById(state.tasks, r.task); state.unreadTaskIds.delete(id); state.readTaskIds.add(id); saveReadTaskIds(state.readTaskIds); renderAll({ scrollPolicy: 'preserve' }); return r },
  cleanupWorktree: async (id, d = false) => { const r = await api.cleanupTaskWorktree(id, d); if (r.task) upsertById(state.tasks, r.task); renderAll({ scrollPolicy: 'preserve' }); return r },
}
const appActions = {
  openDrawer: tab => tab === 'tasks' ? (closeSheet(), state.railOpen = true, syncRailVisibility(), renderRail()) : sheetRenderers[tab] && openSheet(tab),
  closeDrawer: () => { state.railOpen = false; syncRailVisibility() }, openTaskReport, renderDrawer: () => { renderRail(); renderSheet() }, renderAll,
  markTaskRead: id => { state.unreadTaskIds.delete(id); state.readTaskIds.add(id); saveReadTaskIds(state.readTaskIds); renderRail(); if (state.reportTaskId === id) syncSheetVisibility() },
  refreshAll: async () => { await refreshSnapshot(); void syncGovernanceBadges(); renderAll({ scrollPolicy: 'preserve' }) }, setSelectedTask: id => { state.selectedTaskId = id; renderRail() },
}
const composer = mountComposer({
  dom, getState: () => state, api, onError: showChatError, onOpenSheet: openSheet,
  onAfterPatch: s => { state.settings = s; renderChrome(); renderSheet({ onlyTab: 'settings', preserveFocus: true }) },
  onChatStart: (o) => { state.unreadDeliveryLabel = ''; state.chatInFlight = true; if (!o?.preserveStreaming || !state.streaming) state.streaming = { attemptId: 'pending', text: '', source: 'boss', tools: [] }; renderFeedOnly({ scrollPolicy: 'force' }) },
  onChatRollback: () => { state.chatInFlight = false; state.streaming = null; renderFeedOnly({ scrollPolicy: 'preserve' }) },
  onBossEntry: entry => { upsertById(state.feed, entry); renderFeedOnly({ scrollPolicy: 'auto' }) }, onWorkspaceChange: wsId => { state.activeWorkspaceId = wsId; renderChrome() },
})
const cmdk = createCmdkController({
  onSelect: (it) => {
    const acts = { ruling: () => focusRulingStrip(it.entityId), task: () => openTaskReport(it.entityId, 'diff'), workitem: () => appActions.openDrawer('tasks'), harness: () => openSheet('settings'), workspace: () => { savePref('activeWorkspaceId', it.entityId); state.activeWorkspaceId = it.entityId; renderChrome() }, 'action:latest-diff': openLatestDiff, 'action:toggle-rail': toggleRail, 'action:theme': () => applyTheme(state.theme === 'dark' ? 'light' : 'dark'), 'action:reset-chat': () => dom.btnResetChat.click() }
    if (acts[it.kind] || acts[it.id]) (acts[it.kind] || acts[it.id])()
    else if (it.id.startsWith('action:')) openSheet(it.id.split(':')[1])
  },
  onRender: ({ open, items, activeIndex }) => {
    dom.cmdkBackdrop.hidden = !open; if (!open) return
    dom.cmdkList.replaceChildren(...(items.length
      ? items.slice(0, 14).map((it, i) => el('button', { className: `cmdk-item${i === activeIndex ? ' active' : ''}`, type: 'button', onClick: () => cmdk.selectIndex(i) },
          el('span', { className: 'cmdk-item-main' }, it.title, it.subtitle ? el('span', { className: 'cmdk-item-sub' }, it.subtitle) : null), it.shortcut ? el('span', { className: 'cmdk-hint' }, it.shortcut) : null))
      : [el('div', { className: 'cmdk-empty muted' }, '没有匹配的命令或任务')]))
  },
})

const handleDioramaPick = (hit) => {
  dom.modalBackdrop.hidden = true; modalDiorama.setPaused(true)
  if (hit.actionType === 'focus-ruling') focusRulingStrip()
  else if (hit.actionType === 'open-task' && hit.taskId) openTaskReport(hit.taskId, 'diff')
  else if (hit.actionType === 'open-memory') openSheet('memory')
  else dom.chatInput.focus()
}
const makeDiorama = (canvas, mode, zoom, tip, tipT, tipS) => new StudioDioramaEngine(canvas, { mode, zoom, onPick: handleDioramaPick, onHoverChange: h => { tip.hidden = !h; if (h) { tipT.textContent = h.title; tipS.textContent = h.subtitle } } })
const miniDiorama = makeDiorama(dom.dioCanvas, 'compact', 1, dom.dioTip, dom.dioTipTitle, dom.dioTipSub)
const modalDiorama = makeDiorama(dom.modalCanvas, 'expanded', 2, dom.modalTip, dom.modalTipTitle, dom.modalTipSub)
modalDiorama.setPaused(true)

let draggingRail = false
for (const [z1, z2, eng] of [[dom.dioZ1, dom.dioZ2, miniDiorama], [dom.modalZ1, dom.modalZ2, modalDiorama]]) {
  z1.addEventListener('click', () => { eng.setZoom(1); z1.classList.add('active'); z2.classList.remove('active') })
  z2.addEventListener('click', () => { eng.setZoom(2); z2.classList.add('active'); z1.classList.remove('active') })
}
for (const b of topSheetButtons) b.addEventListener('click', () => state.sheetTab === b.dataset.sheetTab ? closeSheet() : openSheet(b.dataset.sheetTab))
for (const b of sheetPanelButtons) b.addEventListener('click', () => openSheet(b.dataset.sheetPanel))
for (const [node, evt, fn] of [
  [dom.railResizer, 'pointerdown', e => { draggingRail = true; dom.railResizer.setPointerCapture?.(e.pointerId); dom.railResizer.classList.add('is-dragging') }],
  [window, 'pointermove', e => { if (draggingRail) applyRailWidth(window.innerWidth - e.clientX) }],
  [window, 'pointerup', e => { if (draggingRail) { draggingRail = false; dom.railResizer.classList.remove('is-dragging'); applyRailWidth(window.innerWidth - e.clientX, true) } }],
  [dom.railResizer, 'keydown', e => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); applyRailWidth((loadPref('railWidth') || 400) + (e.key === 'ArrowLeft' ? 20 : -20), true) } }],
  [dom.newActivityPill, 'click', () => { state.unreadDeliveryLabel = ''; renderChrome(); dom.feedScroll.scrollTo({ top: dom.feedScroll.scrollHeight, behavior: 'smooth' }) }],
  [dom.feedScroll, 'scroll', () => { if (state.unreadDeliveryLabel && dom.feedScroll.scrollHeight - dom.feedScroll.scrollTop - dom.feedScroll.clientHeight < 64) { state.unreadDeliveryLabel = ''; renderChrome() } }],
  [dom.btnOpenSetup, 'click', () => openSheet('settings')], [dom.badgeTasks, 'click', () => appActions.openDrawer('tasks')],
  [dom.badgeReports, 'click', () => { appActions.openDrawer('tasks'); dom.drawerBody.scrollTo({ top: 0, behavior: 'smooth' }) }],
  [dom.badgeRulings, 'click', () => focusRulingStrip()], [dom.routeRules, 'click', () => openSheet('modules')],
  [dom.routeApproval, 'click', async () => { const next = APPROVAL_ORDER[(APPROVAL_ORDER.indexOf(state.settings.approvalMode) + 1) % APPROVAL_ORDER.length]; try { state.settings = await api.patchSettings({ approvalMode: next }); renderChrome(); renderSheet({ onlyTab: 'settings', preserveFocus: true }) } catch (err) { showChatError(err.message) } }],
  [dom.btnNotif, 'click', async () => { const next = !state.notifEnabled; if (next && globalThis.Notification?.permission === 'default') await globalThis.Notification.requestPermission?.().catch(() => 'denied'); state.notifEnabled = next; savePref('notifEnabled', next); renderChrome() }],
  [dom.sheetReportRead, 'click', () => { if (state.reportTaskId) appActions.markTaskRead(state.reportTaskId) }],
  [dom.sheetClose, 'click', closeSheet], [dom.sheetBackdrop, 'click', e => { if (e.target === dom.sheetBackdrop) closeSheet() }],
  [dom.btnTheme, 'click', () => applyTheme(state.theme === 'dark' ? 'light' : 'dark')], [dom.btnToggleRail, 'click', toggleRail],
  [dom.collapsedStamp, 'click', () => { state.railOpen = true; syncRailVisibility(); renderRail() }],
  [dom.dioCollapse, 'click', () => { state.dioramaCollapsed = !state.dioramaCollapsed; syncDioramaCollapse() }],
  [dom.dioExpand, 'click', () => { dom.modalBackdrop.hidden = false; modalDiorama.setPaused(false) }],
  [dom.modalClose, 'click', () => { dom.modalBackdrop.hidden = true; modalDiorama.setPaused(true) }],
  [dom.modalBackdrop, 'click', e => { if (e.target === dom.modalBackdrop) { dom.modalBackdrop.hidden = true; modalDiorama.setPaused(true) } }],
  [dom.btnCmdk, 'click', () => { cmdk.open(state); dom.cmdkInput.value = ''; dom.cmdkInput.focus() }], [dom.cmdkBackdrop, 'click', e => { if (e.target === dom.cmdkBackdrop) cmdk.close() }],
  [dom.cmdkInput, 'input', e => cmdk.setQuery(e.target.value)], [dom.cmdkInput, 'keydown', e => { cmdk.handleKeyDown(e) }],
  [document, 'click', e => { if (composer.isPopoverOpen() && !dom.composerPopover.contains(e.target)) composer.closePopover() }],
]) node.addEventListener(evt, fn)
window.addEventListener('prefill-guard', () => { if (state.reportTaskId) closeSheet(); openSheet('modules') })

bindTwoStepConfirm(dom.btnResetChat, resetConfirm, 'reset-chat', { idleLabel: '归档开新篇', armedLabel: '确认归档？', idleClass: 'route-btn', armedClass: 'route-btn btn-danger', onConfirm: async () => { showChatError(''); try { await api.resetChat(); await refreshSnapshot(); renderAll({ scrollPolicy: 'force' }) } catch (err) { showChatError(err.message) } } })
document.addEventListener('keydown', (e) => {
  const mod = e.metaKey || e.ctrlKey
  if (mod && e.key.toLowerCase() === 'k') { e.preventDefault(); if (cmdk.getState().open) cmdk.close(); else { cmdk.open(state); dom.cmdkInput.value = ''; dom.cmdkInput.focus() }; return }
  if (mod && e.key === '\\') { e.preventDefault(); toggleRail(); return }
  if (mod && e.shiftKey && e.key.toLowerCase() === 'd') { e.preventDefault(); openLatestDiff(); return }
  if (mod && /^[1-6]$/.test(e.key)) { e.preventDefault(); const t = getAttentionTargets(state)[Number(e.key) - 1]; if (t?.kind === 'ruling') focusRulingStrip(t.entityId); else if (t?.kind === 'task') openTaskReport(t.entityId, 'diff'); return }
  if (e.key === 'F7' && state.reportTaskId) { e.preventDefault(); jumpDiffHunk(dom.sheetBody, e.shiftKey ? -1 : 1); return }
  if (e.key === 'Escape') { if (composer.closePopover() || (cmdk.getState().open && (cmdk.close(), true))) return; if (state.sheetTab || state.reportTaskId) closeSheet(); else if (!dom.modalBackdrop.hidden) { dom.modalBackdrop.hidden = true; modalDiorama.setPaused(true) } }
})

async function boot() {
  applyTheme(state.theme); applyRailWidth(loadPref('railWidth')); syncDioramaCollapse(); syncRailVisibility(); syncSheetVisibility()
  try {
    const latestSeq = await refreshSnapshot()
    renderAll({ scrollPolicy: 'force' }); syncHarnessesInBackground(false); void syncGovernanceBadges()
    new EventStreamClient({ sinceSeq: latestSeq, onEvent: handleStreamEvent, onStatus: s => { state.connStatus = s; renderChrome() }, onReconnect: async () => { await refreshSnapshot(); void syncGovernanceBadges(); renderAll({ preserveFocus: true, scrollPolicy: 'preserve' }) } }).start()
  } catch (err) { state.connStatus = 'offline'; renderChrome(); showChatError(`初始化失败：${err instanceof Error ? err.message : String(err)}`) }
}
void boot()
