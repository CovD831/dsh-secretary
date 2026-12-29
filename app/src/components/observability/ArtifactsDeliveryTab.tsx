/** 态势「素材与交付」页签：统一承接代码待审交付、media-blobs 实时生成/预览/置顶/删除与 @media:<id> 引用。 */
import { ArrowUpRight, AtSign, Columns2, FileImage, Film, Music, Pin, Plus, Trash2, X } from 'lucide-react'
import { useEffect, useState, type FormEvent } from 'react'
import {
  cancelMediaJob, deleteMediaArtifact, fetchMediaState, pinMediaArtifact, submitMediaJob,
  type MediaArtifactView, type MediaJobView, type MediaKind,
} from '../../lib/api-media-muse'
import { resolveApiUrl } from '../../lib/fleet-store'
import type { TaskRecord, ThreadRecord } from '../../types'
import type { DesktopSessionView } from '../DesktopSessionStage'

const JOB_STATUS_TEXT: Readonly<Record<string, string>> = {
  queued: '排队中', running: '生成中', polling: '轮询中', completed: '已完成',
  failed: '失败', cancelled: '已取消', blocked_prereq: '待审批/额度', unmeasured: '未配置',
}

export function ArtifactsDeliveryTab(props: {
  readonly threads: readonly ThreadRecord[]
  readonly tasks: readonly TaskRecord[]
  readonly mediaItems?: readonly MediaArtifactView[]
  readonly mediaJobs?: readonly MediaJobView[]
  readonly mediaLoading?: boolean
  readonly onRefreshMedia?: () => Promise<void> | void
  readonly onOpenThread: (id: string, view?: DesktopSessionView) => void
  readonly onOpenTask?: (taskId?: string) => void
  readonly onInsertFileRef?: (path: string) => void
  readonly onBackToWorkspace: () => void
  readonly onToast?: (msg: string) => void
}) {
  const [localMedia, setLocalMedia] = useState<readonly MediaArtifactView[]>([])
  const [localJobs, setLocalJobs] = useState<readonly MediaJobView[]>([])
  const [localLoading, setLocalLoading] = useState(props.mediaItems === undefined)
  const [showGen, setShowGen] = useState(false)
  const [genKind, setGenKind] = useState<MediaKind>('image')
  const [genPrompt, setGenPrompt] = useState('')
  const [busyKey, setBusyKey] = useState('')
  const [armedDeleteId, setArmedDeleteId] = useState('')
  const [genNotice, setGenNotice] = useState('')

  const controlled = props.mediaItems !== undefined
  const media = props.mediaItems ?? localMedia
  const jobs = props.mediaJobs ?? localJobs
  const loadingMedia = controlled ? Boolean(props.mediaLoading) : localLoading

  const refreshLocal = async () => {
    if (props.onRefreshMedia) { await props.onRefreshMedia(); return }
    try {
      const res = await fetchMediaState()
      setLocalMedia(res.items); setLocalJobs(res.jobs)
    } finally { setLocalLoading(false) }
  }

  useEffect(() => {
    if (controlled) return
    let live = true
    void fetchMediaState()
      .then(res => { if (live) { setLocalMedia(res.items); setLocalJobs(res.jobs) } })
      .catch(() => undefined)
      .finally(() => { if (live) setLocalLoading(false) })
    return () => { live = false }
  }, [controlled])

  const codeThreads = props.threads.filter(t => !t.archivedAt && Boolean(t.diffStat && (t.diffStat.additions > 0 || t.diffStat.deletions > 0)))
  const codeTasks = props.tasks.filter(t => (t.delivery?.changedFiles?.length ?? 0) > 0)
  const handleCite = (refPath: string) => { props.onInsertFileRef?.(refPath); props.onBackToWorkspace() }

  const handleSubmitGen = async (e: FormEvent) => {
    e.preventDefault()
    if (!genPrompt.trim() || busyKey) return
    setBusyKey('gen'); setGenNotice('')
    try {
      const res = await submitMediaJob({ kind: genKind, prompt: genPrompt.trim(), wait: false })
      setGenPrompt('')
      setGenNotice(res.notice || (res.status === 'polling' ? '已提交异步轮询任务，完成后自动落盘' : '素材已生成并归档'))
      props.onToast?.('已提交媒体生成任务')
      await refreshLocal()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setGenNotice(msg); props.onToast?.(msg)
      await refreshLocal()
    } finally { setBusyKey('') }
  }

  const handleCancelJob = async (id: string) => {
    setBusyKey(`c:${id}`)
    try { await cancelMediaJob(id); await refreshLocal(); props.onToast?.('已取消生成任务') }
    catch (err) { props.onToast?.(err instanceof Error ? err.message : String(err)) }
    finally { setBusyKey('') }
  }

  const handlePin = async (item: MediaArtifactView) => {
    setBusyKey(`p:${item.id}`)
    try { await pinMediaArtifact(item.id, !item.pinned); await refreshLocal() }
    catch (err) { props.onToast?.(err instanceof Error ? err.message : String(err)) }
    finally { setBusyKey('') }
  }

  const handleDelete = async (id: string) => {
    if (armedDeleteId !== id) { setArmedDeleteId(id); return }
    setArmedDeleteId(''); setBusyKey(`d:${id}`)
    try { await deleteMediaArtifact(id); await refreshLocal(); props.onToast?.('已删除素材文件') }
    catch (err) { props.onToast?.(err instanceof Error ? err.message : String(err)) }
    finally { setBusyKey('') }
  }

  return (
    <div className="obs-section" data-testid="obs-artifacts-tab">
      <div className="obs-section-head">
        <h2 className="obs-section-title">代码待审交付 ({codeThreads.length + codeTasks.length})</h2>
        <span className="obs-section-note">点击即可并排审阅 Diff 或把文件路径 @引用 回总秘输入台</span>
      </div>

      {codeThreads.length === 0 && codeTasks.length === 0 ? (
        <div className="obs-card obs-empty">当前没有待合入或未清理的代码改动交付。</div>
      ) : (
        <div className="gov-list">
          {codeThreads.map(th => (
            <div key={th.id} className="gov-row">
              <div className="gov-row-main">
                <span className="gov-row-title">
                  {th.title || th.id}
                  {th.diffStat && <span className="diff-stat-chip mono tabular"><span className="diff-stat-add">+{th.diffStat.additions}</span><span className="diff-stat-del">-{th.diffStat.deletions}</span></span>}
                </span>
                <span className="gov-row-sub mono">{th.branch ?? th.workDir}</span>
              </div>
              <div className="topbar-group">
                <button type="button" className="btn btn-primary btn-xs" onClick={() => props.onOpenThread(th.id, 'changes')}><Columns2 size={11} /> 审阅 Diff</button>
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onOpenThread(th.id)}>进入现场 <ArrowUpRight size={11} /></button>
              </div>
            </div>
          ))}
          {codeTasks.map(tk => (
            <div key={tk.id} className="gov-row">
              <div className="gov-row-main">
                <span className="gov-row-title">{tk.title || tk.id} <span className="pill">{tk.delivery!.changedFiles!.length} 文件</span></span>
                <span className="gov-row-sub mono">{tk.delivery!.changedFiles!.slice(0, 3).join(', ')}</span>
              </div>
              <div className="topbar-group">
                {props.onInsertFileRef && tk.delivery!.changedFiles![0] && (
                  <button type="button" className="btn btn-ghost btn-xs" onClick={() => handleCite(tk.delivery!.changedFiles![0]!)}><AtSign size={11} /> @引用</button>
                )}
                {props.onOpenTask && <button type="button" className="btn btn-xs" onClick={() => props.onOpenTask!(tk.id)}>查看详情</button>}
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="obs-section-head">
        <h2 className="obs-section-title">生成素材库 (media-blobs · {media.length})</h2>
        <div className="topbar-group">
          <span className="obs-section-note">独立存放于 media-blobs/（不入记忆 Git 仓），支持 @media: 溯源引用</span>
          <button type="button" className="btn btn-primary btn-xs" data-testid="media-gen-toggle" onClick={() => setShowGen(s => !s)}>
            <Plus size={11} /> {showGen ? '收起生成' : '生成素材'}
          </button>
        </div>
      </div>

      {showGen && (
        <form className="media-gen-form" data-testid="media-gen-form" onSubmit={e => void handleSubmitGen(e)}>
          <select className="input input-sm" aria-label="媒体类型" value={genKind} onChange={e => setGenKind(e.target.value as MediaKind)}>
            <option value="image">图像</option><option value="video">视频</option><option value="audio">音频</option>
          </select>
          <input className="input input-sm" placeholder="输入提示词（受 AssetPolicy 与预算硬停闸门保护）" value={genPrompt} onChange={e => setGenPrompt(e.target.value)} />
          <button type="submit" className="btn btn-primary btn-xs" disabled={busyKey === 'gen' || !genPrompt.trim()}>{busyKey === 'gen' ? '提交中…' : '发起生成'}</button>
          {genNotice && <span className="gov-row-sub">{genNotice}</span>}
        </form>
      )}

      {jobs.length > 0 && (
        <div className="obs-card" data-testid="media-jobs-list">
          {jobs.slice(0, 5).map(j => (
            <div key={j.id} className="media-job-row">
              <span className="gov-row-sub">{j.kind.toUpperCase()} · {j.prompt.slice(0, 48)}</span>
              <div className="topbar-group">
                <span className={`pill ${j.status === 'completed' ? 'pill-sage' : j.status === 'failed' || j.status === 'blocked_prereq' ? 'pill-rust' : ''}`}>{JOB_STATUS_TEXT[j.status] ?? j.status}</span>
                {(j.status === 'queued' || j.status === 'running' || j.status === 'polling') && (
                  <button type="button" className="btn btn-ghost btn-xs" disabled={busyKey === `c:${j.id}`} onClick={() => void handleCancelJob(j.id)}><X size={11} /> 取消</button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {loadingMedia ? (
        <div className="obs-card obs-empty">正在扫描素材库…</div>
      ) : media.length === 0 ? (
        <div className="obs-card obs-empty">暂无生成的图像、视频或音频素材；调用生成器产出后将归档至此，支持溯源 Prompt 与一键 @引用。</div>
      ) : (
        <div className="media-grid">
          {media.map(item => (
            <div key={item.id} className="obs-card media-card" data-testid={`media-card-${item.id}`}>
              {item.kind === 'image' && <img className="media-preview-img" src={resolveApiUrl(item.url)} alt={item.title || item.id} loading="lazy" />}
              {item.kind === 'video' && <video className="media-preview-video" src={resolveApiUrl(item.url)} controls preload="metadata" />}
              {item.kind === 'audio' && <audio className="media-preview-audio" src={resolveApiUrl(item.url)} controls preload="metadata" />}
              <div className="gov-row-main">
                <span className="gov-row-title">
                  {item.kind === 'image' ? <FileImage size={13} /> : item.kind === 'video' ? <Film size={13} /> : <Music size={13} />}
                  {item.title || item.id}
                </span>
                {item.prompt && <span className="gov-row-sub">{item.prompt}</span>}
                <span className="gov-row-sub mono">
                  {item.provider ?? 'auto'}{item.model ? ` · ${item.model}` : ''}{item.costStatus === 'unmeasured' ? ' · 未计量按次保护' : item.costUsd !== undefined ? ` · $${item.costUsd.toFixed(4)}` : ''}
                </span>
              </div>
              <div className="media-card-actions">
                {props.onInsertFileRef && (
                  <button type="button" className="btn btn-ghost btn-xs" data-testid={`media-cite-${item.id}`} onClick={() => handleCite(`media:${item.id}`)}>
                    <AtSign size={11} /> @引用素材
                  </button>
                )}
                <div className="topbar-group">
                  <button type="button" className={`btn btn-ghost btn-xs${item.pinned ? ' pill-sage' : ''}`} disabled={busyKey === `p:${item.id}`} onClick={() => void handlePin(item)}>
                    <Pin size={11} /> {item.pinned ? '已置顶' : '置顶'}
                  </button>
                  <button type="button" className="btn btn-ghost btn-xs" disabled={busyKey === `d:${item.id}`} onClick={() => void handleDelete(item.id)}>
                    <Trash2 size={11} /> {armedDeleteId === item.id ? '确认删' : '删除'}
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
