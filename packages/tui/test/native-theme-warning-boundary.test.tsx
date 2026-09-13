import { expect, test } from "bun:test"
import { instances, renderSync, Text, useInput } from "@anthropic/ink"
import { PassThrough } from "node:stream"
import React from "react"
import stripAnsi from "strip-ansi"
import { getMainLoopModelOverride, setMainLoopModelOverride } from "../src-claude/bootstrap/state"
import {
  ThemeProvider,
  usePreviewTheme,
  useTheme,
  useThemeSetting,
} from "../src-claude/components/design-system/ThemeProvider"
import { TokenWarning } from "../src-claude/components/TokenWarning"
import { getRemoteSessionUrl } from "../src-claude/constants/product"
import {
  clearCompactWarningSuppression,
  compactWarningStore,
  suppressCompactWarning,
} from "../src-claude/services/compact/compactWarningState"
import { getSystemThemeName, setCachedSystemTheme } from "../src-claude/utils/systemTheme"
import type { ThemeSetting } from "../src-claude/utils/theme"

function ThemeControls() {
  const [theme, setTheme] = useTheme()
  const setting = useThemeSetting()
  const preview = usePreviewTheme()
  useInput((input) => {
    if (input === "p") preview.setPreviewTheme("light")
    if (input === "c") preview.cancelPreview()
    if (input === "s") preview.savePreview()
    if (input === "a") setTheme("auto")
    if (input === "d") setTheme("dark-ansi")
  })
  return <Text>{`theme=${theme}; saved=${setting}`}</Text>
}

test("native theme selection previews, cancels, saves and resolves the terminal cache", async () => {
  const previousTheme = getSystemThemeName()
  const saved: ThemeSetting[] = []
  const harness = mount(
    <ThemeProvider initialState="dark" onThemeSave={(setting) => saved.push(setting)}>
      <ThemeControls />
    </ThemeProvider>,
  )
  try {
    await frame(harness, "theme=dark;saved=dark")
    harness.stdin.write("p")
    await frame(harness, "theme=light;saved=dark")
    expect(saved).toEqual([])
    harness.stdin.write("c")
    await frame(harness, "theme=dark;saved=dark")
    expect(saved).toEqual([])
    harness.stdin.write("p")
    await frame(harness, "theme=light;saved=dark")
    harness.stdin.write("s")
    await frame(harness, "theme=light;saved=light")
    expect(saved).toEqual(["light"])
    harness.stdin.write("d")
    await frame(harness, "theme=dark-ansi;saved=dark-ansi")
    setCachedSystemTheme("light")
    harness.stdin.write("a")
    await frame(harness, "theme=light;saved=auto")
    setCachedSystemTheme("dark")
    harness.stdin.write("d")
    await frame(harness, "theme=dark-ansi;saved=dark-ansi")
    harness.stdin.write("a")
    await frame(harness, "theme=dark;saved=auto")
    expect(saved).toEqual(["light", "dark-ansi", "auto", "dark-ansi", "auto"])
  } finally {
    harness.cleanup()
    setCachedSystemTheme(previousTheme)
  }
})

test.each([
  { manual: false, upgrade: false },
  { manual: true, upgrade: false },
  { manual: false, upgrade: true },
  { manual: true, upgrade: true },
])(
  "native token warning keeps guidance and live suppression (manual=$manual, upgrade=$upgrade)",
  async ({ manual, upgrade }) => {
    const previousDisable = process.env.DISABLE_AUTO_COMPACT
    const previousCompact = process.env.DISABLE_COMPACT
    const previousContext = process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT
    const previousSuppression = compactWarningStore.getState()
    const previousModel = getMainLoopModelOverride()
    setMainLoopModelOverride(upgrade ? "opus" : null)
    process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT = "0"
    process.env.DISABLE_AUTO_COMPACT = manual ? "1" : "0"
    process.env.DISABLE_COMPACT = "0"
    clearCompactWarningSuppression()
    const view = (tokenUsage: number) => (
      <>
        <Text>Context status</Text>
        <TokenWarning tokenUsage={tokenUsage} model="claude-sonnet-4-6" />
      </>
    )
    const harness = mount(view(0))
    try {
      expect(await frame(harness, "Contextstatus")).not.toContain("compact")
      harness.instance.rerender(view(1_000_000))
      const warning = manual ? "Contextlow(0%remaining)" : "0%untilauto-compact"
      expect(await frame(harness, warning)).not.toContain("summarized")
      if (upgrade) expect(await frame(harness, warning)).toContain("/modelopus[1m]")
      if (manual && !upgrade) expect(await frame(harness, warning)).toContain("Run/compacttocompact&continue")
      harness.instance.rerender(view(1_000_000))
      await frame(harness, warning)
      suppressCompactWarning()
      await frame(harness, "Contextstatus", warning)
      clearCompactWarningSuppression()
      await frame(harness, warning)
      harness.instance.rerender(view(0))
      await frame(harness, "Contextstatus", warning)
    } finally {
      harness.cleanup()
      compactWarningStore.setState(() => previousSuppression)
      setMainLoopModelOverride(previousModel)
      if (previousDisable === undefined) delete process.env.DISABLE_AUTO_COMPACT
      else process.env.DISABLE_AUTO_COMPACT = previousDisable
      if (previousCompact === undefined) delete process.env.DISABLE_COMPACT
      else process.env.DISABLE_COMPACT = previousCompact
      if (previousContext === undefined) delete process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT
      else process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT = previousContext
    }
  },
)

test.each([
  ["cse_123", undefined, "https://claude.ai/code/session_123"],
  ["session_123", undefined, "https://claude.ai/code/session_123"],
  ["session_staging_123", undefined, "https://claude-ai.staging.ant.dev/code/session_staging_123"],
  ["cse_staging_123", undefined, "https://claude-ai.staging.ant.dev/code/session_staging_123"],
  ["cse_local_123", undefined, "http://localhost:4000/code/session_local_123"],
  ["session_123", "https://staging.example", "https://claude-ai.staging.ant.dev/code/session_123"],
  ["session_staging_123", "http://localhost:8080", "http://localhost:4000/code/session_staging_123"],
] as const)(
  "remote URL formatting preserves the existing environment and ID boundary for %s",
  (id, ingress, expected) => {
    expect(getRemoteSessionUrl(id, ingress)).toBe(expected)
  },
)

function mount(node: React.ReactNode) {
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
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const instance = renderSync(node, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  return {
    instance,
    stdout,
    stdin,
    chunks,
    cleanup() {
      instance.unmount()
      instance.cleanup()
      if (fullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
      else process.env.CLAUDE_CODE_NO_FLICKER = fullscreen
    },
  }
}

async function frame(harness: ReturnType<typeof mount>, expected: string, absent?: string) {
  let output = ""
  for (let attempt = 0; attempt < 80; attempt++) {
    await Bun.sleep(10)
    const start = harness.chunks.length
    instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.forceRedraw()
    await Bun.sleep(40)
    output = stripAnsi(harness.chunks.slice(start).join("")).replace(/\s/g, "")
    if (output.includes(expected) && (!absent || !output.includes(absent))) return output
  }
  throw new Error(`Expected ${expected}${absent ? ` without ${absent}` : ""}: ${output}`)
}
