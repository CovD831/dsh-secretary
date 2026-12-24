import { modelPrefKey } from '../../lib/ui-prefs.ts'
import type { ProviderSummary, RoutingPoolSummary } from '../../types.ts'

export type ModelPickerValueMode = 'pair' | 'bare-model'

export interface ModelPickerItem {
  readonly value: string
  readonly prefKey: string
  readonly modelId: string
  readonly label: string
  readonly subLabel: string
  readonly searchText: string
  readonly sourceKind: 'default' | 'current' | 'pool' | 'native' | 'provider' | 'custom'
  readonly favorite: boolean
  readonly isCustom?: boolean
  readonly disabled?: boolean
}

export interface ModelPickerSection {
  readonly id: string
  readonly label: string
  readonly providerId?: string
  readonly items: readonly ModelPickerItem[]
  readonly hiddenCount: number
}

export interface BuildModelPickerInput {
  readonly providers: readonly ProviderSummary[]
  readonly pools?: readonly RoutingPoolSummary[]
  readonly nativeModels?: readonly string[]
  readonly currentValue: string
  readonly excludeValue?: string
  readonly emptyLabel?: string
  readonly query?: string
  readonly favoriteModels?: readonly string[]
  readonly recentModels?: readonly string[]
  readonly disabledModels?: readonly string[]
  readonly expandedProviders?: ReadonlySet<string>
  readonly foldThreshold?: number
  readonly allowCustomInput?: boolean
  readonly valueMode?: ModelPickerValueMode
}

export function shortModelLabel(modelId: string): string {
  const parts = modelId.split('/')
  return parts[parts.length - 1] || modelId
}

export function parseModelPair(raw: string): { readonly provider: string; readonly model: string } {
  const i = raw.indexOf('::')
  if (i < 0) return { provider: '', model: raw }
  return { provider: raw.slice(0, i), model: raw.slice(i + 2) }
}

function makeItem(
  value: string,
  prefKey: string,
  modelId: string,
  label: string,
  subLabel: string,
  searchParts: readonly string[],
  sourceKind: ModelPickerItem['sourceKind'],
  favSet: ReadonlySet<string>,
  extra?: { readonly isCustom?: boolean; readonly disabled?: boolean },
): ModelPickerItem {
  return {
    value,
    prefKey,
    modelId,
    label,
    subLabel,
    searchText: searchParts.join(' ').toLowerCase(),
    sourceKind,
    favorite: prefKey !== '' && favSet.has(prefKey),
    ...(extra?.isCustom ? { isCustom: true } : {}),
    ...(extra?.disabled ? { disabled: true } : {}),
  }
}

