import { createRoot, KeybindingSetup, parseBindings, setAppCallbacks, setThemeConfigCallbacks, ThemeProvider } from "@anthropic/ink"
import type { KeybindingWarning } from "@anthropic/ink"
import { Effect } from "effect"
import { createStodexClient } from "@stodex-ai/sdk/v2/client"
import type { Session, SessionMessage } from "@stodex-ai/sdk/v2"
import path from "node:path"
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { TuiApp } from "./app"
import { AppStateProvider, loadSessionMessageHistory } from "./state"
import type { PreparedSession } from "./state"
import { loadBootstrapCore } from "./bootstrap"
import { SessionScreen } from "./session-screen"
import { isFullscreenEnvEnabled, isMouseTrackingEnabled } from "./fullscreen"
import type { PromptHandoff, TuiInput } from "./types"
import { updateLastInteractionTime } from "./interaction"
import { DEFAULT_BINDINGS } from "./claude/defaultBindings"
import { createKeybindingRuntime } from "./claude/keybindings"
import { ClaudeAppStateProvider } from "../src-claude/stodex/runtime"
import { flushInteractionTime, markScrollActivity } from "../src-claude/bootstrap/state"
import { logForDebugging } from "../src-claude/utils/debug"
import { stopCapturingEarlyInput } from "../src-claude/utils/earlyInput"
import { isEnvTruthy } from "../src-claude/utils/envUtils"
import { isMouseClicksDisabled } from "../src-claude/utils/fullscreen"
import { logError } from "../src-claude/utils/log"
import { getStodexConfigDirectory } from "./stodex-paths"
import { cliErrorMessage } from "./public/util/error"

export type { TuiInput } from "./types"

export const run: typeof import("./public/entrypoint").run = Effect.fn("Tui.run")(function* (input: TuiInput) {
  yield* Effect.tryPromise({
    try: async () => {
      const configDirectory = getStodexConfigDirectory(input.configDirectory)
      process.env.STODEX_CONFIG_DIR = configDirectory
      process.env.CLAUDE_CONFIG_DIR = configDirectory
      const claudeConfig = await import("../src-claude/utils/config.js")
      claudeConfig.enableConfigs()
      process.env.CLAUDE_CODE_NO_FLICKER ??= "1"
      process.env.CLAUDE_CODE_SCROLL_SPEED ??= "3"
      setAppCallbacks({
        flushInteractionTime,
        isEnvTruthy,
        isMouseClicksDisabled,
        logError,
        logForDebugging: (message, options) =>
          logForDebugging(message, { level: options?.level ?? "debug" }),
        markScrollActivity,
        stopCapturingEarlyInput,
        updateLastInteractionTime,
      })
      setThemeConfigCallbacks({
        loadTheme: () => theme(input.config.theme),
        saveTheme: (setting) => input.saveTheme?.(setting),
      })
      const keybindings = createKeybindingRuntime({
        configDirectory,
        directory: input.directory,
        overrides: input.config.keybinds,
      })
      const root = await createRoot({ exitOnCtrlC: false, patchConsole: true })
      try {
        const exit = () => root.unmount()
        root.render(
          <ThemeProvider initialState={theme(input.config.theme)} onThemeSave={input.saveTheme}>
            <TuiRoot input={input} keybindings={keybindings} onExit={exit} />
          </ThemeProvider>,
        )
        await root.waitUntilExit()
      } finally {
        keybindings.dispose()
        root.unmount()
      }
    },
    catch: (error) => error instanceof Error ? error : new Error(String(error)),
  })
})

