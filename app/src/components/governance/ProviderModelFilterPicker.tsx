import { useMemo, useState } from 'react'
import { isModelDisabled, setProviderDisabledModels, useUiPrefs } from '../../lib/ui-prefs'

type LiveFilterProps = {
  readonly mode: 'live'
  readonly providerId: string
  readonly models: readonly { readonly id: string; readonly name?: string }[]
}

type DraftFilterProps = {
  readonly mode: 'draft'
  readonly fetchedIds: readonly string[]
  readonly selectedCsv: string
  readonly onChangeCsv: (nextCsv: string) => void
}

function parseCsvIds(csv: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of csv.split(',')) {
    const id = part.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

export function ProviderModelFilterPicker(props: LiveFilterProps | DraftFilterProps) {
  const { prefs } = useUiPrefs()
  const [query, setQuery] = useState('')

  const items = useMemo(() => {
    if (props.mode === 'live') {
      return props.models.map(m => ({ id: m.id, label: m.name ?? m.id }))
    }
    return props.fetchedIds.map(id => ({ id, label: id }))
  }, [props])

  const allIds = useMemo(() => items.map(it => it.id), [items])

  const enabledSet = useMemo(() => {
    if (props.mode === 'live') {
      return new Set(allIds.filter(id => !isModelDisabled(prefs.disabledModels, props.providerId, id)))
    }
    return new Set(parseCsvIds(props.selectedCsv))
  }, [props, allIds, prefs.disabledModels])

  const qLower = query.trim().toLowerCase()
  const visible = useMemo(
    () => (qLower ? items.filter(it => it.id.toLowerCase().includes(qLower) || it.label.toLowerCase().includes(qLower)) : items),
    [items, qLower],
  )

  const commitEnabled = (nextSet: ReadonlySet<string>) => {
    if (props.mode === 'live') {
      setProviderDisabledModels(props.providerId, allIds, nextSet)
      return
    }
    const fetchedSet = new Set(allIds)
    const manual = parseCsvIds(props.selectedCsv).filter(id => !fetchedSet.has(id))
    const picked = allIds.filter(id => nextSet.has(id))
    props.onChangeCsv([...picked, ...manual].join(', '))
  }

  const toggleOne = (id: string) => {
    const next = new Set(enabledSet)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    commitEnabled(next)
  }

  const selectAllVisible = () => {
    const next = new Set(enabledSet)
    for (const it of visible) next.add(it.id)
    commitEnabled(next)
  }

  const clearAllVisible = () => {
    const next = new Set(enabledSet)
    for (const it of visible) next.delete(it.id)
    commitEnabled(next)
  }

  const enabledCount = allIds.filter(id => enabledSet.has(id)).length

  return (
    <div className="gov-provider-filter" data-testid={props.mode === 'live' ? `provider-filter-${props.providerId}` : 'provider-filter-draft'}>
      <div className="gov-provider-filter-bar">
        <input
          type="text"
          className="input mono"
          placeholder="筛选模型…"
          aria-label="筛选模型"
          value={query}
          onChange={e => setQuery(e.target.value)}
        />
        <span className="pill mono tabular">已启用 {enabledCount} / {allIds.length}</span>
        <button type="button" className="btn btn-ghost btn-xs" onClick={selectAllVisible}>全选</button>
        <button type="button" className="btn btn-ghost btn-xs" onClick={clearAllVisible}>全不选</button>
      </div>
      <div className="gov-provider-filter-list">
        {visible.length === 0 ? (
          <div className="mp-empty">无匹配模型</div>
        ) : visible.map(it => (
          <label key={it.id} className="gov-provider-filter-item">
            <input
              type="checkbox"
              checked={enabledSet.has(it.id)}
              onChange={() => toggleOne(it.id)}
            />
            <span className="mono">{it.label}</span>
            {it.id !== it.label && <span className="gov-provider-filter-id mono">{it.id}</span>}
          </label>
        ))}
      </div>
    </div>
  )
}