export function buildModelPickerSections(input: BuildModelPickerInput): readonly ModelPickerSection[] {
  const valueMode = input.valueMode ?? 'pair'
  const foldThreshold = input.foldThreshold ?? 6
  const favSet = new Set(input.favoriteModels ?? [])
  const disabledSet = new Set(input.disabledModels ?? [])
  const recentKeys = (input.recentModels ?? []).slice(0, 5)
  const excludeValue = input.excludeValue ?? ''
  const currentValue = input.currentValue ?? ''
  const q = (input.query ?? '').trim()
  const qLower = q.toLowerCase()

  const poolItems: ModelPickerItem[] = []
  const nativeItems: ModelPickerItem[] = []
  const providerGroups: Array<{ readonly provider: ProviderSummary; readonly items: ModelPickerItem[] }> = []
  const byPrefKey = new Map<string, ModelPickerItem>()
  const visibleValues = new Set<string>()
  const knownModelIds = new Set<string>()

  const acceptItem = (item: ModelPickerItem, target: ModelPickerItem[]) => {
    knownModelIds.add(item.modelId)
    if (excludeValue && item.value === excludeValue) return
    if (item.disabled && item.value !== currentValue) return
    target.push(item)
    visibleValues.add(item.value)
    if (item.prefKey && !byPrefKey.has(item.prefKey)) byPrefKey.set(item.prefKey, item)
  }

  for (const pool of input.pools ?? []) {
    const pLabel = pool.name || pool.id
    for (const m of pool.models) {
      const prefKey = modelPrefKey(pool.id, m.id)
      const val = valueMode === 'bare-model' ? m.id : prefKey
      const item = makeItem(
        val, prefKey, m.id, m.name ?? m.id, `[池] ${pLabel}`,
        [m.id, m.name ?? '', pool.id, pool.name, pool.api, '池 pool'],
        'pool', favSet, { disabled: disabledSet.has(prefKey) },
      )
      acceptItem(item, poolItems)
    }
  }

  for (const m of input.nativeModels ?? []) {
    const clean = m.trim()
    if (!clean) continue
    const prefKey = modelPrefKey('', clean)
    const val = valueMode === 'bare-model' ? clean : prefKey
    const item = makeItem(
      val, prefKey, clean, clean, '客户端原生',
      [clean, '原生 native'],
      'native', favSet, { disabled: disabledSet.has(prefKey) },
    )
    acceptItem(item, nativeItems)
  }

  for (const p of input.providers) {
    const pName = p.name ?? p.id
    const items: ModelPickerItem[] = []
    for (const m of p.models) {
      const prefKey = modelPrefKey(p.id, m.id)
      const val = valueMode === 'bare-model' ? m.id : prefKey
      const item = makeItem(
        val, prefKey, m.id, m.name ?? m.id, pName,
        [m.id, m.name ?? '', p.id, pName, p.api ?? ''],
        'provider', favSet, { disabled: disabledSet.has(prefKey) },
      )
      acceptItem(item, items)
    }
    if (items.length > 0) providerGroups.push({ provider: p, items })
  }

  const synthCurrent = (): ModelPickerItem | null => {
    if (!currentValue || (excludeValue && currentValue === excludeValue) || visibleValues.has(currentValue)) return null
    const parsed = parseModelPair(currentValue)
    const prefKey = valueMode === 'bare-model' ? '' : currentValue
    const sub = parsed.provider ? parsed.provider : '当前已选'
    return makeItem(currentValue, prefKey, parsed.model, parsed.model, sub, [currentValue, parsed.provider, parsed.model, '当前'], 'current', favSet)
  }

  const orphanCurrent = synthCurrent()
  if (orphanCurrent) {
    knownModelIds.add(orphanCurrent.modelId)
    if (orphanCurrent.prefKey) byPrefKey.set(orphanCurrent.prefKey, orphanCurrent)
  }

  if (qLower) {
    const matches: ModelPickerItem[] = []
    const seenVals = new Set<string>()
    const addMatch = (item: ModelPickerItem) => {
      if (seenVals.has(item.value) || !item.searchText.includes(qLower)) return
      seenVals.add(item.value)
      matches.push(item)
    }
    if (orphanCurrent) addMatch(orphanCurrent)
    for (const item of poolItems) addMatch(item)
    for (const item of nativeItems) addMatch(item)
    for (const g of providerGroups) for (const item of g.items) addMatch(item)

    if (input.allowCustomInput && !knownModelIds.has(q)) {
      const customVal = valueMode === 'bare-model' ? q : modelPrefKey('', q)
      if (!excludeValue || customVal !== excludeValue) {
        matches.push(makeItem(customVal, '', q, `使用自定义模型 ID：${q}`, '自定义', [q], 'custom', favSet, { isCustom: true }))
      }
    }
    return matches.length > 0 ? [{ id: 'search', label: '搜索结果', items: matches, hiddenCount: 0 }] : []
  }

  const sections: ModelPickerSection[] = []
  if (input.emptyLabel !== undefined) {
    sections.push({
      id: 'default',
      label: '默认',
      items: [makeItem('', '', '', input.emptyLabel, '', [input.emptyLabel], 'default', favSet)],
      hiddenCount: 0,
    })
  }
  if (orphanCurrent) {
    sections.push({ id: 'current', label: '当前已选', items: [orphanCurrent], hiddenCount: 0 })
  }

  const favItems: ModelPickerItem[] = []
  const favShownKeys = new Set<string>()
  for (const key of favSet) {
    const hit = byPrefKey.get(key)
    if (!hit) continue
    favItems.push(hit)
    favShownKeys.add(key)
  }
  if (favItems.length > 0) sections.push({ id: 'favorites', label: '★ 收藏', items: favItems, hiddenCount: 0 })

  const recentItems: ModelPickerItem[] = []
  for (const key of recentKeys) {
    if (favShownKeys.has(key)) continue
    const hit = byPrefKey.get(key)
    if (!hit) continue
    recentItems.push(hit)
  }
  if (recentItems.length > 0) sections.push({ id: 'recent', label: '最近使用', items: recentItems, hiddenCount: 0 })

  if (poolItems.length > 0) sections.push({ id: 'pools', label: '容灾路由池', items: poolItems, hiddenCount: 0 })
  if (nativeItems.length > 0) sections.push({ id: 'native', label: '客户端原生模型', items: nativeItems, hiddenCount: 0 })

  for (const { provider, items } of providerGroups) {
    const expanded = input.expandedProviders?.has(provider.id) ?? false
    if (expanded || items.length <= foldThreshold) {
      sections.push({ id: `prov-${provider.id}`, label: provider.name ?? provider.id, providerId: provider.id, items, hiddenCount: 0 })
    } else {
      const head = items.slice(0, foldThreshold)
      const tail = items.slice(foldThreshold)
      const pinned = tail.filter(x => x.value === currentValue)
      const shown = pinned.length > 0 ? [...head, ...pinned] : head
      sections.push({
        id: `prov-${provider.id}`,
        label: provider.name ?? provider.id,
        providerId: provider.id,
        items: shown,
        hiddenCount: items.length - shown.length,
      })
    }
  }
  return sections
}

export function resolveModelTriggerDisplay(
  value: string,
  providers: readonly ProviderSummary[],
  pools: readonly RoutingPoolSummary[] | undefined,
  emptyLabel: string,
  valueMode: ModelPickerValueMode = 'pair',
): { readonly main: string; readonly sub: string } {
  if (!value) return { main: emptyLabel, sub: '' }
  if (valueMode === 'bare-model') {
    for (const pl of pools ?? []) {
      const hit = pl.models.find(m => m.id === value)
      if (hit) return { main: shortModelLabel(hit.name ?? hit.id), sub: `[池] ${pl.name || pl.id}` }
    }
    for (const p of providers) {
      const hit = p.models.find(m => m.id === value)
      if (hit) return { main: shortModelLabel(hit.name ?? hit.id), sub: p.name ?? p.id }
    }
    return { main: shortModelLabel(value), sub: '自定义' }
  }
  const { provider, model } = parseModelPair(value)
  if (!provider) return { main: shortModelLabel(model), sub: '原生' }
  const poolHit = (pools ?? []).find(pl => pl.id === provider)
  if (poolHit) {
    const mHit = poolHit.models.find(m => m.id === model)
    return { main: shortModelLabel(mHit?.name ?? model), sub: `[池] ${poolHit.name || poolHit.id}` }
  }
  const provHit = providers.find(p => p.id === provider)
  if (provHit) {
    const mHit = provHit.models.find(m => m.id === model)
    return { main: shortModelLabel(mHit?.name ?? model), sub: provHit.name ?? provHit.id }
  }
  return { main: shortModelLabel(model), sub: provider }
}
