/** 统一发送分发 Hook：支持总秘 0ms 乐观上屏、工位直连消息与 steer/followUp 投递。 */
import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import type { ComposerSendPayload } from '../components/composer/types'
import { ApiHttpError, api } from '../lib/api'
import { formatHumanError } from '../lib/feed-digest'
import { insertOptimisticBossEntry, removeOptimisticBossEntry } from '../lib/feed-reducer'
import type { WorkbenchStateLedger } from '../lib/state-ledger'
import type { FeedEntry, ThreadRecord } from '../types'

const REJECT_HTTP_STATUSES = new Set([400, 409, 413, 422])

function isExplicitRejectError(err: unknown): boolean {
  if (err instanceof ApiHttpError) return REJECT_HTTP_STATUSES.has(err.status)
  const status = (err as { status?: unknown } | null)?.status
  return typeof status === 'number' && REJECT_HTTP_STATUSES.has(status)
}

export interface UseSecretarySendDeps {
  readonly activeThread?: ThreadRecord
  readonly selectedWorkspaceId?: string
  readonly secBusyRef: MutableRefObject<boolean>
  readonly bossTurnInFlightRef?: MutableRefObject<boolean>
  readonly setSecBusy: (busy: boolean) => void
  readonly setSecStream: (text: string) => void
  readonly setSecTools: (tools: Array<{ toolName: string; phase: string }>) => void
  readonly setFeed: Dispatch<SetStateAction<FeedEntry[]>>
  readonly ledger?: WorkbenchStateLedger
  readonly flashToast: (msg: string) => void
}

export function useSecretarySend(deps: UseSecretarySendDeps) {
  const { activeThread, selectedWorkspaceId, secBusyRef, bossTurnInFlightRef, setSecBusy, setSecStream, setSecTools, setFeed, ledger, flashToast } = deps

  return useCallback(async (payload: ComposerSendPayload) => {
    if (activeThread) {
      const res = await api.sendThreadMessage(activeThread.id, payload)
      if (res.note) flashToast(res.note)
      return
    }
    if ((bossTurnInFlightRef ?? secBusyRef).current) {
      await api.steerSecretaryChat(payload.text, payload.delivery === 'queue' ? 'followUp' : 'steer')
      return
    }
    const rand = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 10)
      : Math.random().toString(36).slice(2, 12)
    const clientMsgId = `cmsg-${rand}`
    const workspaceId = payload.workspaceId ?? selectedWorkspaceId
    const optimistic: FeedEntry = {
      id: clientMsgId,
      at: new Date().toISOString(),
      role: 'boss',
      kind: 'message',
      text: payload.text,
      meta: {
        optimistic: true,
        clientMsgId,
        ...(payload.secretaryMode === 'plan' ? { brainMode: 'plan' } : {}),
        ...(workspaceId ? { workspaceId } : {}),
        ...(payload.files.length ? { files: payload.files } : {}),
      },
    }
    ledger?.markFeedLiveWrite(clientMsgId)
    setFeed(prev => insertOptimisticBossEntry(prev, optimistic))
    secBusyRef.current = true
    if (bossTurnInFlightRef) bossTurnInFlightRef.current = true
    setSecBusy(true)
    try {
      await api.sendSecretaryChat(payload.text, {
        workspaceId,
        files: payload.files,
        attachmentIds: payload.attachmentIds,
        clientMsgId,
        ...(payload.secretaryMode ? { mode: payload.secretaryMode } : {}),
      })
      secBusyRef.current = false
      if (bossTurnInFlightRef) bossTurnInFlightRef.current = false
      setSecBusy(false)
      setSecStream('')
      setSecTools([])
    } catch (err) {
      secBusyRef.current = false
      if (bossTurnInFlightRef) bossTurnInFlightRef.current = false
      setSecBusy(false)
      setSecStream('')
      setSecTools([])
      if (isExplicitRejectError(err)) {
        ledger?.markFeedTombstone(clientMsgId)
        setFeed(prev => removeOptimisticBossEntry(prev, clientMsgId))
        throw err
      }
      const safeErr = formatHumanError(err instanceof Error ? err.message : '网络异常，请确认消息发送状态')
      if (err instanceof ApiHttpError) {
        const errId = `cerr-${clientMsgId}`
        const errEntry: FeedEntry = {
          id: errId, at: new Date().toISOString(), role: 'system', kind: 'delivery',
          text: '总秘回复中断', meta: { status: 'error', clientMsgId, error: safeErr },
        }
        ledger?.markFeedLiveWrite(errId)
        setFeed(prev => prev.some(e => e.id === errId || (e.kind === 'delivery' && e.meta?.status === 'error' && e.at >= optimistic.at)) ? prev : [...prev, errEntry])
      }
      flashToast(safeErr)
    }
  }, [activeThread, selectedWorkspaceId, secBusyRef, bossTurnInFlightRef, setSecBusy, setSecStream, setSecTools, setFeed, ledger, flashToast])
}
