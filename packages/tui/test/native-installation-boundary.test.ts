import { expect, test } from "bun:test"
import { instances, renderSync } from "@anthropic/ink"
import { PassThrough } from "node:stream"
import React from "react"
import stripAnsi from "strip-ansi"
import { Notifications } from "../src-claude/components/PromptInput/Notifications"
import { AppStoreContext, getDefaultAppState } from "../src-claude/state/AppState"
import { createStore } from "../src-claude/state/store"
import { createClaudeCommandCatalog } from "../src-ink/claude-command-catalog"

test("native diagnostic and notification leaves load without official installer modules", async () => {
  const [diagnostic, doctor, notifications] = await Promise.all([
    import("../src-claude/utils/doctorDiagnostic"),
    import("../src-claude/screens/Doctor"),
    import("../src-claude/components/PromptInput/Notifications"),
  ])
  expect(typeof doctor.Doctor).toBe("function")
  expect(typeof notifications.Notifications).toBe("function")
  const previous = process.env.NODE_ENV
  process.env.NODE_ENV = "development"
  try {
    expect(await diagnostic.getCurrentInstallationType()).toBe("development")
    expect(diagnostic.getInvokedBinary()).toBe(process.argv[1] || "unknown")
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = previous
  }
})

test("native and host command registries keep diagnostics without exposing removed billing services", async () => {
  const { builtInCommandNames } = await import("../src-claude/commands")
  const native = builtInCommandNames()
  expect(native.has("doctor")).toBe(true)
  expect(native.has("upgrade")).toBe(false)
  expect(native.has("rate-limit-options")).toBe(false)
  const commands = createClaudeCommandCatalog(
    ["doctor", "upgrade", "rate-limit-options", "extra-usage"].map((name) => ({ name, run: () => {} })),
  )
  expect(commands.map((command) => command.name)).toEqual(["doctor"])
})

test("legacy notifications retain status rendering without starting an installer", async () => {
  const fullscreen = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "0"
  const stdout = Object.assign(new PassThrough(), { columns: 110, rows: 25, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const chunks: string[] = []
  const callbacks: unknown[] = []
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const store = createStore(getDefaultAppState())
  const view = (isAutoUpdating: boolean) =>
    React.createElement(
      AppStoreContext,
      { value: store },
      React.createElement(Notifications, {
        apiKeyStatus: "valid",
        autoUpdaterResult: { version: "99.0.0", status: "success" },
        isAutoUpdating,
        debug: true,
        verbose: true,
        messages: [],
        onAutoUpdaterResult: (value) => callbacks.push(value),
        onChangeIsUpdating: (value) => callbacks.push(value),
        ideSelection: undefined,
        mcpClients: [],
      }),
    )
  const instance = renderSync(view(false), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  async function frame() {
    let output = ""
    for (let attempt = 0; attempt < 80; attempt++) {
      const start = chunks.length
      instances.get(stdout as unknown as NodeJS.WriteStream)?.forceRedraw()
      await Bun.sleep(50)
      output = stripAnsi(chunks.slice(start).join("")).replace(/\s/g, "")
      if (output.includes("Debugmode") && output.includes("0tokens")) return output
    }
    throw new Error(`Status notification did not render: ${output}`)
  }
  try {
    expect(await frame()).not.toContain("Updateinstalled")
    instance.rerender(view(true))
    expect(await frame()).not.toContain("Auto-updating")
    expect(callbacks).toEqual([])
  } finally {
    instance.unmount()
    instance.cleanup()
    if (fullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = fullscreen
  }
})
