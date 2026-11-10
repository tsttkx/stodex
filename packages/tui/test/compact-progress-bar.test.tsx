import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import React from "react"
import chalk from "chalk"
import { getTheme, instances, renderSync, ThemeProvider } from "@anthropic/ink"
import { cellAt } from "../../ink/src/core/screen"
import type { StylePool } from "../../ink/src/core/screen"
import type { Frame } from "../../ink/src/core/frame"
import reconciler from "../../ink/src/core/reconciler"
import { ClockContext } from "../../ink/src/components/ClockContext"
import { SpinnerAnimationRow } from "../src-ink/spinner/SpinnerAnimationRow"
import { BusySpinner } from "../src-ink/busy-spinner"
import { compactTips } from "../src-ink/compact-tip"
import { AppStoreContext } from "../src-ink/state"
import type { AppState } from "../src-ink/state"
import { createStore } from "../src-ink/store"
import { UiSettingsProvider } from "../src-claude/stodex/ui-settings"

function compactFrames(options: { columns?: number; reducedMotion?: boolean; complete?: boolean; blockWrites?: boolean } = {}) {
  const pending: Array<() => void> = []
  const output = { blocked: options.blockWrites ?? false }
  const stdout = Object.assign(new PassThrough({ transform(chunk, _encoding, callback) {
    if (output.blocked) { pending.push(() => callback(null, chunk)); return }
    callback(null, chunk)
  } }), { columns: options.columns ?? 100, rows: 8, isTTY: true })
  stdout.resume()
  const state = { time: 0, response: { current: 0 }, complete: options.complete ?? false, mode: "requesting" as "requesting" | "responding", active: true, finishedAt: 0 }
  const startedAt = { current: Date.now() }
  const subscribers = new Set<() => void>()
  const clock = {
    now: () => state.time,
    subscribe: (listener: () => void) => { subscribers.add(listener); return () => { subscribers.delete(listener) } },
    setTickInterval: () => {},
  }
  const view = () => (
    <ClockContext.Provider value={clock}>
      <ThemeProvider initialState="dark">
        <SpinnerAnimationRow
          mode={state.mode} reducedMotion={options.reducedMotion} hasActiveTools={false}
          responseLengthRef={state.response} message="Compacting conversation…"
          loadingStartTimeRef={startedAt} verbose={false} columns={stdout.columns}
          hasRunningTeammates={false} teammateTokens={0} leaderIsIdle={false} thinkingStatus={null}
          compactProgressActive={state.active} compactComplete={state.complete}
          onCompactComplete={() => { state.finishedAt = performance.now() }}
          overrideColor="claudeBlue_FOR_SYSTEM_SPINNER" overrideShimmerColor="claudeBlueShimmer_FOR_SYSTEM_SPINNER"
        />
      </ThemeProvider>
    </ClockContext.Provider>
  )
  const instance = renderSync(view(), { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false })
  const ink = instances.get(stdout as unknown as NodeJS.WriteStream) as unknown as { frontFrame: Frame; stylePool: StylePool }
  const lines = () => Array.from({ length: ink.frontFrame.screen.height }, (_, row) =>
    Array.from({ length: ink.frontFrame.screen.width }, (_, col) => cellAt(ink.frontFrame.screen, col, row)?.char ?? " ").join("").trimEnd(),
  )
  return {
    state, lines,
    release: () => { output.blocked = false; pending.splice(0).forEach((flush) => flush()) },
    percent: () => Number(lines().find(line => line.includes("%"))?.match(/(\d+)%/)?.[1]),
    titleStyles: () => {
      const row = lines().findIndex(line => line.includes("Compacting"))
      return Array.from({ length: 24 }, (_, col) => ink.stylePool.get(cellAt(ink.frontFrame.screen, col + 2, row)!.styleId).map(style => style.code).join(" "))
    },
    render: async () => { instance.rerender(view()); await Bun.sleep(60) },
    advance: async (elapsed: number) => {
      state.time += elapsed
      // Commit the simulated tick before sampling the terminal frame, even
      // when the React scheduler is competing with other package tests.
      reconciler.flushSyncFromReconciler(() => subscribers.forEach(listener => listener()))
      await Bun.sleep(60)
    },
    close: () => {
      output.blocked = false
      pending.splice(0).forEach((flush) => flush())
      instance.unmount(); instance.cleanup()
    },
  }
}

