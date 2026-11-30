/** DSH 私人秘书像素办公室设计令牌（严格遵守 DESIGN.md 与 46 色 FROZEN_PALETTE 契约）。 */
import type { CSSProperties, ReactNode } from 'react'
import type { StatusKind } from './catalog.ts'
import { OFFICE_THEME } from './office-api.tsx'

export const PIXEL_UI_FONT = "'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', system-ui, -apple-system, sans-serif"
export const PIXEL_MONO_FONT = 'ui-monospace, SFMono-Regular, Menlo, monospace'

export const DS = {
  space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 24 },
  radius: { sm: 5, md: 6, lg: 8, xl: 10 },
  controlH: { sm: 28, md: 34 },
  font: { title: 17, dialog: 16, section: 14, body: 13, mono: 12.5, caption: 12 },
} as const

export type ButtonVariant = 'wood' | 'active' | 'gold' | 'approve' | 'warn' | 'danger' | 'parchment' | 'ghost'
export type ButtonSize = 'md' | 'sm'
export type BannerTone = 'info' | 'ok' | 'warn' | 'error'

interface VariantTokens {
  readonly bg: string; readonly bot: string; readonly border: string
  readonly color: string; readonly bold?: boolean; readonly flat?: boolean
}

const BTN_TOKENS: Record<ButtonVariant, VariantTokens> = {
  wood: { bg: OFFICE_THEME.woodDark, bot: OFFICE_THEME.outline, border: OFFICE_THEME.woodMid, color: OFFICE_THEME.inkCream },
  active: { bg: '#3A2E28', bot: OFFICE_THEME.outline, border: OFFICE_THEME.borderGold, color: OFFICE_THEME.inkCream, bold: true },
  gold: { bg: OFFICE_THEME.borderGold, bot: OFFICE_THEME.woodMid, border: OFFICE_THEME.woodWarm, color: OFFICE_THEME.inkDark, bold: true },
  approve: { bg: OFFICE_THEME.done, bot: '#247A42', border: '#247A42', color: OFFICE_THEME.inkDark, bold: true },
  warn: { bg: OFFICE_THEME.stuck, bot: '#A86A17', border: '#A86A17', color: OFFICE_THEME.inkDark, bold: true },
  danger: { bg: '#9E2F2C', bot: OFFICE_THEME.outline, border: OFFICE_THEME.needsDecision, color: OFFICE_THEME.inkCream, bold: true },
  parchment: { bg: OFFICE_THEME.parchment, bot: '#9C8069', border: OFFICE_THEME.woodMid, color: OFFICE_THEME.inkDark, bold: true },
  ghost: { bg: 'transparent', bot: OFFICE_THEME.outline, border: OFFICE_THEME.borderWood, color: OFFICE_THEME.parchment, flat: true },
}

export function PixelUiStyles() {
  return (
    <style>{`
      .dsh-px-btn, .dsh-chip, .dsh-tab { transition: background-color 120ms ease, border-color 120ms ease, filter 120ms ease, transform 80ms ease; }
      .dsh-px-btn:hover:not(:disabled) { filter: brightness(1.09); }
      .dsh-px-btn:active:not(:disabled) { transform: translateY(1px); box-shadow: none !important; }
      .dsh-px-ghost:hover:not(:disabled), .dsh-chip:hover:not(:disabled) { background: #3A2E28 !important; border-color: #C9A46A !important; color: #E8DCCB !important; }
      .dsh-tab:hover:not(:disabled) { color: #E8DCCB !important; }
      .dsh-px-slot { transition: filter 100ms ease, transform 80ms ease, border-color 100ms ease; }
      .dsh-px-slot:hover { filter: brightness(1.08); transform: translateY(-1px); border-color: #C9A46A !important; }
      .dsh-px-input { transition: border-color 120ms ease; }
      .dsh-px-input:focus { border-color: #C9A46A !important; }
      .dsh-px-btn:focus-visible, .dsh-chip:focus-visible, .dsh-tab:focus-visible, .dsh-px-slot:focus-visible, .dsh-px-input:focus-visible { outline: 2px solid #F2A93B; outline-offset: 2px; }
      .dsh-roster-scroll::-webkit-scrollbar, .dsh-modal-scroll::-webkit-scrollbar { width: 6px; height: 6px; }
      .dsh-roster-scroll::-webkit-scrollbar-thumb, .dsh-modal-scroll::-webkit-scrollbar-thumb { background: #6B4A32; border-radius: 3px; }
    `}</style>
  )
}

