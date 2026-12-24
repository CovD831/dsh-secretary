/** 静默慢响应诊断：区分工具执行中、等待模型首包、等待续传，非 running 态绝不误判为卡住。 */
export const STALL_THRESHOLD_SEC = 15

export type StallCause = 'tool_running' | 'awaiting_first_token' | 'awaiting_stream_resume'

export interface StallDiagnostic {
  readonly quietSec: number
  readonly cause: StallCause
  readonly label: string
  readonly detail: string
}

export interface ComputeStallInput {
  readonly status: string
  readonly quietSec: number
  readonly activeTool?: string
  readonly hasTurnOutput?: boolean
  readonly thresholdSec?: number
}

export function computeStallDiagnostic(inp: ComputeStallInput): StallDiagnostic | null {
  const threshold = inp.thresholdSec ?? STALL_THRESHOLD_SEC
  if (inp.status !== 'running' || inp.quietSec < threshold) return null

  const tool = inp.activeTool?.trim()
  if (tool) {
    return {
      quietSec: inp.quietSec,
      cause: 'tool_running',
      label: `安静 ${inp.quietSec}s · 仍在执行 ${tool}`,
      detail: `工具 ${tool} 持续执行中（已安静 ${inp.quietSec}s，进程存活）`,
    }
  }

  if (!inp.hasTurnOutput) {
    return {
      quietSec: inp.quietSec,
      cause: 'awaiting_first_token',
      label: `安静 ${inp.quietSec}s · 等待模型首包`,
      detail: `请求已发出，等待模型首包响应（${inp.quietSec}s）`,
    }
  }

  return {
    quietSec: inp.quietSec,
    cause: 'awaiting_stream_resume',
    label: `安静 ${inp.quietSec}s · 等待模型继续生成`,
    detail: `模型正在推理或组织工具参数（已安静 ${inp.quietSec}s）`,
  }
}
