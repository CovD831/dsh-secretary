/** 总秘时间线里老板消息附带的工作区、引用文件与图片/文档附件徽章渲染。 */
import { FileCode2, FileText, FolderGit2 } from 'lucide-react'
import { api } from '../../lib/api'
import type { AttachmentRef } from '../../types'

export function BossEntryChips(props: { readonly meta?: Record<string, unknown> }) {
  const m = props.meta
  if (!m) return null
  const wsId = typeof m.workspaceId === 'string' && m.workspaceId.trim() ? m.workspaceId.trim() : ''
  const files = Array.isArray(m.files) ? m.files.filter((x): x is string => typeof x === 'string' && x.length > 0) : []
  const atts = Array.isArray(m.attachments)
    ? m.attachments.filter((x): x is AttachmentRef => Boolean(x && typeof x === 'object' && typeof (x as AttachmentRef).id === 'string' && typeof (x as AttachmentRef).url === 'string'))
    : []
  if (!wsId && files.length === 0 && atts.length === 0) return null

  const images = atts.filter(a => a.mimeType.startsWith('image/'))
  const docs = atts.filter(a => !a.mimeType.startsWith('image/'))

  return (
    <>
      {(wsId || files.length > 0 || docs.length > 0) && (
        <div className="msg-chips">
          {wsId && <span className="chip-pill mono"><FolderGit2 size={11} /> {wsId}</span>}
          {files.map(f => <span key={f} className="chip-pill mono"><FileCode2 size={11} /> @{f}</span>)}
          {docs.map(d => (
            <a key={d.id} className="chip-pill chip-link" href={api.resolveAssetUrl(d.url)} target="_blank" rel="noreferrer">
              <FileText size={11} /> {d.name}
            </a>
          ))}
        </div>
      )}
      {images.length > 0 && (
        <div className="msg-att-grid">
          {images.map(a => <img key={a.id} className="msg-att-img" src={api.resolveAssetUrl(a.url)} alt={a.name} />)}
        </div>
      )}
    </>
  )
}
