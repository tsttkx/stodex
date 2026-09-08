import React from 'react'
import { Messages as ClaudeMessages } from '../components/Messages.js'
import {
  AppStateProvider,
  getDefaultAppState,
  useSetAppState,
} from '../state/AppState.js'
import type { AppState } from '../state/AppStateStore.js'
import { TerminalWriteProvider } from '../ink/useTerminalNotification.js'
import { presentationTools } from './presentation-tools.js'

if (typeof globalThis.MACRO === 'undefined') {
  ;(globalThis as typeof globalThis & {
    MACRO: {
      VERSION: string
      BUILD_TIME: string
      FEEDBACK_CHANNEL: string
      ISSUES_EXPLAINER: string
      NATIVE_PACKAGE_URL: string
      PACKAGE_URL: string
      VERSION_CHANGELOG: string
    }
  }).MACRO = {
    VERSION: process.env.CLAUDE_CODE_VERSION || '2.1.251',
    BUILD_TIME: new Date().toISOString(),
    FEEDBACK_CHANNEL: '',
    ISSUES_EXPLAINER: '',
    NATIVE_PACKAGE_URL: '',
    PACKAGE_URL: '',
    VERSION_CHANGELOG: '',
  }
}

export { MessageResponse } from '../components/MessageResponse.js'
export { presentationTools } from './presentation-tools.js'

export function ClaudeAppStateProvider({
  children,
  settings,
}: React.PropsWithChildren<{
  settings?: Partial<AppState['settings']>
}>): React.ReactNode {
  const initialState = React.useMemo(() => {
    const current = getDefaultAppState()
    if (!settings) return current
    return {
      ...current,
      settings: {
        ...current.settings,
        ...settings,
      },
    }
  }, [settings])
  return <AppStateProvider initialState={initialState}>{children}</AppStateProvider>
}

export type ClaudeMessagesProps = React.ComponentProps<typeof ClaudeMessages>

/**
 * Claude's Messages root is reused unchanged. The two providers here are
 * presentation-only bridges: Claude's copied components expect their local
 * app store and terminal notification context, while Stodex owns execution,
 * provider calls, permissions, and all external services.
 */
export function Messages({
  appState,
  tools = presentationTools,
  ...props
}: ClaudeMessagesProps & {
  appState?: Omit<Partial<AppState>, 'toolPermissionContext'> & {
    toolPermissionContext?: Partial<AppState['toolPermissionContext']>
  }
}): React.ReactNode {
  return (
    <>
      <AppStateBridge appState={appState} />
      <TerminalWriteProvider value={() => {}}>
        <ClaudeMessages {...props} tools={tools} />
      </TerminalWriteProvider>
    </>
  )
}

function AppStateBridge({
  appState,
}: {
  appState?: Omit<Partial<AppState>, 'toolPermissionContext'> & {
    toolPermissionContext?: Partial<AppState['toolPermissionContext']>
  }
}): null {
  const setAppState = useSetAppState()
  React.useEffect(() => {
    if (!appState) return
    setAppState((current) => ({
      ...current,
      ...appState,
      toolPermissionContext: {
        ...current.toolPermissionContext,
        ...appState.toolPermissionContext,
      },
    }))
  }, [appState, setAppState])
  return null
}
