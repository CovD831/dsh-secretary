/** 《机要文件柜 · 安全熔断与外部通道/秘书形象标签页》。 */
import { type CSSProperties, type FormEvent, useState } from 'react'
import type { ApiResponse } from '../app/api.ts'
import type { AvatarPackSummary } from '../app/avatar-pipeline.ts'
import type { ApprovalMode } from '../policy.ts'
import { OFFICE_THEME, officeCall } from './office-api.tsx'
import {
  DIEGETIC_DARK_INPUT, DIEGETIC_SUBCARD, DIEGETIC_WALNUT_CARD, DS, FIELD_LABEL_STYLE,
  SECTION_TITLE_STYLE, nineSliceButtonStyle,
} from './ui-skin.tsx'

const APPROVAL_MODES: readonly ApprovalMode[] = ['always-ask', 'smart-auto', 'full-trust']
const boxStyle: CSSProperties = DIEGETIC_WALNUT_CARD
const inputStyle: CSSProperties = DIEGETIC_DARK_INPUT

export interface CabinetSafetyTabProps {
  readonly settings: ApiResponse<'GET settings'> | null
  readonly paused: boolean
  readonly execDraft: {
    readonly approvalMode: '' | ApprovalMode
    readonly maxWorkers: string
    readonly maxTurns: string
    readonly maxStallTurns: string
    readonly maxTokens: string
  }
  readonly execDirty: boolean
  readonly busy: boolean
  readonly onEditExec: (patch: Partial<CabinetSafetyTabProps['execDraft']>) => void
  readonly onTogglePause: () => Promise<void>
  readonly onBusy: (busy: boolean) => void
  readonly onNotice: (msg: string) => void
  readonly onSaved: () => Promise<void>
}

export function CabinetSafetyTab({
  settings, paused, execDraft, execDirty, busy,
  onEditExec, onTogglePause, onBusy, onNotice, onSaved,
}: CabinetSafetyTabProps) {
  const saveExecutor = async (e: FormEvent) => {
    e.preventDefault(); if (!settings || busy) return
    onBusy(true); onNotice('')
    try {
      const cur = settings.blocks.executor.value
      const opt = (v: string) => v.trim() ? Number(v) : undefined
      await officeCall('PUT settings/:block', {
        block: 'executor',
        body: {
          value: {
            ...cur, maxWorkers: Number(execDraft.maxWorkers) || cur.maxWorkers,
            approvalMode: execDraft.approvalMode || undefined,
            maxTurns: opt(execDraft.maxTurns), maxStallTurns: opt(execDraft.maxStallTurns), maxTokens: opt(execDraft.maxTokens),
          },
          revision: settings.blocks.executor.revision,
        },
      })
      onNotice('沙箱审批与熔断锁已保存'); await onSaved()
    } catch (err) { onNotice(err instanceof Error ? err.message : String(err)) } finally { onBusy(false) }
  }

  return (
    <form onSubmit={e => { void saveExecutor(e) }} style={{ ...boxStyle, display: 'grid', gap: DS.space.lg }}>
      <div style={{ ...DIEGETIC_SUBCARD, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <span style={{ fontSize: DS.font.body }}>
          全局执行器状态：<strong style={{ color: paused ? OFFICE_THEME.needsDecision : OFFICE_THEME.done }}>{paused ? '● 已暂停' : '● 运行中'}</strong>
        </span>
        <button type="button" className="dsh-px-btn" disabled={busy} style={nineSliceButtonStyle(false, busy, paused ? 'approve' : 'danger', 'sm')} onClick={() => { void onTogglePause() }}>
          {paused ? '恢复执行器' : '暂停执行器'}
        </button>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: DS.space.md }}>
        <label style={FIELD_LABEL_STYLE}>全局默认审批模式
          <select aria-label="全局审批模式" className="dsh-px-input" style={inputStyle} value={execDraft.approvalMode} onChange={e => onEditExec({ approvalMode: e.target.value as '' | ApprovalMode })}>
            <option value="">默认</option>{APPROVAL_MODES.map(m => <option key={m} value={m}>{m}</option>)}
          </select>
        </label>
        <label style={FIELD_LABEL_STYLE}>并发上限 maxWorkers
          <input aria-label="并发上限" className="dsh-px-input" type="number" style={inputStyle} value={execDraft.maxWorkers} onChange={e => onEditExec({ maxWorkers: e.target.value })} />
        </label>
        <label style={FIELD_LABEL_STYLE}>熔断轮次 maxTurns
          <input aria-label="熔断轮次" className="dsh-px-input" type="number" style={inputStyle} value={execDraft.maxTurns} onChange={e => onEditExec({ maxTurns: e.target.value })} />
        </label>
        <label style={FIELD_LABEL_STYLE}>停滞阈值 maxStallTurns
          <input aria-label="停滞阈值" className="dsh-px-input" type="number" style={inputStyle} value={execDraft.maxStallTurns} onChange={e => onEditExec({ maxStallTurns: e.target.value })} />
        </label>
        <label style={FIELD_LABEL_STYLE}>Token 熔断 maxTokens
          <input aria-label="Token熔断" className="dsh-px-input" type="number" style={inputStyle} value={execDraft.maxTokens} onChange={e => onEditExec({ maxTokens: e.target.value })} />
        </label>
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
        <button type="submit" className="dsh-px-btn" disabled={busy} style={nineSliceButtonStyle(false, busy, 'gold')}>
          {execDirty ? '保存沙箱与熔断配置 ● 未保存' : '保存沙箱与熔断配置'}
        </button>
      </div>
    </form>
  )
}

