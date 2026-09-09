import { expect, test } from "bun:test"
import React, { useState } from "react"
import { PassThrough } from "node:stream"
import { instances, KeybindingSetup, parseBindings, renderSync, Text, ThemeProvider } from "@anthropic/ink"
import type { Frame } from "../../ink/src/core/frame"
import { cellAt } from "../../ink/src/core/screen"
import { EffortPanel } from "../src-claude/components/EffortPanel/EffortPanel"
import { ULTRACODE_HINT } from "../src-claude/components/EffortPanel/effortPanelState"
import { AppStateProvider, useAppState } from "../src-ink/state"
import { TuiConfig } from "../src-ink/config"
import { DEFAULT_BINDINGS } from "../src-ink/claude/defaultBindings"
import type { TuiInput } from "../src-ink/types"

function harness(columns = 100) {
  const stdout = Object.assign(new PassThrough(), { columns, rows: 24, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  stdout.resume()
  const updates: unknown[] = []
  const result: { message?: string; variant?: string } = {}
  const input: TuiInput = {
    url: "http://effort.test",
    args: {},
    config: TuiConfig.resolve({}, { terminalSuspend: false }),
    events: { subscribe: async () => () => {} },
    fetch: Object.assign(
      async (request: RequestInfo | URL, init?: RequestInit) => {
        const value = request instanceof Request ? request : new Request(request, init)
        const pathname = new URL(value.url).pathname
        if (pathname === "/config/providers")
          return Response.json({
            providers: [
              {
                id: "test",
                name: "Test",
                models: {
                  model: {
                    id: "model",
                    name: "Test model",
                    providerID: "test",
                    variants: { low: {}, medium: {}, high: {}, xhigh: {}, max: { disabled: true } },
                    limit: { context: 10000, output: 1000 },
                  },
                },
              },
            ],
            default: {},
          })
        if (pathname === "/config" && value.method === "PATCH") {
          updates.push(await value.json())
          return Response.json({})
        }
        if (pathname === "/session/status" || pathname === "/config" || pathname === "/global/config")
          return Response.json({})
        return Response.json([])
      },
      { preconnect() {} },
    ),
  }
  function Panel() {
    const variant = useAppState((state) => state.variant)
    result.variant = variant
    const [message, setMessage] = useState<string>()
    return message ? (
      <Text>{message}</Text>
    ) : (
      <EffortPanel
        appStateEffort={variant}
        onDone={(value) => {
          result.message = value
          setMessage(value)
        }}
      />
    )
  }
  const instance = renderSync(
    <ThemeProvider initialState="dark">
      <KeybindingSetup
        loadBindings={() => ({
          bindings: parseBindings(DEFAULT_BINDINGS.filter((block) => block.context === "EffortPanel")),
          warnings: [],
        })}
        subscribeToChanges={() => () => {}}
      >
        <AppStateProvider input={input}>
          <Panel />
        </AppStateProvider>
      </KeybindingSetup>
    </ThemeProvider>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  )
  const ink = instances.get(stdout as unknown as NodeJS.WriteStream)!
  ink.setAltScreenActive(true)
  const rows = () => {
    const frame = (ink as unknown as { frontFrame: Frame }).frontFrame.screen
    return Array.from({ length: frame.height }, (_, row) =>
      Array.from({ length: frame.width }, (_, col) => cellAt(frame, col, row)?.char ?? "").join(""),
    )
  }
  const selected = (label: string) => {
    const lines = rows()
    const row = lines.findIndex((line) => line.includes(label))
    const col = lines[row]?.indexOf(label) ?? -1
    const arrow = lines[row - 1]?.indexOf("▲") ?? -1
    return row > 0 && arrow >= col && arrow < col + label.length
  }
  return {
    stdin,
    rows,
    selected,
    updates,
    result,
    cleanup() {
      instance.unmount()
      instance.cleanup()
    },
  }
}

async function waitFor(check: () => boolean) {
  for (let retry = 0; retry < 100; retry++) {
    if (check()) return
    await Bun.sleep(30)
  }
  throw new Error("Effort interaction did not complete")
}

test.each([100, 60])(
  "ultracode is reachable with arrows and Enter shows the existing command guidance at %s columns",
  async (columns) => {
    const view = harness(columns)
    try {
      await waitFor(() => view.selected("high"))
      view.stdin.write("\u001b[C")
      await waitFor(() => view.selected("xhigh"))
      view.stdin.write("\u001b[C")
      await waitFor(() => view.selected("ultracode"))
      view.stdin.write("\u001b[D")
      await waitFor(() => view.selected("xhigh"))
      view.stdin.write("\u001b[F")
      await waitFor(() => view.selected("ultracode"))
      expect(view.rows().join("\n").match(/▲/g)).toHaveLength(1)
      view.stdin.write("\r")
      await waitFor(() => !!view.result.message)
      expect(view.result.message).toBe(ULTRACODE_HINT)
      expect(view.result.variant).toBeUndefined()
      expect(view.updates).toEqual([])
    } finally {
      view.cleanup()
    }
  },
  20000,
)

test("ordinary effort still applies after leaving ultracode", async () => {
  const view = harness()
  try {
    await waitFor(() => view.selected("high"))
    view.stdin.write("\u001b[F")
    await waitFor(() => view.selected("ultracode"))
    view.stdin.write("\u001b[D")
    await waitFor(() => view.selected("xhigh"))
    view.stdin.write("\u001b[D")
    await waitFor(() => view.selected("high"))
    view.stdin.write("\u001b[D")
    await waitFor(() => view.selected("medium"))
    view.stdin.write("\r")
    await waitFor(() => view.result.variant === "medium")
    expect(view.result.message).toBe("Set effort level to medium")
  } finally {
    view.cleanup()
  }
}, 20000)

test("canceling ultracode preserves the previous effort", async () => {
  const view = harness()
  try {
    await waitFor(() => view.selected("high"))
    view.stdin.write("\u001b[F")
    await waitFor(() => view.selected("ultracode"))
    view.stdin.write("\u001b")
    await waitFor(() => !!view.result.message)
    expect(view.result.message).toBe("Effort unchanged.")
    expect(view.result.variant).toBeUndefined()
    expect(view.updates).toEqual([])
  } finally {
    view.cleanup()
  }
}, 20000)
