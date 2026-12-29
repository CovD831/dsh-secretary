/** 态势「素材与交付」页签：统一承接代码待审交付与 stateDir/media-blobs 生成素材，支持一键 @引用。 */
import { ArrowUpRight, AtSign, Columns2, FileImage, Film, Music } from 'lucide-react'
import { useEffect, useState } from 'react'
import { fetchMediaArtifacts, type MediaArtifactItem } from '../../lib/api-assets'
import type { TaskRecord, ThreadRecord } from '../../types'
import type { DesktopSessionView } from '../DesktopSessionStage'

export function ArtifactsDeliveryTab(props: {
  readonly threads: readonly ThreadRecord[]
  readonly tasks: readonly TaskRecord[]
  readonly onOpenThread: (id: string, view?: DesktopSessionView) => void
  readonly onOpenTask?: (taskId?: string) => void
  readonly onInsertFileRef?: (path: string) => void
  readonly onBackToWorkspace: () => void
}) {
  const [media, setMedia] = useState<readonly MediaArtifactItem[]>([])
  const [loadingMedia, setLoadingMedia] = useState(true)

  useEffect(() => {
    let live = true
    void fetchMediaArtifacts().then(list => { if (live) setMedia(list) }).finally(() => { if (live) setLoadingMedia(false) })
    return () => { live = false }
  }, [])

  const codeThreads = props.threads.filter(t => !t.archivedAt && Boolean(t.diffStat && (t.diffStat.additions > 0 || t.diffStat.deletions > 0)))
  const codeTasks = props.tasks.filter(t => (t.delivery?.changedFiles?.length ?? 0) > 0)

  const handleCite = (refPath: string) => {
    props.onInsertFileRef?.(refPath)
    props.onBackToWorkspace()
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
                  {th.diffStat && (
                    <span className="diff-stat-chip mono tabular"><span className="diff-stat-add">+{th.diffStat.additions}</span><span className="diff-stat-del">-{th.diffStat.deletions}</span></span>
                  )}
                </span>
                <span className="gov-row-sub mono">{th.branch ?? th.workDir}</span>
              </div>
              <div className="topbar-group">
                <button type="button" className="btn btn-primary btn-xs" onClick={() => props.onOpenThread(th.id, 'changes')}>
                  <Columns2 size={11} /> 审阅 Diff
                </button>
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => props.onOpenThread(th.id)}>
                  进入现场 <ArrowUpRight size={11} />
                </button>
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
                  <button type="button" className="btn btn-ghost btn-xs" onClick={() => handleCite(tk.delivery!.changedFiles![0]!)}>
                    <AtSign size={11} /> @引用
                  </button>
                )}
                {props.onOpenTask && (
                  <button type="button" className="btn btn-xs" onClick={() => props.onOpenTask!(tk.id)}>查看详情</button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="obs-section-head">
        <h2 className="obs-section-title">生成素材库 (media-blobs · {media.length})</h2>
        <span className="obs-section-note">独立存放于状态目录 media-blobs/（不写入记忆 Git 仓），支持一键 @引用给编码工位</span>
      </div>

      {loadingMedia ? (
        <div className="obs-card obs-empty">正在扫描素材库…</div>
      ) : media.length === 0 ? (
        <div className="obs-card obs-empty">
          暂无生成的图像、视频或音频素材；调用生成器产出后将归档至此，支持溯源 Prompt 与一键 @引用。
        </div>
      ) : (
        <div className="media-grid">
          {media.map(item => (
            <div key={item.id} className="obs-card media-card">
              <div className="gov-row-main">
                <span className="gov-row-title">
                  {item.kind === 'image' ? <FileImage size={13} /> : item.kind === 'video' ? <Film size={13} /> : <Music size={13} />}
                  {item.title || item.id}
                </span>
                {item.prompt && <span className="gov-row-sub">{item.prompt}</span>}
              </div>
              {props.onInsertFileRef && (
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => handleCite(`media:${item.id}`)}>
                  <AtSign size={11} /> @引用素材
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
