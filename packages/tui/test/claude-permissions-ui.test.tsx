import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { instances, KeybindingSetup, parseBindings, renderSync, ThemeProvider } from "@anthropic/ink"
import React from "react"
import stripAnsi from "strip-ansi"
import { ClaudePermissionsPanel } from "../src-ink/claude-permissions-panel"
import { ClaudeAppStateProvider } from "../src-claude/stodex/runtime"

test("Claude permissions panel uses the upstream tabs and save destination menu", async () => {
  const harness = renderPermissions()
  try {
    const list = await waitForFrame(harness, (value) => value.includes("Permissions:") && value.includes("Bash(git*)"))
    expect(list).toContain("RecentlydeniedAllowAskDenyWorkspace")
    expect(list).toContain("ClaudeCodewon'taskbeforeusingallowedtools.")
    expect(list).toContain("Addanewrule…")

    await Bun.sleep(50)
    harness.stdin.write("\u001b[B")
    await Bun.sleep(50)
    harness.stdin.write("\r")
    const input = await waitForFrame(harness, (value) => value.includes("Addallowpermissionrule"))
    expect(input).toContain("Permissionrulesareatoolname,optionallyfollowedbyaspecifierinparentheses.")
    expect(input).toContain("WebFetchorBash(ls:*)")

    harness.stdin.write("WebFetch")
    await Bun.sleep(50)
    harness.stdin.write("\r")
    const destinations = await waitForFrame(harness, (value) => value.includes("Whereshouldthisrulebesaved?"))
    expect(destinations).toContain("Projectsettings(local)")
    expect(destinations).toContain("Projectsettings")
    expect(destinations).toContain("Usersettings")

    await Bun.sleep(50)
    harness.stdin.write("\r")
    await waitFor(() => harness.updates.length === 1)
    expect(harness.updates).toEqual([
      { scope: "project", config: { permission: { webfetch: "allow" } } },
    ])
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("Claude permissions panel keeps the upstream delete confirmation and exit result", async () => {
  const harness = renderPermissions()
  try {
    await waitForFrame(harness, (value) => value.includes("Bash(git*)"))
    await Bun.sleep(50)
    harness.stdin.write("\u001b[B")
    await Bun.sleep(50)
    harness.stdin.write("\u001b[B")
    await Bun.sleep(50)
    harness.stdin.write("\u001b[B")
    await Bun.sleep(50)
    harness.stdin.write("\r")
    const confirmation = await waitForFrame(harness, (value) => value.includes("Deleteallowedtool?"))
    expect(confirmation).toContain("Areyousureyouwanttodeletethispermissionrule?")
    expect(confirmation).toContain("Fromusersettings")

    await Bun.sleep(50)
    harness.stdin.write("\r")
    await waitFor(() => harness.updates.length === 1)
    expect(harness.updates).toEqual([
      { scope: "global", config: { permission: {} } },
    ])

    await Bun.sleep(50)
    harness.stdin.write("\u001b")
    await waitFor(() => harness.completed.some((message) => stripAnsi(message) === "Deleted allow rule Bash(git *)"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("Claude permissions panel deletes saved session rules through the Stodex boundary", async () => {
  const harness = renderPermissions()
  try {
    await waitForFrame(harness, (value) => value.includes("Agent(general)"))
    await Bun.sleep(50)
    harness.stdin.write("\u001b[B")
    await Bun.sleep(50)
    harness.stdin.write("\u001b[B")
    await Bun.sleep(50)
    harness.stdin.write("\r")
    const confirmation = await waitForFrame(
      harness,
      (value) => value.includes("Deleteallowedtool?") && value.includes("Fromcurrentsession"),
    )
    expect(confirmation).toContain("Agent(general)")

    await Bun.sleep(50)
    harness.stdin.write("\r")
    await waitFor(() => harness.removed.length === 1)
    expect(harness.removed).toEqual(["saved"])
    expect(harness.updates).toEqual([])
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

function renderPermissions() {
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const chunks: string[] = []
  const updates: Array<{ scope: "project" | "global"; config: Record<string, unknown> }> = []
  const removed: string[] = []
  const completed: string[] = []
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const instance = renderSync(
    <KeybindingSetup loadBindings={loadBindings} subscribeToChanges={() => () => {}}>
      <ThemeProvider initialState="dark">
        <ClaudeAppStateProvider>
          <ClaudePermissionsPanel
            project={{}}
            global={{ permission: { bash: { "git *": "allow" } } }}
            saved={[{ id: "saved", projectID: "project", action: "task", resource: "general" }]}
            onRemoveSaved={async (id) => {
              removed.push(id)
            }}
            onUpdateConfig={async (scope, config) => {
              updates.push({ scope, config })
            }}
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
  return { chunks, stdin, stdout, instance, updates, removed, completed }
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
    {
      context: "Settings",
      bindings: {
        escape: "confirm:no",
      },
    },
  ]),
  warnings: [],
})

async function currentFrame(harness: ReturnType<typeof renderPermissions>) {
  await Bun.sleep(10)
  const startedAt = harness.chunks.length
  instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.forceRedraw()
  await waitFor(() => harness.chunks.length > startedAt)
  return stripAnsi(harness.chunks.slice(startedAt).join("")).replace(/\s/g, "")
}

async function waitForFrame(
  harness: ReturnType<typeof renderPermissions>,
  check: (value: string) => boolean,
) {
  let lastFrame = ""
  for (let waited = 0; waited < 3_000; waited += 50) {
    lastFrame = await currentFrame(harness)
    if (check(lastFrame)) return lastFrame
    await Bun.sleep(50)
  }
  throw new Error(`Timed out waiting for permissions frame\nLast frame:\n${lastFrame}`)
}

async function waitFor(check: () => boolean) {
  for (let waited = 0; waited < 3_000; waited += 25) {
    if (check()) return
    await Bun.sleep(25)
  }
  throw new Error("Timed out waiting for permissions panel")
}