test("compact frames catch up to large and small real chunks by elapsed time and stop at the output target", async () => {
  const frames = compactFrames()
  try {
    await frames.render()
    expect(frames.percent()).toBeNaN()
    frames.state.response.current = 240_000
    await frames.render()
    expect(frames.percent()).toBe(0)
    await frames.render()
    await frames.render()
    expect(frames.percent()).toBe(0)
    await frames.advance(150)
    expect(frames.percent()).toBeGreaterThan(40)
    expect(frames.percent()).toBeLessThan(99)
    await frames.advance(300)
    expect(frames.percent()).toBe(99)
    await frames.advance(5_000)
    expect(frames.percent()).toBe(99)
    frames.state.response = { current: 0 }
    await frames.render()
    expect(frames.percent()).toBeNaN()
    frames.state.response.current = 200
    await frames.render()
    await frames.advance(150)
    expect(frames.percent()).toBeGreaterThan(0)
    expect(frames.percent()).toBeLessThan(4)
    await frames.advance(300)
    expect(frames.percent()).toBe(4)
    frames.state.response.current = 400
    await frames.render()
    expect(frames.percent()).toBe(4)
    await frames.advance(450)
    expect(frames.percent()).toBe(8)
    await frames.advance(5_000)
    expect(frames.percent()).toBe(8)
    frames.state.response.current = 0
    await frames.render()
    expect(frames.percent()).toBeNaN()
    await frames.advance(450)
    expect(frames.percent()).toBeNaN()
  } finally { frames.close() }
})

test.each([false, true])("compact frames finish smoothly only after completion, including first mount=%s", async (firstMount) => {
  const frames = compactFrames({ complete: firstMount })
  try {
    await frames.render()
    expect(frames.percent()).toBe(firstMount ? 0 : NaN)
    if (!firstMount) {
      frames.state.response.current = 1920
      await frames.render()
      await frames.advance(450)
      expect(frames.percent()).toBe(33)
      frames.state.complete = true
      await frames.render()
      expect(frames.percent()).toBe(33)
    }
    await Bun.sleep(200)
    await frames.advance(200)
    expect(frames.percent()).toBeGreaterThan(firstMount ? 0 : 33)
    expect(frames.percent()).toBeLessThan(100)
    await Bun.sleep(450)
    await frames.advance(450)
    expect(frames.percent()).toBe(100)
    expect(frames.lines().find(line => line.includes("%"))).toBe(`  ${"▰".repeat(40)} 100%`)
    frames.state.complete = false
    frames.state.response = { current: 0 }
    await frames.render()
    expect(frames.percent()).toBeNaN()
  } finally { frames.close() }
})

test("compact waiting and responding share one continuing title animation without invented progress", async () => {
  const colorLevel = chalk.level
  chalk.level = 3
  const frames = compactFrames()
  try {
    await frames.render()
    const first = frames.lines().find(line => line.includes("Compacting"))
    const waiting = frames.lines().find(line => line.includes("Waiting for summary"))
    expect(waiting).toContain("▰")
    await frames.advance(5_500)
    expect(frames.percent()).toBeNaN()
    expect(frames.lines().find(line => line.includes("Waiting for summary"))).not.toBe(waiting)
    expect(frames.lines().find(line => line.includes("Compacting"))).not.toBe(first)
    const styles = frames.titleStyles()
    expect(styles.join(" ")).toContain(`38;2;${getTheme("dark").claudeBlueShimmer_FOR_SYSTEM_SPINNER.slice(4, -1).replaceAll(",", ";")}`)
    frames.state.mode = "responding"
    await frames.render()
    expect(frames.titleStyles()).toEqual(styles)
    expect(frames.percent()).toBeNaN()
    await frames.advance(200)
    expect(frames.titleStyles()).not.toEqual(styles)
    expect(frames.percent()).toBeNaN()
  } finally { frames.close(); chalk.level = colorLevel }
})

test("compact shows elapsed time immediately and counts only its output, then resets for the next attempt", async () => {
  const frames = compactFrames({ reducedMotion: true })
  try {
    await frames.render()
    expect(frames.lines().join("\n")).toMatch(/Compacting conversation… \([^)]+\)/)
    expect(frames.lines().join("\n")).not.toContain("tokens")
    expect(frames.lines().find(line => line.includes("Waiting for summary"))).not.toContain("▰")
    frames.state.mode = "responding"
    frames.state.response.current = 3984
    await frames.render()
    expect(frames.lines().join("\n")).toContain("↓ 996 tokens")
    frames.state.complete = true
    await frames.render()
    expect(frames.lines().join("\n")).not.toContain("tokens")
    frames.state.complete = false
    frames.state.mode = "requesting"
    frames.state.response = { current: 0 }
    await frames.render()
    expect(frames.lines().join("\n")).not.toContain("996")
    expect(frames.percent()).toBeNaN()
  } finally { frames.close() }
})

