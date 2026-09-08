import { expect, test } from "bun:test"
import React from "react"
import { PassThrough } from "node:stream"
import { AlternateScreen, Box, Dialog, instances, KeybindingSetup, Pane, renderSync, Text, ThemeProvider } from "@anthropic/ink"
import type { ScrollBoxHandle } from "@anthropic/ink"
import type { Frame } from "../../ink/src/core/frame"
import { cellAt } from "../../ink/src/core/screen"
import { FullscreenLayout } from "../src-ink/fullscreen-layout"
import { MessageSelector } from "../src-ink/MessageSelector"

test.each([100, 60])("modal frames remain single across panel transitions at %s columns", async columns => {
  const claude = await import("../src-claude/components/design-system/Pane")
  const tabs = await import("../src-claude/components/design-system/Tabs")
  const previous = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "1"
  const stdout = Object.assign(new PassThrough(), { columns, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin })
  const scrollRef = React.createRef<ScrollBoxHandle>()
  const modalScrollRef = React.createRef<ScrollBoxHandle>()
  const panels = [
    <Pane><Text>Ink pane</Text></Pane>,
    <claude.Pane><Text>Claude pane</Text></claude.Pane>,
    <claude.Pane><tabs.Tabs><tabs.Tab title="General"><Text>Claude tabs</Text></tabs.Tab><tabs.Tab title="Other"><Text>Other tab</Text></tabs.Tab></tabs.Tabs></claude.Pane>,
    <Dialog title="Dialog" onCancel={() => {}}><Text>Dialog content</Text></Dialog>,
    <MessageSelector messages={[]} onPreRestore={() => {}} onRestoreMessage={async () => {}} onClose={() => {}} />,
  ]
  const view = (panel: React.ReactNode, modal: boolean) => (
    <KeybindingSetup loadBindings={() => ({ bindings: [], warnings: [] })} subscribeToChanges={() => () => {}}>
      <ThemeProvider initialState="dark"><AlternateScreen>
        {modal ? <FullscreenLayout scrollRef={scrollRef} modalScrollRef={modalScrollRef} scrollable={<Text>Transcript</Text>} bottom={null} modal={panel} /> : <Box flexDirection="column">{panel}</Box>}
      </AlternateScreen></ThemeProvider>
    </KeybindingSetup>
  )
  const instance = renderSync(view(null, true), {
    stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, patchConsole: false,
  })
  const ink = instances.get(stdout as unknown as NodeJS.WriteStream)
  try {
    ink?.setAltScreenActive(true)
    for (const modal of [true, false, true]) {
      for (const panel of panels) {
        instance.rerender(view(panel, modal))
        await Bun.sleep(80)
        const screen = (ink as unknown as { frontFrame: Frame }).frontFrame.screen
        const rows = Array.from({ length: screen.height }, (_, y) => Array.from({ length: screen.width }, (_, x) => cellAt(screen, x, y)?.char ?? "").join(""))
        const lines = rows.filter(row => /^[─▔]+$/.test(row.trim()))
        expect(lines).toHaveLength(1)
        expect(lines[0]?.trim()).toBe((modal ? "▔" : "─").repeat(columns))
        expect(rows.join("\n")).toMatch(/Ink pane|Claude pane|Claude tabs|Dialog content|Nothing to rewind/)
        if (modal && panel === panels[2]) expect(modalScrollRef.current?.getScrollHeight()).toBeGreaterThan(0)
      }
    }
  } finally {
    instance.unmount()
    instance.cleanup()
    if (previous === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previous
  }
})
