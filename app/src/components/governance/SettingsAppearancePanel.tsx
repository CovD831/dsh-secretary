import { RotateCcw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../../lib/api'
import {
  applyUiPrefsToDom, DEFAULT_UI_PREFS, patchUiPrefs, resolveEffectiveTheme, usePrefersDark, useUiPrefs,
  type BusyFollowUpMode, type SendKeyMode, type UiAccentId, type UiChatWidth,
  type UiDensity, type UiFontScale, type UiPaletteId, type UiPrefs, type UiThemePref,
} from '../../lib/ui-prefs'
import type { AppSettings } from '../../types'
import { SegmentedControl, type SegmentedOption } from './SegmentedControl'

const THEME_OPTIONS: readonly SegmentedOption<UiThemePref>[] = [
  { value: 'dark', label: '深色' }, { value: 'light', label: '浅色' }, { value: 'system', label: '跟随系统' },
]
const PALETTE_OPTIONS: readonly SegmentedOption<UiPaletteId>[] = [
  { value: 'mist', label: <><span className="swatch-dot is-mist" aria-hidden="true" />雾蓝冷灰</> },
  { value: 'graphite', label: <><span className="swatch-dot is-graphite" aria-hidden="true" />纯粹石墨</> },
  { value: 'atelier', label: <><span className="swatch-dot is-atelier" aria-hidden="true" />胡桃书房</> },
  { value: 'terracotta', label: <><span className="swatch-dot is-terracotta" aria-hidden="true" />暖陶</> },
]
const ACCENT_OPTIONS: readonly SegmentedOption<UiAccentId>[] = [
  { value: 'mist', label: <><span className="swatch-dot is-accent-mist" aria-hidden="true" />跟随色板</> },
  { value: 'ink', label: <><span className="swatch-dot is-accent-ink" aria-hidden="true" />纯墨</> },
  { value: 'sage', label: <><span className="swatch-dot is-accent-sage" aria-hidden="true" />松针绿</> },
  { value: 'slate', label: <><span className="swatch-dot is-accent-slate" aria-hidden="true" />静墨蓝</> },
  { value: 'brass', label: <><span className="swatch-dot is-accent-brass" aria-hidden="true" />暖琥珀</> },
  { value: 'rust', label: <><span className="swatch-dot is-accent-rust" aria-hidden="true" />陶土红</> },
]
const FONT_OPTIONS: readonly SegmentedOption<UiFontScale>[] = [
  { value: 'sm', label: '紧凑' }, { value: 'md', label: '标准' }, { value: 'lg', label: '舒展' },
]
const DENSITY_OPTIONS: readonly SegmentedOption<UiDensity>[] = [
  { value: 'comfortable', label: '舒适' }, { value: 'compact', label: '紧凑' },
]
const WIDTH_OPTIONS: readonly SegmentedOption<UiChatWidth>[] = [
  { value: 'standard', label: '标准 720px' }, { value: 'wide', label: '宽幅 900px' },
]
const SEND_KEY_OPTIONS: readonly SegmentedOption<SendKeyMode>[] = [
  { value: 'enter', label: 'Enter 发送', title: '按 Enter 直接发送' },
  { value: 'mod-enter-multiline', label: '多行 ⌘Enter', title: '多行内容时用 ⌘Enter 发送' },
  { value: 'mod-enter', label: '总是 ⌘Enter', title: '总是用 ⌘Enter 发送' },
]
const FOLLOW_UP_OPTIONS: readonly SegmentedOption<BusyFollowUpMode>[] = [
  { value: 'steer', label: '立即插队' }, { value: 'queue', label: '排入下一轮队列' },
]
const BRIEFING_OPTIONS: readonly SegmentedOption<'auto' | 'receipt'>[] = [
  { value: 'auto', label: '主动汇报', title: '总秘主动大白话汇报' },
  { value: 'receipt', label: '仅展示回执', title: '仅在右侧工坊与交付条展示回执' },
]

function PrefRow(props: { readonly id: string; readonly title: string; readonly desc: string; readonly asLabel?: boolean; readonly children: React.ReactNode }) {
  const inner = (
    <>
      <div className="gov-pref-copy">
        <div className="gov-pref-title">{props.title}</div>
        <div className="gov-pref-desc">{props.desc}</div>
      </div>
      <div className="gov-pref-ctrl">{props.children}</div>
    </>
  )
  return props.asLabel
    ? <label className="gov-pref-row" data-setting-id={props.id}>{inner}</label>
    : <div className="gov-pref-row" data-setting-id={props.id}>{inner}</div>
}

export function SettingsAppearancePanel(props: {
  readonly mode?: 'all' | 'appearance' | 'interaction'
  readonly settings: AppSettings
  readonly onMessage: (msg: string) => void
  readonly onRefresh: () => void
}) {
  const mode = props.mode ?? 'all'
  const { prefs } = useUiPrefs()
  const prefersDark = usePrefersDark()
  const [briefingMode, setBriefingMode] = useState<'auto' | 'receipt'>(props.settings.briefingMode ?? 'auto')
  const [savingBriefing, setSavingBriefing] = useState(false)

  useEffect(() => { setBriefingMode(props.settings.briefingMode ?? 'auto') }, [props.settings.briefingMode])

  const update = (patch: Partial<UiPrefs>) => {
    const next = patchUiPrefs(patch)
    applyUiPrefsToDom(next, resolveEffectiveTheme(next.themeMode, prefersDark))
  }

  const resetAppearance = () => {
    update({
      themeMode: DEFAULT_UI_PREFS.themeMode, palette: DEFAULT_UI_PREFS.palette, accent: DEFAULT_UI_PREFS.accent,
      uiFontScale: DEFAULT_UI_PREFS.uiFontScale, codeFontScale: DEFAULT_UI_PREFS.codeFontScale,
      density: DEFAULT_UI_PREFS.density, chatWidth: DEFAULT_UI_PREFS.chatWidth,
    })
    props.onMessage('已恢复默认外观设置')
  }

  const saveBriefingMode = async (next: 'auto' | 'receipt') => {
    setBriefingMode(next)
    setSavingBriefing(true)
    props.onMessage('')
    try {
      await api.patchSettings({ briefingMode: next })
      props.onMessage(next === 'auto' ? '已切换为总秘主动大白话汇报' : '已切换为仅在右侧工坊与交付条展示回执')
      props.onRefresh()
    } catch (e) {
      setBriefingMode(props.settings.briefingMode ?? 'auto')
      props.onMessage(e instanceof Error ? e.message : String(e))
    } finally {
      setSavingBriefing(false)
    }
  }

  const showAppearance = mode === 'all' || mode === 'appearance'
  const showInteraction = mode === 'all' || mode === 'interaction'

  const appearanceBlock = (
    <div className="gov-pref-list">
      <PrefRow id="appearance-theme" title="明暗模式" desc="暗色、浅色或跟随系统">
        <SegmentedControl testId="pref-theme" ariaLabel="明暗模式"
          options={THEME_OPTIONS} value={prefs.themeMode} onChange={v => update({ themeMode: v })} />
      </PrefRow>

      <PrefRow id="appearance-palette" title="界面色板" desc="默认雾蓝冷灰，全色板达 WCAG AA">
        <SegmentedControl testId="pref-palette" ariaLabel="界面色板"
          options={PALETTE_OPTIONS} value={prefs.palette} onChange={v => update({ palette: v })} />
      </PrefRow>

      <PrefRow id="appearance-accent" title="强调色" desc="用于主操作按钮与聚焦态">
        <SegmentedControl testId="pref-accent" ariaLabel="强调色"
          options={ACCENT_OPTIONS} value={prefs.accent} onChange={v => update({ accent: v })} />
      </PrefRow>

      <PrefRow id="appearance-font" title="字号比例" desc="对话正文与代码输出字号">
        <div className="gov-seg-stack">
          <div className="gov-seg-labeled">
            <span className="gov-seg-label">界面</span>
            <SegmentedControl size="xs" testId="pref-ui-size" ariaLabel="界面字号"
              options={FONT_OPTIONS} value={prefs.uiFontScale} onChange={v => update({ uiFontScale: v })} />
          </div>
          <div className="gov-seg-labeled">
            <span className="gov-seg-label">代码</span>
            <SegmentedControl size="xs" testId="pref-code-size" ariaLabel="代码与终端字号"
              options={FONT_OPTIONS} value={prefs.codeFontScale} onChange={v => update({ codeFontScale: v })} />
          </div>
        </div>
      </PrefRow>

      <PrefRow id="appearance-layout" title="密度与对话列宽" desc="调整控件行高与阅读列宽">
        <div className="gov-seg-stack">
          <div className="gov-seg-labeled">
            <span className="gov-seg-label">密度</span>
            <SegmentedControl size="xs" testId="pref-density" ariaLabel="界面密度"
              options={DENSITY_OPTIONS} value={prefs.density} onChange={v => update({ density: v })} />
          </div>
          <div className="gov-seg-labeled">
            <span className="gov-seg-label">列宽</span>
            <SegmentedControl size="xs" testId="pref-chat-width" ariaLabel="对话列宽"
              options={WIDTH_OPTIONS} value={prefs.chatWidth} onChange={v => update({ chatWidth: v })} />
          </div>
          <button type="button" className="btn btn-ghost btn-xs" onClick={resetAppearance}>
            <RotateCcw size={12} /> 恢复默认外观
          </button>
        </div>
      </PrefRow>
    </div>
  )

  const interactionBlock = (
    <div className="gov-pref-list">
      <PrefRow id="interaction-sendkey" title="发送快捷键" desc="Shift+Enter 换行，可切换发送键">
        <SegmentedControl size="xs" testId="pref-send-key" ariaLabel="发送快捷键"
          options={SEND_KEY_OPTIONS} value={prefs.sendKey} onChange={v => update({ sendKey: v })} />
      </PrefRow>

      <PrefRow id="interaction-followup" title="运行中跟进策略" desc="输出期间新消息插队或排队">
        <SegmentedControl testId="pref-followup" ariaLabel="运行中跟进策略"
          options={FOLLOW_UP_OPTIONS} value={prefs.busyFollowUp} onChange={v => update({ busyFollowUp: v })} />
      </PrefRow>

      <PrefRow id="interaction-tools" title="工具与思考展示" desc="默认展开或折叠工具调用明细" asLabel>
        <input type="checkbox" data-testid="pref-expand-tools" checked={prefs.expandToolsByDefault}
          onChange={e => update({ expandToolsByDefault: e.target.checked })} />
      </PrefRow>

      <PrefRow id="interaction-telemetry" title="输入框上下文水位" desc="展示会话用量与缓存命中率" asLabel>
        <input type="checkbox" data-testid="pref-context-telemetry" checked={prefs.showContextTelemetry}
          onChange={e => update({ showContextTelemetry: e.target.checked })} />
      </PrefRow>

      <PrefRow id="interaction-briefing" title="子任务完工汇报" desc="完工后总秘主述或仅展示回执">
        <SegmentedControl size="xs" testId="pref-briefing-mode" ariaLabel="子任务完工汇报方式"
          disabled={savingBriefing} options={BRIEFING_OPTIONS} value={briefingMode}
          onChange={v => void saveBriefingMode(v)} />
      </PrefRow>
    </div>
  )

  if (showAppearance && !showInteraction) return appearanceBlock
  if (showInteraction && !showAppearance) return interactionBlock
  return (
    <div className="gov-section">
      <section className="gov-section">
        <div className="gov-section-head"><h3 className="gov-section-title">外观与排版</h3></div>
        {appearanceBlock}
      </section>
      <section className="gov-section">
        <div className="gov-section-head"><h3 className="gov-section-title">对话与输入</h3></div>
        {interactionBlock}
      </section>
    </div>
  )
}
