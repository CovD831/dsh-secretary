import { useCallback, useEffect, useState } from 'react'

export type UiThemePref = 'dark' | 'light' | 'system'
export type UiPaletteId = 'mist' | 'graphite' | 'atelier' | 'terracotta'
export type UiAccentId = 'mist' | 'ink' | 'sage' | 'slate' | 'brass' | 'rust'
export type UiDensity = 'comfortable' | 'compact'
export type UiChatWidth = 'standard' | 'wide'
export type UiFontScale = 'sm' | 'md' | 'lg'
export type SendKeyMode = 'enter' | 'mod-enter-multiline' | 'mod-enter'
export type BusyFollowUpMode = 'steer' | 'queue'

export interface UiPrefs {
  readonly themeMode: UiThemePref; readonly palette: UiPaletteId; readonly accent: UiAccentId
  readonly density: UiDensity; readonly chatWidth: UiChatWidth
  readonly uiFontScale: UiFontScale; readonly codeFontScale: UiFontScale
  readonly sendKey: SendKeyMode; readonly busyFollowUp: BusyFollowUpMode
  readonly expandToolsByDefault: boolean; readonly showContextTelemetry: boolean
  readonly favoriteModels: readonly string[]
  readonly recentModels: readonly string[]
  readonly disabledModels: readonly string[]
}

export const UI_PREFS_KEY = 'dsh.ui.prefs.v1'
export const UI_PREFS_EVENT = 'dsh:ui-prefs'
export const MAX_RECENT_MODELS = 5

export const DEFAULT_UI_PREFS: UiPrefs = {
  themeMode: 'dark', palette: 'mist', accent: 'mist',
  density: 'comfortable', chatWidth: 'standard',
  uiFontScale: 'md', codeFontScale: 'md',
  sendKey: 'enter', busyFollowUp: 'steer',
  expandToolsByDefault: false, showContextTelemetry: true,
  favoriteModels: [], recentModels: [], disabledModels: [],
}

const THEME_MODES: readonly UiThemePref[] = ['dark', 'light', 'system']
const PALETTE_IDS: readonly UiPaletteId[] = ['mist', 'graphite', 'atelier', 'terracotta']
const ACCENT_IDS: readonly UiAccentId[] = ['mist', 'ink', 'sage', 'slate', 'brass', 'rust']
const DENSITIES: readonly UiDensity[] = ['comfortable', 'compact']
const CHAT_WIDTHS: readonly UiChatWidth[] = ['standard', 'wide']
const FONT_SCALES: readonly UiFontScale[] = ['sm', 'md', 'lg']
const SEND_KEYS: readonly SendKeyMode[] = ['enter', 'mod-enter-multiline', 'mod-enter']
const FOLLOW_UPS: readonly BusyFollowUpMode[] = ['steer', 'queue']

function pickEnum<T extends string>(raw: unknown, allowed: readonly T[], fallback: T): T {
  return typeof raw === 'string' && (allowed as readonly string[]).includes(raw) ? (raw as T) : fallback
}

function normalizeStringList(raw: unknown, maxLen: number): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const clean = item.trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= maxLen) break
  }
  return out
}

function normalizeUiPrefs(raw: unknown): UiPrefs {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  return {
    themeMode: pickEnum(obj.themeMode, THEME_MODES, DEFAULT_UI_PREFS.themeMode),
    palette: pickEnum(obj.palette, PALETTE_IDS, DEFAULT_UI_PREFS.palette),
    accent: pickEnum(obj.accent, ACCENT_IDS, DEFAULT_UI_PREFS.accent),
    density: pickEnum(obj.density, DENSITIES, DEFAULT_UI_PREFS.density),
    chatWidth: pickEnum(obj.chatWidth, CHAT_WIDTHS, DEFAULT_UI_PREFS.chatWidth),
    uiFontScale: pickEnum(obj.uiFontScale, FONT_SCALES, DEFAULT_UI_PREFS.uiFontScale),
    codeFontScale: pickEnum(obj.codeFontScale, FONT_SCALES, DEFAULT_UI_PREFS.codeFontScale),
    sendKey: pickEnum(obj.sendKey, SEND_KEYS, DEFAULT_UI_PREFS.sendKey),
    busyFollowUp: pickEnum(obj.busyFollowUp, FOLLOW_UPS, DEFAULT_UI_PREFS.busyFollowUp),
    expandToolsByDefault: typeof obj.expandToolsByDefault === 'boolean' ? obj.expandToolsByDefault : DEFAULT_UI_PREFS.expandToolsByDefault,
    showContextTelemetry: typeof obj.showContextTelemetry === 'boolean' ? obj.showContextTelemetry : DEFAULT_UI_PREFS.showContextTelemetry,
    favoriteModels: normalizeStringList(obj.favoriteModels, 100),
    recentModels: normalizeStringList(obj.recentModels, MAX_RECENT_MODELS),
    disabledModels: normalizeStringList(obj.disabledModels, 500),
  }
}