/** 游戏画布 HUD 与底部立绘边框保留 9-Slice 铆钉木金视觉。 */
export const NINE_SLICE_PANEL: CSSProperties = {
  backgroundColor: OFFICE_THEME.bgPanel, border: `2px solid ${OFFICE_THEME.outline}`, borderRadius: 4,
  boxShadow: `inset 0 0 0 2px #5A463A, inset 0 2px 0 2px ${OFFICE_THEME.woodWarm}, 0 3px 0 ${OFFICE_THEME.outline}`,
  boxSizing: 'border-box', imageRendering: 'pixelated', fontFamily: PIXEL_UI_FONT, fontSize: 12,
  color: OFFICE_THEME.inkCream, textShadow: `0 1px 0 ${OFFICE_THEME.outline}`,
}

export const NINE_SLICE_SLOT: CSSProperties = {
  backgroundColor: OFFICE_THEME.bgDeep, border: `2px solid ${OFFICE_THEME.borderWood}`, borderRadius: 4,
  boxShadow: `inset 0 1px 0 ${OFFICE_THEME.outline}`, boxSizing: 'border-box',
}

/** 弹窗内部安静胡桃木一级分区卡：1px 细边框、零重阴影、零糊字阴影。 */
export const DIEGETIC_WALNUT_CARD: CSSProperties = {
  backgroundColor: '#2C211B', border: `1px solid ${OFFICE_THEME.borderWood}`, borderRadius: DS.radius.lg,
  boxSizing: 'border-box', color: OFFICE_THEME.inkCream, fontFamily: PIXEL_UI_FONT, padding: DS.space.lg, textShadow: 'none',
}

export const DIEGETIC_SUBCARD: CSSProperties = {
  backgroundColor: OFFICE_THEME.bgDeep, border: `1px solid ${OFFICE_THEME.borderWood}`, borderRadius: DS.radius.md,
  boxSizing: 'border-box', color: OFFICE_THEME.inkCream, fontFamily: PIXEL_UI_FONT, padding: '10px 12px', textShadow: 'none',
}

/** 羊皮纸器物卡（规章册 / 备忘手账 / 软木钉卡 / 公文纸）。 */
export const DIEGETIC_PARCHMENT_CARD: CSSProperties = {
  backgroundColor: OFFICE_THEME.inkCream, border: `1px solid ${OFFICE_THEME.woodMid}`, borderRadius: DS.radius.lg,
  boxShadow: '0 1px 0 #9C8069', boxSizing: 'border-box', color: OFFICE_THEME.inkDark, fontFamily: PIXEL_UI_FONT,
  padding: '12px 14px', textShadow: 'none',
}

const INPUT_BASE: CSSProperties = {
  width: '100%', height: DS.controlH.md, boxSizing: 'border-box', padding: '0 10px', borderRadius: DS.radius.md,
  fontFamily: PIXEL_UI_FONT, fontSize: DS.font.body, lineHeight: 1.4, outline: 'none', textShadow: 'none',
}

export const DIEGETIC_LIGHT_INPUT: CSSProperties = {
  ...INPUT_BASE, backgroundColor: OFFICE_THEME.inkCream, color: OFFICE_THEME.inkDark, border: `1px solid ${OFFICE_THEME.woodMid}`,
}

export const DIEGETIC_DARK_INPUT: CSSProperties = {
  ...INPUT_BASE, backgroundColor: OFFICE_THEME.bgDeep, color: OFFICE_THEME.inkCream, border: `1px solid ${OFFICE_THEME.borderWood}`,
}

export const FIELD_LABEL_STYLE: CSSProperties = {
  display: 'flex', flexDirection: 'column', gap: 6, fontSize: DS.font.caption, fontWeight: 500,
  color: OFFICE_THEME.parchmentSoft, lineHeight: 1.35, textShadow: 'none',
}

export const SECTION_TITLE_STYLE: CSSProperties = {
  fontSize: DS.font.section, fontWeight: 600, color: OFFICE_THEME.borderGold, lineHeight: 1.4, textShadow: 'none',
}

export const segmentedTabBarStyle: CSSProperties = {
  display: 'inline-flex', flexWrap: 'wrap', gap: 4, padding: 4,
  backgroundColor: OFFICE_THEME.bgDeep, border: `1px solid ${OFFICE_THEME.borderWood}`, borderRadius: DS.radius.lg,
}

