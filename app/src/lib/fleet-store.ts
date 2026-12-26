/** 多设备 Fleet 持久化状态库：管理已配对主机列表、当前激活主机、URL 解析、E2EE 透明转发与 Bearer 头注入。 */
import type { FleetDeviceEntry } from '../types.ts'
import { executeE2eFetch } from './relay-e2e.ts'

export const FLEET_STORAGE_KEY = 'dsh.mobile.fleet.v1'
export const ACTIVE_KEY_STORAGE_KEY = 'dsh.mobile.activeKey.v1'
export const LOCAL_FLEET_KEY = '__local__'

export interface FleetSnapshot {
  readonly entries: readonly FleetDeviceEntry[]
  readonly activeKey: string
  readonly activeEntry: FleetDeviceEntry | null
  readonly activeBaseUrl: string
  readonly pendingE2eKey?: string
}

export interface ParsedPairInput {
  readonly baseUrl: string
  readonly token?: string
  readonly nodeId?: string
  readonly e2eKey?: string
  readonly via: 'tunnel' | 'relay' | 'lan'
}

const listeners = new Set<() => void>()
const hasWin = () => typeof window !== 'undefined'
const normBase = (url: string) => url.trim().replace(/\/+$/, '')

export function isLoopbackHostname(hostname = hasWin() ? window.location.hostname : '127.0.0.1'): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]'
}

function extractNodeIdFromPath(pathname: string): string | null {
  const m = /^\/d\/([^/]+)/.exec(pathname)
  if (!m?.[1]) return null
  try { return decodeURIComponent(m[1]) } catch { return m[1] }
}

function extractHashParams(hash: string): URLSearchParams {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash
  return new URLSearchParams(raw.includes('=') ? raw : '')
}

function loadEntries(): FleetDeviceEntry[] {
  if (!hasWin()) return []
  try {
    const parsed = JSON.parse(window.localStorage.getItem(FLEET_STORAGE_KEY) || '[]')
    return Array.isArray(parsed)
      ? parsed.filter((x): x is FleetDeviceEntry => Boolean(x && typeof x.key === 'string' && typeof x.nodeId === 'string' && typeof x.baseUrl === 'string'))
      : []
  } catch { return [] }
}

function findMatchingNodeEntry(entries: readonly FleetDeviceEntry[], nodeId: string): FleetDeviceEntry | undefined {
  const suffix = `/d/${encodeURIComponent(nodeId)}`
  return entries.find(e => e.nodeId === nodeId && (e.baseUrl === suffix || e.baseUrl.endsWith(suffix)))
    ?? entries.find(e => e.nodeId === nodeId)
}

function initState(): { entries: FleetDeviceEntry[]; activeKey: string; pendingBaseUrl: string; pendingE2eKey: string } {
  const entries = loadEntries()
  if (!hasWin()) return { entries, activeKey: LOCAL_FLEET_KEY, pendingBaseUrl: '', pendingE2eKey: '' }
  const hashParams = extractHashParams(window.location.hash)
  const searchParams = new URLSearchParams(window.location.search)
  const hasPairInUrl = Boolean(hashParams.get('pair') || searchParams.get('pair'))
  const urlNodeId = hashParams.get('node')?.trim() || extractNodeIdFromPath(window.location.pathname)
  const urlE2e = hashParams.get('e2e')?.trim() || ''
  if (urlNodeId) {
    const matched = findMatchingNodeEntry(entries, urlNodeId)
    return matched
      ? { entries, activeKey: matched.key, pendingBaseUrl: '', pendingE2eKey: urlE2e }
      : { entries, activeKey: `relay:${urlNodeId}`, pendingBaseUrl: `/d/${encodeURIComponent(urlNodeId)}`, pendingE2eKey: urlE2e }
  }
  if (isLoopbackHostname()) return { entries, activeKey: LOCAL_FLEET_KEY, pendingBaseUrl: '', pendingE2eKey: '' }
  const origin = normBase(window.location.origin)
  const originMatch = entries.find(e => normBase(e.baseUrl) === origin || e.baseUrl === '')
  if (originMatch) return { entries, activeKey: originMatch.key, pendingBaseUrl: '', pendingE2eKey: '' }
  if (!hasPairInUrl) {
    const storedKey = window.localStorage.getItem(ACTIVE_KEY_STORAGE_KEY) || ''
    const storedMatch = entries.find(e => e.key === storedKey && e.sessionToken && normBase(e.baseUrl).startsWith(`${origin}/d/`))
    if (storedMatch) return { entries, activeKey: storedMatch.key, pendingBaseUrl: '', pendingE2eKey: '' }
  }
  return { entries, activeKey: '', pendingBaseUrl: '', pendingE2eKey: '' }
}

