import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm, unlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import { instances, KeybindingSetup, parseBindings, renderSync, ThemeProvider } from "@anthropic/ink"
import React from "react"
import stripAnsi from "strip-ansi"
import { ClaudeAddDirPanel } from "../src-ink/claude-add-dir-panel"
import { ClaudeCopyPanel } from "../src-ink/claude-copy-panel"
import { ClaudeExportPanel } from "../src-ink/claude-export-panel"
import { ClaudeModelPanel } from "../src-ink/claude-model-panel"
import { ClaudePluginPanel } from "../src-ink/claude-plugin-panel"
import { ClaudeAppStateProvider } from "../src-claude/stodex/runtime"

test("an add-dir completion after unmount cannot close a later dialog", async () => {
  const pending = Promise.withResolvers<{ absolute: string; saved: boolean }>()
  const started = Promise.withResolvers<void>()
  const completed: string[] = []
  const harness = renderPopup(
    <ClaudeAddDirPanel
      directory={"D:\\workspace"}
      directoryPath={"D:\\shared"}
      onValidate={async (value) => value}
      onAdd={() => {
        started.resolve()
        return pending.promise
      }}
      onDone={(message) => completed.push(message)}
    />,
  )
  try {
    await waitForFrame(harness, (value) => value.includes("Yes,forthissession"))
    harness.stdin.write("\r")
    await started.promise
    harness.instance.unmount()
    harness.instance.cleanup()
    pending.resolve({ absolute: "D:\\shared", saved: false })
    await Bun.sleep(25)
    expect(completed).toEqual([])
  } finally {
    pending.resolve({ absolute: "D:\\shared", saved: false })
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("add-dir confirmation submits only once while the directory update is pending", async () => {
  const pending = Promise.withResolvers<{ absolute: string; saved: boolean }>()
  const added: string[] = []
  const completed: string[] = []
  const harness = renderPopup(
    <ClaudeAddDirPanel
      directory={"D:\\workspace"}
      directoryPath={"D:\\shared"}
      onValidate={async (value) => value}
      onAdd={(absolute) => {
        added.push(absolute)
        return pending.promise
      }}
      onDone={(message) => completed.push(message)}
    />,
  )
  try {
    await waitForFrame(harness, (value) => value.includes("Yes,forthissession"))
    harness.stdin.write("\r")
    await waitFor(() => added.length === 1)
    harness.stdin.write("\r")
    await Bun.sleep(50)
    expect(added).toEqual(["D:\\shared"])
    pending.resolve({ absolute: "D:\\shared", saved: false })
    await waitFor(() => completed.length > 0)
    expect(completed).toHaveLength(1)
  } finally {
    pending.resolve({ absolute: "D:\\shared", saved: false })
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("Claude copy panel keeps the upstream pane, options, and write shortcut", async () => {
  const completed: string[] = []
  const harness = renderPopup(
    <ClaudeCopyPanel
      text={"Intro\n```ts\nconst one = 1\nconst two = 2\n```"}
      onSavePreference={async () => {}}
      onDone={(message) => completed.push(message)}
    />,
  )
  try {
    const frame = await waitForFrame(harness, (value) => value.includes("Alwayscopyfullresponse"))
    expect(frame).toContain("Selectcontenttocopy:")
    expect(frame).toContain("Fullresponse")
    expect(frame).toContain("5lines")
    expect(frame).toContain("constone=1")
    expect(frame).toContain("2lines")
    expect(frame).toContain("entertocopy")
    expect(frame).toContain("wtowritetofile")
    expect(frame).not.toContain("╭")

    harness.stdin.write("w")
    await waitFor(() => completed.some((message) => message.startsWith("Written to ")))
    const filePath = completed.find((message) => message.startsWith("Written to "))!.slice("Written to ".length)
    expect(await readFile(filePath, "utf8")).toContain("const one = 1")
    await unlink(filePath)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("Claude copy Enter copies content and the always option persists preference", async () => {
  const completed: string[] = []
  let saved = 0
  const harness = renderPopup(
    <ClaudeCopyPanel
      text={"Intro\n```ts\nconst one = 1\n```"}
      onSavePreference={async () => {
        saved += 1
      }}
      onDone={(message) => completed.push(message)}
    />,
  )
  try {
    harness.stdin.write("\u001b[B")
    await waitForFrame(harness, (value) => value.includes("❯2.constone=1"))
    harness.stdin.write("\u001b[B")
    await waitForFrame(harness, (value) => value.includes("❯3.Alwayscopyfullresponse"))
    harness.stdin.write("\r")
    await waitFor(() => completed.some((message) => message.includes("Preference saved")))
    expect(saved).toBe(1)
    const fileLine = completed[0]?.split("\n").find((line) => line.startsWith("Also written to "))
    if (fileLine) await unlink(fileLine.slice("Also written to ".length))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("Claude copy reports preference failures without claiming the response was copied", async () => {
  const completed: string[] = []
  const harness = renderPopup(
    <ClaudeCopyPanel
      text="A response"
      onSavePreference={async () => {
        throw new Error("Preference storage unavailable")
      }}
      onDone={(message) => completed.push(message)}
    />,
  )
  try {
    await waitForFrame(harness, (value) => value.includes("Alwayscopyfullresponse"))
    harness.stdin.write("\u001b[B")
    await waitForFrame(harness, (value) => value.includes("❯2.Alwayscopyfullresponse"))
    harness.stdin.write("\r")
    await waitFor(() => completed.length > 0)
    expect(completed).toEqual(["Failed to copy: Preference storage unavailable"])
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test.each(["cancel", "unmount"])("Claude copy ignores pending preference results after %s", async (close) => {
  const pending = Promise.withResolvers<void>()
  const completed: string[] = []
  let saved = 0
  const harness = renderPopup(
    <ClaudeCopyPanel
      text="A response"
      onSavePreference={() => {
        saved++
        return pending.promise
      }}
      onDone={(message) => completed.push(message)}
    />,
  )
  try {
    await waitForFrame(harness, (value) => value.includes("Alwayscopyfullresponse"))
    harness.stdin.write("\u001b[B")
    await waitForFrame(harness, (value) => value.includes("❯2.Alwayscopyfullresponse"))
    harness.stdin.write("\r")
    await waitFor(() => saved > 0)
    harness.stdin.write("\r")
    await Bun.sleep(30)
    expect(saved).toBe(1)
    if (close === "cancel") {
      harness.stdin.write("\u001b")
      await waitFor(() => completed.length > 0)
    }
    if (close === "unmount") {
      harness.instance.unmount()
      harness.instance.cleanup()
    }
    pending.reject(new Error("Preference storage unavailable"))
    await Bun.sleep(30)
    expect(completed).toEqual(close === "cancel" ? ["Copy cancelled"] : [])
  } finally {
    pending.reject(new Error("Preference storage unavailable"))
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test.each(["conversation.txt", "parent.dir/conversation", "absolute"])(
  "Claude export dialog saves the selected path %s",
  async (name) => {
    const directory = await mkdtemp(path.join(tmpdir(), "stodex-export-"))
    const filename = name === "absolute" ? path.join(directory, "exports", "conversation.txt") : name
    const destination =
      name === "absolute" ? filename : path.join(directory, name.endsWith(".txt") ? name : `${name}.txt`)
    const completed: string[] = []
    const harness = renderPopup(
      <ClaudeExportPanel
        data={{ content: "User:\nhello", defaultFilename: filename }}
        directory={directory}
        onDone={(message) => completed.push(message)}
      />,
    )
    try {
      const options = await waitForFrame(harness, (value) => value.includes("ExportConversation"))
      expect(options).toContain("Selectexportmethod:")
      expect(options).toContain("Copytoclipboard")
      expect(options).toContain("Savetofile")
      expect(options).not.toContain("╭")

      harness.stdin.write("\u001b[B")
      await waitForFrame(harness, (value) => value.includes("❯2.Savetofile"))
      harness.stdin.write("\r")
      const entry = await waitForFrame(harness, (value) => value.includes("Enterfilename:"))
      expect(entry).toContain(filename)
      expect(entry).toContain("Entertosave")
      expect(entry).toContain("Esctogoback")
      expect(entry).not.toContain("╭")

      harness.stdin.write("\u001b")
      await waitForFrame(harness, (value) => value.includes("Copytoclipboard"))
      harness.stdin.write("\u001b[B")
      await waitForFrame(harness, (value) => value.includes("❯2.Savetofile"))
      harness.stdin.write("\r")
      await waitForFrame(harness, (value) => value.includes("Enterfilename:"))
      harness.stdin.write("\r")
      await waitFor(() => completed.some((message) => message.startsWith("Conversation exported to:")))
      expect(await readFile(destination, "utf8")).toBe("User:\nhello")
    } finally {
      harness.instance.unmount()
      harness.instance.cleanup()
      await rm(directory, { recursive: true, force: true })
    }
  },
)

test("Claude add-dir dialog keeps the source input and confirmation layouts", async () => {
  const input = renderPopup(
    <ClaudeAddDirPanel
      directory={"D:\\workspace"}
      onValidate={async (value) => value}
      onAdd={async (absolute) => ({ absolute, saved: false })}
      onDone={() => {}}
    />,
  )
  try {
    const frame = await waitForFrame(input, (value) => value.includes("Directorypath"))
    expect(frame).toContain("Enterthepathtothedirectory:")
    expect(frame).toContain("Directorypath")
    expect(frame).toContain("Tabtocomplete")
    expect(frame).toContain("Entertoadd")
  } finally {
    input.instance.unmount()
    input.instance.cleanup()
  }

  const added: Array<[string, boolean | undefined]> = []
  const confirmation = renderPopup(
    <ClaudeAddDirPanel
      directory={"D:\\workspace"}
      directoryPath={"D:\\shared"}
      onValidate={async (value) => value}
      onAdd={async (absolute, remember) => {
        added.push([absolute, remember])
        return { absolute, saved: false }
      }}
      onDone={() => {}}
    />,
  )
  try {
    const frame = await waitForFrame(confirmation, (value) => value.includes("Yes,forthissession"))
    expect(frame).toContain("Yes,andrememberthisdirectory")
    expect(frame).toContain("No")
    confirmation.stdin.write("\r")
    await waitFor(() => added.length === 1)
    expect(added).toEqual([["D:\\shared", false]])
  } finally {
    confirmation.instance.unmount()
    confirmation.instance.cleanup()
  }
})

test("Claude plugin panel keeps the source suggestion pane and four tabs", async () => {
  const harness = renderPopup(
    <ClaudePluginPanel
      config={{ project: { plugin: ["project-plugin"] }, global: { plugin: ["user-plugin"] } }}
      onUpdate={async () => {}}
      onRefresh={async () => ({ project: { plugin: ["project-plugin"] }, global: { plugin: ["user-plugin"] } })}
      onDone={() => {}}
    />,
  )
  try {
    const discover = await waitForFrame(harness, (value) =>
      value.includes("PluginsDiscoverInstalledMarketplacesErrors"),
    )
    expect(discover).toContain("Nopluginsavailable.")
    harness.stdin.write("\u001b[C")
    const installed = await waitForFrame(
      harness,
      (value) => value.includes("user-plugin") && value.includes("project-plugin"),
    )
    expect(installed).toContain("User")
    expect(installed).toContain("Project")
    expect(installed).not.toContain("ConfiguredClaude-compatibleplugins")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("Claude model panel keeps one permission pane and upstream effort navigation", async () => {
  const model = {
    providerID: "anthropic",
    modelID: "claude-opus",
    providerName: "Anthropic",
    model: {
      id: "claude-opus",
      name: "Claude Opus",
      variants: { low: {}, medium: {}, high: {}, max: {} },
    },
  }
  const harness = renderPopup(
    <ClaudeModelPanel
      models={[model as never]}
      current={model as never}
      variant="high"
      onSelect={() => {}}
      onCancel={() => {}}
    />,
  )
  try {
    const frame = await waitForFrame(harness, (value) => value.includes("Selectmodel"))
    expect(frame).toContain("ClaudeOpus")
    expect(frame).toContain("Higheffort(default)")
    expect(frame).toContain("←→toadjust")
    expect(frame).not.toContain("Searchmodels")
    expect(frame).not.toContain("╭")
    harness.stdin.write("\u001b[C")
    await waitForFrame(harness, (value) => value.includes("Maxeffort"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

function renderPopup(node: React.ReactNode) {
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 35, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const chunks: string[] = []
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const instance = renderSync(
    <KeybindingSetup loadBindings={loadBindings} subscribeToChanges={() => () => {}}>
      <ThemeProvider initialState="dark">
        <ClaudeAppStateProvider>{node}</ClaudeAppStateProvider>
      </ThemeProvider>
    </KeybindingSetup>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  )
  return { chunks, stdin, stdout, instance }
}

const loadBindings = () => ({
  bindings: parseBindings([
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
      context: "Confirmation",
      bindings: {
        enter: "confirm:yes",
        escape: "confirm:no",
      },
    },
    {
      context: "Tabs",
      bindings: {
        right: "tabs:next",
        left: "tabs:previous",
        tab: "tabs:next",
      },
    },
  ]),
  warnings: [],
})

async function currentFrame(harness: ReturnType<typeof renderPopup>) {
  await Bun.sleep(10)
  const startedAt = harness.chunks.length
  instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.forceRedraw()
  await waitFor(() => harness.chunks.length > startedAt)
  return stripAnsi(harness.chunks.slice(startedAt).join("")).replace(/\s/g, "")
}

async function waitForFrame(harness: ReturnType<typeof renderPopup>, check: (value: string) => boolean) {
  let lastFrame = ""
  for (let waited = 0; waited < 4_000; waited += 50) {
    lastFrame = await currentFrame(harness)
    if (check(lastFrame)) return lastFrame
    await Bun.sleep(50)
  }
  throw new Error(`Timed out waiting for popup frame\nLast frame:\n${lastFrame}`)
}

async function waitFor(check: () => boolean) {
  for (let waited = 0; waited < 4_000; waited += 25) {
    if (check()) return
    await Bun.sleep(25)
  }
  throw new Error("Timed out waiting for popup")
}