export function TuiRoot({
  input,
  keybindings,
  onExit,
}: {
  input: TuiInput
  keybindings: ReturnType<typeof createKeybindingRuntime>
  onExit: () => void
}) {
  const [keybindingWarnings, setKeybindingWarnings] = useState<KeybindingWarning[]>([])
  const [currentInput, setCurrentInput] = useState(input)
  const [viewKey, setViewKey] = useState(`${input.host || input.startup ? "local" : input.url}:${input.args.sessionID ?? ""}`)
  const [startup, setStartup] = useState<{ pending: boolean; error?: string } | undefined>(input.startup ? { pending: true } : undefined)
  const startupAttempt = useRef(0)
  const [prepared, setPrepared] = useState<PreparedSession>()
  const [screenActive, setScreenActive] = useState(isFullscreenEnvEnabled)
  // Session navigation remounts TuiApp, but recap attempts belong to this terminal.
  const recapAttempts = useRef(new Map<string, Set<string>>())
  const current = useRef(input)
  const navigation = useRef(0)
  const releasing = useRef(new Map<string, Promise<void>>())
  const pendingNavigation = useRef<{ sessionID: string; controller: AbortController } | undefined>(undefined)
  const connectStartup = useCallback(() => {
    if (!input.startup) return
    const attempt = ++startupAttempt.current
    setStartup({ pending: true })
    void input.startup.connect().then(connection => {
      if (attempt !== startupAttempt.current) return
      const next = { ...input, ...connection, startup: undefined,
        args: { ...input.args, sessionID: connection.sessionID, continue: false } }
      current.current = next
      setCurrentInput(next)
      setStartup(undefined)
    }).catch((error: unknown) => {
      if (attempt !== startupAttempt.current) return
      setStartup({ pending: false, error: cliErrorMessage(error) ?? (error instanceof Error ? error.message : String(error)) })
    })
  }, [input])
  const cancelStartup = useCallback(() => {
    startupAttempt.current++
    input.startup?.cancel()
    setStartup({ pending: false, error: "Startup cancelled. Press Enter to retry." })
  }, [input.startup])
  useEffect(() => {
    connectStartup()
    return () => { startupAttempt.current++; input.startup?.cancel() }
  }, [connectStartup, input.startup])
  useEffect(() => () => { pendingNavigation.current?.controller.abort() }, [])
  useEffect(() => {
    keybindings.setDirectory(currentInput.directory)
  }, [currentInput.directory, keybindings])
  const releaseConnection = useCallback((sessionID: string, attempt: number) => {
    if (!current.current.host) return Promise.resolve()
    if (current.current.args.sessionID === sessionID ||
      (attempt !== navigation.current && pendingNavigation.current?.sessionID === sessionID)) return Promise.resolve()
    const pending = releasing.current.get(sessionID)
    if (pending) return pending
    const request = current.current.host.release(sessionID).finally(() => {
      if (releasing.current.get(sessionID) === request) releasing.current.delete(sessionID)
    })
    releasing.current.set(sessionID, request)
    return request
  }, [])
  const navigateSession = useCallback(
    async (sessionID: string, directory: string, fromAgentView = false, prompt?: string, cancellation?: AbortSignal, agentViewReturn?: TuiInput["args"]["agentViewReturn"], sessionHint?: Session, handoff?: () => PromptHandoff) => {
      cancellation?.throwIfAborted()
      pendingNavigation.current?.controller.abort()
      const controller = new AbortController()
      const historyController = new AbortController()
      const bootstrapController = new AbortController()
      pendingNavigation.current = { sessionID, controller }
      const signal = cancellation ? AbortSignal.any([cancellation, controller.signal]) : controller.signal
      signal.throwIfAborted()
      const attempt = ++navigation.current
      try {
        // A cancelled attachment must finish releasing before the same target
        // can acquire a new lease; otherwise its late cleanup detaches the retry.
        await releasing.current.get(sessionID)
        signal.throwIfAborted()
        const source = current.current
        const connecting = source.host
          ? source.host.connect(sessionID, directory)
          : Promise.resolve({ url: source.url, headers: source.headers })
        // Local hosts share durable history. Read it while the destination host
        // starts; its event subscription reconciles writes made during attachment.
        const sourceClient = createStodexClient({
          baseUrl: source.url,
          directory,
          headers: source.headers,
          fetch: source.fetch,
        })
        const sourceHistory: { current?: PreparedSession["history"] } = {}
        const projectedHistory = Promise.withResolvers<SessionMessage[] | undefined>()
        void loadSessionMessageHistory(sourceClient, source, sessionID, directory, AbortSignal.any([signal, historyController.signal]), projectedHistory.resolve)
          .then(history => {
            projectedHistory.resolve(history.projected)
            sourceHistory.current = history
          }).catch(() => projectedHistory.resolve(undefined))
        const connection = await connecting.catch((error: unknown) => {
          controller.abort()
          throw error
        })
        if (attempt !== navigation.current || signal.aborted) {
          await releaseConnection(sessionID, attempt)
          return
        }
        const previous = current.current.args.sessionID
        const next = {
          ...source,
          ...connection,
          runtime: undefined,
          startupSession: undefined,
          startupCatalog: undefined,
          startupHistory: undefined,
          directory,
          fetch: source.host ? undefined : source.fetch,
          events: source.host ? undefined : source.events,
          args: {
            sessionID, fromAgentView, prompt,
            agentViewReturn: fromAgentView
              ? agentViewReturn ?? current.current.args.agentViewReturn ?? (current.current.args.agentView || !previous
                ? "shell" as const
                : { sessionID: previous, directory: current.current.directory ?? directory })
              : undefined,
          },
        }
        const client = createStodexClient({ baseUrl: next.url, directory, headers: next.headers, fetch: next.fetch })
        const openedRuntime: { pending?: Promise<void> } = {}
        // A new prompt can be handed off as soon as its runtime is ready.
        // For /resume, keep the picker mounted until the prepared destination
        // has its history, model and permissions for the very first frame.
        if ((prompt !== undefined || handoff) && source.host && !fromAgentView && sessionHint && !sessionHint.parentID &&
          sessionHint.metadata?.sessionWorktree === undefined && sessionHint.metadata?.taskIsolation === undefined &&
          sessionHint.metadata?.staticWorkflow === undefined && sessionHint.metadata?.dynamicWorkflow === undefined) {
          const metadata = await client.v2.session.get({ sessionID }, { throwOnError: true, signal })
            .then(result => result.data?.data).catch(async (error: unknown) => {
              await releaseConnection(sessionID, attempt).catch(logError)
              throw error
            })
          if (metadata?.id === sessionID && !metadata.parentID && !metadata.revert && metadata.metadata?.sessionWorktree === undefined &&
            metadata.metadata?.taskIsolation === undefined && metadata.metadata?.staticWorkflow === undefined &&
            metadata.metadata?.dynamicWorkflow === undefined && path.resolve(metadata.location.directory) === path.resolve(directory)) {
            void client.config.providers({}, { throwOnError: true, signal }).catch(() => undefined)
            const runtime = client.v2.session.openRuntime({ sessionID }, { throwOnError: true }).then(() => undefined)
            openedRuntime.pending = runtime
            const result = await Promise.all([projectedHistory.promise, runtime]).catch(async (error: unknown) => {
              controller.abort()
              await releaseConnection(sessionID, attempt).catch(logError)
              throw error
            })
            if (signal.aborted || attempt !== navigation.current) {
              await releaseConnection(sessionID, attempt)
              return
            }
            if (result[0]) {
              const destination: TuiInput = { ...next, startupSession: metadata, startupHistory: result[0],
                runtime: { sessionID, pending: runtime },
                args: { ...next.args, ...(handoff ? { prompt: undefined, promptHandoff: handoff() } : {}) } }
              current.current = destination
              setPrepared(undefined)
              setCurrentInput(destination)
              setViewKey(`local:${sessionID}`)
              if (previous && previous !== sessionID) await releaseConnection(previous, attempt).catch(logError)
              return
            }
          }
        }
        const ready = await (async () => {
          const initial = client.session.get({ sessionID }, { throwOnError: true, signal })
          const runtime = openedRuntime.pending ?? client.v2.session.openRuntime({ sessionID }, { throwOnError: true, signal })
          // Ordinary sessions can load configuration while their authoritative
          // metadata is fetched. Worktrees must first finish restoring placement.
          const prefetchedCore = sessionHint?.id === sessionID && sessionHint.directory === directory && !sessionHint.metadata?.sessionWorktree
            ? loadBootstrapCore(client, undefined, AbortSignal.any([signal, bootstrapController.signal]), initial.then(result => result.data))
            : undefined
          // Metadata may fail or change placement before this result is consumed.
          void prefetchedCore?.catch(() => undefined)
          // Observe runtime failure immediately, even while the session GET is pending.
          const result = await Promise.all([
            initial.then(async initial => {
              if (initial.data.directory !== directory || initial.data.metadata?.sessionWorktree) bootstrapController.abort()
              // Reopening a worktree may change placement. Configuration must be read
              // from its effective directory, not the stale resume-list entry.
              const session = initial.data.metadata?.sessionWorktree
                ? await runtime.then(() => client.session.get({ sessionID }, { throwOnError: true, signal })).then(result => result.data)
                : initial.data
              const core = session.directory === directory && !initial.data.metadata?.sessionWorktree ? prefetchedCore : undefined
              const destination = { ...next, directory: session.directory }
              const targetClient = session.directory === directory ? client : createStodexClient({
                baseUrl: next.url, directory: session.directory, headers: next.headers, fetch: next.fetch,
              })
              // A stuck source host must not hold a ready destination hostage.
              // Reuse only complete prefetched history; otherwise read the destination.
              const prefetched = session.directory === directory ? sourceHistory.current : undefined
              if (!prefetched) historyController.abort()
              const result = await Promise.all([
                core ?? loadBootstrapCore(targetClient, undefined, signal, session),
                prefetched ?? loadSessionMessageHistory(targetClient, destination, sessionID, session.directory, signal),
              ])
              return { input: destination, core: result[0], history: result[1] }
            }),
            runtime,
          ])
          return result[0]
        })().catch(async (error: unknown) => {
          controller.abort()
          await releaseConnection(sessionID, attempt).catch(logError)
          throw error
        })
        if (attempt !== navigation.current || signal.aborted) {
          await releaseConnection(sessionID, attempt)
          return
        }
        const destination = handoff ? { ...ready.input, args: { ...ready.input.args, prompt: undefined, promptHandoff: handoff() } } : ready.input
        current.current = destination
        setPrepared({ sessionID, core: ready.core, history: ready.history, runtimeOpened: true })
        setCurrentInput(destination)
        setViewKey(`${ready.input.host ? "local" : ready.input.url}:${sessionID}`)
        if (previous && previous !== sessionID) await releaseConnection(previous, attempt).catch(logError)
      } finally {
        historyController.abort()
        bootstrapController.abort()
        if (pendingNavigation.current?.controller === controller) pendingNavigation.current = undefined
      }
    },
    [input, releaseConnection],
  )
  const activeInput = useMemo(
    () => ({ ...currentInput, navigateSession: currentInput.host ? navigateSession : currentInput.navigateSession ?? navigateSession }),
    [currentInput, navigateSession],
  )
  const view = (
    <KeybindingSetup
      loadBindings={keybindings.load}
      subscribeToChanges={keybindings.subscribe}
      initWatcher={keybindings.initWatcher}
      onWarnings={setKeybindingWarnings}
    >
      <ClaudeAppStateProvider settings={{ syntaxHighlightingDisabled: input.config.syntax_highlighting_disabled ?? false }}>
        <AppStateProvider key={viewKey} input={activeInput} prepared={prepared}
          startup={startup ? { ...startup, retry: connectStartup, cancel: cancelStartup } : undefined}>
          <TuiApp input={activeInput} keybindingWarnings={keybindingWarnings} onExit={onExit} onStartupCancel={input.startup?.cancel} onScreenModeChange={setScreenActive} recapAttempts={recapAttempts.current} />
        </AppStateProvider>
      </ClaudeAppStateProvider>
    </KeybindingSetup>
  )
  return isFullscreenEnvEnabled() ? <SessionScreen active={screenActive} mouseTracking={isMouseTrackingEnabled()}>{view}</SessionScreen> : view
}

