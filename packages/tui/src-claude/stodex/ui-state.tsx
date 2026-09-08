import React, { useContext, useState, useSyncExternalStore } from 'react'

type NotificationState = {
  current: { key: string; [key: string]: unknown } | null
  queue: Array<{ key: string; [key: string]: unknown }>
}

export type AppState = {
  activeOverlays: Set<string>
  backgroundTasks: () => void
  expandedView: 'none' | 'tasks' | 'teammates'
  isBriefOnly: boolean
  notifications: NotificationState
  pendingWorkerRequest: { toolUseId?: string; [key: string]: unknown } | null
  remoteBackgroundTaskCount: number
  remoteConnectionStatus: string
  selectedIPAgentIndex: number
  showTeammateMessagePreview?: boolean
  tasks: Record<string, { type?: string; [key: string]: unknown }>
  teamContext: { [key: string]: unknown } | null
  toolPermissionContext: {
    mode: string
    strippedDangerousRules?: Record<string, unknown>
    [key: string]: unknown
  }
  viewingAgentTaskId: string | null
  viewSelectionMode: 'none' | 'selecting-agent' | 'viewing-agent'
  [key: string]: unknown
}

export type AppStateStore = {
  getState: () => AppState
  setState: (updater: (state: AppState) => AppState) => void
  subscribe: (listener: () => void) => () => void
}

const defaultState = {
  activeOverlays: new Set<string>(),
  backgroundTasks: () => {},
  expandedView: 'none',
  isBriefOnly: false,
  notifications: { current: null, queue: [] },
  pendingWorkerRequest: null,
  remoteBackgroundTaskCount: 0,
  remoteConnectionStatus: 'connected',
  selectedIPAgentIndex: 0,
  showTeammateMessagePreview: false,
  tasks: {},
  teamContext: null,
  toolPermissionContext: {
    mode: 'default',
    additionalWorkingDirectories: new Map(),
    alwaysAllowRules: {},
    alwaysDenyRules: {},
    alwaysAskRules: {},
    isBypassPermissionsModeAvailable: false,
  },
  viewingAgentTaskId: null,
  viewSelectionMode: 'none',
} as AppState

export const AppStoreContext = React.createContext<AppStateStore | null>(null)

export function AppStateProvider({
  children,
  initialState,
}: {
  children: React.ReactNode
  initialState?: Partial<AppState>
}): React.ReactNode {
  const [store] = useState<AppStateStore>(() => {
    let state = {
      ...defaultState,
      ...initialState,
      toolPermissionContext: {
        ...defaultState.toolPermissionContext,
        ...initialState?.toolPermissionContext,
      },
    } as AppState
    const listeners = new Set<() => void>()
    return {
      getState: () => state,
      setState: updater => {
        const next = updater(state)
        if (Object.is(next, state)) return
        state = next
        listeners.forEach(listener => listener())
      },
      subscribe: listener => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    }
  })
  return (
    <AppStoreContext.Provider value={store}>
      {children}
    </AppStoreContext.Provider>
  )
}

function useStore(): AppStateStore {
  const store = useContext(AppStoreContext)
  if (!store) {
    throw new ReferenceError(
      'Claude UI components must be rendered inside AppStateProvider',
    )
  }
  return store
}

export function useAppState<T>(selector: (state: AppState) => T): T {
  const store = useStore()
  const getSnapshot = () => selector(store.getState())
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot)
}

export function useSetAppState(): AppStateStore['setState'] {
  return useStore().setState
}

export function useAppStateStore(): AppStateStore {
  return useStore()
}

const noopSubscribe = () => () => {}

export function useAppStateMaybeOutsideOfProvider<T>(
  selector: (state: AppState) => T,
): T | undefined {
  const store = useContext(AppStoreContext)
  return useSyncExternalStore(
    store ? store.subscribe : noopSubscribe,
    () => (store ? selector(store.getState()) : undefined),
    () => (store ? selector(store.getState()) : undefined),
  )
}
