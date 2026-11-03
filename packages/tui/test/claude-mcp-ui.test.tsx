import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { instances, KeybindingSetup, parseBindings, renderSync, ThemeProvider } from "@anthropic/ink"
import figures from "figures"
import React from "react"
import stripAnsi from "strip-ansi"
import { ClaudeMcpPanel } from "../src-ink/claude-mcp-panel"
import type { ClaudeMcpStatus } from "../src-ink/claude-mcp-panel"
import type { Frame } from "../../ink/src/core/frame"
import { cellAt } from "../../ink/src/core/screen"
import reconciler from "../../ink/src/core/reconciler"
import { ClaudeAppStateProvider } from "../src-claude/stodex/runtime"

test("Claude MCP panel renders the upstream server list and action menu", async () => {
  const harness = renderMcp()
  try {
    const list = await waitForFrame(harness, (value) => value.includes("ManageMCPservers") && value.includes(`alpha·${figures.tick}connected`))
    expect(list).toContain("LocalMCPs(D:\\workspace\\.stodex\\stodex.json)")
    expect(list).toContain(`alpha·${figures.tick}connected`)
    expect(list).toContain(`beta·${figures.cross}failed`)
    expect(list).toContain("https://code.claude.com/docs/en/mcpforhelp")
    expect(harness.text()).toContain(`alpha · ${figures.tick} connected`)
    expect(harness.text()).toContain(`beta · ${figures.cross} failed`)

    await Bun.sleep(50)
    harness.stdin.write("\r")
    const details = await waitForFrame(
      harness,
      (value) => value.includes("AlphaMCPServer") && value.includes("Command:node"),
    )
    expect(details).toContain("Args:server.js")
    expect(details).toContain("Configlocation:D:\\workspace\\.stodex\\stodex.json")
    expect(details).toContain("Reconnect")
    expect(details).toContain("Disable")
    expect(harness.text()).toContain(`${figures.tick} connected`)

    await Bun.sleep(50)
    harness.stdin.write("\u001b[B")
    await Bun.sleep(50)
    harness.stdin.write("\r")
    await waitFor(() => harness.disconnected.length === 1)
    expect(harness.disconnected).toEqual(["alpha"])
    await waitForFrame(harness, (value) => value.includes(`alpha·${figures.radioOff}disabled`.replace(/\s/g, "")))
    expect(harness.text()).toContain(`alpha · ${figures.radioOff} disabled`)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("Claude MCP command keeps upstream reconnect and enable behavior", async () => {
  const reconnect = renderMcp({ args: "reconnect alpha" })
  try {
    await waitFor(() => reconnect.connected.length === 1 && reconnect.completed.includes("Successfully reconnected to alpha"))
    expect(reconnect.connected).toEqual(["alpha"])
  } finally {
    reconnect.instance.unmount()
    reconnect.instance.cleanup()
  }

  const enable = renderMcp({
    args: "enable alpha",
    statuses: { alpha: { status: "disabled" } },
  })
  try {
    await waitFor(() => enable.connected.length === 1 && enable.completed.includes('MCP server "alpha" enabled'))
    expect(enable.connected).toEqual(["alpha"])
  } finally {
    enable.instance.unmount()
    enable.instance.cleanup()
  }
})

const searchTools: NonNullable<ClaudeMcpStatus["tools"]> = ["search_cf", "search_atcoder", "search_gesp"].map((name) => ({
  name, fullName: `algo_searcher_${name}`, description: "搜索题目，按难度和标签过滤。",
  inputSchema: { type: "object", properties: { rating: { type: "integer" }, tags: { type: "string" } }, required: ["rating", "tags"] },
}))

test("MCP screenshots: counts, aligned fields, tool list, parameter details and Esc hierarchy", async () => {
  const harness = renderMcp({ statuses: { alpha: { status: "connected", scope: "project", configPath: "D:\\workspace\\stodex.json", capabilities: ["tools"], tools: searchTools } } })
  try {
    await waitForFrame(harness, (frame) => frame.includes("alpha") && frame.includes("3tools"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Alph") && frame.includes("Viewtools"))
    const rows = harness.rows()
    expect(rows.some((row) => row.includes("╭") || row.includes("╰"))).toBe(false)
    const command = rows.find((row) => row.includes("Command:"))!
    const args = rows.find((row) => row.includes("Args:"))!
    expect(command.indexOf("node")).toBe(args.indexOf("server.js"))
    expect(harness.text()).toContain("Capabilities: tools")
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Toolsforalpha") && frame.includes("search_gesp"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Parameters:") && frame.includes("搜索题目"))
    expect(harness.text()).toContain("Full name: algo_searcher_search_cf")
    expect(harness.text()).toContain("rating (required): integer")
    expect(harness.text()).toContain("tags (required): string")
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("Toolsforalpha"))
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("AlphaMCPServer"))
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("ManageMCPservers"))
    expect(harness.completed).toEqual([])
    harness.stdin.write("\u001b")
    await waitFor(() => harness.completed.length === 1)
    expect(harness.completed).toEqual([undefined])
  } finally { harness.instance.unmount(); harness.instance.cleanup() }
})

