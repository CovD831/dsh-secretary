import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { api } from '../../lib/api'
import type { AppSettings } from '../../types'

type SubagentField = 'maxConcurrentSubagents' | 'maxSubagentDepth'

interface FieldMeta {
  readonly label: string
  readonly defaultVal: number
  readonly min: number
  readonly max: number
  readonly noticeSet: (n: number) => string
  readonly noticeReset: string
}

const FIELDS: Record<SubagentField, FieldMeta> = {
  maxConcurrentSubagents: {
    label: '子代理最大并发数',
    defaultVal: 2,
    min: 1,
    max: 16,
    noticeSet: n => `已更新子代理最大并发数为 ${n}`,
    noticeReset: '已恢复子代理最大并发数为默认值 2',
  },
  maxSubagentDepth: {
    label: '子代理最大递归深度',
    defaultVal: 1,
    min: 0,
    max: 3,
    noticeSet: n => (n === 0 ? '已禁用子代理派发（递归深度 0）' : `已更新子代理最大递归深度为 ${n}`),
    noticeReset: '已恢复子代理最大递归深度为默认值 1',
  },
}

const toDraft = (val: number | undefined, fallback: number): string =>
  val !== undefined ? String(val) : String(fallback)

export function SubagentRoutingSection(props: {
  readonly settings: AppSettings
  readonly onMessage: (msg: string) => void
  readonly onRefresh: () => void
}) {
  const [concDraft, setConcDraft] = useState(() => toDraft(props.settings.maxConcurrentSubagents, FIELDS.maxConcurrentSubagents.defaultVal))
  const [depthDraft, setDepthDraft] = useState(() => toDraft(props.settings.maxSubagentDepth, FIELDS.maxSubagentDepth.defaultVal))
  const [error, setError] = useState('')
  const [savingField, setSavingField] = useState<SubagentField | null>(null)
  const lastValRef = useRef<Record<SubagentField, number | undefined>>({
    maxConcurrentSubagents: props.settings.maxConcurrentSubagents,
    maxSubagentDepth: props.settings.maxSubagentDepth,
  })

  useEffect(() => {
    lastValRef.current.maxConcurrentSubagents = props.settings.maxConcurrentSubagents
    setConcDraft(toDraft(props.settings.maxConcurrentSubagents, FIELDS.maxConcurrentSubagents.defaultVal))
  }, [props.settings.maxConcurrentSubagents])

  useEffect(() => {
    lastValRef.current.maxSubagentDepth = props.settings.maxSubagentDepth
    setDepthDraft(toDraft(props.settings.maxSubagentDepth, FIELDS.maxSubagentDepth.defaultVal))
  }, [props.settings.maxSubagentDepth])

  const setDraft = (field: SubagentField, value: string) => {
    if (field === 'maxConcurrentSubagents') setConcDraft(value)
    else setDepthDraft(value)
  }

  const commitField = async (field: SubagentField, raw: string) => {
    const meta = FIELDS[field]
    const trimmed = raw.trim()
    const prevVal = lastValRef.current[field]
    const prevDraft = toDraft(prevVal, meta.defaultVal)

    if (!trimmed) {
      setError('')
      setDraft(field, String(meta.defaultVal))
      lastValRef.current[field] = undefined
      setSavingField(field)
      try {
        await api.patchSettings({ [field]: null as unknown as undefined })
        props.onMessage(meta.noticeReset)
        props.onRefresh()
      } catch (e) {
        lastValRef.current[field] = prevVal
        setDraft(field, prevDraft)
        const msg = e instanceof Error ? e.message : String(e)
        setError(msg)
        props.onMessage(msg)
      } finally {
        setSavingField(null)
      }
      return
    }

    const n = Number(trimmed)
    if (!Number.isInteger(n) || n < meta.min || n > meta.max) {
      setError(`${meta.label}须为 ${meta.min}–${meta.max} 的整数`)
      return
    }

    setError('')
    setDraft(field, String(n))
    const effective = prevVal !== undefined ? prevVal : meta.defaultVal
    if (n === effective) return

    lastValRef.current[field] = n
    setSavingField(field)
    try {
      await api.patchSettings({ [field]: n })
      props.onMessage(meta.noticeSet(n))
      props.onRefresh()
    } catch (e) {
      lastValRef.current[field] = prevVal
      setDraft(field, prevDraft)
      const msg = e instanceof Error ? e.message : String(e)
      setError(msg)
      props.onMessage(msg)
    } finally {
      setSavingField(null)
    }
  }

  const onNumKeyDown = (field: SubagentField, e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault()
      void commitField(field, e.currentTarget.value)
    }
  }

  return (
    <section className="gov-section" data-setting-id="routing-subagents">
      <div className="gov-section-head">
        <h3 className="gov-section-title">子代理调度</h3>
        <span className="gov-row-sub">失焦或回车即刻生效</span>
      </div>
      <div className="gov-pref-list">
        <div className="gov-pref-row">
          <div className="gov-pref-copy">
            <span className="gov-pref-title">子代理最大并发数</span>
            <span className="gov-pref-desc">同时运行的并行 Worktree 与子代理上限，默认 2，范围 1–16；原地模式单仓自动互斥为 1</span>
          </div>
          <div className="gov-pref-ctrl">
            <input
              className="input input-sm mono gov-num-input"
              type="number"
              min={1}
              max={16}
              step={1}
              placeholder="2"
              data-testid="routing-subagent-concurrency"
              aria-label="子代理最大并发数"
              disabled={savingField === 'maxConcurrentSubagents'}
              value={concDraft}
              onChange={e => setConcDraft(e.target.value)}
              onBlur={e => void commitField('maxConcurrentSubagents', e.currentTarget.value)}
              onKeyDown={e => onNumKeyDown('maxConcurrentSubagents', e)}
            />
          </div>
        </div>
        <div className="gov-pref-row">
          <div className="gov-pref-copy">
            <span className="gov-pref-title">子代理最大递归深度</span>
            <span className="gov-pref-desc">0 禁止派发子代理，1 仅主会话派发，2–3 允许内置工位继续召唤下级辅助子代理</span>
          </div>
          <div className="gov-pref-ctrl">
            <input
              className="input input-sm mono gov-num-input"
              type="number"
              min={0}
              max={3}
              step={1}
              placeholder="1"
              data-testid="routing-subagent-depth"
              aria-label="子代理最大递归深度"
              disabled={savingField === 'maxSubagentDepth'}
              value={depthDraft}
              onChange={e => setDepthDraft(e.target.value)}
              onBlur={e => void commitField('maxSubagentDepth', e.currentTarget.value)}
              onKeyDown={e => onNumKeyDown('maxSubagentDepth', e)}
            />
          </div>
        </div>
      </div>
      {error && <div className="gov-inline-error" role="alert">{error}</div>}
    </section>
  )
}
