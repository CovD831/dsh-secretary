export interface WorkerColorSpec {
  readonly shirt: readonly [string, string, string]
  readonly hair: readonly [string, string]
}

export const WORKER_VARIANTS: readonly WorkerColorSpec[] = [
  { shirt: ['#4D7EA8', '#3B6387', '#6E9BC2'], hair: ['#3A281E', '#251812'] },
  { shirt: ['#3E7C6B', '#2C5E50', '#5FA08D'], hair: ['#5C3D28', '#3D2618'] },
  { shirt: ['#B86B43', '#8E4E2E', '#D58C63'], hair: ['#4E4A47', '#322F2C'] },
]

export const STUDIO_PALETTE = {
  walnutBg: '#201a18',
  walnutGlowInner: 'rgba(54, 43, 36, 0.85)',
  walnutGlowOuter: 'rgba(32, 26, 24, 0)',
  shadowFill: 'rgba(26, 20, 18, 0.34)',
  isoShadowRgb: '26, 20, 18',
  silhouetteFill: [255, 244, 214, 36] as const,
  silhouetteEdge: [242, 169, 59, 255] as const,
  wallTop: '#5a463a',
  wallCap: '#4a3428',
  wallStroke: '#1a1412',
  wallCutawayShaded: '#7a6150',
  wallCutawayLit: '#8a6f5b',
  wallPlasterShaded: '#bfa48c',
  wallPlasterLit: '#d9c4a8',
  wallBaseCutaway: '#3a2e28',
  wallBaseBack: '#4a3428',
  wallBasePart: '#6b4a32',
  bubbleBorder: '#1a1412',
  bubbleDecisionRgb: '245, 179, 53',
  bubbleReviewBg: '#dff2f0',
  bubbleReviewFg: '#2e6653',
  bubbleDoneBg: '#e3f5ea',
  bubbleDoneFg: '#2e6653',
  bubbleWorkBg: '#efe5d6',
  bubbleWorkActive: '#2e6653',
  bubbleWorkMuted: '#6b5648',
  dreamerGlowRgb: '242, 189, 86',
  lightWindowInner: 'rgba(255, 240, 204, 0.22)',
  lightWarmInner: 'rgba(242, 169, 59, 0.30)',
  lightOuter: 'rgba(242, 169, 59, 0)',
  tagBg: 'rgba(26, 20, 18, 0.88)',
  tagBorderAlert: '#f2a93b',
  tagBorderNormal: '#7c604c',
  tagTextAlert: '#f7ca73',
  tagTextNormal: '#e8dccb',
} as const
