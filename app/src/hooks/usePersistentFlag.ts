/** 安全的 localStorage 布尔与枚举持久化 Hook。 */
import { useCallback, useState } from 'react'

export function usePersistentFlag(
  key: string,
  defaultValue: boolean | (() => boolean),
): readonly [boolean, (next: boolean | ((prev: boolean) => boolean)) => void] {
  const [value, setValue] = useState<boolean>(() => {
    try {
      const raw = window.localStorage.getItem(key)
      if (raw === 'true') return true
      if (raw === 'false') return false
    } catch { /* ignore storage errors */ }
    return typeof defaultValue === 'function' ? defaultValue() : defaultValue
  })

  const setFlag = useCallback((next: boolean | ((prev: boolean) => boolean)) => {
    setValue(prev => {
      const resolved = typeof next === 'function' ? next(prev) : next
      try {
        window.localStorage.setItem(key, String(resolved))
      } catch { /* ignore storage errors */ }
      return resolved
    })
  }, [key])

  return [value, setFlag] as const
}

export function usePersistentChoice<T extends string>(
  key: string,
  allowed: readonly T[],
  defaultValue: T,
): readonly [T, (next: T | ((prev: T) => T)) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = window.localStorage.getItem(key)
      if (raw !== null && (allowed as readonly string[]).includes(raw)) return raw as T
    } catch { /* ignore storage errors */ }
    return defaultValue
  })

  const setChoice = useCallback((next: T | ((prev: T) => T)) => {
    setValue(prev => {
      const resolved = typeof next === 'function' ? next(prev) : next
      if (!(allowed as readonly string[]).includes(resolved)) return prev
      try {
        window.localStorage.setItem(key, resolved)
      } catch { /* ignore storage errors */ }
      return resolved
    })
  }, [key, allowed])

  return [value, setChoice] as const
}
