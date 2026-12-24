import { useRef, type KeyboardEvent, type ReactNode } from 'react'

export interface SegmentedOption<T extends string> {
  readonly value: T
  readonly label: ReactNode
  readonly title?: string
  readonly testId?: string
}

export function SegmentedControl<T extends string>(props: {
  readonly options: readonly SegmentedOption<T>[]
  readonly value: T
  readonly onChange: (next: T) => void
  readonly ariaLabel: string
  readonly size?: 'sm' | 'xs'
  readonly disabled?: boolean
  readonly testId?: string
}) {
  const btnRefs = useRef<Array<HTMLButtonElement | null>>([])
  const activeIdx = props.options.findIndex(o => o.value === props.value)
  const focusIdx = activeIdx >= 0 ? activeIdx : 0

  const handleKeyDown = (e: KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (props.disabled || props.options.length === 0) return
    const last = props.options.length - 1
    let nextIdx = -1
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') nextIdx = idx >= last ? 0 : idx + 1
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') nextIdx = idx <= 0 ? last : idx - 1
    else if (e.key === 'Home') nextIdx = 0
    else if (e.key === 'End') nextIdx = last
    if (nextIdx < 0) return
    e.preventDefault()
    const nextOpt = props.options[nextIdx]
    if (!nextOpt) return
    btnRefs.current[nextIdx]?.focus()
    if (nextOpt.value !== props.value) props.onChange(nextOpt.value)
  }

  return (
    <div
      className={`gov-seg${props.size === 'xs' ? ' gov-seg-xs' : ''}`}
      role="radiogroup"
      aria-label={props.ariaLabel}
      data-testid={props.testId}
    >
      {props.options.map((opt, idx) => {
        const active = opt.value === props.value
        const tid = opt.testId ?? (props.testId ? `${props.testId}-${opt.value || 'default'}` : undefined)
        return (
          <button
            key={opt.value}
            ref={el => { btnRefs.current[idx] = el }}
            type="button"
            role="radio"
            aria-checked={active}
            tabIndex={idx === focusIdx ? 0 : -1}
            disabled={props.disabled}
            title={opt.title}
            data-testid={tid}
            className={`gov-seg-btn${active ? ' is-active' : ''}`}
            onKeyDown={e => handleKeyDown(e, idx)}
            onClick={() => { if (!props.disabled && opt.value !== props.value) props.onChange(opt.value) }}
          >
            {opt.label}
          </button>
        )
      })}
    </div>
  )
}
