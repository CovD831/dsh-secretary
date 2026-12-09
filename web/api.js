/** 统一 HTTP API 客户端、DOM 工具与支持 sinceSeq 断线续传的 SSE 客户端。 */
import { el } from './dom.js'
export { el }

export const SSE_EVENT_TYPES = [
  'chat.started', 'chat.delta', 'chat.retry', 'chat.steered', 'chat.tool', 'chat.aborted', 'chat.error',
  'feed.appended',
  'task.started', 'task.text', 'task.tool', 'task.phase', 'task.usage', 'task.updated', 'task.completed', 'task.failed', 'task.cancelled',
  'ruling.queued', 'ruling.decided', 'ruling.cancelled',
  'workitem.updated',
  'settings.updated',
]

export const CONFIRM_TIMEOUT_MS = 4000

/** Two-step inline confirmation controller without blocking browser dialogs. */
export function createConfirmController({ timeoutMs = CONFIRM_TIMEOUT_MS, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const armed = new Map()

  const disarm = (key) => {
    const entry = armed.get(key)
    if (!entry) return false
    clearTimer(entry.timer)
    armed.delete(key)
    entry.onReset?.()
    return true
  }

  const isArmed = (key) => armed.has(key)

  const setResetHandler = (key, onReset) => {
    const entry = armed.get(key)
    if (entry) entry.onReset = onReset
  }

  const disarmAll = () => {
    for (const key of [...armed.keys()]) disarm(key)
  }

  const trigger = (key, { onArm, onReset, onConfirm } = {}) => {
    if (armed.has(key)) {
      const entry = armed.get(key)
      clearTimer(entry.timer)
      armed.delete(key)
      entry.onReset?.()
      const result = onConfirm?.()
      return { armed: false, executed: true, result }
    }
    const timer = setTimer(() => {
      const entry = armed.get(key)
      if (!entry) return
      armed.delete(key)
      entry.onReset?.()
    }, timeoutMs)
    armed.set(key, { timer, onReset })
    onArm?.()
    return { armed: true, executed: false }
  }

  return { isArmed, trigger, disarm, disarmAll, setResetHandler }
}

export function syncArmedButton(btn, isArmed, { idleLabel, armedLabel, idleClass, armedClass }) {
  if (isArmed) {
    btn.dataset.armed = '1'
    btn.textContent = armedLabel
    if (armedClass !== undefined) btn.className = armedClass
  } else {
    delete btn.dataset.armed
    btn.textContent = idleLabel
    if (idleClass !== undefined) btn.className = idleClass
  }
}

export function bindTwoStepConfirm(btn, controller, key, { idleLabel, armedLabel, idleClass, armedClass, onConfirm }) {
  const apply = () => syncArmedButton(btn, controller.isArmed(key), { idleLabel, armedLabel, idleClass, armedClass })
  apply()
  if (controller.isArmed(key)) controller.setResetHandler(key, apply)
  btn.addEventListener('click', () => {
    controller.trigger(key, {
      onArm: () => {
        apply()
        btn.focus?.()
      },
      onReset: apply,
      onConfirm,
    })
  })
  btn.addEventListener('blur', () => {
    if (btn.isConnected === false) return
    if (controller.isArmed(key)) controller.disarm(key)
  })
  btn.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && controller.isArmed(key)) {
      e.stopPropagation?.()
      controller.disarm(key)
    }
  })
  return btn
}

export class ApiError extends Error {
  constructor(message, status, body) {
    super(message)
    this.status = status
    this.body = body
  }
}

export async function apiRequest(method, path, body) {
  const init = { method, headers: {} }
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  const res = await fetch(path, init)
  const text = await res.text()
  let parsed = {}
  try { parsed = text ? JSON.parse(text) : {} } catch { parsed = { error: text } }
  if (!res.ok) {
    const msg = typeof parsed.error === 'string' ? parsed.error : `HTTP ${res.status}`
    throw new ApiError(msg, res.status, parsed)
  }
  return parsed
}