test("reconnect keeps its title and pending display and reports a real failure", async () => {
  const gate = Promise.withResolvers<void>()
  const harness = renderMcp({ connect: () => gate.promise })
  try {
    await waitForFrame(harness, (frame) => frame.includes("alpha"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("AlphaMCPServer"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("RestartingMCPserverprocess"))
    expect(harness.text()).toContain("Alpha MCP Server")
    expect(harness.completed).toEqual([])
    gate.reject(new Error("connection refused"))
    await waitFor(() => harness.completed.length === 1)
    expect(harness.completed).toEqual(["Failed to reconnect to alpha: connection refused"])
  } finally { gate.resolve(); harness.instance.unmount(); harness.instance.cleanup() }
})

test("enabling an enabled server is idempotent and a failed disable is not reported as success", async () => {
  const enabled = renderMcp({ args: "enable alpha" })
  try {
    await waitFor(() => enabled.completed.length > 0)
    expect(enabled.connected).toEqual([])
    expect(enabled.disconnected).toEqual([])
    expect(enabled.completed[0]).toContain("already enabled")
  } finally { enabled.instance.unmount(); enabled.instance.cleanup() }
  const failure = renderMcp({ args: "disable alpha", disconnect: async () => { throw new Error("read-only config") } })
  try {
    await waitFor(() => failure.completed.length > 0)
    expect(failure.completed[0]).toContain("Failed to disable")
    expect(failure.completed[0]).toContain("read-only config")
  } finally { failure.instance.unmount(); failure.instance.cleanup() }
})

test("leaving a reconnect view does not let its late result close the server list", async () => {
  const gate = Promise.withResolvers<void>()
  const harness = renderMcp({ connect: () => gate.promise })
  try {
    await waitForFrame(harness, (frame) => frame.includes("alpha"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("AlphaMCPServer"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("RestartingMCPserverprocess"))
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("ManageMCPservers"))
    gate.resolve()
    await waitFor(() => harness.connected.length === 1)
    await waitForFrame(harness, (frame) => frame.includes("ManageMCPservers"))
    expect(harness.completed).toEqual([])
  } finally { gate.resolve(); harness.instance.unmount(); harness.instance.cleanup() }
})

test("long MCP server lists keep the selected row visible in a short terminal", async () => {
  const harness = renderMcp({ rows: 18, statuses: Object.fromEntries(Array.from({ length: 35 }, (_, i) => [`server-${String(i).padStart(2, "0")}`, { status: "disabled" }])) })
  try {
    await waitForFrame(harness, (frame) => frame.includes("server-00"))
    // alpha/beta have project definitions; the remaining entries form the dynamic group.
    const names = ["alpha", "beta", ...Array.from({ length: 35 }, (_, i) => `server-${String(i).padStart(2, "0")}`)]
    for (let i = 0; i < 37; i++) {
      harness.stdin.write("\u001b[B")
      await waitFor(() => harness.rows().some((row) => row.includes(`${figures.pointer} ${names[(i + 1) % names.length]}`)))
    }
    expect(harness.rows().filter((row) => row.includes(figures.pointer))).toHaveLength(1)
    harness.stdin.write("\u001b[A")
    await waitForFrame(harness, (frame) => frame.includes("server-34"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Server-34MCPServer") && frame.includes("Enable"))
  } finally { harness.instance.unmount(); harness.instance.cleanup() }
})

test("long tool lists paginate and long tool descriptions scroll to the real parameters", async () => {
  const tools = Array.from({ length: 20 }, (_, i) => ({ ...searchTools[0]!, name: `tool_${i}`, fullName: `alpha_tool_${i}`, description: Array.from({ length: 60 }, (_, line) => `description-line-${line}`).join("\n") }))
  const harness = renderMcp({ statuses: { alpha: { status: "connected", capabilities: ["tools"], tools } } })
  try {
    await waitForFrame(harness, (frame) => frame.includes("alpha") && frame.includes("20tools"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Viewtools"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Toolsforalpha"))
    for (let i = 1; i < 20; i++) {
      harness.stdin.write("\u001b[B")
      await waitFor(() => harness.rows().some((row) => row.includes(figures.pointer) && row.includes(`tool_${i}`)), harness.text)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("description-line-0"))
    expect(harness.text()).not.toContain("Parameters:")
    for (let page = 0; page < 4 && !harness.text().includes("Parameters:"); page++) {
      const before = harness.text()
      harness.stdin.write("\u001b[6~")
      await waitFor(() => harness.text() !== before, harness.text)
    }
    expect(harness.text()).toContain("rating (required): integer")
    expect(harness.text()).toContain("tags (required): string")
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("Toolsforalpha"))
  } finally { harness.instance.unmount(); harness.instance.cleanup() }
}, 15000)

function renderMcp({
  args,
  statuses = {
    alpha: { status: "connected" },
    beta: { status: "failed", error: "timeout" },
  },
  rows = 30,
  connect,
  disconnect,
}: {
  args?: string
  statuses?: Record<string, ClaudeMcpStatus>
  rows?: number
  connect?: () => Promise<void>
  disconnect?: () => Promise<void>
} = {}) {
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const chunks: string[] = []
  const connected: string[] = []
  const disconnected: string[] = []
  const completed: (string | undefined)[] = []
  let current = statuses
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const instance = renderSync(
    <KeybindingSetup loadBindings={loadBindings} subscribeToChanges={() => () => {}}>
      <ThemeProvider initialState="dark">
        <ClaudeAppStateProvider>
          <ClaudeMcpPanel
            args={args}
            statuses={statuses}
            config={{
              project: {
                mcp: {
                  alpha: { type: "local", command: ["node", "server.js"] },
                  beta: { type: "local", command: ["bun", "broken.ts"] },
                },
              },
              global: {},
            }}
            directory="D:\\workspace"
            configDirectory="C:\\Users\\test\\.config\\stodex"
            onRefresh={async () => current}
            onConnect={async (name) => {
              await connect?.()
              connected.push(name)
              current = { ...current, [name]: { ...current[name], status: "connected" } }
            }}
            onEnable={async (name) => {
              connected.push(name)
              current = { ...current, [name]: { ...current[name], status: "connected" } }
            }}
            onDisconnect={async (name) => {
              await disconnect?.()
              disconnected.push(name)
              current = { ...current, [name]: { ...current[name], status: "disabled" } }
            }}
            onAuthenticate={async () => {}}
            onRemoveAuthentication={async () => {}}
            onDone={(message) => {
              completed.push(message)
            }}
          />
        </ClaudeAppStateProvider>
      </ThemeProvider>
    </KeybindingSetup>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  )
  const ink = instances.get(stdout as unknown as NodeJS.WriteStream)!
  ink.setAltScreenActive(true)
  const frameRows = () => {
    const screen = (ink as unknown as { frontFrame: Frame }).frontFrame.screen
    return Array.from({ length: screen.height }, (_, row) => Array.from({ length: screen.width }, (_, col) => cellAt(screen, col, row)?.char ?? "").join(""))
  }
  return { chunks, stdin, stdout, instance, connected, disconnected, completed, rows: frameRows, text: () => frameRows().join("\n") }
}

const loadBindings = () => ({
  bindings: parseBindings([
    {
      context: "Confirmation",
      bindings: {
        up: "confirm:previous",
        down: "confirm:next",
        enter: "confirm:yes",
        escape: "confirm:no",
      },
    },
    {
      context: "Select",
      bindings: {
        up: "select:previous",
        down: "select:next",
        enter: "select:accept",
        escape: "select:cancel",
      },
    },
  ]),
  warnings: [],
})

async function currentFrame(harness: ReturnType<typeof renderMcp>) {
  await Bun.sleep(10)
  const startedAt = harness.chunks.length
  instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.forceRedraw()
  await waitFor(() => harness.chunks.length > startedAt)
  // Commit the input subscriptions associated with the frame before sending the next key.
  reconciler.flushPassiveEffects()
  return stripAnsi(harness.chunks.slice(startedAt).join("")).replace(/\s/g, "")
}

async function waitForFrame(
  harness: ReturnType<typeof renderMcp>,
  check: (value: string) => boolean,
) {
  let lastFrame = ""
  for (let waited = 0; waited < 3_000; waited += 50) {
    lastFrame = await currentFrame(harness)
    if (check(lastFrame)) return lastFrame
    await Bun.sleep(50)
  }
  throw new Error(`Timed out waiting for MCP frame\nLast frame:\n${lastFrame}`)
}

async function waitFor(check: () => boolean, output?: () => string) {
  for (let waited = 0; waited < 3_000; waited += 25) {
    if (check()) return
    await Bun.sleep(25)
  }
  throw new Error(`Timed out waiting for MCP panel\n${output?.() ?? ""}`)
}
