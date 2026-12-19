import type { RulingOption } from '../../types'

export interface RulingOptionsProps {
  readonly options: readonly RulingOption[]
  readonly onSelect: (optionId: string) => void
}

export function RulingOptions({ options, onSelect }: RulingOptionsProps) {
  return (
    <div className="gov-list">
      {options.map(opt => (
        <button key={opt.id} type="button" className="task-row" onClick={() => onSelect(opt.id)}>
          <div className="task-row-head">
            <span className="gov-row-title">{opt.label}</span>
            {opt.recommended && <span className="pill pill-sage">(推荐)</span>}
          </div>
          {opt.consequence && <span className="gov-row-sub">{opt.consequence}</span>}
        </button>
      ))}
    </div>
  )
}