export const api = {
  health: () => apiRequest('GET', '/api/health'),
  feed: (limit = 120) => apiRequest('GET', `/api/feed?limit=${limit}`),
  chat: (text) => apiRequest('POST', '/api/chat', { text }),
  steerChat: (text, mode = 'steer') => apiRequest('POST', '/api/chat/steer', { text, mode }),
  abortChat: () => apiRequest('POST', '/api/chat/abort'),
  resetChat: () => apiRequest('POST', '/api/chat/reset'),
  tasks: () => apiRequest('GET', '/api/tasks'),
  startTask: (body) => apiRequest('POST', '/api/tasks', body),
  taskTrace: (id) => apiRequest('GET', `/api/tasks/${encodeURIComponent(id)}/trace`),
  trace: (id) => apiRequest('GET', `/api/tasks/${encodeURIComponent(id)}/trace`),
  taskDiff: (id) => apiRequest('GET', `/api/tasks/${encodeURIComponent(id)}/diff`),
  cancelTask: (id) => apiRequest('POST', `/api/tasks/${encodeURIComponent(id)}/cancel`),
  mergeTaskWorktree: (id) => apiRequest('POST', `/api/tasks/${encodeURIComponent(id)}/merge`),
  mergeTask: (id) => apiRequest('POST', `/api/tasks/${encodeURIComponent(id)}/merge`),
  cleanupTaskWorktree: (id, discardUnmerged = false) => apiRequest('POST', `/api/tasks/${encodeURIComponent(id)}/cleanup`, { discardUnmerged }),
  cleanupTask: (id, opts) => apiRequest('POST', `/api/tasks/${encodeURIComponent(id)}/cleanup`, { discardUnmerged: typeof opts === 'object' ? Boolean(opts?.discardUnmerged) : Boolean(opts) }),
  commentTaskDiff: (id, body) => apiRequest('POST', `/api/tasks/${encodeURIComponent(id)}/comment`, body),
  batchCommentTask: (id, comments) => apiRequest('POST', `/api/tasks/${encodeURIComponent(id)}/comments`, { comments }),
  resolveTaskComment: (id, commentId, resolved) => apiRequest('PATCH', `/api/tasks/${encodeURIComponent(id)}/comments/${encodeURIComponent(commentId)}`, { resolved }),
  revertTaskFile: (id, path) => apiRequest('POST', `/api/tasks/${encodeURIComponent(id)}/revert-file`, { path }),
  mergeCheckTask: (id) => apiRequest('GET', `/api/tasks/${encodeURIComponent(id)}/merge-check`),
  rebaseResolveTask: (id) => apiRequest('POST', `/api/tasks/${encodeURIComponent(id)}/rebase-resolve`),
  createTaskPr: (id, body = {}) => apiRequest('POST', `/api/tasks/${encodeURIComponent(id)}/pr`, body),
  rollbackTaskCheckpoint: (id, ref) => apiRequest('POST', `/api/tasks/${encodeURIComponent(id)}/rollback`, { ref }),
  retryTask: (id, opts = {}) => apiRequest('POST', `/api/tasks/${encodeURIComponent(id)}/retry`, opts),
  briefTask: (id) => apiRequest('POST', `/api/tasks/${encodeURIComponent(id)}/brief`),
  steerTask: (id, message, mode = 'steer') => apiRequest('POST', `/api/tasks/${encodeURIComponent(id)}/steer`, { message, mode }),
  governanceBadges: () => apiRequest('GET', '/api/governance/badges'),
  workItems: () => apiRequest('GET', '/api/work-items'),
  createWorkItem: (body) => apiRequest('POST', '/api/work-items', body),
  closeWorkItem: (id, body) => apiRequest('POST', `/api/work-items/${encodeURIComponent(id)}/close`, body),
  harnesses: (refresh = false) => apiRequest('GET', refresh ? '/api/harnesses?refresh=1' : '/api/harnesses'),
  rulings: () => apiRequest('GET', '/api/rulings'),
  resolveRuling: (id, body) => apiRequest('POST', `/api/rulings/${encodeURIComponent(id)}`, body),
  settings: () => apiRequest('GET', '/api/settings'),
  patchSettings: (patch) => apiRequest('PATCH', '/api/settings', patch),
  putWorkspaces: (workspaces) => apiRequest('PUT', '/api/workspaces', { workspaces }),
  pickWorkspaceDir: () => apiRequest('POST', '/api/workspaces/pick'),
  inspectWorkspaceDir: (path) => apiRequest('POST', '/api/workspaces/inspect', { path }),
  detectWorkspaceCowPaths: (payload) => apiRequest('POST', '/api/workspaces/detect-cow', typeof payload === 'string' ? { repository: payload } : payload),
  discoverWorkspaces: (path, maxDepth = 3) => apiRequest('POST', '/api/workspaces/discover', { path, maxDepth }),
  initGitWorkspace: (path, initialCommit = true) => apiRequest('POST', '/api/workspaces/init-git', { path, initialCommit }),
  gcWorkspaces: () => apiRequest('POST', '/api/workspaces/gc'),
  providers: () => apiRequest('GET', '/api/providers'),
  providerPresets: () => apiRequest('GET', '/api/providers/presets'),
  upsertProvider: (id, body) => apiRequest('PUT', `/api/providers/${encodeURIComponent(id)}`, body),
  removeProvider: (id) => apiRequest('DELETE', `/api/providers/${encodeURIComponent(id)}`),
  fetchModels: (body) => apiRequest('POST', '/api/providers/models', body),
  probeModel: (body) => apiRequest('POST', '/api/providers/probe', body),
  modules: () => apiRequest('GET', '/api/modules'),
  inspectModule: (id) => apiRequest('GET', `/api/modules/${encodeURIComponent(id)}`),
  removeModule: (id) => apiRequest('DELETE', `/api/modules/${encodeURIComponent(id)}`),
  reloadModules: () => apiRequest('POST', '/api/modules/reload'),
  setModuleStage: (id, stage) => apiRequest('POST', `/api/modules/${encodeURIComponent(id)}/stage`, { stage }),
  createPlaybook: (body) => apiRequest('POST', '/api/modules/playbook', body),
  createGuard: (body) => apiRequest('POST', '/api/modules/guard', body),
  evalLedger: () => apiRequest('GET', '/api/eval/ledger'),
  evalProposals: (minSeen = 1) => apiRequest('GET', `/api/eval/proposals?minSeen=${minSeen}`),
  evalCases: () => apiRequest('GET', '/api/eval/cases'),
  evalCapture: (body) => apiRequest('POST', '/api/eval/capture', body),
  evalReplay: (moduleId) => apiRequest('POST', '/api/eval/replay', { moduleId }),
  evalCalibration: () => apiRequest('GET', '/api/eval/calibration'),
  fitCalibration: (body = {}) => apiRequest('POST', '/api/eval/calibration/fit', body),
  evalSopDrafts: () => apiRequest('GET', '/api/eval/sop-drafts'),
  draftGuardFromProposal: (body) => apiRequest('POST', '/api/eval/proposals/draft-guard', body),
  draftGuardFromComment: (taskId, commentId) => apiRequest('POST', `/api/tasks/${encodeURIComponent(taskId)}/comments/${encodeURIComponent(commentId)}/draft-guard`),
  rejectModuleOverride: (id, body = {}) => apiRequest('POST', `/api/eval/modules/${encodeURIComponent(id)}/reject`, body),
  memoryList: (includeInvalidated = false) => apiRequest('GET', `/api/memory${includeInvalidated ? '?includeInvalidated=true' : ''}`),
  memoryRecall: (q) => apiRequest('GET', `/api/memory/recall?q=${encodeURIComponent(q)}`),
  memoryTombstone: (body) => apiRequest('POST', '/api/memory/tombstone', body),
  memoryDream: (body = { force: true }) => apiRequest('POST', '/api/memory/dream', body),
  memoryAttention: (id, action) => apiRequest('POST', `/api/memory/attention/${encodeURIComponent(id)}`, { action }),
  memoryMetrics: () => apiRequest('GET', '/api/memory/metrics'),
  memoryHistory: (limit = 20) => apiRequest('GET', `/api/memory/history?limit=${limit}`),
  revertMemoryCommit: (commitHash, reason) => apiRequest('POST', '/api/memory/revert', { commitHash, ...(reason ? { reason } : {}) }),
  webSearch: () => apiRequest('GET', '/api/web-search'),
  saveWebSearch: (body) => apiRequest('PUT', '/api/web-search', body),
  testWebSearch: (body = {}) => apiRequest('POST', '/api/web-search/test', body),
  patrolStatus: () => apiRequest('GET', '/api/patrol'),
  runPatrol: (body = {}) => apiRequest('POST', '/api/patrol/run', body),
  savePatrolJob: (body) => apiRequest('POST', '/api/patrol/jobs', body),
  deletePatrolJob: (id) => apiRequest('DELETE', `/api/patrol/jobs/${encodeURIComponent(id)}`),
}

