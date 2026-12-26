/** 上架/发布前预览轻卡：展示账号工位、拟发标题文案、绑定媒体列表与页面实景截屏，衔接审批拍板或人工微调。 */
import { useEffect, useState } from 'react'
import { CheckSquare, ExternalLink, Image as ImageIcon } from 'lucide-react'
import { api } from '../../lib/api'
import type { FeedEntry } from '../../types'

interface OpsDraftMeta {
  readonly accountId?: string
  readonly accountName?: string
  readonly platform?: string
  readonly spaceName?: string
  readonly title?: string
  readonly summary?: string
  readonly mediaFiles?: readonly string[]
  readonly pageUrl?: string
  readonly screenshotUrl?: string
  readonly hasPublishTarget?: boolean
}

const PLAT_LABELS: Record<string, string> = {
  xiaohongshu: '小红书',
  douyin: '抖音',
  goofish: '闲鱼',
  muse: 'Muse 云端',
  custom: '运营平台',
}

const asStr = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
const asStrList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : [])

export function isOpsDraftFeedEntry(entry: FeedEntry): boolean {
  return entry.kind === 'delivery' && Boolean(entry.meta?.opsDraft && typeof entry.meta.opsDraft === 'object')
}

export function OpsDraftCard(props: {
  readonly entry: FeedEntry
  readonly onFollowUp?: (text: string) => Promise<void> | void
  readonly onOpenFocus?: () => void
}) {
  const draft = (props.entry.meta?.opsDraft ?? {}) as OpsDraftMeta
  const platformLabel = PLAT_LABELS[asStr(draft.platform)] ?? '运营平台'
  const accountName = asStr(draft.accountName) || asStr(draft.accountId) || asStr(draft.spaceName)
  const title = asStr(draft.title) || props.entry.text
  const summary = asStr(draft.summary)
  const mediaFiles = asStrList(draft.mediaFiles)
  const pageUrl = asStr(draft.pageUrl)
  const screenshotUrl = asStr(draft.screenshotUrl)

  const [shotBlobUrl, setShotBlobUrl] = useState('')
  const [shotFailed, setShotFailed] = useState(false)

  useEffect(() => {
    if (!screenshotUrl) { setShotBlobUrl(''); setShotFailed(false); return }
    let active = true
    let createdUrl = ''
    setShotFailed(false)
    void api.fetchAssetBlob(screenshotUrl).then(blob => {
      if (!active || !(blob instanceof Blob)) return
      createdUrl = URL.createObjectURL(blob)
      setShotBlobUrl(createdUrl)
    }).catch(() => {
      if (active) setShotFailed(true)
    })
    return () => {
      active = false
      if (createdUrl) URL.revokeObjectURL(createdUrl)
    }
  }, [screenshotUrl])

  return (
    <article className="delivery-receipt" data-testid="ops-draft-card">
      <div className="delivery-receipt-head">
        <span className="topbar-group">
          <ImageIcon size={13} />
          <span className="pill pill-brass">上架前预览拍板</span>
          <strong>{title}</strong>
          <span className="pill pill-slate">{platformLabel}{accountName ? ` · ${accountName}` : ''}</span>
        </span>
        <div className="topbar-group">
          {props.onOpenFocus && (
            <button type="button" className="btn btn-primary btn-xs" onClick={props.onOpenFocus}>
              <CheckSquare size={12} /> 前往审批拍板
            </button>
          )}
          {props.onFollowUp && (
            <button
              type="button" className="btn btn-ghost btn-xs"
              onClick={() => void props.onFollowUp?.(`请帮我先微调这篇「${title}」草稿后再送审预览`)}
            >
              继续修改文案
            </button>
          )}
        </div>
      </div>

      {summary && <div className="delivery-receipt-lead">{summary}</div>}

      <div className="nav-row-meta mono">
        {mediaFiles.length > 0 && <span>{`素材: ${mediaFiles.join(', ')}`}</span>}
        {pageUrl && (
          <span>
            <ExternalLink size={11} /> {pageUrl}
          </span>
        )}
      </div>

      {shotBlobUrl && <img className="ops-draft-shot" src={shotBlobUrl} alt={title} />}
      {shotFailed && screenshotUrl && <div className="nav-row-meta">{`预览截图未加载: ${screenshotUrl}`}</div>}
    </article>
  )
}
