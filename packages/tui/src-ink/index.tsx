import { createRoot, KeybindingSetup, parseBindings, setAppCallbacks, ThemeProvider } from "@anthropic/ink"
import { Effect } from "effect"
import React from "react"
import { TuiApp } from "./app"
import { AppStateProvider } from "./state"
import type { TuiInput } from "./types"
import { updateLastInteractionTime } from "./interaction"

export type { TuiInput } from "./types"

export const run = Effect.fn("Tui.run")(function* (input: TuiInput) {
  yield* Effect.tryPromise({
    try: async () => {
      setAppCallbacks({ updateLastInteractionTime })
      const root = await createRoot({ exitOnCtrlC: false, patchConsole: true })
      const exit = () => root.unmount()
      root.render(
        <ThemeProvider initialState={theme(input.config.theme)}>
          <KeybindingSetup loadBindings={loadBindings} subscribeToChanges={subscribeToChanges}>
            <AppStateProvider input={input}>
              <TuiApp input={input} onExit={exit} />
            </AppStateProvider>
          </KeybindingSetup>
        </ThemeProvider>,
      )
      try {
        await root.waitUntilExit()
      } finally {
        root.unmount()
      }
    },
    catch: (error) => error instanceof Error ? error : new Error(String(error)),
  })
})

const loadBindings = () => ({
  bindings: parseBindings([
    {
      context: "Select",
      bindings: {
        up: "select:previous",
        down: "select:next",
        j: "select:next",
        k: "select:previous",
        "ctrl+n": "select:next",
        "ctrl+p": "select:previous",
        enter: "select:accept",
        escape: "select:cancel",
      },
    },
    {
      context: "Tabs",
      bindings: {
        tab: "tabs:next",
        "shift+tab": "tabs:previous",
        right: "tabs:next",
        left: "tabs:previous",
      },
    },
  ]),
  warnings: [],
})

const subscribeToChanges = () => () => {}

function theme(value?: string) {
  if (value === "light" || value === "dark" || value === "auto") return value
  return "dark"
}
