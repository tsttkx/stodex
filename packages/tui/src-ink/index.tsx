import { createRoot, KeybindingSetup, parseBindings, setAppCallbacks, setThemeConfigCallbacks, ThemeProvider } from "@anthropic/ink"
import type { KeybindingWarning } from "@anthropic/ink"
import { Effect } from "effect"
import React, { useCallback, useEffect, useRef, useState } from "react"
import { TuiApp } from "./app"
import { AppStateProvider } from "./state"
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

function TuiRoot({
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
  const current = useRef(input)
  const navigation = useRef(0)
  useEffect(() => {
    keybindings.setDirectory(currentInput.directory)
  }, [currentInput.directory, keybindings])
  const navigateSession = useCallback(
    async (sessionID: string, directory: string, fromAgentView = false, prompt?: string) => {
      if (!input.host) throw new Error("This connection does not provide independent local session hosts")
      const attempt = ++navigation.current
      const connection = await input.host.connect(sessionID, directory)
      if (attempt !== navigation.current) {
        if (current.current.args.sessionID !== sessionID) await input.host.release(sessionID)
        return
      }
      const previous = current.current.args.sessionID
      const next = {
        ...input,
        ...connection,
        directory,
        fetch: undefined,
        events: undefined,
        args: { sessionID, fromAgentView, prompt },
      }
      current.current = next
      setCurrentInput(next)
      if (previous && previous !== sessionID) await input.host.release(previous)
    },
    [input],
  )
  const activeInput = { ...currentInput, ...(input.host ? { navigateSession } : {}) }
  return (
    <KeybindingSetup
      loadBindings={keybindings.load}
      subscribeToChanges={keybindings.subscribe}
      initWatcher={keybindings.initWatcher}
      onWarnings={setKeybindingWarnings}
    >
      <ClaudeAppStateProvider settings={{ syntaxHighlightingDisabled: input.config.syntax_highlighting_disabled ?? false }}>
        <AppStateProvider key={`${currentInput.url}:${currentInput.args.sessionID ?? ""}`} input={activeInput}>
          <TuiApp input={activeInput} keybindingWarnings={keybindingWarnings} onExit={onExit} />
        </AppStateProvider>
      </ClaudeAppStateProvider>
    </KeybindingSetup>
  )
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
