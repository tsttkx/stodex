import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import React from "react"
import { Box, instances, renderSync, ThemeProvider } from "@anthropic/ink"
import { ClockContext } from "../../ink/src/components/ClockContext"
import { cellAt } from "../../ink/src/core/screen"
import type { Frame } from "../../ink/src/core/frame"
import { CompactTip, compactTips } from "../src-ink/compact-tip"
import { CompactBoundaryMessage } from "../src-ink/messages/CompactBoundaryMessage"
import { UiSettingsProvider } from "../src-claude/stodex/ui-settings"

test("compact tips rotate supported commands, stop when complete or disabled, and release the clock", async () => {
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 8, isTTY: true })
  stdout.resume()
  const state = { time: 0, seed: "first-attempt", rotate: true, enabled: true }
  const subscribers = new Set<() => void>()
  const clock = { now: () => state.time, setTickInterval: () => {},
    subscribe: (listener: () => void) => { subscribers.add(listener); return () => { subscribers.delete(listener) } },
  }
  const view = () => <ClockContext.Provider value={clock}><ThemeProvider initialState="dark">
    <UiSettingsProvider value={{ spinnerTipsEnabled: state.enabled }}>
      <Box height={8}><CompactTip seed={state.seed} rotate={state.rotate} /></Box>
    </UiSettingsProvider>
  </ThemeProvider></ClockContext.Provider>
  const instance = renderSync(view(), { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false })
  const text = () => {
    const screen = (instances.get(stdout as unknown as NodeJS.WriteStream) as unknown as { frontFrame: Frame }).frontFrame.screen
    return Array.from({ length: screen.height }, (_, row) => Array.from({ length: screen.width }, (_, col) =>
      cellAt(screen, col, row)?.char ?? " ").join("").trimEnd()).join("\n").trim()
  }
  const advance = async (ms: number) => { state.time += ms; subscribers.forEach(listener => listener()); await Bun.sleep(60) }
  try {
    await Bun.sleep(80)
    const initial = text()
    expect(compactTips.map(tip => `Tip: ${tip}`)).toContain(initial)
    await advance(7_000)
    expect(text()).toBe(initial)
    const seen = new Set([initial])
    await advance(1_000)
    seen.add(text())
    for (let index = 1; index < compactTips.length; index++) { await advance(8_000); seen.add(text()) }
    expect(seen).toEqual(new Set(compactTips.map(tip => `Tip: ${tip}`)))
    expect(text()).toBe(initial)
    state.seed = "second-attempt"
    instance.rerender(view())
    await Bun.sleep(60)
    const next = text()
    await advance(7_000)
    expect(text()).toBe(next)
    await advance(1_000)
    expect(text()).not.toBe(next)
    state.rotate = false
    instance.rerender(view())
    await Bun.sleep(60)
    const completed = text()
    expect(subscribers.size).toBe(0)
    await advance(16_000)
    expect(text()).toBe(completed)
    state.enabled = false
    instance.rerender(view())
    await Bun.sleep(60)
    expect(text()).toBe("")
    state.enabled = true
    instance.rerender(view())
    await Bun.sleep(60)
    expect(text()).toBe(completed)
  } finally { instance.unmount(); instance.cleanup() }
  expect(subscribers.size).toBe(0)
})

test.each([100, 32])("manual compact result groups command, completion and Tip at %s columns", async (columns) => {
  const stdout = Object.assign(new PassThrough(), { columns, rows: 24, isTTY: true })
  stdout.resume()
  const view = (expanded: boolean, tips: boolean) => <ThemeProvider initialState="dark">
    <UiSettingsProvider value={{ spinnerTipsEnabled: tips }}>
      <CompactBoundaryMessage result={{ id: "manual", summary: "KEEP_THIS_REQUIREMENT\nSECOND_LINE" }}
        screen={expanded ? "transcript" : "prompt"} />
    </UiSettingsProvider>
  </ThemeProvider>
  const instance = renderSync(view(false, true), { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false })
  const lines = () => {
    const screen = (instances.get(stdout as unknown as NodeJS.WriteStream) as unknown as { frontFrame: Frame }).frontFrame.screen
    return Array.from({ length: screen.height }, (_, row) => Array.from({ length: screen.width }, (_, col) =>
      cellAt(screen, col, row)?.char ?? " ").join("").trimEnd())
  }
  try {
    await Bun.sleep(80)
    const output = lines()
    const command = output.findIndex(line => line.includes("/compact"))
    expect(command).toBeGreaterThanOrEqual(0)
    expect(output[command + 1]).toContain("Compacted")
    expect(output.join(" ").replace(/\s+/g, " ")).toContain("ctrl+o to see full summary")
    expect(output.join("\n")).not.toContain("KEEP_THIS_REQUIREMENT")
    expect(output.join("\n")).toContain("Tip:")
    expect(output.join("\n")).not.toMatch(/Opus|upgrade|Conversation compacted/)
    instance.rerender(view(true, false))
    await Bun.sleep(60)
    expect(lines().join("\n")).toContain("KEEP_THIS_REQUIREMENT")
    expect(lines().join("\n")).toContain("Compact summary")
    expect(lines().join("\n")).toContain("SECOND_LINE")
    expect(lines().join("\n")).not.toMatch(/Tip:|ctrl\+o/)
    instance.rerender(view(false, true))
    await Bun.sleep(60)
    expect(lines()).toEqual(output)
  } finally { instance.unmount(); instance.cleanup() }
})
