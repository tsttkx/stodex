import { createOpencodeClient } from "@opencode-ai/sdk/v2"
import type {
  Agent,
  Command,
  CoordinatorControlPayload,
  CoordinatorState,
  DynamicWorkflowControlPayload,
  DynamicWorkflowState,
  GlobalEvent,
  Message,
  Model,
  Part,
  PermissionRequest,
  PermissionRuleset,
  Provider,
  QuestionAnswer,
  QuestionRequest,
  Session,
  SessionStatus,
  Todo,
} from "@opencode-ai/sdk/v2"
import React, { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { bootstrap } from "./bootstrap"
import { Identifier } from "./id"
import { nextPermissionMode, permissionModeRules, withPermissionModeRules } from "./permission-mode"
import type { PermissionMode } from "./permission-mode"
import { permissionModeSystemPrompt } from "./permission-mode-prompts"
import { createStore } from "./store"
import type { Store } from "./store"
import type { TuiInput } from "./types"
import { buildMemoryPanelData } from "./memory/data"
import type { MemoryPanelData } from "./memory/types"
import { analyzeContext } from "./context/data"
import type { ContextData } from "./context/types"

export type ModelChoice = {
  providerID: string
  modelID: string
  providerName: string
  model: Model
}

export type MessageBundle = {
  info: Message
  parts: Part[]
}

export type DynamicWorkflowAgent = {
  id: number
  label?: string
  phase?: string
  agentType?: string
  status: "running" | "done"
  resultKind?: string
  outputShape?: "text" | "object"
  model?: string
  tokenCount?: number
  toolCount?: number
  sessionId?: string
}

export type DynamicWorkflowRun = {
  runId: string
  workflowName: string
  status: "running" | "completed" | "failed" | "killed"
  phases: Array<{ title: string; status: "running" | "done" }>
  declaredPhases: string[]
  currentPhase: string | null
  agents: DynamicWorkflowAgent[]
  agentCount: number
  returnValue?: unknown
  error?: string
  startedAt: number
  description?: string
  updatedAt: number
}

export type DynamicWorkflowViewState = {
  runs: DynamicWorkflowRun[]
  named: string[]
}

export type AppState = {
  loading: boolean
  error?: string
  startupError?: string
  commandError?: string
  commandsLoading: boolean
  sessionID?: string
  agentName?: string
  modelID?: string
  variant?: string
  permissionMode: PermissionMode
  sessions: Session[]
  dreamSessions: Session[]
  messages: Record<string, MessageBundle[]>
  todos: Record<string, Todo[]>
  status: Record<string, SessionStatus>
  providers: Provider[]
  models: ModelChoice[]
  agents: Agent[]
  commands: Command[]
  permissions: PermissionRequest[]
  questions: QuestionRequest[]
  coordinator?: CoordinatorState
  dynamicWorkflow?: DynamicWorkflowViewState
  promptAppend?: { id: number; text: string }
}

type AppActions = {
  setModel: (model: ModelChoice) => void
  setAgentModel: (name: string, model?: ModelChoice) => Promise<void>
  createAgent: (input: {
    name: string
    description: string
    prompt: string
    model?: ModelChoice
    memory?: "user" | "project" | "local"
  }) => Promise<void>
  refreshAgents: () => Promise<void>
  setVariant: (variant?: string) => void
  cyclePermissionMode: () => void
  openSession: (sessionID?: string) => Promise<void>
  loadSession: (sessionID: string) => Promise<void>
  newSession: () => void
  send: (text: string, targetSessionID?: string) => Promise<void>
  abort: () => Promise<void>
  abortSession: (sessionID: string) => Promise<void>
  refreshSessions: () => Promise<void>
  searchFiles: (query: string) => Promise<string[]>
  replyPermission: (request: PermissionRequest, reply: "once" | "always" | "reject", message?: string) => Promise<void>
  replyQuestion: (request: QuestionRequest, answers: QuestionAnswer[]) => Promise<void>
  rejectQuestion: (request: QuestionRequest) => Promise<void>
  coordinatorControl: (payload: Omit<CoordinatorControlPayload, "sessionID">) => Promise<void>
  refreshCoordinator: () => Promise<void>
  refreshDynamicWorkflow: () => Promise<void>
  dynamicWorkflowControl: (payload: DynamicWorkflowControlPayload) => Promise<void>
  getMemoryPanelData: () => Promise<MemoryPanelData>
  refreshMemoryPanelData: () => Promise<MemoryPanelData>
  getContextData: (input: { sessionID?: string; terminalWidth?: number }) => Promise<ContextData>
  updateMemorySettings: (config: { autoMemoryEnabled?: boolean; autoDreamEnabled?: boolean }) => Promise<void>
}

export type AppStateStore = Store<AppState>

export const AppStoreContext = React.createContext<AppStateStore | null>(null)
const AppActionsContext = React.createContext<AppActions | null>(null)
const HasAppStateContext = React.createContext(false)

export function AppStateProvider({ input, children }: { input: TuiInput; children: React.ReactNode }) {
  const hasAppStateContext = useContext(HasAppStateContext)
  if (hasAppStateContext) throw new Error("AppStateProvider can not be nested within another AppStateProvider")

  const [store] = useState(() =>
    createStore<AppState>({
      loading: true,
      commandsLoading: true,
      sessionID: undefined,
      agentName: input.args.agent,
      modelID: input.args.model,
      permissionMode: input.args.auto ? "auto" : "default",
      sessions: [],
      dreamSessions: [],
      messages: {},
      todos: {},
      status: {},
      providers: [],
      models: [],
      agents: [],
      commands: [],
      permissions: [],
      questions: [],
    }),
  )
  const client = useMemo(
    () =>
      createOpencodeClient({
        baseUrl: input.url,
        directory: input.directory,
        fetch: input.fetch,
        headers: input.headers,
      }),
    [input.directory, input.fetch, input.headers, input.url],
  )
  const permissionSync = useRef(new Map<string, { mode: PermissionMode; promise: Promise<void> }>())
  const baseSessionPermissions = useRef(new Map<string, PermissionRuleset>())
  const coordinatorRefreshVersion = useRef(0)
  const dynamicWorkflowRefresh = useRef<Promise<void> | undefined>(undefined)
  const dynamicWorkflowRefreshPending = useRef(false)
  const loadedSessionMessages = useRef(new Set<string>())
  const sessionMessageLoads = useRef(new Map<string, Promise<void>>())
  const memoryPanelData = useRef<Promise<MemoryPanelData> | undefined>(undefined)

  const syncSessionPermission = useCallback(
    (target: string, state = store.getState()) => {
      const cached = permissionSync.current.get(target)
      if (cached?.mode === state.permissionMode) return cached.promise
      if (!baseSessionPermissions.current.has(target)) {
        baseSessionPermissions.current.set(target, [
          ...(state.sessions.find((session) => session.id === target)?.permission ?? []),
        ])
      }
      const promise = client.session
        .update(
          {
            sessionID: target,
            metadata: {
              ...(state.sessions.find((session) => session.id === target)?.metadata ?? {}),
              permissionMode: state.permissionMode,
            },
            permission: withPermissionModeRules(
              baseSessionPermissions.current.get(target) ?? [],
              state.permissionMode,
              state.agents.some((agent) => agent.name === "plan" && !agent.hidden),
            ),
          },
          { throwOnError: true },
        )
        .then(() => undefined)
      permissionSync.current.set(target, { mode: state.permissionMode, promise })
      void promise.catch((error) => {
        if (permissionSync.current.get(target)?.promise === promise) permissionSync.current.delete(target)
        store.setState((current) => ({ ...current, error: errorMessage(error) }))
      })
      return promise
    },
    [client, store],
  )

  const refreshCoordinator = useCallback(
    async (target = store.getState().sessionID) => {
      if (!target) {
        coordinatorRefreshVersion.current++
        store.setState((current) => ({ ...current, coordinator: undefined }))
        return
      }
      const version = ++coordinatorRefreshVersion.current
      const result = await client.experimental.coordinator.state({ sessionID: target }).catch(() => undefined)
      store.setState((current) => {
        if (coordinatorRefreshVersion.current !== version || current.sessionID !== target) return current
        return {
          ...current,
          coordinator:
            result?.data && (result.data.execution || result.data.executions?.length) ? result.data : undefined,
        }
      })
    },
    [client, store],
  )

  const refreshDynamicWorkflow = useCallback(() => {
    if (dynamicWorkflowRefresh.current) {
      dynamicWorkflowRefreshPending.current = true
      return dynamicWorkflowRefresh.current
    }
    const request = (async () => {
      do {
        dynamicWorkflowRefreshPending.current = false
        const result = await client.experimental.dynamicWorkflow.state({}, { throwOnError: true })
        store.setState((current) => ({
          ...current,
          dynamicWorkflow: normalizeDynamicWorkflowState(result.data),
        }))
      } while (dynamicWorkflowRefreshPending.current)
    })()
      .catch((error) => store.setState((current) => ({ ...current, error: errorMessage(error) })))
      .finally(() => {
        if (dynamicWorkflowRefresh.current === request) dynamicWorkflowRefresh.current = undefined
      })
    dynamicWorkflowRefresh.current = request
    return request
  }, [client, store])

  const loadSession = useCallback(
    (target: string) => {
      if (loadedSessionMessages.current.has(target)) return Promise.resolve()
      const pending = sessionMessageLoads.current.get(target)
      if (pending) return pending
      const request = client.session
        .messages({ sessionID: target, limit: 100 }, { throwOnError: true })
        .then((result) => {
          loadedSessionMessages.current.add(target)
          store.setState((current) => ({
            ...current,
            messages: {
              ...current.messages,
              [target]: mergeSessionMessages(result.data ?? [], current.messages[target] ?? []),
            },
          }))
        })
        .finally(() => {
          if (sessionMessageLoads.current.get(target) === request) sessionMessageLoads.current.delete(target)
        })
      sessionMessageLoads.current.set(target, request)
      return request
    },
    [client, store],
  )

  const loadTodos = useCallback(
    async (target: string) => {
      const result = await client.session.todo({ sessionID: target }, { throwOnError: true })
      store.setState((current) => ({
        ...current,
        todos: { ...current.todos, [target]: result.data ?? [] },
      }))
    },
    [client, store],
  )

  const refreshSessions = useCallback(async () => {
    const result = await client.session.list({ start: Date.now() - 30 * 24 * 60 * 60 * 1000, limit: 200 })
    store.setState((current) => ({
      ...current,
      sessions: (result.data ?? []).toSorted((left, right) => right.time.updated - left.time.updated),
    }))
  }, [client, store])

  const refreshAgents = useCallback(async () => {
    const result = await client.app.agents({}, { throwOnError: true })
    void memoryPanelData.current?.then((data) => {
      data.agents = result.data ?? []
    })
    store.setState((current) => ({ ...current, agents: result.data ?? [] }))
  }, [client, store])

  const refreshProviders = useCallback(async () => {
    const result = await client.config.providers({}, { throwOnError: true })
    const providers = result.data?.providers ?? []
    store.setState((current) => ({
      ...current,
      providers,
      models: providers.flatMap((provider) =>
        Object.values(provider.models).map((model) => ({
          providerID: provider.id,
          modelID: model.id,
          providerName: provider.name,
          model,
        })),
      ),
    }))
    return providers
  }, [client, store])

  const getMemoryPanelData = useCallback(() => {
    if (memoryPanelData.current) return memoryPanelData.current
    const request = Promise.all([
      client.path.get({}, { throwOnError: true }),
      client.project.current({}, { throwOnError: true }),
      client.global.config.get({ throwOnError: true }),
      client.config.get({}, { throwOnError: true }),
    ]).then(([paths, project, globalConfig, projectConfig]) =>
      buildMemoryPanelData({
        paths: paths.data,
        canonicalProjectRoot: project.data.worktree,
        globalConfig: globalConfig.data,
        projectConfig: projectConfig.data,
        agents: store.getState().agents,
      }),
    )
    memoryPanelData.current = request
    void request.catch(() => {
      if (memoryPanelData.current === request) memoryPanelData.current = undefined
    })
    return request
  }, [client, store])

  const refreshMemoryPanelData = useCallback(() => {
    memoryPanelData.current = undefined
    return getMemoryPanelData()
  }, [getMemoryPanelData])

  const getContextData = useCallback(
    async (input: { sessionID?: string; terminalWidth?: number }) => {
      const current = store.getState()
      const targetSession = input.sessionID
        ? current.sessions.find((session) => session.id === input.sessionID)
        : selectSession(current)
      const selectedModel = selectModel(current)
      const model = targetSession?.model
        ? (current.models.find(
            (candidate) =>
              candidate.providerID === targetSession.model?.providerID && candidate.modelID === targetSession.model.id,
          ) ?? selectedModel)
        : selectedModel
      const [memory, config, skills, tools] = await Promise.all([
        getMemoryPanelData().catch(() => undefined),
        client.config
          .get({}, { throwOnError: true })
          .then((result) => result.data)
          .catch(() => undefined),
        client.app
          .skills({}, { throwOnError: true })
          .then((result) => result.data ?? [])
          .catch(() => []),
        model
          ? client.tool
              .list({ provider: model.providerID, model: model.modelID }, { throwOnError: true })
              .then((result) => result.data ?? [])
              .catch(() => [])
          : Promise.resolve([]),
      ])
      const targetSessionID = input.sessionID ?? current.sessionID
      return analyzeContext({
        messages: targetSessionID ? (current.messages[targetSessionID] ?? []) : [],
        model: model?.model,
        modelName: model?.model.name ?? "No model",
        modelID: model?.model.id,
        agents: current.agents,
        memoryFiles: memory?.files ?? [],
        skills,
        tools,
        paths: memory?.paths,
        compaction: config?.compaction,
        terminalWidth: input.terminalWidth,
      })
    },
    [client, getMemoryPanelData, store],
  )

  const updateMemorySettings = useCallback(
    async (config: { autoMemoryEnabled?: boolean; autoDreamEnabled?: boolean }) => {
      await client.global.config.update({ config }, { throwOnError: true })
      const cached = memoryPanelData.current
      memoryPanelData.current = undefined
      const refreshed = getMemoryPanelData()
      if (cached) memoryPanelData.current = cached
      await refreshed.then(
        (data) => {
          if (memoryPanelData.current === cached || memoryPanelData.current === refreshed) {
            memoryPanelData.current = Promise.resolve(data)
          }
        },
        (error) => {
          if (memoryPanelData.current === cached || memoryPanelData.current === refreshed) {
            memoryPanelData.current = undefined
          }
          throw error
        },
      )
    },
    [client, getMemoryPanelData],
  )

  const updateAgent = useCallback(
    async (
      name: string,
      config: {
        model?: string
        description?: string
        prompt?: string
        mode?: "subagent"
        memory?: "user" | "project" | "local"
      },
    ) => {
      await client.config.update({ config: { agent: { [name]: config } } }, { throwOnError: true })
      await refreshAgents()
    },
    [client, refreshAgents],
  )

  const openSession = useCallback(
    async (target?: string) => {
      if (store.getState().sessionID !== target) coordinatorRefreshVersion.current++
      store.setState((current) => ({
        ...current,
        sessionID: target,
        coordinator: current.sessionID === target ? current.coordinator : undefined,
        variant: target
          ? sessionVariant(current, target, current.sessionID === target ? current.variant : undefined)
          : supportedVariant(selectModel(current), current.variant),
      }))
      if (!target) {
        store.setState((current) => ({ ...current, coordinator: undefined }))
        return
      }
      await Promise.all([
        loadSession(target),
        loadTodos(target),
        refreshCoordinator(target),
        syncSessionPermission(target),
      ])
    },
    [loadSession, loadTodos, refreshCoordinator, store, syncSessionPermission],
  )

  const coreHydrated = useRef(false)
  const sessionBootstrapEvents = useRef(new Map<string, Session | null>())
  const permissionBootstrapEvents = useRef(new Map<string, PermissionRequest | null>())
  const questionBootstrapEvents = useRef(new Map<string, QuestionRequest | null>())

  useEffect(() => {
    const controller = new AbortController()
    coreHydrated.current = false
    sessionBootstrapEvents.current.clear()
    permissionBootstrapEvents.current.clear()
    questionBootstrapEvents.current.clear()
    const load = bootstrap(client)
    void load.commands
      .then((result) => {
        if (controller.signal.aborted) return
        store.setState((current) => ({
          ...current,
          commands: result.data ?? [],
          commandsLoading: false,
          commandError: undefined,
        }))
      })
      .catch((error) => {
        if (controller.signal.aborted) return
        store.setState((current) => ({
          ...current,
          commandsLoading: false,
          commandError: errorMessage(error),
        }))
      })
    void (async () => {
      const [providers, agents, sessions, status, permissions, questions] = await load.core
      if (controller.signal.aborted) return
      const nextProviders = providers.data?.providers ?? []
      const nextSessions = (sessions.data ?? []).toSorted((left, right) => right.time.updated - left.time.updated)
      const requested = input.args.sessionID
      const continued = input.args.continue ? nextSessions.find((item) => !item.parentID)?.id : undefined
      const target = requested ?? continued
      coreHydrated.current = true
      store.setState((current) => ({
        ...current,
        loading: false,
        providers: nextProviders,
        models: nextProviders.flatMap((provider) =>
          Object.values(provider.models).map((model) => ({
            providerID: provider.id,
            modelID: model.id,
            providerName: provider.name,
            model,
          })),
        ),
        agents: agents.data ?? [],
        sessions: mergeBootstrapItems(nextSessions, sessionBootstrapEvents.current).toSorted(
          (left, right) => right.time.updated - left.time.updated,
        ),
        dreamSessions: nextSessions.filter(isDreamSession),
        status: status.data ?? {},
        permissions: mergeBootstrapItems(permissions.data ?? [], permissionBootstrapEvents.current),
        questions: mergeBootstrapItems(questions.data ?? [], questionBootstrapEvents.current),
      }))
      sessionBootstrapEvents.current.clear()
      permissionBootstrapEvents.current.clear()
      questionBootstrapEvents.current.clear()
      const dynamicWorkflow = refreshDynamicWorkflow()
      if (!target) {
        await dynamicWorkflow
        return
      }
      if (input.args.fork) {
        const forked = await client.session.fork({ sessionID: target }, { throwOnError: true })
        if (controller.signal.aborted) return
        store.setState((current) => ({
          ...current,
          sessionID: forked.data.id,
          coordinator: undefined,
          variant: supportedVariant(
            current.models.find(
              (model) => model.providerID === forked.data.model?.providerID && model.modelID === forked.data.model.id,
            ),
            forked.data.model?.variant,
          ),
        }))
        baseSessionPermissions.current.set(forked.data.id, [...(forked.data.permission ?? [])])
        await Promise.all([
          dynamicWorkflow,
          refreshSessions(),
          loadSession(forked.data.id),
          loadTodos(forked.data.id),
          refreshCoordinator(forked.data.id),
          syncSessionPermission(forked.data.id),
        ])
        return
      }
      store.setState((current) => ({
        ...current,
        sessionID: target,
        coordinator: current.sessionID === target ? current.coordinator : undefined,
        variant: sessionVariant({ ...current, sessions: nextSessions }, target),
      }))
      await Promise.all([
        dynamicWorkflow,
        loadSession(target),
        loadTodos(target),
        refreshCoordinator(target),
        syncSessionPermission(target),
      ])
    })().catch((error) => {
      if (controller.signal.aborted) return
      store.setState((current) => ({ ...current, loading: false, startupError: errorMessage(error) }))
    })
    return () => controller.abort()
  }, [
    client,
    input.args.continue,
    input.args.fork,
    input.args.sessionID,
    loadSession,
    loadTodos,
    refreshCoordinator,
    refreshDynamicWorkflow,
    refreshSessions,
    store,
    syncSessionPermission,
  ])

  useEffect(() => {
    const controller = new AbortController()
    let unsubscribe: (() => void) | undefined
    const handle = (global: GlobalEvent) => {
      if (input.directory && global.directory !== input.directory) return
      const event = global.payload
      if (event.type === "sync") return
      if (event.type === "session.created" || event.type === "session.updated") {
        if (!coreHydrated.current) sessionBootstrapEvents.current.set(event.properties.info.id, event.properties.info)
        store.setState((current) => ({
          ...current,
          sessions: upsertSession(current.sessions, event.properties.info),
          dreamSessions: isDreamSession(event.properties.info)
            ? upsertSession(current.dreamSessions, event.properties.info)
            : current.dreamSessions,
          variant:
            current.sessionID === event.properties.info.id
              ? supportedVariant(
                  current.models.find(
                    (model) =>
                      model.providerID === event.properties.info.model?.providerID &&
                      model.modelID === event.properties.info.model.id,
                  ),
                  current.variant ?? event.properties.info.model?.variant,
                )
              : current.variant,
        }))
        return
      }
      if (event.type === "session.deleted") {
        if (!coreHydrated.current) sessionBootstrapEvents.current.set(event.properties.info.id, null)
        store.setState((current) => ({
          ...current,
          sessionID: current.sessionID === event.properties.info.id ? undefined : current.sessionID,
          coordinator: current.sessionID === event.properties.info.id ? undefined : current.coordinator,
          sessions: current.sessions.filter((item) => item.id !== event.properties.info.id),
          dreamSessions: isDreamSession(event.properties.info)
            ? upsertSession(current.dreamSessions, event.properties.info)
            : current.dreamSessions,
          todos: Object.fromEntries(Object.entries(current.todos).filter(([id]) => id !== event.properties.info.id)),
        }))
        return
      }
      if (event.type === "session.status") {
        store.setState((current) => ({
          ...current,
          status: { ...current.status, [event.properties.sessionID]: event.properties.status },
        }))
        return
      }
      if (event.type === "message.updated") {
        store.setState((current) => ({ ...current, messages: updateMessage(current.messages, event.properties.info) }))
        return
      }
      if (event.type === "message.removed") {
        store.setState((current) => ({
          ...current,
          messages: {
            ...current.messages,
            [event.properties.sessionID]: (current.messages[event.properties.sessionID] ?? []).filter(
              (item) => item.info.id !== event.properties.messageID,
            ),
          },
        }))
        return
      }
      if (event.type === "message.part.updated") {
        if (event.properties.part.type === "compaction") memoryPanelData.current = undefined
        store.setState((current) => ({ ...current, messages: updatePart(current.messages, event.properties.part) }))
        return
      }
      if (event.type === "message.part.delta") {
        store.setState((current) => ({
          ...current,
          messages: appendPartDelta(
            current.messages,
            event.properties.sessionID,
            event.properties.messageID,
            event.properties.partID,
            event.properties.field,
            event.properties.delta,
          ),
        }))
        return
      }
      if (event.type === "permission.asked") {
        if (!coreHydrated.current) permissionBootstrapEvents.current.set(event.properties.id, event.properties)
        store.setState((current) => ({ ...current, permissions: upsertByID(current.permissions, event.properties) }))
        return
      }
      if (event.type === "permission.replied") {
        if (!coreHydrated.current) permissionBootstrapEvents.current.set(event.properties.requestID, null)
        store.setState((current) => ({
          ...current,
          permissions: current.permissions.filter((item) => item.id !== event.properties.requestID),
        }))
        return
      }
      if (event.type === "question.asked") {
        if (!coreHydrated.current) questionBootstrapEvents.current.set(event.properties.id, event.properties)
        store.setState((current) => ({ ...current, questions: upsertByID(current.questions, event.properties) }))
        return
      }
      if (event.type === "question.replied" || event.type === "question.rejected") {
        if (!coreHydrated.current) questionBootstrapEvents.current.set(event.properties.requestID, null)
        store.setState((current) => ({
          ...current,
          questions: current.questions.filter((item) => item.id !== event.properties.requestID),
        }))
        return
      }
      if (event.type === "todo.updated") {
        store.setState((current) => ({
          ...current,
          todos: { ...current.todos, [event.properties.sessionID]: event.properties.todos },
        }))
        return
      }
      if (event.type === "coordinator.updated") {
        void refreshCoordinator()
        return
      }
      if (event.type === "dynamic-workflow.updated") {
        void refreshDynamicWorkflow()
        return
      }
      if (event.type === "tui.prompt.append") {
        store.setState((current) => ({
          ...current,
          promptAppend: { id: Date.now(), text: event.properties.text },
        }))
        return
      }
      if (event.type === "tui.session.select") void openSession(event.properties.sessionID)
    }
    void (async () => {
      if (input.events) {
        unsubscribe = await input.events.subscribe(handle)
        return
      }
      while (!controller.signal.aborted) {
        const events = await client.global.event({ signal: controller.signal, sseMaxRetryAttempts: 0 })
        for await (const event of events.stream) {
          if (controller.signal.aborted) return
          handle(event)
        }
      }
    })().catch(() => {})
    return () => {
      controller.abort()
      unsubscribe?.()
    }
  }, [client, input.directory, input.events, openSession, refreshCoordinator, refreshDynamicWorkflow, store])

  const send = useCallback(
    async (raw: string, targetSessionID?: string) => {
      const text = raw.trim()
      if (!text) return
      const current = store.getState()
      const explicitTarget = targetSessionID !== undefined
      const targetSession = explicitTarget
        ? current.sessions.find((session) => session.id === targetSessionID)
        : undefined
      const agent = explicitTarget
        ? (current.agents.find((candidate) => candidate.name === targetSession?.agent) ?? selectAgent(current))
        : current.permissionMode === "plan"
          ? (current.agents.find((candidate) => candidate.name === "plan" && !candidate.hidden) ?? selectAgent(current))
          : selectAgent(current)
      const selectedModel = selectModel(current)
      const model =
        explicitTarget && targetSession?.model
          ? (current.models.find(
              (candidate) =>
                candidate.providerID === targetSession.model?.providerID &&
                candidate.modelID === targetSession.model.id,
            ) ?? selectedModel)
          : selectedModel
      const variant = explicitTarget
        ? supportedVariant(model, targetSession?.model?.variant)
        : supportedVariant(model, current.variant)
      if (!agent) throw new Error("No primary agent is available")
      if (!model) throw new Error("Configure a model API in stodex.json before sending a prompt")
      const target =
        targetSessionID ??
        current.sessionID ??
        (
          await client.session.create(
            {
              agent: agent.name,
              model: { providerID: model.providerID, id: model.modelID, variant },
              metadata: { permissionMode: current.permissionMode },
              permission: permissionModeRules(
                current.permissionMode,
                current.agents.some((candidate) => candidate.name === "plan" && !candidate.hidden),
              ),
            },
            { throwOnError: true },
          )
        ).data.id
      if (!current.sessionID && !explicitTarget) {
        baseSessionPermissions.current.set(target, [])
        permissionSync.current.set(target, { mode: current.permissionMode, promise: Promise.resolve() })
        store.setState((state) => ({ ...state, sessionID: target }))
        await refreshSessions()
      }
      const first = text.split(/\s+/, 1)[0]
      const command = first?.startsWith("/")
        ? store.getState().commands.find((item) => item.name === first.slice(1))
        : undefined
      const permission = explicitTarget
        ? Promise.resolve()
        : current.sessionID
          ? syncSessionPermission(target, current)
          : Promise.resolve()
      if (command) {
        void permission
          .then(() =>
            client.session.command({
              sessionID: target,
              command: command.name,
              arguments: text.slice(first.length).trimStart(),
              agent: agent.name,
              model: `${model.providerID}/${model.modelID}`,
              variant,
            }),
          )
          .catch((error) => store.setState((state) => ({ ...state, error: errorMessage(error) })))
        return
      }
      const messageID = Identifier.ascending("message")
      const partID = Identifier.ascending("part")
      const system = explicitTarget ? undefined : permissionModeSystemPrompt(current.permissionMode)
      queueMicrotask(() => {
        store.setState((state) => ({
          ...state,
          messages: updatePart(
            updateMessage(state.messages, {
              id: messageID,
              sessionID: target,
              role: "user",
              time: { created: Date.now() },
              agent: agent.name,
              model: {
                providerID: model.providerID,
                modelID: model.modelID,
                variant,
              },
              ...(system ? { system } : {}),
            }),
            {
              id: partID,
              sessionID: target,
              messageID,
              type: "text",
              text,
            },
          ),
        }))
      })
      void permission
        .then(() =>
          client.session.prompt(
            {
              sessionID: target,
              messageID,
              agent: agent.name,
              model: { providerID: model.providerID, modelID: model.modelID },
              ...(system ? { system } : {}),
              variant,
              parts: [{ id: partID, type: "text", text }],
            },
            { throwOnError: true },
          ),
        )
        .catch((error) => store.setState((state) => ({ ...state, error: errorMessage(error) })))
    },
    [client, refreshSessions, store, syncSessionPermission],
  )

  const abort = useCallback(async () => {
    const sessionID = store.getState().sessionID
    if (!sessionID) return
    await client.session.abort({ sessionID }).catch(() => undefined)
  }, [client, store])

  const abortSession = useCallback(
    async (sessionID: string) => {
      await client.session.abort({ sessionID }).catch(() => undefined)
    },
    [client],
  )

  const replyPermission = useCallback(
    async (request: PermissionRequest, reply: "once" | "always" | "reject", message?: string) => {
      if (!store.getState().permissions.some((item) => item.id === request.id)) return
      store.setState((current) => ({
        ...current,
        permissions: current.permissions.filter((item) => item.id !== request.id),
      }))
      await client.permission
        .reply({ requestID: request.id, reply, message }, { throwOnError: true })
        .catch((error) => {
          if (errorMessage(error).includes(`Permission request not found: ${request.id}`)) return
          store.setState((current) => ({
            ...current,
            error: errorMessage(error),
            permissions: upsertByID(current.permissions, request),
          }))
        })
    },
    [client, store],
  )

  const replyQuestion = useCallback(
    async (request: QuestionRequest, answers: QuestionAnswer[]) => {
      await client.question.reply({ requestID: request.id, answers }, { throwOnError: true })
      store.setState((current) => ({
        ...current,
        questions: current.questions.filter((item) => item.id !== request.id),
      }))
    },
    [client, store],
  )

  const rejectQuestion = useCallback(
    async (request: QuestionRequest) => {
      await client.question.reject({ requestID: request.id }, { throwOnError: true })
      store.setState((current) => ({
        ...current,
        questions: current.questions.filter((item) => item.id !== request.id),
      }))
    },
    [client, store],
  )

  const coordinatorControl = useCallback(
    async (payload: Omit<CoordinatorControlPayload, "sessionID">) => {
      await client.experimental.coordinator.control({
        coordinatorControlPayload: { ...payload, sessionID: store.getState().sessionID },
      })
      await refreshCoordinator()
    },
    [client, refreshCoordinator, store],
  )

  const dynamicWorkflowControl = useCallback(
    async (payload: DynamicWorkflowControlPayload) => {
      await client.experimental.dynamicWorkflow.control(
        { dynamicWorkflowControlPayload: payload },
        { throwOnError: true },
      )
      await refreshDynamicWorkflow()
    },
    [client, refreshDynamicWorkflow],
  )

  const actions = useMemo<AppActions>(
    () => ({
      setModel: (model) =>
        store.setState((current) => ({
          ...current,
          modelID: `${model.providerID}/${model.modelID}`,
          variant: supportedVariant(model, current.variant),
        })),
      setAgentModel: (name, model) =>
        updateAgent(name, {
          model: model ? `${model.providerID}/${model.modelID}` : "inherit",
        }),
      createAgent: (input) =>
        updateAgent(input.name, {
          description: input.description,
          prompt: input.prompt,
          mode: "subagent",
          ...(input.model ? { model: `${input.model.providerID}/${input.model.modelID}` } : {}),
          ...(input.memory ? { memory: input.memory } : {}),
        }),
      refreshAgents,
      setVariant: (variant) => store.setState((current) => ({ ...current, variant })),
      cyclePermissionMode: () => {
        const current = store.getState()
        const permissionMode = nextPermissionMode(current.permissionMode)
        store.setState(() => ({ ...current, permissionMode }))
        if (current.sessionID) void syncSessionPermission(current.sessionID, { ...current, permissionMode })
      },
      openSession,
      loadSession,
      newSession: () => {
        coordinatorRefreshVersion.current++
        store.setState((current) => ({
          ...current,
          sessionID: undefined,
          coordinator: undefined,
          variant: supportedVariant(selectModel(current), current.variant),
        }))
      },
      send,
      abort,
      abortSession,
      refreshSessions,
      searchFiles: async (query) => {
        const result = await client.find.files({ query, limit: 100 })
        return result.data ?? []
      },
      replyPermission,
      replyQuestion,
      rejectQuestion,
      coordinatorControl,
      refreshCoordinator,
      refreshDynamicWorkflow,
      dynamicWorkflowControl,
      getMemoryPanelData,
      refreshMemoryPanelData,
      getContextData,
      updateMemorySettings,
    }),
    [
      abort,
      abortSession,
      client,
      coordinatorControl,
      dynamicWorkflowControl,
      getContextData,
      getMemoryPanelData,
      loadSession,
      openSession,
      refreshAgents,
      refreshCoordinator,
      refreshDynamicWorkflow,
      refreshMemoryPanelData,
      refreshSessions,
      rejectQuestion,
      replyPermission,
      replyQuestion,
      send,
      store,
      syncSessionPermission,
      updateAgent,
      updateMemorySettings,
    ],
  )

  return (
    <HasAppStateContext.Provider value>
      <AppStoreContext.Provider value={store}>
        <AppActionsContext.Provider value={actions}>{children}</AppActionsContext.Provider>
      </AppStoreContext.Provider>
    </HasAppStateContext.Provider>
  )
}

function useAppStore() {
  const store = useContext(AppStoreContext)
  if (!store) throw new ReferenceError("useAppState/useSetAppState cannot be called outside of an <AppStateProvider />")
  return store
}

export function useAppState<T>(selector: (state: AppState) => T) {
  const store = useAppStore()
  const get = () => selector(store.getState())
  return useSyncExternalStore(store.subscribe, get, get)
}

export function useSetAppState() {
  return useAppStore().setState
}

export function useAppStateStore() {
  return useAppStore()
}

export function useAppActions() {
  const actions = useContext(AppActionsContext)
  if (!actions) throw new ReferenceError("useAppActions cannot be called outside of an <AppStateProvider />")
  return actions
}

export function selectSession(state: AppState) {
  return state.sessions.find((session) => session.id === state.sessionID)
}

export function selectAgent(state: AppState) {
  return (
    state.agents.find((agent) => agent.name === state.agentName) ??
    state.agents.find((agent) => !agent.hidden && agent.mode !== "subagent")
  )
}

export function selectModel(state: AppState) {
  const session = selectSession(state)
  return (
    state.models.find((model) => `${model.providerID}/${model.modelID}` === state.modelID) ??
    state.models.find(
      (model) => model.providerID === session?.model?.providerID && model.modelID === session.model.id,
    ) ??
    state.models[0]
  )
}

export function supportedVariant(model: ModelChoice | undefined, variant: string | undefined) {
  if (!variant || variant === "default") return variant
  return model?.model.variants?.[variant] ? variant : undefined
}

function sessionVariant(state: AppState, sessionID: string, selected?: string) {
  const session = state.sessions.find((candidate) => candidate.id === sessionID)
  const model = state.models.find(
    (candidate) => candidate.providerID === session?.model?.providerID && candidate.modelID === session.model.id,
  )
  return supportedVariant(model, selected ?? session?.model?.variant)
}

function upsertSession(items: Session[], item: Session) {
  return [item, ...items.filter((existing) => existing.id !== item.id)].toSorted(
    (left, right) => right.time.updated - left.time.updated,
  )
}

function isDreamSession(session: Session) {
  return session.metadata?.memoryInternal === "dream"
}

function mergeSessionMessages(remote: MessageBundle[], live: MessageBundle[]) {
  const remoteIDs = new Set(remote.map((message) => message.info.id))
  return [
    ...remote.map((message) => {
      const current = live.find((candidate) => candidate.info.id === message.info.id)
      if (!current) return message
      const remotePartIDs = new Set(message.parts.map((part) => part.id))
      return {
        info: current.info,
        parts: [
          ...message.parts.map((part) => current.parts.find((candidate) => candidate.id === part.id) ?? part),
          ...current.parts.filter((part) => !remotePartIDs.has(part.id)),
        ],
      }
    }),
    ...live.filter((message) => !remoteIDs.has(message.info.id)),
  ]
}

function mergeBootstrapItems<T extends { id: string }>(items: T[], events: ReadonlyMap<string, T | null>) {
  return Array.from(events).reduce<T[]>(
    (next, [id, item]) => (item ? upsertByID(next, item) : next.filter((candidate) => candidate.id !== id)),
    items,
  )
}

function upsertByID<T extends { id: string }>(items: T[], item: T) {
  return [...items.filter((existing) => existing.id !== item.id), item]
}

function updateMessage(messages: AppState["messages"], info: Message) {
  const list = messages[info.sessionID] ?? []
  const existing = list.find((item) => item.info.id === info.id)
  const next = existing
    ? list.map((item) => (item.info.id === info.id ? { ...item, info } : item))
    : [...list, { info, parts: [] }]
  return { ...messages, [info.sessionID]: next.toSorted((left, right) => left.info.id.localeCompare(right.info.id)) }
}

function updatePart(messages: AppState["messages"], part: Part) {
  const list = messages[part.sessionID] ?? []
  return {
    ...messages,
    [part.sessionID]: list.map((message) =>
      message.info.id === part.messageID
        ? {
            ...message,
            parts: upsertByID(message.parts, part).toSorted((left, right) => left.id.localeCompare(right.id)),
          }
        : message,
    ),
  }
}

function appendPartDelta(
  messages: AppState["messages"],
  sessionID: string,
  messageID: string,
  partID: string,
  field: string,
  delta: string,
) {
  return {
    ...messages,
    [sessionID]: (messages[sessionID] ?? []).map((message) => {
      if (message.info.id !== messageID) return message
      return {
        ...message,
        parts: message.parts.map((part) => {
          if (part.id !== partID || field !== "text") return part
          if (part.type !== "text" && part.type !== "reasoning") return part
          return { ...part, text: part.text + delta }
        }),
      }
    }),
  }
}

function errorMessage(error: unknown) {
  if (error instanceof Error) return error.message
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") {
    return error.message
  }
  return String(error)
}

function normalizeDynamicWorkflowState(state: DynamicWorkflowState): DynamicWorkflowViewState {
  return {
    named: state.named,
    runs: state.runs.map((run) => {
      const agents = run.agents.flatMap((agent): DynamicWorkflowAgent[] => {
        if (typeof agent.id !== "number") return []
        return [
          {
            ...agent,
            id: agent.id,
            tokenCount: typeof agent.tokenCount === "number" ? agent.tokenCount : undefined,
            toolCount: typeof agent.toolCount === "number" ? agent.toolCount : undefined,
          },
        ]
      })
      return {
        ...run,
        currentPhase: run.currentPhase ?? null,
        agents,
        agentCount: typeof run.agentCount === "number" ? run.agentCount : agents.length,
        startedAt: typeof run.startedAt === "number" ? run.startedAt : 0,
        updatedAt: typeof run.updatedAt === "number" ? run.updatedAt : 0,
      }
    }),
  }
}
