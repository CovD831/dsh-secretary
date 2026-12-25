/** 纯逻辑：队列撤回草稿合并与按会话隔离的 ↑/↓ 已发历史提示词回溯。 */
const MAX_SESSION_HISTORY = 20

export interface SessionHistoryState {
  readonly bySession: Record<string, string[]>
  activeKey: string | null
  cursor: number | null
  activeText: string | null
  stashedDraft: string | null
}

export interface HistoryRecallResult {
  readonly handled: boolean
  readonly text: string
}

export function mergeRecalledDraft(currentDraft: string, recalledText: string): string {
  if (!currentDraft.trim()) return recalledText
  if (currentDraft.includes(recalledText)) return currentDraft
  return `${currentDraft.trimEnd()}\n${recalledText}`
}

export function mergeUniqueFiles(prev: readonly string[], incoming?: readonly string[]): string[] {
  return incoming?.length ? Array.from(new Set([...prev, ...incoming])) : [...prev]
}

export function mergeUniqueAttachments<T extends { readonly id: string }>(prev: readonly T[], incoming?: readonly T[]): T[] {
  if (!incoming?.length) return [...prev]
  const seen = new Set(prev.map(x => x.id))
  return [...prev, ...incoming.filter(a => !seen.has(a.id) && seen.add(a.id))]
}

export function createHistoryState(): SessionHistoryState {
  return { bySession: {}, activeKey: null, cursor: null, activeText: null, stashedDraft: null }
}

export function pushSentHistory(state: SessionHistoryState, sessionKey: string, text: string): void {
  const trimmed = text.trim()
  if (!trimmed) return
  const list = state.bySession[sessionKey] ?? (state.bySession[sessionKey] = [])
  if (list[list.length - 1] !== trimmed) {
    list.push(trimmed)
    if (list.length > MAX_SESSION_HISTORY) list.splice(0, list.length - MAX_SESSION_HISTORY)
  }
  state.activeKey = null
  state.cursor = null
  state.activeText = null
  state.stashedDraft = null
}

function isRecallActive(state: SessionHistoryState, sessionKey: string, currentDraft: string): boolean {
  return state.activeKey === sessionKey
    && state.cursor !== null
    && state.activeText !== null
    && currentDraft === state.activeText
}

export function recallPrevPrompt(
  state: SessionHistoryState,
  sessionKey: string,
  currentDraft: string,
  fallbackLastPrompt?: string,
  opts?: { readonly allowStashDraft?: boolean },
): HistoryRecallResult {
  const active = isRecallActive(state, sessionKey, currentDraft)
  const entries = state.bySession[sessionKey] ?? []
  if (!active) {
    if (currentDraft === '') {
      state.stashedDraft = null
    } else {
      if (!opts?.allowStashDraft || (entries.length === 0 && !fallbackLastPrompt?.trim())) {
        return { handled: false, text: currentDraft }
      }
      state.stashedDraft = currentDraft
    }
  }

  if (entries.length === 0) {
    if (active) return { handled: true, text: state.activeText! }
    if (fallbackLastPrompt && fallbackLastPrompt.trim()) {
      state.activeKey = sessionKey
      state.cursor = -1
      state.activeText = fallbackLastPrompt
      return { handled: true, text: fallbackLastPrompt }
    }
    return { handled: false, text: currentDraft }
  }

  const nextIdx = active ? Math.max(0, state.cursor! - 1) : entries.length - 1
  const nextText = entries[nextIdx]!
  state.activeKey = sessionKey
  state.cursor = nextIdx
  state.activeText = nextText
  return { handled: true, text: nextText }
}

export function recallNextPrompt(
  state: SessionHistoryState,
  sessionKey: string,
  currentDraft: string,
): HistoryRecallResult {
  if (!isRecallActive(state, sessionKey, currentDraft)) return { handled: false, text: currentDraft }

  const entries = state.bySession[sessionKey] ?? []
  if (state.cursor === -1 || state.cursor! >= entries.length - 1) {
    const restored = state.stashedDraft ?? ''
    state.activeKey = null
    state.cursor = null
    state.activeText = null
    state.stashedDraft = null
    return { handled: true, text: restored }
  }

  const nextIdx = state.cursor! + 1
  const nextText = entries[nextIdx]!
  state.cursor = nextIdx
  state.activeText = nextText
  return { handled: true, text: nextText }
}
