/** 移动端配对鉴权生命周期：?pair= 自动认领、PIN 锁屏解锁、旧版服务端 404 降级兼容与设备登出。 */
import { useCallback, useEffect, useState } from 'react'
import { api } from '../lib/api'
import type { MobileAuthCheckView, MobileDeviceView } from '../types'

interface MobileAccessState {
  readonly checking: boolean
  readonly locked: boolean
  readonly isLoopback: boolean
  readonly mobileEnabled: boolean
  readonly deviceId?: string
  readonly deviceName?: string
  readonly claiming: boolean
  readonly claimError: string
}

const inflightTokenClaims = new Map<string, Promise<MobileAuthCheckView>>()
let pendingInitialToken: string | null = typeof window !== 'undefined' ? stripPairParam() : null

function stripPairParam(): string | null {
  const params = new URLSearchParams(window.location.search)
  const token = params.get('pair')?.trim() || null
  if (!token) return null
  params.delete('pair')
  const qs = params.toString()
  const cleanUrl = `${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash}`
  window.history.replaceState({}, '', cleanUrl)
  return token
}

function claimPairTokenOnce(token: string): Promise<MobileAuthCheckView> {
  const existing = inflightTokenClaims.get(token)
  if (existing) return existing
  const promise = api.claimMobilePair({ token })
    .then(async (res: { ok: boolean; device: MobileDeviceView }) => {
      try {
        return await api.checkMobileAuth()
      } catch {
        return {
          ok: true as const,
          isLoopback: false,
          mobileEnabled: true,
          authenticated: Boolean(res.ok),
          deviceId: res.device?.id,
          deviceName: res.device?.name,
        }
      }
    })
    .finally(() => {
      if (pendingInitialToken === token) pendingInitialToken = null
      inflightTokenClaims.delete(token)
    })
  inflightTokenClaims.set(token, promise)
  return promise
}

export function useMobileAccess() {
  const [state, setState] = useState<MobileAccessState>({
    checking: true,
    locked: false,
    isLoopback: true,
    mobileEnabled: false,
    claiming: false,
    claimError: '',
  })

  const applyAuthView = useCallback((res: MobileAuthCheckView, claimError = '') => {
    setState({
      checking: false,
      locked: !res.authenticated,
      isLoopback: res.isLoopback,
      mobileEnabled: res.mobileEnabled,
      deviceId: res.deviceId,
      deviceName: res.deviceName,
      claiming: false,
      claimError,
    })
  }, [])

  const recheck = useCallback(async (errHint = '') => {
    try {
      const res = await api.checkMobileAuth()
      applyAuthView(res, errHint)
    } catch (err) {
      const status = (err as { status?: number })?.status
      if (status === 401 || status === 403) {
        setState(prev => ({
          ...prev,
          checking: false,
          locked: true,
          isLoopback: false,
          claiming: false,
          claimError: errHint || (err instanceof Error ? err.message : '未授权访问'),
        }))
        return
      }
      setState({
        checking: false,
        locked: false,
        isLoopback: true,
        mobileEnabled: false,
        claiming: false,
        claimError: '',
      })
    }
  }, [applyAuthView])

  useEffect(() => {
    let active = true
    const token = pendingInitialToken ?? stripPairParam()
    if (token) pendingInitialToken = token

    if (token) {
      void claimPairTokenOnce(token)
        .then(res => { if (active) applyAuthView(res) })
        .catch(err => {
          if (!active) return
          const msg = err instanceof Error ? err.message : '配对链接已失效或已过期'
          void recheck(msg)
        })
    } else {
      void recheck()
    }
    return () => { active = false }
  }, [applyAuthView, recheck])

  const claimWithPin = useCallback(async (pin: string, deviceName?: string) => {
    const cleanPin = pin.replace(/\D+/g, '').slice(0, 6)
    if (cleanPin.length !== 6) {
      setState(prev => ({ ...prev, claimError: '请输入 6 位数字配对码' }))
      return
    }
    setState(prev => ({ ...prev, claiming: true, claimError: '' }))
    try {
      const res = await api.claimMobilePair({
        pin: cleanPin,
        ...(deviceName?.trim() ? { deviceName: deviceName.trim() } : {}),
      })
      try {
        const auth = await api.checkMobileAuth()
        applyAuthView(auth)
      } catch {
        setState(prev => ({
          ...prev,
          checking: false,
          locked: false,
          isLoopback: false,
          mobileEnabled: true,
          deviceId: res.device.id,
          deviceName: res.device.name,
          claiming: false,
          claimError: '',
        }))
      }
    } catch (err) {
      setState(prev => ({
        ...prev,
        claiming: false,
        locked: true,
        claimError: err instanceof Error ? err.message : '配对失败，请确认配对码',
      }))
    }
  }, [applyAuthView])

  const logout = useCallback(async () => {
    pendingInitialToken = null
    try { await api.logoutMobile() } catch { /* ignore */ }
    setState(prev => ({
      ...prev,
      locked: !prev.isLoopback,
      deviceId: undefined,
      deviceName: undefined,
      claimError: '',
    }))
    if (state.isLoopback) void recheck()
  }, [recheck, state.isLoopback])

  return { ...state, claimWithPin, logout, recheck }
}
