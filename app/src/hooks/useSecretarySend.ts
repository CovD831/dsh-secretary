/** 统一发送分发 Hook：支持总秘 0ms 乐观上屏、工位直连消息与 steer/followUp 投递。 */
import { useCallback, type MutableRefObject } from 'react'
import type { ComposerSendPayload } from '../components/composer/types'
import { api } from '../lib/api'
import type { ThreadRecord } from '../types'

export interface UseSecretarySendDeps {
  readonly activeThread?: ThreadRecord
  readonly selectedWorkspaceId?: string
  readonly secBusyRef: MutableRefObject<boolean>
  readonly setSecBusy: (busy: boolean) => void
  readonly setSecStream: (text: string) => void
  readonly setSecTools: (tools: Array<{ toolName: string; phase: string }>) => void
  readonly flashToast: (msg: string) => void
}

export function useSecretarySend(deps: UseSecretarySendDeps) {
  const { activeThread, selectedWorkspaceId, secBusyRef, setSecBusy, setSecStream, setSecTools, flashToast } = deps

  return useCallback(async (payload: ComposerSendPayload) => {
    if (activeThread) {
      const res = await api.sendThreadMessage(activeThread.id, payload)
      if (res.note) flashToast(res.note)
      return
    }
    if (secBusyRef.current) {
      await api.steerSecretaryChat(payload.text, payload.delivery === 'queue' ? 'followUp' : 'steer')
      return
    }
    secBusyRef.current = true
    setSecBusy(true)
    try {
      await api.sendSecretaryChat(payload.text, {
        workspaceId: payload.workspaceId ?? selectedWorkspaceId,
        files: payload.files,
        attachmentIds: payload.attachmentIds,
      })
    } finally {
      secBusyRef.current = false
      setSecBusy(false)
      setSecStream('')
      setSecTools([])
    }
  }, [activeThread, selectedWorkspaceId, secBusyRef, setSecBusy, setSecStream, setSecTools, flashToast])
}
