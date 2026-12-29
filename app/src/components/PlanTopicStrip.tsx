/** 顶栏深谋规划主题条：置入 Slot 2 顶栏同行，绝不堆叠于 Slot 5 输入卡上方。 */
export function PlanTopicStrip(props: {
  readonly topic?: string
  readonly onDispatchPlan: () => void
  readonly onExitPlan: () => void
}) {
  const topicText = props.topic?.trim() || '多轮深度规划'
  const shortTopic = topicText.length > 26 ? `${topicText.slice(0, 25)}…` : topicText
  return (
    <div className="topbar-plan-strip" data-testid="topbar-plan-strip">
      <span className="pill pill-slate">深谋</span>
      <span className="topbar-plan-topic" title={topicText}>{shortTopic}</span>
      <button type="button" className="btn btn-primary btn-xs" data-testid="plan-dispatch-btn" onClick={props.onDispatchPlan}>
        按计划派发
      </button>
      <button type="button" className="btn btn-ghost btn-xs" data-testid="plan-exit-btn" onClick={props.onExitPlan}>
        切回快答
      </button>
    </div>
  )
}
