/** 极简 Web 单入口前端状态协调根：初始化全量快照、接入 SSE 增量流并驱动主对话流与四类工作抽屉。 */
import { api, EventStreamClient } from './api.js'
import { renderChatFeed } from './chat-feed.js'
import { renderMemoryDrawer } from './drawer-memory.js'
import { renderModulesDrawer } from './drawer-modules.js'
import { renderSettingsDrawer } from './drawer-settings.js'
import { renderTasksDrawer } from './drawer-tasks.js'

const APPROVAL_LABELS = { 'always-ask': '每次审批', 'smart-auto': '智能自动', 'full-trust': '完全信任' }
const CONN_LABELS = { connecting: '连接中', live: '已连接', reconnecting: '重连中', offline: '已断开' }
const DRAWER_TITLES = { tasks: '任务与无损轨迹', modules: '工作流与评估', memory: '长期记忆治理', settings: '模型与工作区设置' }

const dom = {
  connDot: document.getElementById('conn-dot'),
  connLabel: document.getElementById('conn-label'),
  badgeRulings: document.getElementById('badge-rulings'),
  badgeTasks: document.getElementById('badge-tasks'),
  setupBanner: document.getElementById('setup-banner'),
  btnOpenSetup: document.getElementById('btn-open-setup'),
  feedList: document.getElementById('feed-list'),
  chatError: document.getElementById('chat-error'),
  chatInput: document.getElementById('chat-input'),
  chatSubmit: document.getElementById('chat-submit'),
  chatAbort: document.getElementById('chat-abort'),
  btnResetChat: document.getElementById('btn-reset-chat'),
  footerMeta: document.getElementById('footer-meta'),
  drawer: document.getElementById('side-drawer'),
  drawerTitle: document.getElementById('drawer-title'),
  drawerBody: document.getElementById('drawer-body'),
  drawerClose: document.getElementById('drawer-close'),
  tabButtons: [...document.querySelectorAll('[data-drawer-tab]')],
}

const state = {
  connStatus: 'connecting',
  chatInFlight: false,
  streaming: null,
  feed: [],
  tasks: [],
  taskTools: new Map(),
  rulings: [],
  settings: { approvalMode: 'smart-auto', models: {}, workspaces: [] },
  providers: [],
  providerPresets: [],
  modules: [],
  moduleDirs: [],
  ledger: null,
  proposals: null,
  evalCases: [],
  memoryData: null,
  drawerTab: null,
  selectedTaskId: null,
}

const drawerRenderers = {
  tasks: renderTasksDrawer,
  modules: renderModulesDrawer,
  memory: renderMemoryDrawer,
  settings: renderSettingsDrawer,
}

const getActiveTasks = () => state.tasks.filter(t => t.status === 'running' || t.status === 'queued' || t.status === 'waiting_approval')

function showChatError(msg) {
  dom.chatError.textContent = msg || ''
  dom.chatError.hidden = !msg
}

function renderTopbarAndFooter() {
  dom.connDot.className = `status-dot ${state.connStatus === 'live' ? 'dot-ok' : state.connStatus === 'offline' ? 'dot-err' : 'dot-warn'}`
  dom.connLabel.textContent = CONN_LABELS[state.connStatus] ?? state.connStatus

  const pendingRulings = state.rulings.filter(r => r.status === 'pending').length
  dom.badgeRulings.hidden = pendingRulings === 0
  dom.badgeRulings.textContent = `待裁 ${pendingRulings}`

  const activeTasks = getActiveTasks().length
  dom.badgeTasks.hidden = activeTasks === 0
  dom.badgeTasks.textContent = `运行中 ${activeTasks}`

  dom.setupBanner.hidden = state.providers.length > 0
  dom.chatSubmit.hidden = state.chatInFlight
  dom.chatAbort.hidden = !state.chatInFlight
  dom.btnResetChat.disabled = state.chatInFlight

  const secModel = state.settings.models?.secretary
  const fallback = state.providers[0]
  const modelLabel = secModel
    ? `${secModel.provider}/${secModel.model}`
    : (fallback?.models?.[0] ? `${fallback.id}/${fallback.models[0].id}` : '未配置模型')
  const approvalLabel = APPROVAL_LABELS[state.settings.approvalMode] ?? state.settings.approvalMode
  const activeMods = state.modules.filter(m => m.stage === 'active' || m.stage === 'enforce').length
  dom.footerMeta.textContent = `模型 ${modelLabel} · 审批 ${approvalLabel} · 工作区 ${state.settings.workspaces?.length ?? 0} · 生效规则 ${activeMods}`

  for (const btn of dom.tabButtons) {
    const active = state.drawerTab === btn.dataset.drawerTab
    btn.classList.toggle('active', active)
    btn.setAttribute('aria-selected', active ? 'true' : 'false')
  }
}

