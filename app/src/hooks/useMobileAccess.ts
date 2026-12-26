/** 移动端多机鉴权生命周期：#pair= / #node= 提取、StrictMode 去重认领、Relay Hub 节点发现与 Fleet 切换。 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { api } from '../lib/api'
import {
  clearActiveSessionToken, getFleetSnapshot, isLoopbackHostname, parsePairInput,
  setRelayTargetNode, subscribeFleet, upsertFleetEntry,
} from '../lib/fleet-store'
import type { MobileAuthCheckView, MobileNodeIdentityView, MobilePairClaimResult, RelayNodeSummaryView } from '../types'

interface MobileAccessState {
  readonly checking: boolean
  readonly locked: boolean
  readonly isLoopback: boolean
  readonly mobileEnabled: boolean
  readonly deviceId?: string
  readonly deviceName?: string
  readonly node?: MobileNodeIdentityView
  readonly isRelayHub: boolean
  readonly relayNodes: readonly RelayNodeSummaryView[]
  readonly claiming: boolean
  readonly claimError: string
}

const inflightTokenClaims = new Map<string, Promise<{ auth: MobileAuthCheckView; fleetKey: string }>>()

function stripPairParam(): string | null {
  if (typeof window === 'undefined') return null
  const searchParams = new URLSearchParams(window.location.search)
  const rawHash = window.location.hash.replace(/^#/, '')
  const hashParams = new URLSearchParams(rawHash.includes('=') ? rawHash : '')
  const token = hashParams.get('pair')?.trim() || searchParams.get('pair')?.trim() || null
  const nodeId = hashParams.get('node')?.trim() || null
  const e2eKey = hashParams.get('e2e')?.trim() || undefined
  if (nodeId) setRelayTargetNode(nodeId, e2eKey)
  if (searchParams.has('pair') || hashParams.has('pair') || hashParams.has('node') || hashParams.has('e2e')) {
    searchParams.delete('pair'); hashParams.delete('pair'); hashParams.delete('node'); hashParams.delete('e2e')
    const qs = searchParams.toString(), hs = hashParams.toString()
    window.history.replaceState({}, '', `${window.location.pathname}${qs ? `?${qs}` : ''}${hs ? `#${hs}` : ''}`)
  }
  return token
}

let pendingInitialToken: string | null = stripPairParam()

function saveClaimedToFleet(res: MobilePairClaimResult, targetBaseUrl: string, viaHint?: 'tunnel' | 'relay' | 'lan', e2eHint?: string): string {
  const origin = typeof window !== 'undefined' ? window.location.origin : ''
  const resolvedBase = targetBaseUrl ? (targetBaseUrl.startsWith('/') ? `${origin}${targetBaseUrl}` : targetBaseUrl) : origin
  const parsed = parsePairInput(resolvedBase)
  const via = viaHint ?? parsed?.via ?? (isLoopbackHostname() && !targetBaseUrl ? 'local' : 'lan')
  const nodeId = res.node?.nodeId ?? parsed?.nodeId ?? resolvedBase
  const snap = getFleetSnapshot()
  const prevEntry = snap.entries.find(e => e.key === nodeId)
  const e2eKey = e2eHint || parsed?.e2eKey || snap.pendingE2eKey || prevEntry?.e2eKey
  upsertFleetEntry({
    key: nodeId, nodeId, nodeName: res.node?.nodeName || parsed?.nodeId || resolvedBase || '远程工作台',
    platform: res.node?.platform, baseUrl: resolvedBase, sessionToken: res.sessionToken,
    ...(e2eKey ? { e2eKey } : {}), deviceId: res.device?.id, via, lastSeenAt: new Date().toISOString(),
  }, true)
  return nodeId
}

async function resolveClaimOutcome(res: MobilePairClaimResult, targetBaseUrl: string, viaHint?: 'tunnel' | 'relay' | 'lan', e2eHint?: string) {
  const fleetKey = res.ok ? saveClaimedToFleet(res, targetBaseUrl, viaHint, e2eHint) : getFleetSnapshot().activeKey
  try {
    return { auth: await api.checkMobileAuth(), fleetKey }
  } catch {
    return {
      fleetKey,
      auth: {
        ok: true as const, isLoopback: false, mobileEnabled: true, authenticated: Boolean(res.ok),
        deviceId: res.device?.id, deviceName: res.device?.name, node: res.node,
      },
    }
  }
}

function claimPairTokenOnce(token: string, targetBaseUrl: string) {
  const cacheKey = `${targetBaseUrl}::${token}`
  const existing = inflightTokenClaims.get(cacheKey)
  if (existing) return existing
  const promise = api.claimMobilePair({ token })
    .then(res => resolveClaimOutcome(res, targetBaseUrl))
    .finally(() => { inflightTokenClaims.delete(cacheKey) })
  inflightTokenClaims.set(cacheKey, promise)
  return promise
}

export function useMobileAccess() {
  const fleet = useSyncExternalStore(subscribeFleet, getFleetSnapshot)
  const appliedKeyRef = useRef<string | null>(null)
  const [state, setState] = useState<MobileAccessState>({
    checking: true, locked: false, isLoopback: true, mobileEnabled: false,
    isRelayHub: false, relayNodes: [], claiming: false, claimError: '',
  })

  const applyAuthView = useCallback((res: MobileAuthCheckView, claimError = '') => {
    setState({
      checking: false, locked: !res.authenticated, isLoopback: res.isLoopback, mobileEnabled: res.mobileEnabled,
      deviceId: res.deviceId, deviceName: res.deviceName, node: res.node,
      isRelayHub: false, relayNodes: [], claiming: false, claimError,
    })
  }, [])

  const recheck = useCallback(async (errHint = '', targetKey = getFleetSnapshot().activeKey) => {
    try {
      const res = await api.checkMobileAuth()
      if (getFleetSnapshot().activeKey !== targetKey) return
      appliedKeyRef.current = targetKey
      applyAuthView(res, errHint)
    } catch (err) {
      if (getFleetSnapshot().activeKey !== targetKey) return
      const status = (err as { status?: number })?.status
      if (status === 401 || status === 403) {
        if (getFleetSnapshot().activeEntry?.sessionToken) clearActiveSessionToken()
        appliedKeyRef.current = targetKey
        setState(prev => ({
          ...prev, checking: false, locked: true, isLoopback: false, isRelayHub: false,
          claiming: false, claimError: errHint || (err instanceof Error ? err.message : '未授权访问'),
        }))
        return
      }
      if (status === 404) {
        try {
          if ((await api.getRelayInfo()).isRelayHub) {
            const nodes = await api.listRelayNodes().catch(() => [])
            appliedKeyRef.current = targetKey
            setState({
              checking: false, locked: true, isLoopback: false, mobileEnabled: true,
              isRelayHub: true, relayNodes: nodes, claiming: false, claimError: errHint,
            })
            return
          }
        } catch { /* legacy server fallback */ }
      }
      appliedKeyRef.current = targetKey
      if (status === 404 && isLoopbackHostname() && !getFleetSnapshot().activeBaseUrl) {
        setState({
          checking: false, locked: false, isLoopback: true, mobileEnabled: false,
          isRelayHub: false, relayNodes: [], claiming: false, claimError: '',
        })
        return
      }
      setState({
        checking: false, locked: true, isLoopback: false, mobileEnabled: true,
        isRelayHub: false, relayNodes: [], claiming: false,
        claimError: errHint || (err instanceof Error ? err.message : '目标主机离线或不可达'),
      })
    }
  }, [applyAuthView])

  useEffect(() => {
    let active = true
    const token = pendingInitialToken ?? stripPairParam()
    if (token) {
      pendingInitialToken = token
      void claimPairTokenOnce(token, fleet.activeBaseUrl)
        .then(res => {
          pendingInitialToken = null
          if (!active) return
          appliedKeyRef.current = res.fleetKey
          applyAuthView(res.auth)
        })
        .catch(err => {
          pendingInitialToken = null
          if (!active) return
          void recheck(err instanceof Error ? err.message : '配对链接已失效或已过期', fleet.activeKey)
        })
    } else if (appliedKeyRef.current !== fleet.activeKey) {
      setState(prev => ({ ...prev, checking: true, claimError: '' }))
      void recheck('', fleet.activeKey)
    }
    return () => { active = false }
  }, [applyAuthView, fleet.activeBaseUrl, fleet.activeKey, recheck])

  useEffect(() => {
    const onHash = () => {
      const token = stripPairParam()
      if (!token) return
      pendingInitialToken = token
      void claimPairTokenOnce(token, getFleetSnapshot().activeBaseUrl)
        .then(res => { pendingInitialToken = null; appliedKeyRef.current = res.fleetKey; applyAuthView(res.auth) })
        .catch(err => { pendingInitialToken = null; void recheck(err instanceof Error ? err.message : '配对链接已失效或已过期', getFleetSnapshot().activeKey) })
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [applyAuthView, recheck])

  const claimWithPin = useCallback(async (pin: string, deviceName?: string) => {
    const cleanPin = pin.replace(/\D+/g, '').slice(0, 6)
    if (cleanPin.length !== 6) { setState(prev => ({ ...prev, claimError: '请输入 6 位数字配对码' })); return }
    setState(prev => ({ ...prev, claiming: true, claimError: '' }))
    try {
      const snap = getFleetSnapshot()
      const res = await api.claimMobilePair({ pin: cleanPin, ...(deviceName?.trim() ? { deviceName: deviceName.trim() } : {}) })
      const out = await resolveClaimOutcome(res, snap.activeBaseUrl)
      appliedKeyRef.current = out.fleetKey
      applyAuthView(out.auth)
    } catch (err) {
      setState(prev => ({ ...prev, claiming: false, locked: true, claimError: err instanceof Error ? err.message : '配对失败，请确认配对码' }))
    }
  }, [applyAuthView])

  const claimWithPairUrl = useCallback(async (rawInput: string, deviceName?: string) => {
    const parsed = parsePairInput(rawInput)
    if (!parsed?.token) { setState(prev => ({ ...prev, claimError: '请粘贴包含 #pair= 或 ?pair= 的完整配对链接' })); return }
    setState(prev => ({ ...prev, claiming: true, claimError: '' }))
    try {
      const res = await api.claimRemotePairAt(
        parsed.baseUrl,
        { token: parsed.token, ...(deviceName?.trim() ? { deviceName: deviceName.trim() } : {}) },
        parsed.e2eKey ? { nodeId: parsed.nodeId, e2eKey: parsed.e2eKey } : undefined,
      )
      const out = await resolveClaimOutcome(res, parsed.baseUrl, parsed.via, parsed.e2eKey)
      appliedKeyRef.current = out.fleetKey
      applyAuthView(out.auth)
    } catch (err) {
      setState(prev => ({ ...prev, claiming: false, claimError: err instanceof Error ? err.message : '配对链接无效或已过期' }))
    }
  }, [applyAuthView])

  const selectRelayNode = useCallback((nodeId: string) => {
    appliedKeyRef.current = null
    setRelayTargetNode(nodeId)
  }, [])

  const logout = useCallback(async () => {
    pendingInitialToken = null
    try { await api.logoutMobile() } catch { /* ignore */ }
    clearActiveSessionToken()
    setState(prev => ({ ...prev, locked: !prev.isLoopback, deviceId: undefined, deviceName: undefined, claimError: '' }))
    if (state.isLoopback) void recheck()
  }, [recheck, state.isLoopback])

  return { ...state, fleet, claimWithPin, claimWithPairUrl, selectRelayNode, logout, recheck }
}