export function segmentedTabStyle(active: boolean): CSSProperties {
  return {
    height: 30, padding: '0 14px', borderRadius: DS.radius.md,
    border: `1px solid ${active ? OFFICE_THEME.borderGold : 'transparent'}`,
    backgroundColor: active ? '#3A2E28' : 'transparent',
    color: active ? OFFICE_THEME.inkCream : OFFICE_THEME.parchmentSoft,
    fontFamily: PIXEL_UI_FONT, fontSize: DS.font.body, fontWeight: active ? 600 : 500,
    cursor: 'pointer', whiteSpace: 'nowrap', textShadow: 'none', display: 'inline-flex', alignItems: 'center', gap: 6,
  }
}

export function chipButtonStyle(active = false, disabled = false): CSSProperties {
  return {
    minHeight: DS.controlH.sm, padding: '4px 11px', borderRadius: DS.radius.md,
    border: `1px solid ${active ? OFFICE_THEME.borderGold : OFFICE_THEME.borderWood}`,
    backgroundColor: active ? OFFICE_THEME.woodDark : OFFICE_THEME.bgDeep,
    color: active ? OFFICE_THEME.inkCream : OFFICE_THEME.parchment,
    fontFamily: PIXEL_UI_FONT, fontSize: DS.font.caption, fontWeight: active ? 600 : 500,
    cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.5 : 1,
    whiteSpace: 'nowrap', textShadow: 'none', display: 'inline-flex', alignItems: 'center', gap: 5, boxSizing: 'border-box',
  }
}

export function statusBannerStyle(tone: BannerTone = 'info', surface: 'dark' | 'light' = 'dark'): CSSProperties {
  if (surface === 'light') {
    const border = tone === 'error' ? OFFICE_THEME.needsDecision : tone === 'ok' ? '#247A42' : tone === 'warn' ? '#A86A17' : OFFICE_THEME.woodMid
    const color = tone === 'error' ? '#9E2F2C' : tone === 'ok' ? '#247A42' : tone === 'warn' ? '#A86A17' : OFFICE_THEME.inkDark
    return { backgroundColor: OFFICE_THEME.parchment, border: `1px solid ${border}`, borderRadius: DS.radius.md, color, padding: '9px 12px', fontSize: DS.font.body, lineHeight: 1.45, textShadow: 'none' }
  }
  const border = tone === 'error' ? '#9E2F2C' : tone === 'ok' ? '#247A42' : tone === 'warn' ? '#A86A17' : '#5A463A'
  const color = tone === 'error' ? OFFICE_THEME.needsDecision : tone === 'ok' ? OFFICE_THEME.done : tone === 'warn' ? OFFICE_THEME.stuck : OFFICE_THEME.borderGold
  return { backgroundColor: OFFICE_THEME.bgDeep, border: `1px solid ${border}`, borderRadius: DS.radius.md, color, padding: '9px 12px', fontSize: DS.font.body, lineHeight: 1.45, textShadow: 'none' }
}

export function statusPipColor(status: StatusKind | 'idle'): string {
  if (status === 'needsDecision') return OFFICE_THEME.needsDecision
  if (status === 'stuck') return OFFICE_THEME.stuck
  if (status === 'working') return OFFICE_THEME.working
  if (status === 'done') return OFFICE_THEME.done
  return OFFICE_THEME.borderWood
}

export function nineSliceButtonStyle(active = false, disabled = false, variant?: ButtonVariant, size: ButtonSize = 'md'): CSSProperties {
  const t = BTN_TOKENS[variant ?? (active ? 'active' : 'wood')], sm = size === 'sm'
  return {
    background: t.bg, color: t.color, border: `1px solid ${t.border}`,
    borderRadius: sm ? DS.radius.sm : DS.radius.md, boxShadow: t.flat ? 'none' : `0 1px 0 ${t.bot}`,
    boxSizing: 'border-box', cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.5 : 1,
    fontFamily: PIXEL_UI_FONT, fontSize: sm ? DS.font.caption : DS.font.body, fontWeight: t.bold ? 600 : 500,
    textShadow: 'none', minHeight: sm ? DS.controlH.sm : DS.controlH.md, padding: sm ? '0 10px' : '0 14px',
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6, lineHeight: 1.2, whiteSpace: 'nowrap',
  }
}

export interface NineSliceButtonProps {
  readonly active?: boolean; readonly disabled?: boolean; readonly variant?: ButtonVariant; readonly size?: ButtonSize
  readonly iconSrc?: string; readonly iconSize?: number; readonly label?: string; readonly column?: boolean
  readonly ariaLabel?: string; readonly title?: string; readonly style?: CSSProperties; readonly onClick?: () => void; readonly children?: ReactNode
}

