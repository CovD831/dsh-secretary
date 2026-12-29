/** Phase 4 态势/素材/Muse 实时状态订阅 Hook（按激活状态按需拉取 + 监听 SSE 事件，仅运行期轻轮询）。 */
import { useCallback, useEffect, useState } from 'react'
import {
  fetchMediaState, fetchMuseStatus,
  type MediaArtifactView, type MediaJobView, type MediaStatsView, type MuseTaskView,
} from '../lib/api-media-muse'

export interface Phase4LiveState {
  readonly mediaItems: readonly MediaArtifactView[]
  readonly mediaJobs: readonly MediaJobView[]
  readonly mediaStats: MediaStatsView | null
  readonly mediaLoading: boolean
  readonly museTasks: readonly MuseTaskView[]
  readonly refresh: () => Promise<void>
}

export function usePhase4LiveState(active: boolean): Phase4LiveState {
  const [mediaItems, setMediaItems] = useState<readonly MediaArtifactView[]>([])
  const [mediaJobs, setMediaJobs] = useState<readonly MediaJobView[]>([])
  const [mediaStats, setMediaStats] = useState<MediaStatsView | null>(null)
  const [mediaLoading, setMediaLoading] = useState(active)
  const [museTasks, setMuseTasks] = useState<readonly MuseTaskView[]>([])

  const refresh = useCallback(async () => {
    const [mRes, uRes] = await Promise.allSettled([fetchMediaState(), fetchMuseStatus()])
    if (mRes.status === 'fulfilled') {
      setMediaItems(mRes.value.items)
      setMediaJobs(mRes.value.jobs)
      setMediaStats(mRes.value.stats ?? null)
    }
    if (uRes.status === 'fulfilled') setMuseTasks(uRes.value.tasks)
    setMediaLoading(false)
  }, [])

  useEffect(() => {
    if (!active) return
    setMediaLoading(true)
    void refresh()
    const onBus = () => { void refresh() }
    window.addEventListener('dsh:phase4-event', onBus)
    return () => { window.removeEventListener('dsh:phase4-event', onBus) }
  }, [active, refresh])

  const hasPendingJob = mediaJobs.some(j => j.status === 'queued' || j.status === 'running' || j.status === 'polling')
  useEffect(() => {
    if (!active || !hasPendingJob) return
    const timer = window.setInterval(() => { void refresh() }, 3500)
    return () => { window.clearInterval(timer) }
  }, [active, hasPendingJob, refresh])

  return { mediaItems, mediaJobs, mediaStats, mediaLoading, museTasks, refresh }
}
