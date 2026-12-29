/** 统一回环网关滑动租约表：SHA-256 摘要恒定时间比对（内存零明文）、活跃顺延 1h、24h 硬上限与按工位吊销。 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

export const GATEWAY_TOKEN_PREFIX = 'gw_'
export const DEFAULT_SLIDING_TTL_MS = 60 * 60_000
export const DEFAULT_HARD_TTL_MS = 24 * 60 * 60_000

export interface GatewayLeaseScope {
  readonly threadId?: string
  readonly taskId?: string
  readonly workspaceId?: string
  readonly workDir?: string
  readonly role?: 'planner' | 'worker'
  readonly capabilities?: readonly string[]
  readonly readOnlyOnly?: boolean
  readonly headless?: boolean
  readonly kind?: 'thread' | 'internal'
}

export interface GatewayLeaseInfo {
  readonly scope: GatewayLeaseScope
  readonly issuedAt: number
  readonly lastActiveAt: number
  readonly expiresAt: number
  readonly hardExpiresAt: number
}

interface StoredLease {
  readonly digestBuf: Buffer
  readonly scope: GatewayLeaseScope
  readonly issuedAt: number
  readonly hardExpiresAt: number
  readonly slidingTtlMs: number
  lastActiveAt: number
  expiresAt: number
}

const digestBytes = (token: string): Buffer => createHash('sha256').update(token, 'utf8').digest()

export class GatewayLeaseStore {
  private readonly leases = new Map<string, StoredLease>()
  private readonly now: () => number
  private readonly slidingTtlMs: number
  private readonly hardTtlMs: number

  constructor(opts?: { readonly now?: () => number; readonly slidingTtlMs?: number; readonly hardTtlMs?: number }) {
    this.now = opts?.now ?? (() => Date.now())
    this.slidingTtlMs = Math.max(1000, opts?.slidingTtlMs ?? DEFAULT_SLIDING_TTL_MS)
    this.hardTtlMs = Math.max(this.slidingTtlMs, opts?.hardTtlMs ?? DEFAULT_HARD_TTL_MS)
  }

  issue(scope: GatewayLeaseScope, opts?: { readonly slidingTtlMs?: number; readonly hardTtlMs?: number }): string {
    const token = `${GATEWAY_TOKEN_PREFIX}${randomBytes(24).toString('hex')}`
    const digestBuf = digestBytes(token)
    const nowMs = this.now()
    const isInternal = scope.kind === 'internal'
    const slide = Math.max(1000, opts?.slidingTtlMs ?? this.slidingTtlMs)
    const hard = Math.max(slide, opts?.hardTtlMs ?? this.hardTtlMs)
    this.leases.set(digestBuf.toString('hex'), {
      digestBuf,
      scope,
      issuedAt: nowMs,
      lastActiveAt: nowMs,
      expiresAt: isInternal ? Number.POSITIVE_INFINITY : nowMs + slide,
      hardExpiresAt: isInternal ? Number.POSITIVE_INFINITY : nowMs + hard,
      slidingTtlMs: slide,
    })
    return token
  }

  authenticate(presented: string, opts?: { readonly allowInternal?: boolean }): GatewayLeaseInfo | undefined {
    const clean = presented.trim()
    if (!clean) return undefined
    const digestBuf = digestBytes(clean)
    const hex = digestBuf.toString('hex')
    const entry = this.leases.get(hex)
    if (!entry || digestBuf.length !== entry.digestBuf.length || !timingSafeEqual(digestBuf, entry.digestBuf)) {
      return undefined
    }
    const isInternal = entry.scope.kind === 'internal'
    if (isInternal && !opts?.allowInternal) return undefined
    const nowMs = this.now()
    if (!isInternal && (nowMs >= entry.expiresAt || nowMs >= entry.hardExpiresAt)) {
      this.leases.delete(hex)
      return undefined
    }
    entry.lastActiveAt = nowMs
    if (!isInternal) {
      entry.expiresAt = Math.min(entry.hardExpiresAt, nowMs + entry.slidingTtlMs)
    }
    return {
      scope: entry.scope,
      issuedAt: entry.issuedAt,
      lastActiveAt: entry.lastActiveAt,
      expiresAt: entry.expiresAt,
      hardExpiresAt: entry.hardExpiresAt,
    }
  }

  revokeToken(token: string): boolean {
    if (!token.trim()) return false
    return this.leases.delete(digestBytes(token.trim()).toString('hex'))
  }

  revokeByThread(threadId: string): number {
    let removed = 0
    for (const [hex, entry] of this.leases) {
      if (entry.scope.threadId === threadId) {
        this.leases.delete(hex)
        removed += 1
      }
    }
    return removed
  }

  clear(): void { this.leases.clear() }
  size(): number { return this.leases.size }
}
