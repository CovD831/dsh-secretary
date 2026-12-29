/** 全覆盖设置工作台：分组导航 + 标题正文齐平 + 左上返回与 Esc 退出。 */
import {
  Activity, ArrowLeft, BookOpen, Cpu, FolderGit2, Hand, Lock,
  Plug, Search, Settings, Shield, SlidersHorizontal, Smartphone, Sparkles, UserCog, X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { canShowRecipesTab, listPendingAgentDraftWorkflows } from '../../lib/calm-surface'
import { consumeGovSection, consumeGovSubTab, normalizeGovSection, type GovSectionId } from '../../lib/gov-deep-link'
import {
  findSettingsSection, resolveInitialSection, searchSettingsCatalog,
  SETTINGS_NAV_GROUPS, SETTINGS_PRIMARY_SECTIONS, type SettingsSearchHit,
} from '../../lib/settings-catalog'
import type { AppSettings, HarnessProbe, ProviderSummary, WorkflowRecipe } from '../../types'
import { GovernanceSectionContent } from './GovernanceSectionContent'

export type GovTabId = 'recipes' | 'modules' | 'connectors' | 'memory' | 'settings'

const LEGACY_TAB_LABELS: Record<GovTabId, string> = {
  memory: '记忆', modules: '护栏与习惯', recipes: '工作流配方', connectors: '连接器', settings: '模型与仓库',
}

const SECTION_ICONS: Record<GovSectionId, React.ReactNode> = {
  general: <Settings size={14} />, appearance: <Settings size={14} />, interaction: <Settings size={14} />,
  personalization: <UserCog size={14} />, routing: <SlidersHorizontal size={14} />, harnesses: <Cpu size={14} />,
  compaction: <SlidersHorizontal size={14} />, workspaces: <FolderGit2 size={14} />, connectors: <Plug size={14} />,
  vault: <Lock size={14} />, skills: <Sparkles size={14} />, recipes: <Activity size={14} />,
  permissions: <Hand size={14} />, memory: <BookOpen size={14} />, modules: <Shield size={14} />,
  remote: <Smartphone size={14} />, ops: <Activity size={14} />,
}

const escapeAttr = (v: string) =>
  typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(v) : v.replace(/["\\]/g, '\\$&')

export function GovernanceModal(props: {
  readonly initialTab: GovTabId; readonly advancedMode?: boolean; readonly onToggleAdvanced?: () => void
  readonly defaultExpandAdvanced?: boolean; readonly focusBadgeCount?: number
  readonly settings: AppSettings; readonly providers: readonly ProviderSummary[]; readonly harnesses: readonly HarnessProbe[]
  readonly workflows: readonly WorkflowRecipe[]; readonly draftRecipe?: WorkflowRecipe | null
  readonly onConsumeDraft: () => void; readonly onStartedWorkflow: () => void; readonly onClose: () => void; readonly onRefresh: () => void
}) {
  const [initState] = useState(() => {
    const deep = consumeGovSection(), subModules = consumeGovSubTab('modules'), subConnectors = consumeGovSubTab('connectors'), subSettings = consumeGovSubTab('settings')
    const section = normalizeGovSection(resolveInitialSection(props.initialTab, { explicit: deep?.section, subModules, subConnectors, subSettings }))
    return { section, subConnectors, highlightId: deep?.highlightSettingId }
  })

  const pendingDraftCount = listPendingAgentDraftWorkflows(props.workflows).length
  const [section, setSection] = useState<GovSectionId>(initState.section)
  const [subConnectors, setSubConnectors] = useState<'connectors' | 'mcp' | 'accounts' | 'im-monitor' | undefined>(
    () => initState.subConnectors ?? (initState.highlightId === 'ops-inbound-signals' ? 'im-monitor' : undefined),
  )
  const [subSkills, setSubSkills] = useState<'skills' | 'mcp' | undefined>(
    () => (initState.subConnectors === 'mcp' ? 'mcp' : undefined),
  )
  const [msg, setMsg] = useState('')
  const [query, setQuery] = useState('')
  const [activeHitIdx, setActiveHitIdx] = useState(0)
  const [highlightReq, setHighlightReq] = useState<{ readonly id: string; readonly seq: number } | null>(
    () => (initState.highlightId ? { id: initState.highlightId, seq: 1 } : null),
  )

  const onCloseRef = useRef(props.onClose)
  onCloseRef.current = props.onClose
  const queryRef = useRef(query)
  queryRef.current = query
  const openerRef = useRef<HTMLElement | null>(typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const mainBodyRef = useRef<HTMLDivElement>(null)
  const highlightGenRef = useRef(0)
  const highlightSeqRef = useRef(initState.highlightId ? 1 : 0)
  const highlightTimerRef = useRef<number | null>(null)
  const highlightedElRef = useRef<HTMLElement | null>(null)

  const showRecipes = canShowRecipesTab(props.advancedMode, section === 'ops' ? 'recipes' : 'settings', props.workflows)
  const activeMeta = findSettingsSection(section)
  const searchHits = useMemo(() => searchSettingsCatalog(query, { includeRecipes: showRecipes }), [query, showRecipes])

  const clearHighlight = useCallback(() => {
    highlightGenRef.current += 1
    if (highlightTimerRef.current !== null) { window.clearTimeout(highlightTimerRef.current); highlightTimerRef.current = null }
    if (highlightedElRef.current) { highlightedElRef.current.classList.remove('is-search-hit'); highlightedElRef.current = null }
  }, [])

  useEffect(() => { setMsg('') }, [section])
  useEffect(() => { setActiveHitIdx(0) }, [query])
  useEffect(() => () => clearHighlight(), [clearHighlight])
  useEffect(() => () => {
    const el = openerRef.current; if (!el?.isConnected) return
    el.focus({ preventScroll: true })
    window.setTimeout(() => { if (el.isConnected && (!document.activeElement || document.activeElement === document.body)) el.focus({ preventScroll: true }) }, 0)
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return
      if (e.key === 'Escape') {
        if (typeof document !== 'undefined' && document.querySelectorAll('.modal-backdrop').length > 0) return
        e.preventDefault()
        if (queryRef.current.trim()) { setQuery(''); setActiveHitIdx(0); return }
        onCloseRef.current()
        return
      }
      if (e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const el = e.target
        const inEditable = el instanceof HTMLElement && (
          el.isContentEditable
          || el.matches('input, textarea, select, [contenteditable]:not([contenteditable="false"])')
          || Boolean(el.closest('[contenteditable]:not([contenteditable="false"])'))
        )
        if (!inEditable) { e.preventDefault(); searchInputRef.current?.focus(); searchInputRef.current?.select() }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  useEffect(() => {
    if (!highlightReq) return
    clearHighlight()
    const gen = highlightGenRef.current
    const rafId = window.requestAnimationFrame(() => {
      if (gen !== highlightGenRef.current || !mainBodyRef.current) return
      const target = mainBodyRef.current.querySelector<HTMLElement>(`[data-setting-id="${escapeAttr(highlightReq.id)}"]`)
      if (!target) return
      target.scrollIntoView?.({ block: 'center' })
      target.classList.add('is-search-hit')
      highlightedElRef.current = target
      const focusable = target.matches('input, select, textarea, button') ? target : target.querySelector<HTMLElement>('input, select, textarea, button')
      focusable?.focus({ preventScroll: true })
      highlightTimerRef.current = window.setTimeout(() => {
        if (gen !== highlightGenRef.current) return
        target.classList.remove('is-search-hit')
        if (highlightedElRef.current === target) highlightedElRef.current = null
        highlightTimerRef.current = null
      }, 2000)
    })
    return () => window.cancelAnimationFrame(rafId)
  }, [highlightReq, section, clearHighlight])

  const selectSection = useCallback((next: GovSectionId, highlightSettingId?: string) => {
    const norm = normalizeGovSection(next)
    clearHighlight()
    setSection(norm)
    if (norm === 'connectors' && highlightSettingId === 'connectors-panel') setSubConnectors('connectors')
    if (norm === 'skills') {
      if (highlightSettingId === 'mcp-servers-panel') setSubSkills('mcp')
      else if (highlightSettingId === 'skills-panel') setSubSkills('skills')
    }
    if (highlightSettingId) { highlightSeqRef.current += 1; setHighlightReq({ id: highlightSettingId, seq: highlightSeqRef.current }) }
    else setHighlightReq(null)
  }, [clearHighlight])

  const pickSearchHit = (hit: SettingsSearchHit) => {
    setQuery(''); setActiveHitIdx(0); selectSection(hit.sectionId, hit.id)
  }

  const onSearchKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (!searchHits.length) return
    if (e.key === 'ArrowDown') { e.preventDefault(); setActiveHitIdx(i => (i + 1) % searchHits.length) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActiveHitIdx(i => (i - 1 + searchHits.length) % searchHits.length) }
    else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault()
      const hit = searchHits[Math.min(activeHitIdx, searchHits.length - 1)]
      if (hit) pickSearchHit(hit)
    }
  }

  const hasQuery = query.trim().length > 0
  const isWideContent = section === 'connectors' || section === 'memory' || section === 'ops' || section === 'skills'
  const activeHighlightId = highlightReq?.id ?? initState.highlightId
  const expandCompaction = Boolean(activeHighlightId && (activeHighlightId.startsWith('compaction-') || activeHighlightId.startsWith('review-')))
  const frozenOpen = props.initialTab === 'recipes' || pendingDraftCount > 0 || activeHighlightId === 'recipes-panel' || activeHighlightId === 'ops-interconnect'
  const renderNavBtn = (item: (typeof SETTINGS_PRIMARY_SECTIONS)[number]) => (
    <button key={item.id} type="button" data-testid={`gov-nav-${item.id}`}
      aria-current={section === item.id ? 'page' : undefined}
      className={`gov-nav-item${section === item.id ? ' is-active' : ''}`}
      onClick={() => selectSection(item.id)}>
      {SECTION_ICONS[item.id]}
      <span className="gov-nav-item-label">{item.label}</span>
      {item.id === 'ops' && pendingDraftCount > 0 && (
        <span className="pill pill-brass tabular">{pendingDraftCount}</span>
      )}
    </button>
  )

  return (
    <div className="gov-page-shell" data-testid="gov-page-shell" data-legacy-tab={LEGACY_TAB_LABELS[props.initialTab]} role="dialog" aria-modal="true" aria-label="治理与配置">
      <div className="gov-workbench">
        <aside className="gov-sidebar" aria-label="设置导航">
          <button type="button" className="gov-back-btn" data-testid="gov-back-btn" onClick={props.onClose}>
            <ArrowLeft size={14} /><span>返回工作台</span>
            {(props.focusBadgeCount ?? 0) > 0 && <span className="pill pill-rust tabular">{props.focusBadgeCount}</span>}
          </button>
          <div className="gov-search-wrap">
              <Search size={13} className="gov-search-icon" aria-hidden="true" />
              <input ref={searchInputRef} type="search" className="gov-search-input" placeholder="搜索设置"
                aria-label="搜索设置" data-testid="gov-settings-search"
                value={query} onChange={e => setQuery(e.target.value)} onKeyDown={onSearchKeyDown} />
              {hasQuery && (
                <button type="button" className="gov-search-clear" aria-label="清空搜索" onClick={() => setQuery('')}>
                  <X size={12} />
                </button>
              )}
            </div>

            {hasQuery ? (
              <div className="gov-search-results" role="listbox" aria-label="设置搜索结果">
                {searchHits.length === 0 ? (
                  <div className="gov-search-empty">未找到匹配的设置项</div>
                ) : searchHits.map((hit, idx) => (
                  <button key={hit.id} type="button" role="option" aria-selected={idx === activeHitIdx}
                    className={`gov-search-item${idx === activeHitIdx ? ' is-active' : ''}`}
                    onMouseEnter={() => setActiveHitIdx(idx)} onClick={() => pickSearchHit(hit)}>
                    <span className="gov-search-item-title">{hit.title}</span>
                    <span className="gov-search-item-meta">{hit.groupLabel} · {hit.sectionLabel}</span>
                  </button>
                ))}
              </div>
            ) : (
              <nav className="gov-nav-scroll">
                {SETTINGS_NAV_GROUPS.map(grp => (
                  <div key={grp.id} className="gov-nav-group">
                    <div className="gov-nav-group-label">{grp.label}</div>
                    {SETTINGS_PRIMARY_SECTIONS.filter(s => s.navGroup === grp.id).map(renderNavBtn)}
                  </div>
                ))}
              </nav>
            )}

            {props.onToggleAdvanced && (
              <button type="button" className={`btn btn-xs${props.advancedMode ? ' btn-primary' : ' btn-ghost'}`}
                aria-pressed={Boolean(props.advancedMode)} onClick={props.onToggleAdvanced}
                title={props.advancedMode ? '高级工具已开（点击切回简洁模式）' : '当前为简洁模式（点击开启高级工具）'}>
                <SlidersHorizontal size={12} /> {props.advancedMode ? '高级工具：开' : '高级工具：关'}
              </button>
            )}
          </aside>

          <section className="gov-main">
            <header className="gov-main-head">
              <div className={`gov-main-head-inner${isWideContent ? ' is-wide-content' : ''}`}>
                <div className="gov-main-head-copy">
                  <h2 className="gov-main-title">{activeMeta.label}</h2>
                  <p className="gov-main-desc">{activeMeta.desc}</p>
                </div>
              </div>
            </header>
            <div className="gov-main-body" ref={mainBodyRef}>
              <div className={`gov-main-inner${isWideContent ? ' is-wide-content' : ''}`}>
                {msg && <div className="banner-info">{msg}</div>}
                <GovernanceSectionContent
                  section={section}
                  settings={props.settings}
                  providers={props.providers}
                  harnesses={props.harnesses}
                  workflows={props.workflows}
                  draftRecipe={props.draftRecipe}
                  subConnectors={subConnectors}
                  subSkills={subSkills}
                  expandCompaction={expandCompaction}
                  frozenOpen={frozenOpen}
                  advancedMode={props.advancedMode}
                  defaultExpandAdvanced={props.defaultExpandAdvanced}
                  onSelectSection={selectSection}
                  onMessage={setMsg}
                  onRefresh={props.onRefresh}
                  onStartedWorkflow={() => { props.onClose(); props.onStartedWorkflow() }}
                  onConsumeDraft={props.onConsumeDraft}
                />
              </div>
            </div>
          </section>
        </div>
    </div>
  )
}