test.each([false, true])("compact minimum display starts after stdout drains, reduced motion=%s", async (reducedMotion) => {
  const frames = compactFrames({ complete: true, blockWrites: true, reducedMotion })
  try {
    await frames.render()
    await Bun.sleep(1_100)
    await frames.advance(2_000)
    expect(frames.state.finishedAt).toBe(0)
    expect(frames.percent()).toBe(reducedMotion ? 100 : 0)
    const releasedAt = performance.now()
    frames.release()
    await Bun.sleep(80)
    await Bun.sleep(200)
    await frames.advance(200)
    if (!reducedMotion) {
      expect(frames.percent()).toBeGreaterThan(0)
      expect(frames.percent()).toBeLessThan(100)
    }
    expect(frames.state.finishedAt).toBe(0)
    await Bun.sleep(450)
    await frames.advance(450)
    expect(frames.percent()).toBe(100)
    const fullAt = performance.now()
    const deadline = fullAt + 2_000
    while (!frames.state.finishedAt && performance.now() < deadline) await Bun.sleep(20)
    expect(frames.state.finishedAt - releasedAt).toBeGreaterThanOrEqual(900)
    if (!reducedMotion) expect(frames.state.finishedAt - fullAt).toBeGreaterThanOrEqual(180)
  } finally { frames.close() }
}, 8_000)

test("compact completion timer is cancelled when a new attempt replaces its response", async () => {
  const frames = compactFrames({ complete: true, reducedMotion: true })
  try {
    await frames.render()
    expect(frames.percent()).toBe(100)
    frames.state.complete = false
    frames.state.response = { current: 0 }
    await frames.render()
    await Bun.sleep(1_000)
    expect(frames.state.finishedAt).toBe(0)
    expect(frames.percent()).toBeNaN()
  } finally { frames.close() }
})

test("compact reduced motion uses real targets and fills a narrow bar only after completion", async () => {
  const frames = compactFrames({ columns: 12, reducedMotion: true })
  try {
    await frames.render()
    frames.state.response.current = 240_000
    await frames.render()
    expect(frames.percent()).toBe(99)
    expect(frames.lines().find(line => line.includes("%"))).toBe("  ▰▱ 99%")
    frames.state.complete = true
    await frames.render()
    expect(frames.lines().find(line => line.includes("%"))).toBe("  ▰▰ 100%")
  } finally { frames.close() }
})