const initial = initState()
let entriesState = initial.entries
let activeKeyState = initial.activeKey
let pendingBaseUrlState = initial.pendingBaseUrl
let pendingE2eKeyState = initial.pendingE2eKey
let cachedSnapshot = buildSnapshot()

function buildSnapshot(): FleetSnapshot {
  const activeEntry = activeKeyState === LOCAL_FLEET_KEY ? null : (entriesState.find(e => e.key === activeKeyState) ?? null)
  const activeBaseUrl = activeKeyState === LOCAL_FLEET_KEY ? '' : normBase(activeEntry ? activeEntry.baseUrl : pendingBaseUrlState)
  const pendingE2eKey = pendingE2eKeyState || activeEntry?.e2eKey
  return { entries: entriesState, activeKey: activeKeyState, activeEntry, activeBaseUrl, ...(pendingE2eKey ? { pendingE2eKey } : {}) }
}

function persistAndEmit(): void {
  if (hasWin()) {
    try {
      window.localStorage.setItem(FLEET_STORAGE_KEY, JSON.stringify(entriesState))
      if (activeKeyState) window.localStorage.setItem(ACTIVE_KEY_STORAGE_KEY, activeKeyState)
      else window.localStorage.removeItem(ACTIVE_KEY_STORAGE_KEY)
    } catch { /* ignore storage quota */ }
  }
  cachedSnapshot = buildSnapshot()
  for (const fn of listeners) fn()
}

export function subscribeFleet(fn: () => void): () => void {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}
export function getFleetSnapshot(): FleetSnapshot { return cachedSnapshot }

export function isSameOriginTarget(): boolean {
  if (!hasWin()) return true
  const base = cachedSnapshot.activeBaseUrl
  if (!base || base.startsWith('/')) return true
  try { return new URL(base).origin === window.location.origin } catch { return false }
}

export function resolveApiUrl(path: string, overrideBaseUrl?: string): string {
  const base = normBase(overrideBaseUrl ?? cachedSnapshot.activeBaseUrl)
  const cleanPath = path.startsWith('/') ? path : `/${path}`
  return base ? `${base}${cleanPath}` : cleanPath
}

export function buildFleetHeaders(extra?: Record<string, string>, overrideToken?: string): Record<string, string> {
  const headers: Record<string, string> = { ...(extra ?? {}) }
  const token = overrideToken !== undefined ? overrideToken : cachedSnapshot.activeEntry?.sessionToken
  if (token && !headers.Authorization && !headers.authorization) headers.Authorization = `Bearer ${token}`
  return headers
}

export function resolveEventsWsUrl(sinceSeq: number): string {
  const u = new URL(resolveApiUrl('/api/events/ws'), hasWin() ? window.location.origin : 'http://127.0.0.1:4330')
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:'
  u.searchParams.set('sinceSeq', String(Math.max(0, sinceSeq)))
  const token = cachedSnapshot.activeEntry?.sessionToken
  if (token) u.searchParams.set('mob_token', token)
  return u.toString()
}

export function resolveEventsSseUrl(sinceSeq: number): string {
  const u = new URL(resolveApiUrl('/api/events/stream'), hasWin() ? window.location.origin : 'http://127.0.0.1:4330')
  if (sinceSeq > 0) u.searchParams.set('sinceSeq', String(sinceSeq))
  return hasWin() && u.origin === window.location.origin ? `${u.pathname}${u.search}` : u.toString()
}

export function setRelayTargetNode(nodeId: string, e2eKey?: string): void {
  const clean = nodeId.trim()
  if (!clean) return
  const matched = findMatchingNodeEntry(entriesState, clean)
  activeKeyState = matched ? matched.key : `relay:${clean}`
  pendingBaseUrlState = matched ? '' : `/d/${encodeURIComponent(clean)}`
  if (e2eKey?.trim()) pendingE2eKeyState = e2eKey.trim()
  persistAndEmit()
}