export function NineSliceButton({
  active = false, disabled = false, variant, size = 'md', iconSrc, iconSize = 18, label, column = false,
  ariaLabel, title, style, onClick, children,
}: NineSliceButtonProps) {
  const cls = variant === 'ghost' ? 'dsh-px-btn dsh-px-ghost' : 'dsh-px-btn'
  return (
    <button
      type="button" className={cls} disabled={disabled} aria-label={ariaLabel} title={title} onClick={onClick}
      style={{ ...nineSliceButtonStyle(active, disabled, variant, size), flexDirection: column ? 'column' : 'row', gap: column ? 2 : 6, ...style }}
    >
      {iconSrc && <img src={iconSrc} alt="" width={iconSize} height={iconSize} style={{ display: 'block', imageRendering: 'pixelated', flexShrink: 0 }} />}
      {label && <span>{label}</span>}
      {children}
    </button>
  )
}

export interface MugshotSlotProps {
  readonly src: string; readonly alt: string; readonly status: StatusKind | 'idle'
  readonly active?: boolean; readonly title?: string; readonly badgeCount?: number; readonly accentColor?: string
  readonly dossierAriaLabel?: string; readonly onOpenDossier?: () => void
  readonly onClick?: () => void; readonly onDoubleClick?: () => void
}

export function MugshotSlot({
  src, alt, status, active = false, title, badgeCount, accentColor,
  dossierAriaLabel, onOpenDossier, onClick, onDoubleClick,
}: MugshotSlotProps) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
      <div style={{ position: 'relative', width: 48, height: 48, flexShrink: 0 }}>
        <button
          type="button" className="dsh-px-slot" title={title} onClick={onClick} onDoubleClick={onDoubleClick}
          style={{
            ...NINE_SLICE_SLOT, position: 'relative', width: 48, height: 48, padding: 0, cursor: 'pointer',
            overflow: 'hidden', borderColor: active ? OFFICE_THEME.borderGold : OFFICE_THEME.borderWood,
            boxShadow: active ? `0 0 0 1px ${OFFICE_THEME.outline}, inset 0 1px 0 ${OFFICE_THEME.borderGold}` : NINE_SLICE_SLOT.boxShadow,
          }}
        >
          {accentColor && <span style={{ position: 'absolute', left: 2, right: 2, top: 1, height: 3, background: accentColor, pointerEvents: 'none' }} />}
          <img src={src} alt={alt} width={32} height={32}
            style={{ width: '100%', height: '100%', display: 'block', objectFit: 'cover', objectPosition: 'center top', imageRendering: 'pixelated' }} />
        </button>
        {!(dossierAriaLabel && onOpenDossier) && typeof badgeCount === 'number' && badgeCount > 0 ? (
          <span style={{
            position: 'absolute', top: -5, right: -5, minWidth: 16, height: 16, padding: '0 3px',
            background: OFFICE_THEME.borderGold, color: OFFICE_THEME.inkDark, border: `1px solid ${OFFICE_THEME.outline}`,
            borderRadius: 3, fontFamily: PIXEL_MONO_FONT, fontSize: 10, lineHeight: '14px', fontWeight: 700, textAlign: 'center', pointerEvents: 'none',
          }}>{badgeCount}</span>
        ) : null}
        <span style={{
          position: 'absolute', right: -3, bottom: -3, width: 11, height: 11, borderRadius: '50%',
          background: statusPipColor(status), border: `2px solid ${OFFICE_THEME.outline}`, boxSizing: 'border-box', pointerEvents: 'none',
        }} />
      </div>
      {dossierAriaLabel && onOpenDossier ? (
        <button
          type="button" className="dsh-px-btn" aria-label={dossierAriaLabel} title={`打开「${alt.replace(/^房间-/, '')}」工位卷宗`}
          onClick={onOpenDossier}
          style={{
            minWidth: 24, height: 24, padding: '0 5px', flexShrink: 0,
            background: badgeCount && badgeCount > 0 ? OFFICE_THEME.borderGold : '#3A2E28',
            color: badgeCount && badgeCount > 0 ? OFFICE_THEME.inkDark : OFFICE_THEME.parchment,
            border: `1px solid ${badgeCount && badgeCount > 0 ? OFFICE_THEME.outline : OFFICE_THEME.borderGold}`,
            borderRadius: 4, boxShadow: `0 1px 0 ${OFFICE_THEME.outline}`, cursor: 'pointer',
            fontFamily: PIXEL_MONO_FONT, fontSize: 12, lineHeight: '22px', fontWeight: 700, textAlign: 'center',
          }}
        >
          {badgeCount && badgeCount > 0 ? badgeCount : '≡'}
        </button>
      ) : null}
    </div>
  )
}
