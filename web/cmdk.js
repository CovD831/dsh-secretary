/** ⌘K 命令面板控制器与注意力瞬切索引：模糊检索、紧迫度排序与打开期排序冻结。 */

const STATIC_ACTIONS = [
  { id: 'action:latest-diff', kind: 'action', title: '直达最新待审 Diff', subtitle: '打开最近有变更的任务审查大窗', shortcut: '⌘⇧D', keywords: 'diff review patch' },
  { id: 'action:toggle-rail', kind: 'action', title: '收起 / 展开右侧工作室', subtitle: '切换沙盘与注意力分诊台', shortcut: '⌘\\', keywords: 'rail studio diorama' },
  { id: 'action:theme', kind: 'action', title: '切换主题（暖宣纸 / 夜灯）', subtitle: 'Calm Atelier 日间与夜间主题', shortcut: '', keywords: 'theme dark light' },
  { id: 'action:settings', kind: 'action', title: '打开设置', subtitle: '模型接口、角色路由、Harness 与工作区', shortcut: '', keywords: 'settings config model workspace' },
  { id: 'action:modules', kind: 'action', title: '打开工作流', subtitle: 'Deposit 规则、M0 账本与 RSI 提案', shortcut: '', keywords: 'workflow modules deposit rsi' },
  { id: 'action:memory', kind: 'action', title: '打开记忆库', subtitle: 'M1–M6 实体记忆与 Dreamer', shortcut: '', keywords: 'memory dreamer m1 m6' },
  { id: 'action:reset-chat', kind: 'action', title: '归档开新篇', subtitle: '归档当前对话并开启新会话', shortcut: '', keywords: 'reset archive new chat' },
]

/**
 * 模糊检索打分：0 表示不匹配，分数越高越匹配。
 * @param {string} query
 * @param {string} target
 */
export function fuzzyScore(query, target) {
  const q = String(query || '').trim().toLowerCase()
  if (!q) return 1
  const t = String(target || '').toLowerCase()
  if (!t) return 0
  if (t === q) return 1000
  if (t.startsWith(q)) return 600 + q.length * 4
  const subIdx = t.indexOf(q)
  if (subIdx >= 0) return 350 - Math.min(subIdx, 100) + q.length * 3

  let qi = 0
  let score = 0
  let streak = 0
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      streak++
      const isBoundary = ti === 0 || /[\s/_.\-:]/.test(t[ti - 1])
      score += 10 + streak * 6 + (isBoundary ? 14 : 0)
      qi++
    } else {
      streak = 0
    }
  }
  return qi === q.length ? score : 0
}

function getTaskUrgency(task, unreadSet) {
  const status = task?.status || ''
  if (status === 'waiting_approval' || status === 'needs_you') return 100
  if (status === 'failed' || status === 'waiting_quota') return 85
  if (status === 'running' || status === 'queued') return 70
  if (unreadSet?.has(task.id)) return 55
  const isUnmergedWorktree = (task?.editMode === 'worktree' && task?.branch && !task?.worktreeMergedAt && !task?.worktreeCleanedAt)
    || (task?.worktree && !task?.merged)
  if (isUnmergedWorktree) return 45
  return 20
}

/**
 * 导出供 ⌘1..6 注意力瞬切复用的高优先级目标列表。
 */
