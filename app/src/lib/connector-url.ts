/** 从用户粘贴的 API URL 推导连接器预设、合法 slug ID、私网标记与防钓鱼 Origin。 */
import type { ConnectorAuthKind, ConnectorKind, ConnectorPresetId } from '../types.ts'

export interface InferredConnector {
  readonly id: string
  readonly name: string
  readonly preset: ConnectorPresetId
  readonly baseUrl: string
  readonly authKind: ConnectorAuthKind
  readonly authHeaderName?: string
  readonly probePath: string
  readonly allowPrivateHost: boolean
}

const PRIVATE_HOST_RE = /^(localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|198\.18\.\d+\.\d+|169\.254\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|\[?::1\]?)$/i

function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase()
  return PRIVATE_HOST_RE.test(h) || h.endsWith('.local') || h.endsWith('.internal')
}

function toSlugId(host: string): string {
  let slug = host.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/-+/g, '-').replace(/^[-_]+|[-_]+$/g, '')
  if (!/^[a-z]/.test(slug)) slug = `c-${slug}`
  slug = slug.slice(0, 32).replace(/[-_]+$/g, '')
  return slug.length >= 2 ? slug : 'custom-api'
}

export function deriveConnectorSlug(kind: ConnectorKind, name: string, fallbackHint?: string): string {
  const clean = (s: string) =>
    s.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/-+/g, '-').replace(/^[-_]+|[-_]+$/g, '')
  const ascii = clean(name) || clean(fallbackHint ?? '')
  const prefix = kind === 'ssh' ? 'ssh' : kind === 'token' ? 'tok' : kind === 'tls' ? 'tls' : 'api'
  let slug = ascii
    ? (kind === 'ssh' && !ascii.startsWith('ssh-') ? `ssh-${ascii}` : ascii)
    : `${prefix}-card`
  if (!/^[a-z]/.test(slug)) slug = `${prefix}-${slug}`
  slug = slug.slice(0, 32).replace(/[-_]+$/g, '')
  return slug.length >= 2 ? slug : `${prefix}-card`
}

export function extractOrigin(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (!trimmed) return ''
  try {
    const u = new URL(trimmed)
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : ''
  } catch {
    return ''
  }
}

export function inferConnectorFromUrl(rawUrl: string): InferredConnector | null {
  const trimmed = rawUrl.trim()
  if (!trimmed) return null
  let u: URL
  try { u = new URL(trimmed) } catch { return null }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname) return null

  const host = u.hostname.toLowerCase()
  if (host === 'github.com' || host === 'api.github.com') {
    return { id: 'github', name: 'GitHub API', preset: 'github', baseUrl: 'https://api.github.com', authKind: 'bearer', probePath: '/user', allowPrivateHost: false }
  }
  if (host === 'gitee.com' || host === 'api.gitee.com') {
    return { id: 'gitee', name: 'Gitee API', preset: 'gitee', baseUrl: 'https://gitee.com/api/v5', authKind: 'bearer', probePath: '/user', allowPrivateHost: false }
  }
  if (host === 'cloudflare.com' || host === 'api.cloudflare.com') {
    return { id: 'cloudflare', name: 'Cloudflare API', preset: 'cloudflare', baseUrl: 'https://api.cloudflare.com/client/v4', authKind: 'bearer', probePath: '/user/tokens/verify', allowPrivateHost: false }
  }
  if (host === 'vercel.com' || host === 'api.vercel.com') {
    return { id: 'vercel', name: 'Vercel API', preset: 'vercel', baseUrl: 'https://api.vercel.com', authKind: 'bearer', probePath: '/v2/user', allowPrivateHost: false }
  }
  if (host.includes('zentao') || u.pathname.toLowerCase().includes('/api.php/v1')) {
    const trimmedPath = u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '')
    const basePath = trimmedPath.toLowerCase().includes('/api.php/v1') ? trimmedPath : `${trimmedPath}/api.php/v1`
    return { id: 'zentao', name: '禅道 API v1', preset: 'zentao', baseUrl: `${u.origin}${basePath}`, authKind: 'header', authHeaderName: 'Token', probePath: '/user', allowPrivateHost: isPrivateHost(host) }
  }

  const path = u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '')
  return {
    id: toSlugId(host),
    name: u.hostname,
    preset: 'custom',
    baseUrl: `${u.origin}${path}`,
    authKind: 'bearer',
    probePath: '/',
    allowPrivateHost: isPrivateHost(host),
  }
}
