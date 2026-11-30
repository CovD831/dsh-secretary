/** 《机要文件柜 · 安全熔断与外部通道/秘书形象标签页》。 */
import { type CSSProperties, type FormEvent, useState } from 'react'
import type { ApiResponse } from '../app/api.ts'
import type { AvatarPackSummary } from '../app/avatar-pipeline.ts'
import type { ApprovalMode } from '../policy.ts'
import { OFFICE_THEME, officeCall } from './office-api.tsx'
import { DIEGETIC_DARK_INPUT, DIEGETIC_WALNUT_CARD, nineSliceButtonStyle } from './ui-skin.tsx'

const APPROVAL_MODES: readonly ApprovalMode[] = ['always-ask', 'smart-auto', 'full-trust']
const boxStyle: CSSProperties = { ...DIEGETIC_WALNUT_CARD, padding: 10 }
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
    e.preventDefault()
    if (!settings || busy) return
    onBusy(true); onNotice('')
    try {
      const cur = settings.blocks.executor.value
      const opt = (v: string) => v.trim() ? Number(v) : undefined
      await officeCall('PUT settings/:block', {
        block: 'executor',
        body: {
          value: {
            ...cur,
            maxWorkers: Number(execDraft.maxWorkers) || cur.maxWorkers,
            approvalMode: execDraft.approvalMode || undefined,
            maxTurns: opt(execDraft.maxTurns),
            maxStallTurns: opt(execDraft.maxStallTurns),
            maxTokens: opt(execDraft.maxTokens),
          },
          revision: settings.blocks.executor.revision,
        },
      })
      onNotice('沙箱审批与熔断锁已保存')
      await onSaved()
    } catch (err) {
      onNotice(err instanceof Error ? err.message : String(err))
    } finally {
      onBusy(false)
    }
  }

  return (
    <form onSubmit={e => { void saveExecutor(e) }} style={{ ...boxStyle, display: 'grid', gap: 10 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <span>全局执行器状态：<strong>{paused ? '已暂停' : '运行中'}</strong></span>
        <button type="button" className="dsh-px-btn" disabled={busy} style={nineSliceButtonStyle(false, busy, paused ? 'approve' : 'danger')} onClick={() => { void onTogglePause() }}>
          {paused ? '恢复执行器' : '暂停执行器'}
        </button>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 8 }}>
        <label style={{ fontSize: 11 }}>全局默认审批模式
          <select aria-label="全局审批模式" style={inputStyle} value={execDraft.approvalMode} onChange={e => onEditExec({ approvalMode: e.target.value as '' | ApprovalMode })}>
            <option value="">默认</option>{APPROVAL_MODES.map(m => <option key={m} value={m}>{m}</option>)}
          </select>
        </label>
        <label style={{ fontSize: 11 }}>并发上限 maxWorkers
          <input aria-label="并发上限" type="number" style={inputStyle} value={execDraft.maxWorkers} onChange={e => onEditExec({ maxWorkers: e.target.value })} />
        </label>
        <label style={{ fontSize: 11 }}>熔断轮次 maxTurns
          <input aria-label="熔断轮次" type="number" style={inputStyle} value={execDraft.maxTurns} onChange={e => onEditExec({ maxTurns: e.target.value })} />
        </label>
        <label style={{ fontSize: 11 }}>停滞阈值 maxStallTurns
          <input aria-label="停滞阈值" type="number" style={inputStyle} value={execDraft.maxStallTurns} onChange={e => onEditExec({ maxStallTurns: e.target.value })} />
        </label>
        <label style={{ fontSize: 11 }}>Token 熔断 maxTokens
          <input aria-label="Token熔断" type="number" style={inputStyle} value={execDraft.maxTokens} onChange={e => onEditExec({ maxTokens: e.target.value })} />
        </label>
      </div>
      <div>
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
  const [avName, setAvName] = useState('')
  const [avPrompt, setAvPrompt] = useState('')
  const [avSeed, setAvSeed] = useState('')

  const selectAvatar = async (avatarId: string) => {
    if (busy) return
    onBusy(true); onNotice('')
    try {
      const res = await officeCall('POST avatars/select', { body: { avatarId } })
      onNotice(`已切换秘书形象：${res.activeId}`); await onSaved()
    } catch (err) { onNotice(err instanceof Error ? err.message : String(err)) } finally { onBusy(false) }
  }

  const generateAvatar = async (e: FormEvent) => {
    e.preventDefault()
    if (!avName.trim() || !avPrompt.trim() || busy) return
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
    <div style={{ display: 'grid', gap: 12 }}>
      <div style={boxStyle}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ fontSize: 12 }}><strong>外部消息通道</strong>（桌面独占使用时保持关闭即可，零外部依赖）</span>
          <button type="button" className="dsh-px-btn" style={nineSliceButtonStyle(sourcesOpen)} onClick={() => setSourcesOpen(v => !v)}>
            {sourcesOpen ? '收起通道配置 ▾' : `展开通道配置 (${sources.length}) ▸`}
          </button>
        </div>
        {sourcesOpen && sources.map(src => {
          const cur = sourceEdits[src.id] ?? { enabled: src.value.enabled, config: { ...src.value.config } }
          return (
            <div key={src.id} style={{ marginTop: 8, paddingTop: 8, borderTop: `1px solid ${OFFICE_THEME.borderWood}`, display: 'grid', gap: 6 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                  <input type="checkbox" checked={cur.enabled} onChange={e => setSourceEdits(p => ({ ...p, [src.id]: { ...cur, enabled: e.target.checked } }))} />
                  <strong>{src.id}</strong>
                </label>
                <button type="button" className="dsh-px-btn" disabled={busy} style={nineSliceButtonStyle(false, busy, 'gold')} onClick={() => { void saveSource(src) }}>保存通道配置</button>
              </div>
              {src.fields.filter(f => f.type === 'text').slice(0, 3).map(f => (
                <label key={f.key} style={{ fontSize: 11 }}>{f.key}
                  <input style={inputStyle} value={String(cur.config[f.key] ?? '')}
                    onChange={e => setSourceEdits(p => ({ ...p, [src.id]: { ...cur, config: { ...cur.config, [f.key]: e.target.value } } }))} />
                </label>
              ))}
            </div>
          )
        })}
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 8 }}>
        {avatars.items.map(pack => (
          <div key={pack.id} style={{ ...boxStyle, outline: avatars.activeId === pack.id ? `2px solid ${OFFICE_THEME.borderGold}` : 'none' }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6 }}>
              <img src={pack.portraitUrls.neutral} alt={`${pack.name} 预览`} width={40} height={40}
                style={{ display: 'block', imageRendering: 'pixelated', border: `1px solid ${OFFICE_THEME.borderWood}`, flexShrink: 0 }} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 4 }}>
                  <strong>{pack.name}</strong>
                  <span style={{ fontSize: 10 }}>
                    {pack.provider === 'remote-ai' ? '远程生图' : pack.provider === 'local-remix' ? '本地色板重混' : '预置'} · {pack.quantized ? '46色已量化' : '未量化'}
                  </span>
                </div>
                <div style={{ fontSize: 11, opacity: 0.8 }}>outOfPalette: {pack.outOfPaletteCount}</div>
              </div>
            </div>
            <button type="button" className="dsh-px-btn" disabled={busy || avatars.activeId === pack.id} style={nineSliceButtonStyle(avatars.activeId === pack.id)} onClick={() => { void selectAvatar(pack.id) }}>
              {avatars.activeId === pack.id ? '当前启用' : '启用此形象'}
            </button>
          </div>
        ))}
      </div>

      <form onSubmit={e => { void generateAvatar(e) }} style={{ ...boxStyle, display: 'grid', gap: 8 }}>
        <strong style={{ fontSize: 13 }}>定制新秘书形象（AI 生图 · 自动套用 46 色胡桃木像素管线量化入库，禁传本地图片）</strong>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 2fr 120px', gap: 8 }}>
          <input aria-label="形象名称" required style={inputStyle} placeholder="形象名称 name" value={avName} onChange={e => setAvName(e.target.value)} />
          <input aria-label="外观描述词" required style={inputStyle} placeholder="外观/服饰描述词 prompt" value={avPrompt} onChange={e => setAvPrompt(e.target.value)} />
          <input aria-label="随机种子" type="number" style={inputStyle} placeholder="seed (可选)" value={avSeed} onChange={e => setAvSeed(e.target.value)} />
        </div>
        <div><button type="submit" className="dsh-px-btn" disabled={busy} style={nineSliceButtonStyle(false, busy, 'gold')}>生成并量化入库</button></div>
      </form>
    </div>
  )
}