export function loadBindings(overrides: Record<string, unknown> = {}): ReturnType<typeof import("./public/entrypoint").loadBindings> {
  return {
    bindings: parseBindings(resolveBindings(overrides)),
    warnings: [],
  }
}

export function resolveBindings(overrides: Record<string, unknown>): ReturnType<typeof import("./public/entrypoint").resolveBindings> {
  const blocks = DEFAULT_BINDINGS.map((block) => ({
    context: block.context,
    bindings: { ...block.bindings },
  }))
  for (const [configuredAction, value] of Object.entries(overrides)) {
    const action = blocks.flatMap((block) => Object.values(block.bindings)).includes(configuredAction)
      ? configuredAction
      : configuredAction.replaceAll(".", ":")
    const target = blocks.find((candidate) => Object.values(candidate.bindings).includes(action)) ?? blocks[0]
    for (const block of blocks) {
      for (const [key, boundAction] of Object.entries(block.bindings)) {
        if (boundAction === action) delete block.bindings[key]
      }
    }
    if (typeof value !== "string") continue
    if (target) target.bindings[value] = action
  }
  return blocks
}

function theme(value?: string) {
  if (value === "light" || value === "dark" || value === "auto" || value === "dark-daltonized" || value === "light-daltonized" || value === "dark-ansi" || value === "light-ansi") return value
  return "dark"
}
