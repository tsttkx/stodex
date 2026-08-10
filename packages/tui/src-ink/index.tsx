import { createRoot, ThemeProvider } from "@anthropic/ink"
import { Effect } from "effect"
import React from "react"
import { TuiApp } from "./app"
import { AppStateProvider } from "./state"
import type { TuiInput } from "./types"

export type { TuiInput } from "./types"

export const run = Effect.fn("Tui.run")(function* (input: TuiInput) {
  yield* Effect.tryPromise({
    try: async () => {
      const root = await createRoot({ exitOnCtrlC: false, patchConsole: true })
      const exit = () => root.unmount()
      root.render(
        <ThemeProvider initialState={theme(input.config.theme)}>
          <AppStateProvider input={input}>
            <TuiApp input={input} onExit={exit} />
          </AppStateProvider>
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

function theme(value?: string) {
  if (value === "light" || value === "dark" || value === "auto") return value
  return "dark"
}
