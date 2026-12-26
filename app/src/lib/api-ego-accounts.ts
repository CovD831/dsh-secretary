/** 本机回环专用：持久运营账号工位 REST 客户端（增删改与人工扫码登录接力）。 */
import { opsRequestJson } from './api-inbound-signals'

export type EgoAccountPlatform = 'xiaohongshu' | 'douyin' | 'goofish' | 'muse' | 'custom'
export type EgoAccountHealth = 'ready' | 'needs_login' | 'cooldown'

export interface EgoAccountLeaseView {
  readonly holderId: string
  readonly holderTitle: string
  readonly acquiredAt: string
}

export interface EgoAccountView {
  readonly id: string
  readonly name: string
  readonly platform: EgoAccountPlatform
  readonly homeUrl: string
  readonly spaceName: string
  readonly health: EgoAccountHealth
  readonly notes?: string
  readonly lastUrl?: string
  readonly lastTitle?: string
  readonly lastScreenshotFile?: string
  readonly lastUsedAt?: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly lease?: EgoAccountLeaseView
}

export interface EgoAccountPresetView {
  readonly id: string
  readonly name: string
  readonly platform: EgoAccountPlatform
  readonly homeUrl: string
}

export interface EgoAccountUpsertBody {
  readonly name?: string
  readonly platform?: EgoAccountPlatform
  readonly homeUrl?: string
  readonly health?: EgoAccountHealth
  readonly notes?: string
}

export const egoAccountsApi = {
  list: () => opsRequestJson<{ items: EgoAccountView[]; presets: EgoAccountPresetView[] }>('/api/ego-accounts'),
  upsert: (id: string, body: EgoAccountUpsertBody) =>
    opsRequestJson<{ account: EgoAccountView; items: EgoAccountView[] }>(`/api/ego-accounts/${encodeURIComponent(id)}`, {
      method: 'PUT', body: JSON.stringify(body),
    }),
  remove: (id: string, closeSpace = false) =>
    opsRequestJson<{ ok: boolean; items: EgoAccountView[] }>(
      `/api/ego-accounts/${encodeURIComponent(id)}${closeSpace ? '?closeSpace=1' : ''}`,
      { method: 'DELETE' },
    ),
  openLogin: (id: string) =>
    opsRequestJson<{ ok: boolean; account?: EgoAccountView; items: EgoAccountView[] }>(
      `/api/ego-accounts/${encodeURIComponent(id)}/open-login`,
      { method: 'POST', body: '{}' },
    ),
  markReady: (id: string) =>
    opsRequestJson<{ ok: boolean; account?: EgoAccountView; items: EgoAccountView[] }>(
      `/api/ego-accounts/${encodeURIComponent(id)}/mark-ready`,
      { method: 'POST', body: '{}' },
    ),
}
