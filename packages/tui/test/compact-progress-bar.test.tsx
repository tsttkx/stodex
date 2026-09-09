import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import React from "react"
import { instances, renderSync, ThemeProvider } from "@anthropic/ink"
import { cellAt } from "../../ink/src/core/screen"
import type { Frame } from "../../ink/src/core/frame"
import { SpinnerAnimationRow } from "../src-ink/spinner/SpinnerAnimationRow"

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
    expect(lines().find((line) => line.includes("%"))).toMatch(/[█▏▎▍▌▋▊▉]+\s+33%$/)
    response.current = 400_000
    instance.rerender(view(true))
    await Bun.sleep(80)
    expect(lines().find((line) => line.includes("%"))).toMatch(/99%$/)
    expect(lines().join("\n")).not.toContain("100%")
    response.current = 0
    instance.rerender(view(true))
    await Bun.sleep(80)
    expect(lines().find((line) => line.includes("%"))).toMatch(/^\s+0%$/)
    instance.rerender(view(false))
    await Bun.sleep(80)
    expect(lines().some((line) => line.includes("%"))).toBe(false)
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})
