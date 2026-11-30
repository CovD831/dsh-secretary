/** 四大场景治理器物浮层与首次 BYOK 引导总入口：按需弹出向导，不再把用户赶往外部面板。 */
import { useCallback, useEffect, useState } from 'react'
import type { ApiResponse } from '../app/api.ts'
import { OnboardingWizard } from './onboarding-wizard.tsx'
import { officeCall } from './office-api.tsx'
import { type CabinetTab, PropCabinet } from './prop-cabinet.tsx'
import { PropCorkboard } from './prop-corkboard.tsx'
import { PropLedger } from './prop-ledger.tsx'
import { PropNotebook } from './prop-notebook.tsx'
import { nineSliceButtonStyle } from './ui-skin.tsx'

export type { CabinetTab }
export type GovernancePropKind = 'ledger' | 'notebook' | 'corkboard' | 'cabinet'

export interface PropsDrawerProps {
  readonly activeProp: GovernancePropKind | null
  readonly cabinetTab?: CabinetTab
  readonly activeWorkspaceId?: string
  readonly onClose: () => void
  readonly onChanged?: () => void
}

/** 调度对应器物浮层及首次上手引导，写操作成功后同步刷新主舞台投影。 */
export function PropsDrawer({ activeProp, cabinetTab, activeWorkspaceId, onClose, onChanged }: PropsDrawerProps) {
  const [providersView, setProvidersView] = useState<ApiResponse<'GET providers'> | null>(null)
  const [wizardDismissed, setWizardDismissed] = useState(false)

  const checkProviders = useCallback(async () => {
    try { setProvidersView(await officeCall('GET providers')) }
    catch { setProvidersView(null) }
  }, [])

  useEffect(() => { void checkProviders() }, [checkProviders, activeProp])

  const handleChanged = useCallback(() => {
    void checkProviders()
    onChanged?.()
  }, [checkProviders, onChanged])

  if (activeProp === 'ledger') return <PropLedger open onClose={onClose} onChanged={handleChanged} />
  if (activeProp === 'notebook') return <PropNotebook open activeWorkspaceId={activeWorkspaceId} onClose={onClose} onChanged={handleChanged} />
  if (activeProp === 'corkboard') return <PropCorkboard open onClose={onClose} onChanged={handleChanged} />
  if (activeProp === 'cabinet') {
    return <PropCabinet open {...(cabinetTab ? { initialTab: cabinetTab } : {})} onClose={onClose} onChanged={handleChanged} />
  }

  if (providersView?.needsSetup) {
    if (!wizardDismissed) {
      return (
        <OnboardingWizard
          open
          providersView={providersView}
          onCompleted={() => { setWizardDismissed(false); handleChanged() }}
          onSkip={() => setWizardDismissed(true)}
        />
      )
    }
    return (
      <div style={{ position: 'fixed', right: 16, top: 56, zIndex: 35 }}>
        <button type="button" className="dsh-px-btn" style={nineSliceButtonStyle(false, false, 'warn', 'sm')} onClick={() => setWizardDismissed(false)}>
          待接入模型接口（点击配置）
        </button>
      </div>
    )
  }
  return null
}