function renderFeedOnly() {
  renderTopbarAndFooter()
  renderChatFeed(dom.feedList, { ...state, activeTasks: getActiveTasks() }, feedActions)
}

function renderDrawer() {
  dom.drawer.hidden = !state.drawerTab
  renderTopbarAndFooter()
  if (!state.drawerTab) return
  if (dom.drawerTitle) dom.drawerTitle.textContent = DRAWER_TITLES[state.drawerTab] ?? '工作台'
  drawerRenderers[state.drawerTab]?.(dom.drawerBody, state, appActions)
}

function renderAll(opts = {}) {
  renderFeedOnly()
  if (!state.drawerTab) return
  if (opts.onlyTab && state.drawerTab !== opts.onlyTab) return
  if (opts.preserveFocus && document.activeElement && dom.drawerBody.contains(document.activeElement)) return
  renderDrawer()
}

function upsertById(list, item) {
  const idx = list.findIndex(x => x.id === item.id)
  if (idx >= 0) list[idx] = { ...list[idx], ...item }
  else list.push(item)
}

function handleStreamEvent(ev) {
  const { type, data } = ev
  if (!data || typeof data !== 'object') return

  if (type === 'chat.started') {
    const src = data.source === 'briefing' ? 'briefing' : 'boss'
    if (src === 'boss') state.chatInFlight = true
    state.streaming = { attemptId: data.attemptId, text: '', source: src }
    renderFeedOnly()
  } else if (type === 'chat.delta') {
    const src = data.source === 'briefing' ? 'briefing' : 'boss'
    if (src === 'boss') state.chatInFlight = true
    if (!state.streaming || state.streaming.attemptId !== data.attemptId) state.streaming = { attemptId: data.attemptId, text: '', source: src }
    state.streaming.text += String(data.delta ?? '')
    renderFeedOnly()
  } else if (type === 'chat.aborted' || type === 'chat.error') {
    if (data.source !== 'briefing') state.chatInFlight = false
    if (!data.attemptId || state.streaming?.attemptId === data.attemptId) state.streaming = null
    if (type === 'chat.error' && data.error) showChatError(`对话出错：${data.error}`)
    renderFeedOnly()
  } else if (type === 'feed.appended') {
    if (!state.feed.some(f => f.id === data.id)) state.feed.push(data)
    if (data.kind === 'message' && (data.role === 'secretary' || data.role === 'system')) {
      if (!data.meta?.briefing && !data.meta?.rulingFollowup) state.chatInFlight = false
      if (!state.streaming || !data.meta?.attemptId || state.streaming.attemptId === data.meta.attemptId) state.streaming = null
      if (data.role === 'secretary') void syncModulesQuietly()
    }
    renderFeedOnly()
  } else if (type === 'task.started' || type === 'task.completed' || type === 'task.failed' || type === 'task.cancelled') {
    upsertById(state.tasks, data)
    if (type !== 'task.started') state.taskTools.delete(data.id)
    renderAll({ onlyTab: 'tasks', preserveFocus: true })
  } else if (type === 'task.updated') {
    upsertById(state.tasks, data)
    renderAll({ onlyTab: 'tasks', preserveFocus: true })
  } else if (type === 'task.tool') {
    state.taskTools.set(data.id, data)
    renderFeedOnly()
  } else if (type === 'ruling.queued' || type === 'ruling.decided' || type === 'ruling.cancelled') {
    upsertById(state.rulings, data)
    renderFeedOnly()
  } else if (type === 'settings.updated') {
    state.settings = data
    renderAll({ onlyTab: 'settings', preserveFocus: true })
  }
}

async function syncModulesQuietly() {
  try {
    const mods = await api.modules()
    state.modules = mods.items ?? state.modules
    state.moduleDirs = mods.moduleDirs ?? state.moduleDirs
    renderTopbarAndFooter()
    if (state.drawerTab === 'modules') renderAll({ onlyTab: 'modules', preserveFocus: true })
  } catch { /* ignore background sync error */ }
}

