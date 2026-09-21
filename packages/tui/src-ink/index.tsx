import { createRoot, KeybindingSetup, parseBindings, setAppCallbacks, setThemeConfigCallbacks, ThemeProvider } from "@anthropic/ink"
import type { KeybindingWarning } from "@anthropic/ink"
import { Effect } from "effect"
import { createOpencodeClient } from "@opencode-ai/sdk/v2"
import React, { useCallback, useEffect, useRef, useState } from "react"
import { TuiApp } from "./app"
import { AppStateProvider, loadSessionMessageHistory } from "./state"
import type { PreparedSession } from "./state"
import { loadBootstrapCore } from "./bootstrap"
import { SessionScreen } from "./session-screen"
import { isFullscreenEnvEnabled, isMouseTrackingEnabled } from "./fullscreen"
import type { TuiInput } from "./types"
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
      const root = await createRoot({ exitOnCtrlC: false, patchConsole: true })
      const keybindings = createKeybindingRuntime({
        configDirectory,
        directory: input.directory,
        overrides: input.config.keybinds,
      })
      const exit = () => root.unmount()
      root.render(
        <ThemeProvider initialState={theme(input.config.theme)} onThemeSave={input.saveTheme}>
          <TuiRoot input={input} keybindings={keybindings} onExit={exit} />
        </ThemeProvider>,
      )
      try {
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
  const [prepared, setPrepared] = useState<PreparedSession>()
  const [screenActive, setScreenActive] = useState(isFullscreenEnvEnabled)
  const current = useRef(input)
  const navigation = useRef(0)
  const pendingNavigation = useRef<{ sessionID: string; controller: AbortController } | undefined>(undefined)
  useEffect(() => () => { pendingNavigation.current?.controller.abort() }, [])
  useEffect(() => {
    keybindings.setDirectory(currentInput.directory)
  }, [currentInput.directory, keybindings])
  const navigateSession = useCallback(
    async (sessionID: string, directory: string, fromAgentView = false, prompt?: string, cancellation?: AbortSignal, agentViewReturn?: TuiInput["args"]["agentViewReturn"]) => {
      if (!input.host) throw new Error("This connection does not provide independent local session hosts")
      pendingNavigation.current?.controller.abort()
      const controller = new AbortController()
      pendingNavigation.current = { sessionID, controller }
      const signal = cancellation ? AbortSignal.any([cancellation, controller.signal]) : controller.signal
      signal.throwIfAborted()
      const attempt = ++navigation.current
      const connection = await input.host.connect(sessionID, directory)
      if (attempt !== navigation.current || signal.aborted) {
        if (current.current.args.sessionID !== sessionID && (attempt === navigation.current || pendingNavigation.current.sessionID !== sessionID)) await input.host.release(sessionID)
        return
      }
      const previous = current.current.args.sessionID
      const next = {
        ...input,
        ...connection,
        directory,
        fetch: undefined,
        events: undefined,
        args: {
          sessionID, fromAgentView, prompt,
          agentViewReturn: fromAgentView
            ? agentViewReturn ?? current.current.args.agentViewReturn ?? (current.current.args.agentView || !previous
              ? "shell" as const
              : { sessionID: previous, directory: current.current.directory ?? directory })
            : undefined,
        },
      }
      const client = createOpencodeClient({ baseUrl: next.url, directory, headers: next.headers })
      const ready = await Promise.all([
        loadBootstrapCore(client, undefined, signal),
        loadSessionMessageHistory(client, next, sessionID, directory, signal),
        client.v2.session.openRuntime({ sessionID }, { throwOnError: true, signal }),
      ]).catch(async (error: unknown) => {
        controller.abort()
        if (current.current.args.sessionID !== sessionID && (attempt === navigation.current || pendingNavigation.current?.sessionID !== sessionID)) await input.host?.release(sessionID).catch(logError)
        throw error
      })
      if (attempt !== navigation.current || signal.aborted) {
        if (current.current.args.sessionID !== sessionID && (attempt === navigation.current || pendingNavigation.current?.sessionID !== sessionID)) await input.host.release(sessionID)
        return
      }
      current.current = next
      setPrepared({ sessionID, core: ready[0], history: ready[1] })
      setCurrentInput(next)
      if (previous && previous !== sessionID) await input.host.release(previous).catch(logError)
    },
    [input],
  )
  const activeInput = { ...currentInput, ...(input.host ? { navigateSession } : {}) }
  const view = (
    <KeybindingSetup
      loadBindings={keybindings.load}
      subscribeToChanges={keybindings.subscribe}
      initWatcher={keybindings.initWatcher}
      onWarnings={setKeybindingWarnings}
    >
      <ClaudeAppStateProvider settings={{ syntaxHighlightingDisabled: input.config.syntax_highlighting_disabled ?? false }}>
        <AppStateProvider key={`${currentInput.url}:${currentInput.args.sessionID ?? ""}`} input={activeInput} prepared={prepared}>
          <TuiApp input={activeInput} keybindingWarnings={keybindingWarnings} onExit={onExit} onScreenModeChange={setScreenActive} />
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
