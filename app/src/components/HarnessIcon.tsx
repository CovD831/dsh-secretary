import type { ReactNode } from 'react'

export type KnownHarness =
  | 'pi'
  | 'claude'
  | 'codex'
  | 'mcode'
  | 'omp'
  | 'opencode'
  | 'gemini'
  | 'agy'
  | 'dsh'
  | 'secretary'

const DISPLAY_NAMES: Record<KnownHarness, string> = {
  pi: 'Pi',
  claude: 'Claude Code',
  codex: 'Codex',
  mcode: 'MiniMax Code',
  omp: 'OMP',
  opencode: 'OpenCode',
  gemini: 'Gemini CLI',
  agy: 'Antigravity',
  dsh: 'DSH',
  secretary: '总秘',
}

function normalizeHarness(harness: string): KnownHarness | null {
  const key = harness.trim().toLowerCase()
  return key in DISPLAY_NAMES ? (key as KnownHarness) : null
}

/** Return the human-readable display name for a harness identifier. */
export function harnessDisplayName(harness: string): string {
  const known = normalizeHarness(harness)
  if (known) return DISPLAY_NAMES[known]
  const trimmed = harness.trim()
  return trimmed || 'Agent'
}

const STROKE_PROPS = {
  stroke: 'currentColor',
  strokeWidth: 2,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
}

function renderGlyph(key: KnownHarness | null): ReactNode {
  switch (key) {
    case 'claude':
      return <path {...STROKE_PROPS} d="M12 2.5v19M2.5 12h19M3.77 7.25l16.46 9.5M7.25 3.77l9.5 16.46M16.75 3.77l-9.5 16.46M20.23 7.25l-16.46 9.5" />
    case 'codex':
      return <path fill="currentColor" d="M22.282 9.821a5.985 5.985 0 0 0-.516-4.91 6.046 6.046 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a5.985 5.985 0 0 0-3.998 2.9 6.046 6.046 0 0 0 .743 7.097 5.98 5.98 0 0 0 .51 4.911 6.051 6.051 0 0 0 6.515 2.9A5.985 5.985 0 0 0 13.26 24a6.056 6.056 0 0 0 5.772-4.206 5.99 5.99 0 0 0 3.997-2.9 6.056 6.056 0 0 0-.747-7.073zM13.26 22.43a4.476 4.476 0 0 1-2.876-1.04l.141-.081 4.779-2.758a.795.795 0 0 0 .392-.681v-6.737l2.02 1.168a.071.071 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494zM3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085 4.783 2.759a.771.771 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646zM2.34 7.896a4.485 4.485 0 0 1 2.366-1.973V11.6a.766.766 0 0 0 .388.676l5.815 3.355-2.02 1.168a.076.076 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855l-5.833-3.387L15.119 7.2a.076.076 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667zm2.01-3.023l-.141-.085-4.774-2.782a.776.776 0 0 0-.785 0L9.409 9.23V6.897a.066.066 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135l-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.795.795 0 0 0-.393.681zm1.097-2.365l2.602-1.5 2.607 1.5v2.999l-2.597 1.5-2.607-1.5Z" />
    case 'mcode':
      return (
        <>
          <rect x="3.5" y="4.5" width="17" height="15" rx="4" stroke="currentColor" strokeWidth="1.8" />
          <path {...STROKE_PROPS} strokeWidth={1.8} d="M7.5 15V9l4.5 3.5L16.5 9v6" />
        </>
      )
    case 'gemini':
      return <path fill="currentColor" d="M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58 12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81" />
    case 'pi':
      return <path {...STROKE_PROPS} d="M5 7h14M9.25 7v11M14.75 7v8.5a2.25 2.25 0 0 0 2.75 2.2" />
    case 'omp':
      return (
        <>
          <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.8" />
          <path {...STROKE_PROPS} strokeWidth={1.9} d="M7.5 9.25h9M10 9.25v6.5M14 9.25v5a1.5 1.5 0 0 0 1.75 1.45" />
        </>
      )
    case 'opencode':
      return <path {...STROKE_PROPS} d="M8.5 7 3.5 12l5 5M15.5 7l5 5-5 5M13.5 5.5l-3 13" />
    case 'agy':
      return <path {...STROKE_PROPS} d="M12 3.5 4.5 19.5l7.5-3.5 7.5 3.5z" />
    case 'dsh':
      return (
        <>
          <rect x="3" y="4.5" width="18" height="15" rx="3" stroke="currentColor" strokeWidth="1.8" />
          <path {...STROKE_PROPS} strokeWidth={1.9} d="M7.5 9.5 10.5 12l-3 2.5M12.5 14.5h4" />
        </>
      )
    case 'secretary':
      return (
        <>
          <circle cx="12" cy="12" r="3" stroke="currentColor" strokeWidth="1.8" />
          <path {...STROKE_PROPS} strokeWidth={1.8} d="M12 3v3M12 18v3M3 12h3M18 12h3" />
        </>
      )
    default:
      return <path {...STROKE_PROPS} strokeWidth={1.8} d="M12 3 20 7.5v9L12 21l-8-4.5v-9z" />
  }
}

export interface HarnessIconProps {
  harness: string
  size?: number
  className?: string
}

/** Monochrome currentColor SVG icon for an execution harness or secretary. */
export function HarnessIcon({ harness, size = 14, className }: HarnessIconProps) {
  const key = normalizeHarness(harness)
  const label = harnessDisplayName(harness)
  const cls = className ? `harness-icon ${className}` : 'harness-icon'

  return (
    <span className={cls}>
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" role="img" aria-label={label}>
        <title>{label}</title>
        {renderGlyph(key)}
      </svg>
    </span>
  )
}