export function formatTime(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString('zh-CN', { hour12: false })
}

export function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return ''
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`
}

export class EventStreamClient {
  constructor({ sinceSeq = 0, onEvent, onStatus, onReconnect }) {
    this.lastSeq = sinceSeq
    this.onEvent = onEvent
    this.onStatus = onStatus
    this.onReconnect = onReconnect
    this.es = null
    this.timer = null
    this.retries = 0
    this.closed = false
    this.hadConnected = false
  }

  start() { this.closed = false; this.connect() }

  stop() {
    this.closed = true
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
    if (this.es) { this.es.close(); this.es = null }
  }

  connect() {
    if (this.closed) return
    if (this.es) { this.es.close(); this.es = null }
    this.onStatus(this.hadConnected ? 'reconnecting' : 'connecting')
    const es = new EventSource(`/api/events/stream?sinceSeq=${encodeURIComponent(this.lastSeq)}`)
    this.es = es

    es.onopen = () => {
      const wasReconnect = this.hadConnected && this.retries > 0
      this.hadConnected = true
      this.retries = 0
      this.onStatus('live')
      if (wasReconnect && this.onReconnect) void this.onReconnect()
    }

    const handleFrame = (rawEvent) => {
      try {
        const parsed = JSON.parse(rawEvent.data)
        if (typeof parsed.seq === 'number' && parsed.seq > this.lastSeq) this.lastSeq = parsed.seq
        this.onEvent(parsed)
      } catch { /* ignore malformed frame */ }
    }
    for (const type of SSE_EVENT_TYPES) es.addEventListener(type, handleFrame)

    es.onerror = () => {
      if (this.closed) return
      es.close()
      this.es = null
      this.retries += 1
      this.onStatus(this.retries > 4 ? 'offline' : 'reconnecting')
      const delay = Math.min(15000, 500 * (2 ** Math.min(this.retries - 1, 5)))
      this.timer = setTimeout(() => { void this.reconnectWithHealthCheck() }, delay)
    }
  }

  async reconnectWithHealthCheck() {
    if (this.closed) return
    try {
      const h = await api.health()
      if (typeof h.latestSeq === 'number' && h.latestSeq < this.lastSeq) this.lastSeq = h.latestSeq
      if (this.onReconnect) await this.onReconnect()
    } catch { /* retry will continue */ }
    this.connect()
  }
}
