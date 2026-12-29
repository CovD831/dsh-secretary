/** 吸底审批卡防误触 Hook：跟踪弹出时机、预存草稿、浮层遮挡与切回前台冷却重置。 */
import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import {
  canApproveWithEmptyEnter,
  decideRulingDockAction,
  isExplicitSlashCommand,
  isToolLikeApproval,
  rulingDockIdleHint,
  rulingDockIgnoreHint,
  type RulingDockSeen,
} from '../../lib/ruling-dock'
import type { ResolveRulingFn, RulingItem } from '../../types'

export function isComposerCovered(doc?: Document | null): boolean {
  return Boolean(doc?.querySelector('.modal-backdrop, [aria-modal="true"]'))
}

export interface UseRulingDockGuardInput {
  readonly topRuling?: RulingItem
  readonly pendingRulings?: readonly RulingItem[]
  readonly draftValue: string
  readonly hasAttachments: boolean
  readonly onDraftChange: (v: string) => void
  readonly onResolveRuling: ResolveRulingFn
  readonly clearTextarea?: () => void
}

export function useRulingDockGuard(input: UseRulingDockGuardInput) {
  const { draftValue, hasAttachments, onDraftChange, onResolveRuling, clearTextarea } = input
  const [dockIdx, setDockIdx] = useState(0)
  const rulingList = input.pendingRulings ?? (input.topRuling ? [input.topRuling] : [])
  const safeIdx = rulingList.length > 0 ? Math.min(dockIdx, rulingList.length - 1) : 0
  const topRuling = rulingList[safeIdx]
  const draftRef = useRef(draftValue)
  draftRef.current = draftValue
  const seenRef = useRef<RulingDockSeen | null>(null)
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [carried, setCarried] = useState(false)
  const [flashHint, setFlashHint] = useState('')

  const triggerFlash = (msg: string) => {
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current)
    setFlashHint(msg)
    flashTimerRef.current = setTimeout(() => {
      setFlashHint('')
      flashTimerRef.current = undefined
    }, 3000)
  }

  useEffect(() => () => { if (flashTimerRef.current) clearTimeout(flashTimerRef.current) }, [])

  useEffect(() => {
    if (flashTimerRef.current) { clearTimeout(flashTimerRef.current); flashTimerRef.current = undefined }
    setFlashHint('')
    if (!topRuling) {
      seenRef.current = null
      setCarried(false)
      return
    }
    const hasCarried = draftRef.current.trim().length > 0
    seenRef.current = { rulingId: topRuling.id, shownAt: Date.now(), carried: hasCarried }
    setCarried(hasCarried)
  }, [topRuling?.id])

  useEffect(() => {
    if (seenRef.current?.carried && draftValue.trim().length === 0) {
      seenRef.current = { ...seenRef.current, shownAt: Date.now(), carried: false }
      setCarried(false)
    }
  }, [draftValue])

  useEffect(() => {
    if (!topRuling || typeof document === 'undefined') return
    const resetCooldown = () => {
      if (seenRef.current?.rulingId === topRuling.id) {
        seenRef.current = { ...seenRef.current, shownAt: Date.now() }
      }
    }
    const onVisibility = () => { if (!document.hidden) resetCooldown() }
    let wasCovered = isComposerCovered(document)
    const observer = typeof MutationObserver !== 'undefined' && document.body
      ? new MutationObserver(() => {
        const covered = isComposerCovered(document)
        if (wasCovered && !covered) resetCooldown()
        wasCovered = covered
      })
      : null
    document.addEventListener('visibilitychange', onVisibility)
    observer?.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'aria-modal'] })
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      observer?.disconnect()
    }
  }, [topRuling?.id])

  const markDraftCleared = () => {
    if (seenRef.current) {
      seenRef.current = { ...seenRef.current, shownAt: Date.now(), carried: false }
      setCarried(false)
    }
  }

  const markDraftCarried = () => {
    if (seenRef.current) {
      seenRef.current = { ...seenRef.current, carried: true }
      setCarried(true)
    }
  }

  const trimmed = draftValue.trim()
  const sameRuling = Boolean(topRuling && seenRef.current?.rulingId === topRuling.id)
  const effectiveCarried = topRuling && trimmed.length > 0 ? (sameRuling ? carried : true) : false
  const activeFlashHint = sameRuling ? flashHint : ''
  const postDraftReason = Boolean(
    topRuling && isToolLikeApproval(topRuling) && !effectiveCarried && trimmed && !isExplicitSlashCommand(trimmed),
  ) ? trimmed : ''

  const handleEnter = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!topRuling) return false
    const now = Date.now()
    const rawText = e.currentTarget?.value ?? draftValue
    const seen = seenRef.current?.rulingId === topRuling.id
      ? seenRef.current
      : { rulingId: topRuling.id, shownAt: now, carried: rawText.trim().length > 0 }
    const res = decideRulingDockAction(topRuling, {
      text: rawText,
      hasAttachments,
      seen,
      now,
      repeat: e.repeat,
      modEnter: e.metaKey || e.ctrlKey,
      covered: isComposerCovered(typeof document !== 'undefined' ? document : null),
    })
    if (res.action === 'passthrough') return false
    if (res.action === 'ignore') {
      triggerFlash(rulingDockIgnoreHint(res.why))
      return true
    }
    if (res.action === 'reject') {
      clearTextarea?.()
      onDraftChange('')
      markDraftCleared()
      void onResolveRuling(topRuling.id, 'reject', false, undefined, undefined, res.note)
      return true
    }
    setFlashHint('')
    void onResolveRuling(topRuling.id, 'approve', false, res.grantScope)
    return true
  }

  const resolveFromDock: ResolveRulingFn = async (id, decision, falseBlock, grantScope, selectedOptionId, note) => {
    const finalNote = decision === 'reject' && !note && postDraftReason ? postDraftReason : note
    if (decision === 'reject' && finalNote && finalNote === postDraftReason) {
      clearTextarea?.()
      onDraftChange('')
      markDraftCleared()
    }
    await onResolveRuling(id, decision, falseBlock, grantScope, selectedOptionId, finalNote)
  }

  const allowEmptyEnter = Boolean(topRuling && canApproveWithEmptyEnter(topRuling))
  const hintText = activeFlashHint || (topRuling ? rulingDockIdleHint(topRuling, effectiveCarried, Boolean(postDraftReason)) : '')
  const announceText = activeFlashHint || (topRuling ? `${topRuling.question}。${hintText}` : '')

  return {
    handleEnter,
    markDraftCleared,
    markDraftCarried,
    dockProps: {
      activeIndex: safeIdx,
      onSelectIndex: setDockIdx,
      hintText,
      announceText,
      rejectReason: postDraftReason,
      allowEmptyEnter,
      onResolveRuling: resolveFromDock,
    },
  }
}
