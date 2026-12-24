import { ChevronDown, Search, Star } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { recordRecentModel, toggleFavoriteModel, useUiPrefs } from '../../lib/ui-prefs'
import type { ProviderSummary, RoutingPoolSummary } from '../../types'
import {
  buildModelPickerSections,
  resolveModelTriggerDisplay,
  type ModelPickerItem,
  type ModelPickerValueMode,
} from './model-picker-menu'

export function ModelPickerPopover(props: {
  readonly value: string
  readonly onChange: (nextValue: string) => void
  readonly providers: readonly ProviderSummary[]
  readonly pools?: readonly RoutingPoolSummary[]
  readonly nativeModels?: readonly string[]
  readonly excludeValue?: string
  readonly emptyLabel?: string
  readonly disabled?: boolean
  readonly placement?: 'down' | 'up'
  readonly allowCustomInput?: boolean
  readonly valueMode?: ModelPickerValueMode
  readonly testId?: string
  readonly ariaLabel?: string
}) {
  const { prefs } = useUiPrefs()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [activeIdx, setActiveIdx] = useState(0)
  const [expandedProviders, setExpandedProviders] = useState<ReadonlySet<string>>(() => new Set())
  const wrapRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)

  const valueMode = props.valueMode ?? 'pair'
  const emptyLabel = props.emptyLabel ?? '未指定'

  const sections = useMemo(() => buildModelPickerSections({
    providers: props.providers,
    pools: props.pools,
    nativeModels: props.nativeModels,
    currentValue: props.value,
    excludeValue: props.excludeValue,
    emptyLabel: props.emptyLabel,
    query,
    favoriteModels: prefs.favoriteModels,
    recentModels: prefs.recentModels,
    disabledModels: prefs.disabledModels,
    expandedProviders,
    allowCustomInput: props.allowCustomInput,
    valueMode,
  }), [
    props.providers, props.pools, props.nativeModels, props.value, props.excludeValue,
    props.emptyLabel, props.allowCustomInput, query, prefs.favoriteModels,
    prefs.recentModels, prefs.disabledModels, expandedProviders, valueMode,
  ])

  const flatItems = useMemo(() => sections.flatMap(sec => sec.items), [sections])
  const triggerDisplay = useMemo(
    () => resolveModelTriggerDisplay(props.value, props.providers, props.pools, emptyLabel, valueMode),
    [props.value, props.providers, props.pools, emptyLabel, valueMode],
  )

  useEffect(() => {
    if (!open) return
    const raf = window.requestAnimationFrame(() => searchRef.current?.focus())
    const onDoc = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) { setOpen(false); setQuery('') }
    }
    document.addEventListener('mousedown', onDoc)
    return () => {
      window.cancelAnimationFrame(raf)
      document.removeEventListener('mousedown', onDoc)
    }
  }, [open])

  useEffect(() => {
    setActiveIdx(0)
  }, [query, open])

  const closeAndFocus = () => {
    setOpen(false)
    setQuery('')
    triggerRef.current?.focus({ preventScroll: true })
  }

  const pickItem = (item: ModelPickerItem) => {
    if (item.prefKey && !item.isCustom) recordRecentModel(item.prefKey)
    props.onChange(item.value)
    closeAndFocus()
  }

  const handlePopoverKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      e.nativeEvent.stopPropagation()
      e.nativeEvent.stopImmediatePropagation?.()
      closeAndFocus()
    }
  }

  const onSearchKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      e.nativeEvent.stopPropagation()
      e.nativeEvent.stopImmediatePropagation?.()
      closeAndFocus()
      return
    }
    if (!flatItems.length) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActiveIdx(i => (i + 1) % flatItems.length)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveIdx(i => (i - 1 + flatItems.length) % flatItems.length)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const hit = flatItems[Math.min(activeIdx, flatItems.length - 1)]
      if (hit) pickItem(hit)
    }
  }

  const expandProvider = (providerId: string) => {
    setExpandedProviders(prev => {
      const next = new Set(prev)
      next.add(providerId)
      return next
    })
  }

  let runningIdx = 0
  return (
    <div ref={wrapRef} className="mp-anchor">
      <button
        ref={triggerRef}
        type="button"
        className={`mp-trigger${open ? ' is-open' : ''}`}
        data-testid={props.testId}
        aria-label={props.ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={props.disabled}
        onClick={() => setOpen(v => !v)}
      >
        <span className="mp-trigger-main">{triggerDisplay.main}</span>
        {triggerDisplay.sub && <span className="mp-trigger-sub">{triggerDisplay.sub}</span>}
        <ChevronDown size={12} aria-hidden="true" />
      </button>

      {open && (
        <div
          className={`mp-popover${props.placement === 'up' ? ' is-up' : ''}`}
          role="listbox"
          aria-label={props.ariaLabel ?? '选择模型'}
          onKeyDown={handlePopoverKeyDown}
        >
          <div className="mp-search-wrap">
            <Search size={12} aria-hidden="true" />
            <input
              ref={searchRef}
              type="text"
              className="mp-search-input"
              placeholder="搜索模型、接口或协议…"
              aria-label="搜索模型"
              value={query}
              onChange={e => setQuery(e.target.value)}
              onKeyDown={onSearchKeyDown}
            />
          </div>
          <div className="mp-list">
            {sections.length === 0 ? (
              <div className="mp-empty">未找到匹配的模型</div>
            ) : sections.map(sec => (
              <div key={sec.id} className="mp-sec">
                <div className="mp-sec-head">{sec.label}</div>
                {sec.items.map(item => {
                  const idx = runningIdx++
                  const selected = item.value === props.value
                  const active = idx === activeIdx
                  const showStar = Boolean(item.prefKey && !item.isCustom && item.sourceKind !== 'default')
                  return (
                    <div
                      key={`${sec.id}::${item.prefKey || item.value || 'empty'}`}
                      className={`mp-row${active ? ' is-active' : ''}${selected ? ' is-selected' : ''}`}
                      onMouseEnter={() => setActiveIdx(idx)}
                    >
                      <button
                        type="button"
                        role="option"
                        aria-selected={selected}
                        data-testid={`mp-opt-${item.value || 'default'}`}
                        className="mp-opt-btn"
                        onClick={() => pickItem(item)}
                      >
                        <span className="mp-opt-main">{item.label}</span>
                        {item.subLabel && <span className="mp-opt-sub">{item.subLabel}</span>}
                      </button>
                      {showStar && (
                        <button
                          type="button"
                          className={`mp-star-btn${item.favorite ? ' is-fav' : ''}`}
                          aria-label={item.favorite ? '取消收藏' : '收藏模型'}
                          aria-pressed={item.favorite}
                          onClick={e => {
                            e.stopPropagation()
                            toggleFavoriteModel(item.prefKey)
                          }}
                        >
                          <Star size={12} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  )
                })}
                {sec.hiddenCount > 0 && sec.providerId && (
                  <button
                    type="button"
                    className="mp-more-btn"
                    onClick={() => expandProvider(sec.providerId!)}
                  >
                    展开其余 {sec.hiddenCount} 个模型 ›
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