export interface CabinetExtensionsTabProps {
  readonly settings: ApiResponse<'GET settings'> | null
  readonly avatars: { readonly activeId: string; readonly items: AvatarPackSummary[] }
  readonly busy: boolean
  readonly onBusy: (busy: boolean) => void
  readonly onNotice: (msg: string) => void
  readonly onSaved: () => Promise<void>
}

export function CabinetExtensionsTab({ settings, avatars, busy, onBusy, onNotice, onSaved }: CabinetExtensionsTabProps) {
  const [sourcesOpen, setSourcesOpen] = useState(false)
  const [sourceEdits, setSourceEdits] = useState<Record<string, { enabled: boolean; config: Record<string, unknown> }>>({})
  const [avName, setAvName] = useState(''), [avPrompt, setAvPrompt] = useState(''), [avSeed, setAvSeed] = useState('')

  const selectAvatar = async (avatarId: string) => {
    if (busy) return
    onBusy(true); onNotice('')
    try { const res = await officeCall('POST avatars/select', { body: { avatarId } }); onNotice(`已切换秘书形象：${res.activeId}`); await onSaved() }
    catch (err) { onNotice(err instanceof Error ? err.message : String(err)) } finally { onBusy(false) }
  }

  const generateAvatar = async (e: FormEvent) => {
    e.preventDefault(); if (!avName.trim() || !avPrompt.trim() || busy) return
    onBusy(true); onNotice('')
    try {
      const seed = avSeed.trim() ? Number(avSeed) : undefined
      const res = await officeCall('POST avatars/generate', { body: { name: avName.trim(), prompt: avPrompt.trim(), ...(seed !== undefined ? { seed } : {}) } })
      onNotice(res.ok ? `已生成并量化入库：${res.pack?.name ?? avName}` : (res.error ?? '生成失败'))
      if (res.ok) { setAvName(''); setAvPrompt(''); setAvSeed(''); await onSaved() }
    } catch (err) { onNotice(err instanceof Error ? err.message : String(err)) } finally { onBusy(false) }
  }

  const saveSource = async (src: NonNullable<ApiResponse<'GET settings'>['sources']>[number]) => {
    if (busy) return
    const draft = sourceEdits[src.id] ?? { enabled: src.value.enabled, config: { ...src.value.config } }
    onBusy(true); onNotice('')
    try {
      await officeCall('PUT settings/:block', { block: `source:${src.id}` as 'source:github', body: { value: draft, revision: src.revision } })
      onNotice(`外部通道 ${src.id} 已保存`); await onSaved()
    } catch (err) { onNotice(err instanceof Error ? err.message : String(err)) } finally { onBusy(false) }
  }

  const sources = settings?.sources ?? []
  return (
    <div style={{ display: 'grid', gap: DS.space.lg }}>
      <div style={boxStyle}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
          <div>
            <strong style={SECTION_TITLE_STYLE}>外部消息通道</strong>
            <div style={{ fontSize: DS.font.caption, color: OFFICE_THEME.parchmentSoft, marginTop: 4 }}>桌面独占使用时保持关闭即可，零外部依赖</div>
          </div>
          <button type="button" className="dsh-px-btn dsh-px-ghost" style={nineSliceButtonStyle(sourcesOpen, false, sourcesOpen ? 'active' : 'ghost', 'sm')} onClick={() => setSourcesOpen(v => !v)}>
            {sourcesOpen ? '收起通道配置 ▾' : `展开通道配置 (${sources.length}) ▸`}
          </button>
        </div>
        {sourcesOpen && sources.map(src => {
          const cur = sourceEdits[src.id] ?? { enabled: src.value.enabled, config: { ...src.value.config } }
          return (
            <div key={src.id} style={{ marginTop: 12, paddingTop: 12, borderTop: `1px solid ${OFFICE_THEME.borderWood}`, display: 'grid', gap: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: DS.font.body, cursor: 'pointer' }}>
                  <input type="checkbox" checked={cur.enabled} onChange={e => setSourceEdits(p => ({ ...p, [src.id]: { ...cur, enabled: e.target.checked } }))} />
                  <strong>{src.id}</strong>
                </label>
                <button type="button" className="dsh-px-btn" disabled={busy} style={nineSliceButtonStyle(false, busy, 'gold', 'sm')} onClick={() => { void saveSource(src) }}>保存通道配置</button>
              </div>
              {src.fields.filter(f => f.type === 'text').slice(0, 3).map(f => (
                <label key={f.key} style={FIELD_LABEL_STYLE}>{f.key}
                  <input className="dsh-px-input" style={inputStyle} value={String(cur.config[f.key] ?? '')}
                    onChange={e => setSourceEdits(p => ({ ...p, [src.id]: { ...cur, config: { ...cur.config, [f.key]: e.target.value } } }))} />
                </label>
              ))}
            </div>
          )
        })}
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))', gap: DS.space.md }}>
        {avatars.items.map(pack => {
          const active = avatars.activeId === pack.id
          return (
            <div key={pack.id} style={{ ...boxStyle, borderColor: active ? OFFICE_THEME.borderGold : OFFICE_THEME.borderWood, display: 'grid', gap: 10 }}>
              <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                <img src={pack.portraitUrls.neutral} alt={`${pack.name} 预览`} width={44} height={44}
                  style={{ display: 'block', imageRendering: 'pixelated', border: `1px solid ${OFFICE_THEME.borderWood}`, borderRadius: 4, flexShrink: 0 }} />
                <div style={{ flex: 1, minWidth: 0, display: 'grid', gap: 2 }}>
                  <strong style={{ fontSize: DS.font.body, color: OFFICE_THEME.inkCream }}>{pack.name}</strong>
                  <span style={{ fontSize: DS.font.caption, color: OFFICE_THEME.parchmentSoft }}>
                    {pack.provider === 'remote-ai' ? '远程生图' : pack.provider === 'local-remix' ? '本地色板重混' : '预置'} · {pack.quantized ? '46色已量化' : '未量化'}
                  </span>
                  <span style={{ fontSize: DS.font.caption, color: OFFICE_THEME.parchmentSoft }}>outOfPalette: {pack.outOfPaletteCount}</span>
                </div>
              </div>
              <button type="button" className="dsh-px-btn" disabled={busy || active} style={nineSliceButtonStyle(active, busy || active, active ? 'active' : 'wood', 'sm')} onClick={() => { void selectAvatar(pack.id) }}>
                {active ? '✓ 当前启用' : '启用此形象'}
              </button>
            </div>
          )
        })}
      </div>

      <form onSubmit={e => { void generateAvatar(e) }} style={{ ...boxStyle, display: 'grid', gap: DS.space.md }}>
        <strong style={SECTION_TITLE_STYLE}>定制新秘书形象（AI 生图 · 自动套用 46 色胡桃木像素管线量化入库）</strong>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 2fr 120px', gap: 10 }}>
          <input aria-label="形象名称" required className="dsh-px-input" style={inputStyle} placeholder="形象名称 name" value={avName} onChange={e => setAvName(e.target.value)} />
          <input aria-label="外观描述词" required className="dsh-px-input" style={inputStyle} placeholder="外观/服饰描述词 prompt" value={avPrompt} onChange={e => setAvPrompt(e.target.value)} />
          <input aria-label="随机种子" className="dsh-px-input" type="number" style={inputStyle} placeholder="seed (可选)" value={avSeed} onChange={e => setAvSeed(e.target.value)} />
        </div>
        <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
          <button type="submit" className="dsh-px-btn" disabled={busy} style={nineSliceButtonStyle(false, busy, 'gold')}>生成并量化入库</button>
        </div>
      </form>
    </div>
  )
}