test.each([100, 24, 12])("compact bar resets, stays below completion and fits %s columns", async (columns) => {
  const stdout = Object.assign(new PassThrough(), { columns, rows: 8, isTTY: true })
  const response = { current: 1920 }
  const view = (active: boolean) => (
    <ThemeProvider initialState="dark">
      <SpinnerAnimationRow
        mode="responding"
        reducedMotion
        hasActiveTools={false}
        responseLengthRef={response}
        message="Compact…"
        loadingStartTimeRef={{ current: Date.now() - 36_000 }}
        verbose={false}
        columns={columns}
        hasRunningTeammates={false}
        teammateTokens={0}
        leaderIsIdle={false}
        thinkingStatus={null}
        compactProgressActive={active}
        overrideColor="claudeBlue_FOR_SYSTEM_SPINNER"
      />
    </ThemeProvider>
  )
  const instance = renderSync(view(true), { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false })
  const lines = () => {
    const screen = (instances.get(stdout as unknown as NodeJS.WriteStream) as unknown as { frontFrame: Frame }).frontFrame.screen
    return Array.from({ length: screen.height }, (_, row) =>
      Array.from({ length: screen.width }, (_, col) => cellAt(screen, col, row)?.char ?? " ").join("").trimEnd(),
    )
  }
  try {
    await Bun.sleep(80)
    expect(lines().filter((line) => line.includes("%"))).toHaveLength(1)
    expect(lines().find((line) => line.includes("%"))).toMatch(/^  [▰▱]+ 33%$/)
    expect(lines().find((line) => line.includes("%"))?.trim().split(" ")[0]).toHaveLength(Math.max(1, Math.min(40, columns - 10)))
    if (columns === 100) expect(lines().join("\n")).toContain("↓ 480 tokens")
    else expect(lines().join("\n")).not.toContain("tokens")
    response.current = 200
    instance.rerender(view(true))
    await Bun.sleep(80)
    expect(lines().find((line) => line.includes("%"))).toMatch(/^  [▰▱]+ 4%$/)
    if (columns === 100) expect(lines().find((line) => line.includes("%"))).toBe(`  ▰▰${"▱".repeat(38)} 4%`)
    response.current = 400_000
    instance.rerender(view(true))
    await Bun.sleep(80)
    expect(lines().find((line) => line.includes("%"))).toMatch(/99%$/)
    expect(lines().join("\n")).not.toContain("100%")
    response.current = 0
    instance.rerender(view(true))
    await Bun.sleep(80)
    expect(lines().find((line) => line.includes("Waiting"))).toBeDefined()
    expect(lines().some(line => line.includes("%"))).toBe(false)
    instance.rerender(view(false))
    await Bun.sleep(80)
    expect(lines().some((line) => line.includes("%"))).toBe(false)
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

test.each(["leader", "child"])("compact screenshot styling, Tip setting and cleanup belong to the %s session", async (target) => {
  const colorLevel = chalk.level
  chalk.level = 3
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 12, isTTY: true })
  const store = createStore({
    sessionID: "leader",
    messages: {},
    todos: {},
    status: { leader: { type: "busy" }, child: { type: "busy" } },
    liveActivity: Object.fromEntries(["leader", "child"].map((sessionID) => [sessionID, {
      mode: "responding", startedAt: Date.now() - 60_000, responseLengthRef: { current: 4000 },
      fragmentLengths: new Map(), activeTools: new Map(),
    }])),
    compactionProgress: Object.fromEntries(["leader", "child"].map((sessionID) => [sessionID, {
      phase: "compact", startedAt: Date.now() - 60_000,
      responseLengthRef: { current: sessionID === target ? 200 : 4000 }, responding: true,
    }])),
  } as AppState)
  const view = (tips: boolean) => (
    <ThemeProvider initialState="dark">
      <AppStoreContext.Provider value={store}>
        <UiSettingsProvider value={{ spinnerTipsEnabled: tips }}>
          <BusySpinner mode="responding" sessionID={target} showTodos={false} loadingStartTimeRef={{ current: Date.now() - 60_000 }} />
        </UiSettingsProvider>
      </AppStoreContext.Provider>
    </ThemeProvider>
  )
  const instance = renderSync(view(true), { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false })
  const ink = instances.get(stdout as unknown as NodeJS.WriteStream) as unknown as { frontFrame: Frame; stylePool: StylePool }
  const lines = () => Array.from({ length: ink.frontFrame.screen.height }, (_, row) =>
    Array.from({ length: ink.frontFrame.screen.width }, (_, col) => cellAt(ink.frontFrame.screen, col, row)?.char ?? " ").join("").trimEnd(),
  )
  const codes = (x: number, y: number) => ink.stylePool.get(cellAt(ink.frontFrame.screen, x, y)!.styleId).map((style) => style.code).join(" ")
  try {
    await Bun.sleep(550)
    const title = lines().findIndex((line) => line.includes("Compacting conversation"))
    expect(lines()[title]).toMatch(/^. Compacting conversation… \(1m \d+s · ↓ 50 tokens\)$/u)
    expect(lines()[title + 1]).toBe(`  ▰▰${"▱".repeat(38)} 4%`)
    expect(lines()[title + 2]).toContain("⎿")
    expect(compactTips.some(tip => lines()[title + 2]?.includes(`Tip: ${tip}`))).toBe(true)
    expect(lines().join("\n")).not.toContain("1.0k tokens")
    expect(codes(2, title)).toContain("\u001b[3m")
    expect(codes(2, title)).toContain(`38;2;${getTheme("dark").claudeBlue_FOR_SYSTEM_SPINNER.slice(4, -1).replaceAll(",", ";")}`)
    expect(codes(2, title + 1)).toContain(`38;2;${getTheme("dark").text.slice(4, -1).replaceAll(",", ";")}`)
    expect(codes(4, title + 1)).toContain(`38;2;${getTheme("dark").inactive.slice(4, -1).replaceAll(",", ";")}`)
    const frames = new Set([lines()[title]?.[0]])
    for (let index = 0; index < 3; index++) {
      await Bun.sleep(150)
      frames.add(lines()[title]?.[0])
    }
    expect(frames.size).toBeGreaterThan(1)
    expect(lines().filter((line) => line.includes("Tip:"))).toHaveLength(1)
    instance.rerender(view(false))
    await Bun.sleep(80)
    expect(lines().join("\n")).not.toContain("Tip:")
    instance.rerender(view(true))
    store.setState((current) => ({
      ...current,
      compactionProgress: Object.fromEntries(Object.entries(current.compactionProgress ?? {}).filter(([sessionID]) => sessionID !== target)),
    }))
    await Bun.sleep(100)
    expect(lines().join("\n")).not.toContain("Compacting")
    expect(lines().join("\n")).not.toContain("▱")
    expect(lines().join("\n")).not.toContain("Tip:")
    expect(lines().join("\n")).toContain("1.0k tokens")
  } finally {
    instance.unmount()
    instance.cleanup()
    chalk.level = colorLevel
  }
})
