import { expect, test } from "bun:test"
import React, { useState } from "react"
import { PassThrough } from "node:stream"
import { instances, KeybindingSetup, parseBindings, renderSync, Text, ThemeProvider } from "@anthropic/ink"
import type { Frame } from "../../ink/src/core/frame"
import { cellAt } from "../../ink/src/core/screen"
import { EffortPanel } from "../src-claude/components/EffortPanel/EffortPanel"
import { AppStateProvider, useAppState } from "../src-ink/state"
import { TuiConfig } from "../src-ink/config"
import { DEFAULT_BINDINGS } from "../src-ink/claude/defaultBindings"
import type { TuiInput } from "../src-ink/types"
import type { GlobalEvent, Model } from "@stodex-ai/sdk/v2"

function harness(columns = 100, options?: { effort?: string; levels?: string[]; effortInfo?: Model["effortInfo"] }) {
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
  let variants = options?.levels
    ? Object.fromEntries(options.levels.map(level => [level, {}]))
    : { low: {}, medium: {}, high: {}, xhigh: {}, max: { disabled: true } }
  let handle = (_event: GlobalEvent) => {}
  const input: TuiInput = {
    url: "http://effort.test",
    args: {},
    config: TuiConfig.resolve({}, { terminalSuspend: false }),
    events: { subscribe: async callback => { handle = callback; return () => {} } },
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
                    variants,
                    effortInfo: options?.effortInfo,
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
        appStateEffort={variant ?? options?.effort}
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
    refresh(levels: string[]) {
      variants = Object.fromEntries(levels.map(level => [level, {}]))
      handle({ payload: { type: "catalog.updated", properties: {} } })
    },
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
  "ultracode is reachable with arrows and applies the working effort at %s columns",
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
      expect(view.result.message).toContain("/ultracode followed by your task")
      expect(view.result.variant).toBe("high")
    } finally {
      view.cleanup()
    }
  },
  20000,
)

test.each([
  { levels: ["low", "high", "max"], expected: "high" },
  { levels: ["low", "medium", "high", "xhigh", "max"], expected: "xhigh" },
  { levels: ["none", "high"], expected: "high" },
])("ultracode displays and applies the real working effort $expected for $levels", async ({ levels, expected }) => {
  const view = harness(100, { levels, effort: levels.at(-1) })
  try {
    await waitFor(() => view.rows().join("\n").includes("Faster"))
    view.stdin.write("\u001b[F")
    await waitFor(() => view.selected("ultracode"))
    expect(view.rows().join("\n")).toContain(`${expected} + workflows`)
    view.stdin.write("\r")
    await waitFor(() => !!view.result.message)
    expect(view.result.variant).toBe(expected)
    expect(view.result.message).toContain(expected)
  } finally { view.cleanup() }
}, 20000)

test.each([
  ["\u001b[F\r", "high", true],
  ["\u001b[H\u001b[C\r", "high", false],
] as const)("effort confirms the latest keys from the same input batch %j", async (keys, expected, workflow) => {
  const view = harness(100, { effort: "max", levels: ["low", "high", "max"] })
  try {
    await waitFor(() => view.selected("max"))
    view.stdin.write(keys)
    await waitFor(() => !!view.result.message)
    expect(view.result.variant).toBe(expected)
    expect(view.result.message?.includes("/ultracode")).toBe(workflow)
  } finally { view.cleanup() }
}, 20000)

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

test("ultracode follows a refreshed model's capabilities and disappears when thinking is unavailable", async () => {
  const view = harness(100, { levels: ["low", "high", "max"] })
  try {
    await waitFor(() => view.rows().join("\n").includes("high + workflows"))
    view.stdin.write("\u001b[F")
    await waitFor(() => view.selected("ultracode"))
    view.refresh(["none", "medium", "high"])
    await waitFor(() => view.rows().join("\n").includes("medium + workflows"))
    view.refresh(["none"])
    await waitFor(() => !view.rows().join("\n").includes("+ workflows"))
    expect(view.selected("ultracode")).toBe(false)
    view.stdin.write("\r")
    await Bun.sleep(60)
    expect(view.result.message).toBeUndefined()
    expect(view.result.variant).toBeUndefined()
  } finally { view.cleanup() }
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

test("opening effort controls preserves an unavailable saved effort until the user adjusts it", async () => {
  const view = harness(100, { effort: "max" })
  try {
    await waitFor(() => view.rows().join("\n").includes("max effort is unavailable"))
    view.stdin.write("\r")
    await Bun.sleep(80)
    expect(view.result.message).toBeUndefined()
    expect(view.result.variant).toBeUndefined()
    view.stdin.write("\u001b[D")
    await waitFor(() => view.selected("medium"))
    view.stdin.write("\r")
    await waitFor(() => view.result.variant === "medium")
  } finally { view.cleanup() }
})

test("a capability refresh cannot replace the effort panel's pending max selection", async () => {
  const view = harness(100, { levels: ["low", "high", "max"] })
  try {
    await waitFor(() => view.selected("high"))
    view.stdin.write("\u001b[C")
    await waitFor(() => view.selected("max"))
    view.refresh(["low", "high"])
    await waitFor(() => view.rows().join("\n").includes("max effort is unavailable"))
    view.stdin.write("\r")
    await Bun.sleep(80)
    expect(view.result.message).toBeUndefined()
    expect(view.result.variant).toBeUndefined()
    view.stdin.write("\u001b[D")
    await waitFor(() => view.selected("low"))
    view.stdin.write("\r")
    await waitFor(() => view.result.variant === "low")
  } finally { view.cleanup() }
})

test.each([
  ["unknown", "Effort capability unknown"],
  ["disabled", "Effort controls disabled"],
  ["unsupported", "Effort not supported"],
] as const)("effort controls distinguish %s capability status", async (status, message) => {
  const view = harness(100, { levels: [], effortInfo: { status, source: "config" } })
  try {
    await waitFor(() => view.rows().join("\n").includes(message))
    expect(view.rows().join("\n")).not.toContain("Faster")
    view.stdin.write("\r")
    await Bun.sleep(80)
    expect(view.result.message).toBeUndefined()
    expect(view.result.variant).toBeUndefined()
  } finally { view.cleanup() }
})
