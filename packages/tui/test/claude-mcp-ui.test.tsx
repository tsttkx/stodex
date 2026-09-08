import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { instances, KeybindingSetup, parseBindings, renderSync, ThemeProvider } from "@anthropic/ink"
import figures from "figures"
import React from "react"
import stripAnsi from "strip-ansi"
import { ClaudeMcpPanel } from "../src-ink/claude-mcp-panel"
import { ClaudeAppStateProvider } from "../src-claude/stodex/runtime"

test("Claude MCP panel renders the upstream server list and action menu", async () => {
  const harness = renderMcp()
  try {
    const list = await waitForFrame(harness, (value) => value.includes("ManageMCPservers"))
    expect(list).toContain("LocalMCPs(D:\\workspace\\.stodex\\stodex.json)")
    expect(list).toContain(`alpha·${figures.tick}connected`)
    expect(list).toContain(`beta·${figures.cross}failed`)
    expect(list).toContain("https://code.claude.com/docs/en/mcpforhelp")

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

    await Bun.sleep(50)
    harness.stdin.write("\u001b[B")
    await Bun.sleep(50)
    harness.stdin.write("\r")
    await waitFor(() => harness.disconnected.length === 1)
    expect(harness.disconnected).toEqual(["alpha"])
    await waitForFrame(harness, (value) => value.includes(`alpha·${figures.radioOff}disabled`))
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

function renderMcp({
  args,
  statuses = {
    alpha: { status: "connected" },
    beta: { status: "failed", error: "timeout" },
  },
}: {
  args?: string
  statuses?: Record<string, { status: string; error?: string }>
} = {}) {
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const chunks: string[] = []
  const connected: string[] = []
  const disconnected: string[] = []
  const completed: string[] = []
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
              connected.push(name)
              current = { ...current, [name]: { status: "connected" } }
            }}
            onDisconnect={async (name) => {
              disconnected.push(name)
              current = { ...current, [name]: { status: "disabled" } }
            }}
            onAuthenticate={async () => {}}
            onRemoveAuthentication={async () => {}}
            onDone={(message) => {
              if (message) completed.push(message)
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
  return { chunks, stdin, stdout, instance, connected, disconnected, completed }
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

async function waitFor(check: () => boolean) {
  for (let waited = 0; waited < 3_000; waited += 25) {
    if (check()) return
    await Bun.sleep(25)
  }
  throw new Error("Timed out waiting for MCP panel")
}
