/** 集中响应式状态与细粒度主题订阅 + 安全 localStorage 持久化助手。 */

const PREFIX = 'dsh-secretary.'

export const PREF_KEYS = {
  railWidth: `${PREFIX}railWidth`,
  dioramaCollapsed: `${PREFIX}dioramaCollapsed`,
  composerDraft: `${PREFIX}composerDraft`,
  composerHistory: `${PREFIX}composerHistory`,
  activeWorkspaceId: `${PREFIX}activeWorkspaceId`,
  diffViewMode: `${PREFIX}diffViewMode`,
  notifEnabled: `${PREFIX}notifEnabled`,
  diffOpenByTask: `${PREFIX}diffOpenByTask`,
  commentDraftsByTask: `${PREFIX}commentDraftsByTask`,
}

const PREF_DEFAULTS = {
  railWidth: 400,
  dioramaCollapsed: false,
  composerDraft: '',
  composerHistory: [],
  activeWorkspaceId: '',
  diffViewMode: 'unified',
  notifEnabled: false,
  diffOpenByTask: {},
  commentDraftsByTask: {},
}

function getStorage() {
  try {
    if (typeof globalThis !== 'undefined' && globalThis.localStorage) {
      return globalThis.localStorage
    }
  } catch { /* ignore restricted storage */ }
  return null
}

export function loadString(key, fallback = '') {
  const storage = getStorage()
  if (!storage) return fallback
  try {
    const val = storage.getItem(key)
    return val === null ? fallback : val
  } catch {
    return fallback
  }
}

export function saveString(key, value) {
  const storage = getStorage()
  if (!storage) return false
  try {
    storage.setItem(key, String(value))
    return true
  } catch {
    return false
  }
}

export function loadJson(key, fallback) {
  const raw = loadString(key, '')
  if (!raw) return fallback
  try {
    const parsed = JSON.parse(raw)
    return parsed === undefined ? fallback : parsed
  } catch {
    return fallback
  }
}

export function saveJson(key, value) {
  try {
    return saveString(key, JSON.stringify(value))
  } catch {
    return false
  }
}

export function loadPref(name) {
  const key = PREF_KEYS[name]
  if (!key) return undefined
  const fallback = PREF_DEFAULTS[name]
  if (typeof fallback === 'string') return loadString(key, fallback)
  const loaded = loadJson(key, undefined)
  if (typeof fallback === 'boolean') return loaded === undefined ? fallback : Boolean(loaded)
  if (typeof fallback === 'number') return typeof loaded === 'number' && Number.isFinite(loaded) ? loaded : fallback
  if (Array.isArray(fallback)) return Array.isArray(loaded) ? loaded : [...fallback]
  if (fallback && typeof fallback === 'object') {
    return loaded && typeof loaded === 'object' && !Array.isArray(loaded) ? loaded : { ...fallback }
  }
  return loaded === undefined ? fallback : loaded
}

export function savePref(name, value) {
  const key = PREF_KEYS[name]
  if (!key) return false
  if (name === 'composerHistory' && Array.isArray(value)) {
    return saveJson(key, value.slice(-50))
  }
  if (name === 'diffOpenByTask' && value && typeof value === 'object') {
    const entries = Object.entries(value).slice(-200)
    return saveJson(key, Object.fromEntries(entries))
  }
  if (typeof PREF_DEFAULTS[name] === 'string') {
    return saveString(key, value ?? '')
  }
  return saveJson(key, value)
}

export function loadAllPrefs() {
  const prefs = {}
  for (const name of Object.keys(PREF_KEYS)) {
    prefs[name] = loadPref(name)
  }
  return prefs
}

/**
 * 创建细粒度主题订阅 Store。
 * @template T extends Record<string, unknown>
 * @param {T} initialState
 */
export function createStore(initialState = {}) {
  let state = { ...initialState }
  /** @type {Map<string, Set<(state: T, topic: string) => void>>} */
  const listeners = new Map()

  const emitTopic = (topic) => {
    const subs = listeners.get(topic)
    if (!subs) return
    for (const fn of [...subs]) fn(state, topic)
  }

  const get = () => state

  /**
   * @param {Partial<T> | ((prev: T) => Partial<T>)} patch
   * @param {string | string[]} [topics]
   */
  const set = (patch, topics) => {
    const partial = typeof patch === 'function' ? patch(state) : patch
    if (!partial || typeof partial !== 'object') return state
    state = { ...state, ...partial }
    const topicList = topics === undefined
      ? Object.keys(partial)
      : (Array.isArray(topics) ? topics : [topics])
    const seen = new Set()
    for (const t of topicList) {
      if (!t || seen.has(t)) continue
      seen.add(t)
      emitTopic(t)
    }
    if (seen.size > 0 && !seen.has('*')) emitTopic('*')
    return state
  }

  /**
   * @param {string | string[]} topicOrList
   * @param {(state: T, topic: string) => void} fn
   */
  const subscribe = (topicOrList, fn) => {
    const list = Array.isArray(topicOrList) ? topicOrList : [topicOrList]
    for (const topic of list) {
      if (!listeners.has(topic)) listeners.set(topic, new Set())
      listeners.get(topic).add(fn)
    }
    return () => {
      for (const topic of list) {
        const setForTopic = listeners.get(topic)
        if (!setForTopic) continue
        setForTopic.delete(fn)
        if (setForTopic.size === 0) listeners.delete(topic)
      }
    }
  }

  return { get, set, subscribe }
}
