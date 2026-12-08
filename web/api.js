/** 统一 HTTP API 客户端、DOM 工具与支持 sinceSeq 断线续传的 SSE 客户端。 */

export const SSE_EVENT_TYPES = [
  'chat.started', 'chat.delta', 'chat.aborted', 'chat.error',
  'feed.appended',
  'task.started', 'task.tool', 'task.updated', 'task.completed', 'task.failed', 'task.cancelled',
  'ruling.queued', 'ruling.decided', 'ruling.cancelled',
  'workitem.updated',
  'settings.updated',
]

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
  abortChat: () => apiRequest('POST', '/api/chat/abort'),
  resetChat: () => apiRequest('POST', '/api/chat/reset'),
  tasks: () => apiRequest('GET', '/api/tasks'),
  startTask: (body) => apiRequest('POST', '/api/tasks', body),
  taskTrace: (id) => apiRequest('GET', `/api/tasks/${encodeURIComponent(id)}/trace`),
  cancelTask: (id) => apiRequest('POST', `/api/tasks/${encodeURIComponent(id)}/cancel`),
  mergeTaskWorktree: (id) => apiRequest('POST', `/api/tasks/${encodeURIComponent(id)}/merge`),
  cleanupTaskWorktree: (id, discardUnmerged = false) => apiRequest('POST', `/api/tasks/${encodeURIComponent(id)}/cleanup`, { discardUnmerged }),
  commentTaskDiff: (id, body) => apiRequest('POST', `/api/tasks/${encodeURIComponent(id)}/comment`, body),
  briefTask: (id) => apiRequest('POST', `/api/tasks/${encodeURIComponent(id)}/brief`),
  workItems: () => apiRequest('GET', '/api/work-items'),
  createWorkItem: (body) => apiRequest('POST', '/api/work-items', body),
  closeWorkItem: (id, body) => apiRequest('POST', `/api/work-items/${encodeURIComponent(id)}/close`, body),
  harnesses: () => apiRequest('GET', '/api/harnesses'),
  rulings: () => apiRequest('GET', '/api/rulings'),
  resolveRuling: (id, body) => apiRequest('POST', `/api/rulings/${encodeURIComponent(id)}`, body),
  settings: () => apiRequest('GET', '/api/settings'),
  patchSettings: (patch) => apiRequest('PATCH', '/api/settings', patch),
  putWorkspaces: (workspaces) => apiRequest('PUT', '/api/workspaces', { workspaces }),
  pickWorkspaceDir: () => apiRequest('POST', '/api/workspaces/pick'),
  inspectWorkspaceDir: (path) => apiRequest('POST', '/api/workspaces/inspect', { path }),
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
  memoryList: (includeInvalidated = false) => apiRequest('GET', `/api/memory${includeInvalidated ? '?includeInvalidated=true' : ''}`),
  memoryRecall: (q) => apiRequest('GET', `/api/memory/recall?q=${encodeURIComponent(q)}`),
  memoryTombstone: (body) => apiRequest('POST', '/api/memory/tombstone', body),
  memoryDream: (body = { force: true }) => apiRequest('POST', '/api/memory/dream', body),
  memoryAttention: (id, action) => apiRequest('POST', `/api/memory/attention/${encodeURIComponent(id)}`, { action }),
}

export function el(tag, props, ...children) {
  const node = document.createElement(tag)
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue
      if (k === 'className') node.className = v
      else if (k === 'textContent') node.textContent = v
      else if (k === 'dataset') { for (const [dk, dv] of Object.entries(v)) node.dataset[dk] = String(dv) }
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v)
      else if (k in node && k !== 'list') node[k] = v
      else node.setAttribute(k, v === true ? '' : String(v))
    }
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue
    node.append(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child)
  }
  return node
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
