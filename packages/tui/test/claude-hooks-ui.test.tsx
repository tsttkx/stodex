import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { instances, KeybindingSetup, parseBindings, renderSync, ThemeProvider } from "@anthropic/ink"
import React from "react"
import stripAnsi from "strip-ansi"
import { ClaudeHooksPanel } from "../src-ink/claude-hooks-panel"
import { ClaudeAppStateProvider } from "../src-claude/stodex/runtime"

test("Claude hooks panel keeps the upstream event, matcher, hook, and detail navigation", async () => {
  const globalHook = { matcher: "Bash", hooks: [{ type: "command", command: "git status" }] }
  const localHook = { matcher: "Write", hooks: [{ type: "prompt", prompt: "review the write" }] }
  const harness = renderHooks({
    global: { hooks: { PreToolUse: [globalHook] } },
    project: { hooks: { PreToolUse: [globalHook, localHook] } },
  })
  try {
    const events = await waitForFrame(harness, (value) => value.includes("Hooks2hooksconfigured"))
    expect(events).toContain("PreToolUse(2)")
    expect(events).toContain("Thismenuisread-only.Toaddormodifyhooks,editsettings.jsondirectlyoraskStodex.")

    harness.stdin.write("\r")
    const matchers = await waitForFrame(harness, (value) => value.includes("PreToolUse-Matchers"))
    expect(matchers).toContain("[User]Bash1hook")
    expect(matchers).toContain("[Local]Write1hook")

    harness.stdin.write("\r")
    const hooks = await waitForFrame(harness, (value) => value.includes("PreToolUse-Matcher:Write"))
    expect(hooks).toContain("[prompt]reviewthewrite")
    expect(hooks).toContain("LocalSettings")

    harness.stdin.write("\r")
    const details = await waitForFrame(harness, (value) => value.includes("Hookdetails"))
    expect(details).toContain("Event:PreToolUse")
    expect(details).toContain("Matcher:Write")
    expect(details).toContain("Type:prompt")
    expect(details).toContain("Source:Localsettings(.stodex/stodex.json)")
    expect(details).toContain("Prompt:")
    expect(details).toContain("reviewthewrite")

    harness.stdin.write("\u001b")
    await waitForFrame(harness, (value) => value.includes("PreToolUse-Matcher:Write"))
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (value) => value.includes("PreToolUse-Matchers"))
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (value) => value.includes("Hooks2hooksconfigured"))
    harness.stdin.write("\u001b")
    await waitFor(() => harness.completed.includes("Hooks dialog dismissed"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("Claude hooks panel keeps the upstream disabled state", async () => {
  const hook = { hooks: [{ type: "agent", prompt: "review" }] }
  const harness = renderHooks({
    global: {},
    project: { disableAllHooks: true, hooks: { Stop: [hook] } },
  })
  try {
    const frame = await waitForFrame(harness, (value) => value.includes("HookConfiguration-Disabled"))
    expect(frame).toContain("Allhooksarecurrentlydisabled.Youhave1configuredhookthatisnotrunning.")
    expect(frame).toContain("Nohookcommandswillexecute")
    harness.stdin.write("\u001b")
    await waitFor(() => harness.completed.includes("Hooks dialog dismissed"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

function renderHooks(config: {
  project: Record<string, unknown>
  global: Record<string, unknown>
}) {
  const stdout = Object.assign(new PassThrough(), { columns: 110, rows: 40, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const chunks: string[] = []
  const completed: string[] = []
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const instance = renderSync(
    <KeybindingSetup loadBindings={loadBindings} subscribeToChanges={() => () => {}}>
      <ThemeProvider initialState="dark">
        <ClaudeAppStateProvider>
          <ClaudeHooksPanel
            config={config}
            configDirectory="C:\\Users\\test\\.config\\stodex"
            directory="D:\\workspace"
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
  return { chunks, stdin, stdout, instance, completed }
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

async function currentFrame(harness: ReturnType<typeof renderHooks>) {
  await Bun.sleep(10)
  const startedAt = harness.chunks.length
  instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.forceRedraw()
  await waitFor(() => harness.chunks.length > startedAt)
  return stripAnsi(harness.chunks.slice(startedAt).join("")).replace(/\s/g, "")
}

async function waitForFrame(
  harness: ReturnType<typeof renderHooks>,
  check: (value: string) => boolean,
) {
  let lastFrame = ""
  for (let waited = 0; waited < 3_000; waited += 50) {
    lastFrame = await currentFrame(harness)
    if (check(lastFrame)) return lastFrame
    await Bun.sleep(50)
  }
  throw new Error(`Timed out waiting for hooks frame\nLast frame:\n${lastFrame}`)
}

async function waitFor(check: () => boolean) {
  for (let waited = 0; waited < 3_000; waited += 25) {
    if (check()) return
    await Bun.sleep(25)
  }
  throw new Error("Timed out waiting for hooks panel")
}