export function readUiPrefs(): UiPrefs {
  if (typeof window === 'undefined') return DEFAULT_UI_PREFS
  try {
    const raw = window.localStorage.getItem(UI_PREFS_KEY)
    if (!raw) return DEFAULT_UI_PREFS
    return normalizeUiPrefs(JSON.parse(raw))
  } catch {
    return DEFAULT_UI_PREFS
  }
}

export function writeUiPrefs(next: UiPrefs): UiPrefs {
  const clean = normalizeUiPrefs(next)
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(UI_PREFS_KEY, JSON.stringify(clean))
    } catch { /* ignore storage quota or privacy mode errors */ }
    window.dispatchEvent(new CustomEvent<UiPrefs>(UI_PREFS_EVENT, { detail: clean }))
  }
  return clean
}

export function patchUiPrefs(patch: Partial<UiPrefs>): UiPrefs {
  return writeUiPrefs({ ...readUiPrefs(), ...patch })
}

export function resetUiPrefs(): UiPrefs {
  return writeUiPrefs(DEFAULT_UI_PREFS)
}

export function modelPrefKey(providerId: string, modelId: string): string {
  return `${providerId}::${modelId}`
}

export function toggleFavoriteModel(key: string): UiPrefs {
  const clean = key.trim()
  if (!clean) return readUiPrefs()
  const cur = readUiPrefs()
  const exists = cur.favoriteModels.includes(clean)
  const next = exists ? cur.favoriteModels.filter(k => k !== clean) : [clean, ...cur.favoriteModels]
  return patchUiPrefs({ favoriteModels: next })
}

export function recordRecentModel(key: string): UiPrefs {
  const clean = key.trim()
  if (!clean) return readUiPrefs()
  const cur = readUiPrefs()
  const next = [clean, ...cur.recentModels.filter(k => k !== clean)].slice(0, MAX_RECENT_MODELS)
  return patchUiPrefs({ recentModels: next })
}

export function isModelDisabled(disabledModels: readonly string[], providerId: string, modelId: string): boolean {
  return disabledModels.includes(modelPrefKey(providerId, modelId))
}

export function setProviderDisabledModels(
  providerId: string,
  listedModelIds: readonly string[],
  enabledSet: ReadonlySet<string>,
): UiPrefs {
  const cur = readUiPrefs()
  const listedKeys = new Set(listedModelIds.map(id => modelPrefKey(providerId, id)))
  const preserved = cur.disabledModels.filter(k => !listedKeys.has(k))
  const nextDisabled = listedModelIds
    .filter(id => !enabledSet.has(id))
    .map(id => modelPrefKey(providerId, id))
  return patchUiPrefs({ disabledModels: [...preserved, ...nextDisabled] })
}

export function resolveEffectiveTheme(themeMode: UiThemePref, prefersDark: boolean): 'dark' | 'light' {
  if (themeMode === 'system') return prefersDark ? 'dark' : 'light'
  return themeMode
}

