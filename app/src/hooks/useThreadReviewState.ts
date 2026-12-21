/** 跟踪工位 Diff 已阅指纹：进入变更审阅或 Live Diff 面板即消除「待验收」标记，返工产出新改动自动重亮。 */
import { useEffect, useState } from 'react'
import type { DesktopSessionView } from '../components/DesktopSessionStage'
import type { DockTabId } from '../components/dock/DiffDock'
import {
  hasLiveUnmergedDiff, pruneReviewedMap, readReviewedMap,
  threadReviewFingerprint, writeReviewedMap,
} from '../lib/thread-review-state'
import type { ThreadRecord } from '../types'

export function useThreadReviewState(
  threads: readonly ThreadRecord[],
  activeId: string,
  desktopView: DesktopSessionView,
  dockOpen: boolean,
  dockTab: DockTabId,
): Readonly<Record<string, string>> {
  const [reviewedMap, setReviewedMap] = useState<Record<string, string>>(() => readReviewedMap())

  useEffect(() => {
    const viewingDiff = activeId !== 'secretary'
      && (desktopView === 'changes' || (dockOpen && dockTab === 'diff'))
    if (!viewingDiff) return
    const th = threads.find(t => t.id === activeId)
    if (!th || th.status !== 'idle' || !hasLiveUnmergedDiff(th)) return
    const fp = threadReviewFingerprint(th)
    setReviewedMap(prev => {
      if (prev[th.id] === fp) return prev
      const next = pruneReviewedMap({ ...prev, [th.id]: fp }, threads)
      writeReviewedMap(next)
      return next
    })
  }, [threads, activeId, desktopView, dockOpen, dockTab])

  return reviewedMap
}