async function refreshSnapshot() {
  const [health, feed, tasks, rulings, settings, providers, mods, presets] = await Promise.all([
    api.health(), api.feed(120), api.tasks(), api.rulings(), api.settings(), api.providers(), api.modules(),
    api.providerPresets().catch(() => ({ items: [] })),
  ])
  state.chatInFlight = Boolean(health.chatInFlight)
  state.feed = feed.items ?? []
  state.tasks = tasks.items ?? []
  state.rulings = rulings.items ?? []
  state.settings = settings
  state.providers = providers.items ?? []
  state.providerPresets = presets.items ?? []
  state.modules = mods.items ?? []
  state.moduleDirs = mods.moduleDirs ?? []
  return Number(feed.latestSeq ?? health.latestSeq ?? 0)
}

async function sendChat() {
  const text = dom.chatInput.value.trim()
  if (!text || state.chatInFlight) return
  showChatError('')
  state.chatInFlight = true
  state.streaming = { attemptId: 'pending', text: '' }
  renderFeedOnly()
  try {
    dom.chatInput.value = ''
    await api.chat(text)
  } catch (err) {
    dom.chatInput.value = text
    state.chatInFlight = false
    state.streaming = null
    showChatError(err instanceof Error ? err.message : String(err))
    renderFeedOnly()
  }
}

const feedActions = {
  fillPrompt: (text) => {
    dom.chatInput.value = text
    dom.chatInput.focus()
  },
  openTaskTrace: (taskId) => {
    state.selectedTaskId = taskId
    state.drawerTab = 'tasks'
    renderDrawer()
    requestAnimationFrame(() => {
      dom.drawerBody.querySelector(`[data-task-item="${CSS.escape(taskId)}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    })
  },
  cancelTask: async (taskId) => {
    try { await api.cancelTask(taskId) } catch (err) { showChatError(err instanceof Error ? err.message : String(err)) }
  },
  resolveRuling: async (id, payload) => {
    const resolved = await api.resolveRuling(id, payload)
    upsertById(state.rulings, resolved)
    renderAll()
  },
  mergeWorktree: async (taskId) => {
    const res = await api.mergeTaskWorktree(taskId)
    if (res.task) upsertById(state.tasks, res.task)
    renderAll()
    return res
  },
  cleanupWorktree: async (taskId, discardUnmerged = false) => {
    const res = await api.cleanupTaskWorktree(taskId, discardUnmerged)
    if (res.task) upsertById(state.tasks, res.task)
    renderAll()
    return res
  },
  rerender: () => renderFeedOnly(),
}

const appActions = {
  openDrawer: (tab) => { state.drawerTab = tab; renderDrawer() },
  closeDrawer: () => { state.drawerTab = null; renderDrawer() },
  refreshAll: async () => { await refreshSnapshot(); renderAll() },
  setSelectedTask: (id) => { state.selectedTaskId = id; renderDrawer() },
  renderDrawer,
  renderAll,
}

dom.btnOpenSetup.addEventListener('click', () => appActions.openDrawer('settings'))
dom.drawerClose.addEventListener('click', () => appActions.closeDrawer())
dom.badgeTasks.addEventListener('click', () => appActions.openDrawer('tasks'))
dom.badgeRulings.addEventListener('click', () => {
  const target = dom.feedList.querySelector('.sheet-ruling:not(.resolved)') || dom.feedList.querySelector('[data-ruling-id]')
  target?.scrollIntoView({ behavior: 'smooth', block: 'center' })
})
for (const btn of dom.tabButtons) {
  btn.addEventListener('click', () => {
    const tab = btn.dataset.drawerTab
    state.drawerTab = state.drawerTab === tab && btn.classList.contains('nav-btn') ? null : tab
    renderDrawer()
  })
}
dom.chatSubmit.addEventListener('click', () => { void sendChat() })
dom.chatAbort.addEventListener('click', () => { void api.abortChat().catch(e => showChatError(e.message)) })
dom.btnResetChat.addEventListener('click', async () => {
  showChatError('')
  try {
    await api.resetChat()
    await refreshSnapshot()
    renderAll()
  } catch (err) {
    showChatError(err instanceof Error ? err.message : String(err))
  }
})
dom.chatInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); void sendChat() }
})
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.drawerTab) appActions.closeDrawer()
})

async function boot() {
  try {
    const latestSeq = await refreshSnapshot()
    renderAll()
    const stream = new EventStreamClient({
      sinceSeq: latestSeq,
      onEvent: handleStreamEvent,
      onStatus: (s) => { state.connStatus = s; renderTopbarAndFooter() },
      onReconnect: async () => { await refreshSnapshot(); renderAll({ preserveFocus: true }) },
    })
    stream.start()
  } catch (err) {
    state.connStatus = 'offline'
    renderTopbarAndFooter()
    showChatError(`初始化失败：${err instanceof Error ? err.message : String(err)}`)
  }
}

void boot()