export function getAttentionTargets(snapshot = {}) {
  const targets = []
  const rulings = Array.isArray(snapshot.rulings) ? snapshot.rulings : []
  for (const r of rulings) {
    if (r.status && r.status !== 'pending') continue
    targets.push({
      id: `ruling:${r.id}`, kind: 'ruling', entityId: r.id,
      title: r.title || r.summary || r.toolName || `待拍板 ${r.id}`,
      subtitle: `待拍板裁决 · ${r.workspaceId || '默认工作区'}`,
      urgency: 110, payload: r,
    })
  }

  const unreadSet = snapshot.unreadTaskIds instanceof Set
    ? snapshot.unreadTaskIds
    : new Set(Array.isArray(snapshot.unreadTaskIds) ? snapshot.unreadTaskIds : [])

  const tasks = Array.isArray(snapshot.tasks) ? snapshot.tasks : []
  for (const t of tasks) {
    targets.push({
      id: `task:${t.id}`, kind: 'task', entityId: t.id,
      title: t.title || t.id,
      subtitle: `任务 · ${t.status || 'unknown'}${t.harness ? ` · ${t.harness}` : ''}`,
      urgency: getTaskUrgency(t, unreadSet),
      updatedAt: t.updatedAt || t.createdAt || '',
      payload: t,
    })
  }

  targets.sort((a, b) => (b.urgency - a.urgency) || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
  return targets
}

/**
 * 动态索引活跃任务、WorkItem、工作区、待裁决、Harness 与工作台动作。
 */
export function buildCommandItems(snapshot = {}) {
  const items = []

  for (const target of getAttentionTargets(snapshot)) {
    items.push({
      ...target,
      searchText: `${target.title} ${target.subtitle} ${target.entityId}`,
    })
  }

  const workItems = Array.isArray(snapshot.workItems) ? snapshot.workItems : []
  for (const wi of workItems) {
    const title = wi.title || wi.name || wi.id
    items.push({
      id: `workitem:${wi.id}`, kind: 'workitem', entityId: wi.id, title,
      subtitle: `WorkItem · ${wi.status || 'open'}`, urgency: 40,
      searchText: `${title} workitem ${wi.id} ${wi.status || ''}`, payload: wi,
    })
  }

  const workspaces = snapshot.settings?.workspaces || snapshot.workspaces || []
  for (const ws of workspaces) {
    const label = ws.name || ws.id || ws.path
    items.push({
      id: `workspace:${ws.id || label}`, kind: 'workspace', entityId: ws.id || label, title: label,
      subtitle: `工作区 · ${ws.path || ''}`, urgency: 30,
      searchText: `${label} workspace ${ws.path || ''} ${ws.id || ''}`, payload: ws,
    })
  }

  const harnesses = Array.isArray(snapshot.harnesses) ? snapshot.harnesses : []
  for (const h of harnesses) {
    const name = h.name || h.id || String(h)
    items.push({
      id: `harness:${name}`, kind: 'harness', entityId: name,
      title: `切换执行器：${name}`, subtitle: h.available === false ? '未检测到' : '可用执行器',
      urgency: 15, searchText: `harness 执行器 ${name}`, payload: h,
    })
  }

  for (const act of STATIC_ACTIONS) {
    items.push({ ...act, urgency: 10, searchText: `${act.title} ${act.subtitle} ${act.keywords}`, payload: act })
  }

  return items
}

/**
 * 创建 ⌘K 命令面板控制器：打开期间冻结排序快照，防止后台 SSE 导致手滑错点。
 */
export function createCmdkController({ onSelect, onRender } = {}) {
  let isOpen = false
  let query = ''
  let frozenItems = []
  let filteredItems = []
  let activeIndex = 0

  const refilter = () => {
    const q = query.trim()
    if (!q) {
      filteredItems = [...frozenItems]
    } else {
      filteredItems = frozenItems
        .map((item, idx) => ({ item, idx, score: fuzzyScore(q, item.searchText || item.title) }))
        .filter(entry => entry.score > 0)
        .sort((a, b) => (b.score - a.score) || (a.idx - b.idx))
        .map(entry => entry.item)
    }
    if (filteredItems.length === 0) activeIndex = -1
    else if (activeIndex < 0 || activeIndex >= filteredItems.length) activeIndex = 0
  }

  const notify = () => {
    if (typeof onRender === 'function') onRender(getState())
  }

  const getState = () => ({
    open: isOpen,
    query,
    items: filteredItems,
    activeIndex,
  })

  const open = (snapshot) => {
    isOpen = true
    query = ''
    if (snapshot !== undefined) frozenItems = buildCommandItems(snapshot)
    activeIndex = 0
    refilter()
    notify()
  }

  const close = () => {
    if (!isOpen) return
    isOpen = false
    query = ''
    frozenItems = []
    filteredItems = []
    activeIndex = 0
    notify()
  }

  const setQuery = (nextQuery) => {
    query = String(nextQuery ?? '')
    activeIndex = 0
    refilter()
    notify()
  }

  /** 打开期间忽略后台 SSE 排序变更，避免用户手滑错点。 */
  const updateSnapshot = (snapshot) => {
    if (isOpen) return false
    frozenItems = buildCommandItems(snapshot)
    return true
  }

  const selectIndex = (index) => {
    const item = filteredItems[index]
    if (!item) return false
    close()
    if (typeof onSelect === 'function') onSelect(item)
    return true
  }

  const handleKeyDown = (e) => {
    if (!isOpen) return false
    if (e.key === 'Escape') {
      e.preventDefault?.()
      close()
      return true
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault?.()
      if (filteredItems.length > 0) {
        activeIndex = (activeIndex + 1) % filteredItems.length
        notify()
      }
      return true
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault?.()
      if (filteredItems.length > 0) {
        activeIndex = (activeIndex - 1 + filteredItems.length) % filteredItems.length
        notify()
      }
      return true
    }
    if (e.key === 'Enter') {
      e.preventDefault?.()
      return selectIndex(activeIndex)
    }
    return false
  }

  return { open, close, setQuery, updateSnapshot, selectIndex, handleKeyDown, getState }
}
