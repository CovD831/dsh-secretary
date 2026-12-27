/** 输入台左下角紧凑 + 菜单：收纳附件、@文件、/命令与快捷指令浮层。 */
import { AtSign, Camera, Image as ImageIcon, Paperclip, Plus, Slash } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { DesktopQuickCommandsPopover } from './DesktopQuickCommandsPopover'

export interface ComposerPlusMenuProps {
  readonly mode: 'thread' | 'secretary'
  readonly workspaceId?: string
  readonly effectiveWsId?: string
  readonly threadId?: string
  readonly uploading: boolean
  readonly onPickFile: () => void
  readonly onSnapAndDictate?: () => void
  readonly onTriggerAt: () => void
  readonly onTriggerSlash: () => void
  readonly onInsertDraft: (text: string) => void
  readonly onSendPrompt: (text: string) => Promise<void>
  readonly onToast?: (msg: string) => void
}

export function ComposerPlusMenu(props: ComposerPlusMenuProps) {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open) return
    const onDoc = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey) }
  }, [open])

  return (
    <div ref={wrapRef} className="composer-pop-anchor">
      <button
        type="button"
        className={`composer-tool-btn composer-plus-btn${open ? ' is-open' : ''}`}
        data-testid="composer-plus-btn"
        aria-expanded={open}
        aria-label="添加附件与快捷操作"
        title="添加附件与快捷操作"
        onClick={() => setOpen(v => !v)}
      >
        <Plus size={15} />
      </button>

      <div
        className="composer-ctx-popover composer-plus-popover"
        hidden={!open}
        role="menu"
        aria-label="添加与快捷工具"
      >
        <button
          type="button"
          role="menuitem"
          className="composer-pop-item"
          data-testid="composer-attach-btn"
          disabled={props.uploading}
          onClick={() => { setOpen(false); props.onPickFile() }}
        >
          <span className="composer-pop-title">
            {props.uploading ? <ImageIcon size={13} /> : <Paperclip size={13} />}
            添加图片或文件
          </span>
        </button>

        {props.onSnapAndDictate && (
          <button
            type="button"
            role="menuitem"
            className="composer-pop-item"
            data-testid="composer-snap-voice-btn"
            disabled={props.uploading}
            onClick={() => { setOpen(false); props.onSnapAndDictate?.() }}
          >
            <span className="composer-pop-title">
              <Camera size={13} />
              抓拍屏幕并口述
            </span>
          </button>
        )}

        {(props.mode === 'secretary' || Boolean(props.workspaceId)) && (
          <button
            type="button"
            role="menuitem"
            className="composer-pop-item"
            data-testid="composer-at-btn"
            onClick={() => { setOpen(false); props.onTriggerAt() }}
          >
            <span className="composer-pop-title">
              <AtSign size={13} />
              引用工作区文件
            </span>
            <span className="composer-pop-right mono">@</span>
          </button>
        )}

        <button
          type="button"
          role="menuitem"
          className="composer-pop-item"
          data-testid="composer-slash-btn"
          onClick={() => { setOpen(false); props.onTriggerSlash() }}
        >
          <span className="composer-pop-title">
            <Slash size={13} />
            插入快捷命令
          </span>
          <span className="composer-pop-right mono">/</span>
        </button>

        <DesktopQuickCommandsPopover
          asMenuItem
          workspaceId={props.effectiveWsId}
          threadId={props.threadId}
          onInsertDraft={props.onInsertDraft}
          onSendPrompt={props.onSendPrompt}
          onToast={props.onToast}
          onAfterInsert={() => setOpen(false)}
        />
      </div>
    </div>
  )
}
