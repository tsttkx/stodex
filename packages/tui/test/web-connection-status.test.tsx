import { expect, test } from "bun:test"
import { Box, Text, ThemeProvider, instances, renderSync } from "@anthropic/ink"
import React from "react"
import { PassThrough } from "node:stream"
import { cellAt } from "../../ink/src/core/screen"
import type { Frame } from "../../ink/src/core/frame"
import { PromptModelStatus } from "../src-ink/app"
import { AppStoreContext } from "../src-ink/state"
import type { AppState } from "../src-ink/state"
import { createStore } from "../src-ink/store"
import type { TuiInput } from "../src-ink/types"

test("Web notices replace the model row for five seconds and restore the latest model", async () => {
  let clients = 0
  let requests = 0
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      expect(new URL(request.url).pathname).toBe("/web/connection")
      requests++
      return Response.json({ clients })
    },
  })
  const store = createStore({
    sessionID: "session",
    sessions: [{ id: "session" }],
    agents: [],
    providers: [],
    permissionMode: "default",
    messages: {},
    pendingInputs: {},
    variant: "high",
    notifications: { current: null, queue: [] },
    models: ["Luna", "Next model"].map((name) => ({
      providerID: "test",
      modelID: name,
      model: { name, variants: { high: {}, low: {} }, limit: { context: 1000 } },
    })),
  } as unknown as AppState)
  const input = { url: server.url.origin, args: {}, config: {} } as TuiInput
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 24, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin })
  stdout.resume()
  const instance = renderSync(
    <ThemeProvider initialState="dark">
      <AppStoreContext.Provider value={store}>
        <Box width={100} flexDirection="column">
          <PromptModelStatus input={input} />
          <Text>INPUT</Text>
        </Box>
      </AppStoreContext.Provider>
    </ThemeProvider>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  )
  const lines = () => {
    const screen = (instances.get(stdout as unknown as NodeJS.WriteStream) as unknown as { frontFrame: Frame })
      .frontFrame.screen
    return Array.from({ length: screen.height }, (_, y) =>
      Array.from({ length: screen.width }, (_, x) => cellAt(screen, x, y)?.char ?? "").join(""),
    )
  }
  try {
    await waitFor(() => requests > 0)
    expect(lines()[0]?.trim()).toBe("Luna · high")
    const inputRow = lines().findIndex((line) => line.includes("INPUT"))
    clients = 1
    await waitFor(() => lines()[0]?.includes("Web connected") === true)
    expect(lines()[0]).toContain(server.url.origin)
    expect(lines().join("\n")).not.toContain("Luna")
    expect(lines().findIndex((line) => line.includes("INPUT"))).toBe(inputRow)
    store.setState((current) => ({ ...current, modelID: "test/Next model", variant: "low" }))
    await Bun.sleep(4000)
    expect(lines()[0]).toContain("Web connected")
    await waitFor(() => lines()[0]?.trim() === "Next model · low", 1800)
    await Bun.sleep(3200)
    expect(lines()[0]?.trim()).toBe("Next model · low")
    clients = 0
    await waitFor(() => lines()[0]?.includes("Web disconnected") === true)
    expect(lines().findIndex((line) => line.includes("INPUT"))).toBe(inputRow)
    await waitFor(() => lines()[0]?.trim() === "Next model · low", 6000)
    expect(lines()[0]?.indexOf("Next model")).toBe(100 - "Next model · low".length - 2)
  } finally {
    instance.unmount()
    instance.cleanup()
    server.stop(true)
  }
}, 30000)

async function waitFor(check: () => boolean, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await Bun.sleep(20)
  }
  throw new Error(`Timed out after ${timeoutMs}ms`)
}