export function upsertFleetEntry(entry: FleetDeviceEntry, select = true): void {
  const normalized: FleetDeviceEntry = { ...entry, baseUrl: normBase(entry.baseUrl) }
  const idx = entriesState.findIndex(e => e.key === normalized.key)
  entriesState = idx >= 0 ? entriesState.map((e, i) => (i === idx ? normalized : e)) : [normalized, ...entriesState]
  if (select) { activeKeyState = normalized.key; pendingBaseUrlState = ''; pendingE2eKeyState = '' }
  persistAndEmit()
}

export function selectFleetKey(key: string): void {
  if (key !== LOCAL_FLEET_KEY && !entriesState.some(e => e.key === key)) return
  activeKeyState = key
  pendingBaseUrlState = ''
  pendingE2eKeyState = ''
  persistAndEmit()
}

export function removeFleetKey(key: string): void {
  entriesState = entriesState.filter(e => e.key !== key)
  if (activeKeyState === key) {
    activeKeyState = isLoopbackHostname() ? LOCAL_FLEET_KEY : (entriesState[0]?.key ?? '')
    pendingBaseUrlState = ''
    pendingE2eKeyState = ''
  }
  persistAndEmit()
}

export function clearActiveSessionToken(): void {
  const active = cachedSnapshot.activeEntry
  if (!active) return
  entriesState = entriesState.map(e => (e.key === active.key ? { ...e, sessionToken: undefined } : e))
  persistAndEmit()
}

function isPrivateLanHost(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || /^10\./.test(host) || /^192\.168\./.test(host)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(host) || /^100\./.test(host)
}

export function parsePairInput(raw: string): ParsedPairInput | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const rawHost = (trimmed.split('/')[0] ?? '').split(':')[0] ?? ''
  const withScheme = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : `${isPrivateLanHost(rawHost) ? 'http' : 'https'}://${trimmed}`
  let u: URL
  try { u = new URL(withScheme) } catch { return null }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  const hashParams = extractHashParams(u.hash)
  const token = hashParams.get('pair')?.trim() || u.searchParams.get('pair')?.trim() || undefined
  const nodeId = hashParams.get('node')?.trim() || extractNodeIdFromPath(u.pathname) || undefined
  const e2eKey = hashParams.get('e2e')?.trim() || undefined
  const baseUrl = nodeId ? `${u.origin}/d/${encodeURIComponent(nodeId)}` : u.origin
  const via: ParsedPairInput['via'] = nodeId ? 'relay'
    : (u.hostname.endsWith('.trycloudflare.com') || (u.protocol === 'https:' && !isPrivateLanHost(u.hostname))) ? 'tunnel' : 'lan'
  return { baseUrl, ...(token ? { token } : {}), ...(nodeId ? { nodeId } : {}), ...(e2eKey ? { e2eKey } : {}), via }
}

export function fleetFetch(
  inputUrl: string,
  init?: RequestInit,
  overrideTarget?: { readonly baseUrl?: string; readonly nodeId?: string; readonly e2eKey?: string },
): Promise<Response> {
  const e2eKey = overrideTarget?.e2eKey || pendingE2eKeyState || cachedSnapshot.activeEntry?.e2eKey
  const base = normBase(overrideTarget?.baseUrl ?? cachedSnapshot.activeBaseUrl)
  const basePath = base ? (() => { try { return new URL(base, 'http://127.0.0.1').pathname } catch { return base } })() : ''
  const nodeId = overrideTarget?.nodeId || cachedSnapshot.activeEntry?.nodeId || extractNodeIdFromPath(basePath) || undefined
  if (e2eKey && nodeId && base && (inputUrl.startsWith(base) || inputUrl.startsWith('/'))) {
    const subPath = inputUrl.startsWith(base) ? (inputUrl.slice(base.length) || '/') : inputUrl
    if ((subPath.startsWith('/api/') || subPath === '/api') && !subPath.startsWith('/api/relay/')) {
      return executeE2eFetch({ baseUrl: base, nodeId, e2eKey, path: subPath, init })
    }
  }
  return globalThis.fetch(inputUrl, init)
}
