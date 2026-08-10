import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { renderSync, Text } from "@anthropic/ink"
import React from "react"
import { AppStoreContext, useAppState } from "../src-ink/state"
import type { AppState } from "../src-ink/state"
import { createStore } from "../src-ink/store"

test("useAppState only rerenders when its selected slice changes", async () => {
  const store = createStore({ loading: true } as AppState)
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin })
  stdout.on("data", () => {})
  let renders = 0

  function Probe() {
    renders++
    const loading = useAppState((state) => state.loading)
    return <Text>{loading ? "loading" : "ready"}</Text>
  }

  const instance = renderSync(
    <AppStoreContext.Provider value={store}><Probe /></AppStoreContext.Provider>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  )
  try {
    await Bun.sleep(30)
    const initialRenders = renders

    store.setState((current) => ({ ...current, error: "unrelated" }))
    await Bun.sleep(30)
    expect(renders).toBe(initialRenders)

    store.setState((current) => ({ ...current, loading: false }))
    await Bun.sleep(30)
    expect(renders).toBeGreaterThan(initialRenders)
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})