export function applyUiPrefsToDom(prefs: UiPrefs, resolvedTheme: 'dark' | 'light'): void {
  if (typeof document === 'undefined') return
  const ds = document.documentElement.dataset
  ds.theme = resolvedTheme
  if (prefs.palette === 'mist') delete ds.palette
  else ds.palette = prefs.palette
  if (prefs.accent === 'mist') delete ds.accent
  else ds.accent = prefs.accent
  ds.density = prefs.density
  ds.chatWidth = prefs.chatWidth
  ds.uiSize = prefs.uiFontScale
  ds.codeSize = prefs.codeFontScale
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const bg = window.getComputedStyle(document.documentElement).getPropertyValue('--bg-desk').trim()
    if (bg) document.querySelector('meta[name="theme-color"]')?.setAttribute('content', bg)
  }
}

export function usePrefersDark(): boolean {
  const [prefersDark, setPrefersDark] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true
    return window.matchMedia('(prefers-color-scheme: dark)').matches
  })
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    setPrefersDark(mq.matches)
    const onChange = (e: MediaQueryListEvent) => setPrefersDark(e.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])
  return prefersDark
}

export function useUiPrefs(): {
  readonly prefs: UiPrefs
  readonly patchPrefs: (patch: Partial<UiPrefs>) => void
  readonly resetPrefs: () => void
} {
  const [prefs, setPrefs] = useState<UiPrefs>(readUiPrefs)
  useEffect(() => {
    const onPrefs = (e: Event) => {
      const detail = (e as CustomEvent<UiPrefs>).detail
      setPrefs(detail ? normalizeUiPrefs(detail) : readUiPrefs())
    }
    const onStorage = (e: StorageEvent) => {
      if (e.key === UI_PREFS_KEY || e.key === null) setPrefs(readUiPrefs())
    }
    window.addEventListener(UI_PREFS_EVENT, onPrefs)
    window.addEventListener('storage', onStorage)
    return () => {
      window.removeEventListener(UI_PREFS_EVENT, onPrefs)
      window.removeEventListener('storage', onStorage)
    }
  }, [])
  const patchPrefs = useCallback((patch: Partial<UiPrefs>) => { setPrefs(patchUiPrefs(patch)) }, [])
  const resetPrefs = useCallback(() => { setPrefs(resetUiPrefs()) }, [])
  return { prefs, patchPrefs, resetPrefs }
}

export function resolveComposerEnterDecision(input: {
  readonly shiftKey: boolean
  readonly modKey: boolean
  readonly isMultiline: boolean
  readonly busy: boolean
  readonly canSteer: boolean
  readonly sendKey: SendKeyMode
  readonly busyFollowUp: BusyFollowUpMode
}): 'newline' | 'auto' | 'steer' | 'queue' {
  if (input.shiftKey) return 'newline'
  if (input.sendKey === 'mod-enter' && !input.modKey) return 'newline'
  if (input.sendKey === 'mod-enter-multiline' && input.isMultiline && !input.modKey) return 'newline'
  if (!input.busy) return 'auto'
  if (!input.canSteer) return 'queue'
  if (input.sendKey === 'enter') {
    return input.modKey ? (input.busyFollowUp === 'steer' ? 'queue' : 'steer') : input.busyFollowUp
  }
  return input.busyFollowUp
}

export function getComposerPlaceholder(
  mode: 'thread' | 'secretary',
  busy: boolean,
  canSteer: boolean,
  sendKey: SendKeyMode,
  busyFollowUp: BusyFollowUpMode,
): string {
  const sendHint = sendKey === 'mod-enter' ? '⌘Enter 发送' : sendKey === 'mod-enter-multiline' ? '多行时 ⌘Enter 发送' : 'Enter 发送'
  if (busy) {
    if (!canSteer) return `输出中：${sendHint}排入下轮队列，Esc 停止…`
    if (sendKey !== 'enter') return `输出中：${sendHint}${busyFollowUp === 'steer' ? '实时插队' : '排到下轮'}，Esc 停止…`
    return busyFollowUp === 'steer'
      ? '输出中：Enter 实时插队，⌘Enter 排到下轮，Esc 停止…'
      : '输出中：Enter 排到下轮，⌘Enter 实时插队，Esc 停止…'
  }
  return mode === 'thread'
    ? `直接下达开发指令… 支持 @引用文件、⌘V 贴图、/命令、#切换执行器（${sendHint}）`
    : `和总秘说一声就行… 支持指定工作区、@文件、拖拽/⌘V 附件（${sendHint}）`
}
