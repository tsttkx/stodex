import { expect, test } from "bun:test"
import { KeybindingSetup, parseBindings, renderSync, ThemeProvider } from "@anthropic/ink"
import { PassThrough } from "node:stream"
import React from "react"
import CursorDeclarationContext from "../../ink/src/components/CursorDeclarationContext"
import type { CursorDeclarationSetter } from "../../ink/src/components/CursorDeclarationContext"
import { BaseTextInput } from "../src-claude/components/BaseTextInput"
import { ListItem } from "../src-claude/components/design-system/ListItem"
import { Select } from "../src-claude/components/CustomSelect/select"
import { ClaudeAppStateProvider } from "../src-claude/stodex/runtime"

test("migrated input publishes updated CJK cursor coordinates and clears on blur", async () => {
  const input = (column: number, focus = true) => (
    <BaseTextInput
      value="中文"
      onChange={() => {}}
      focus={focus}
      showCursor
      terminalFocus
      cursorOffset={2}
      inputState={{
        onInput: () => {},
        renderedValue: "中文",
        offset: 2,
        setOffset: () => {},
        cursorLine: 0,
        cursorColumn: column,
        viewportCharOffset: 0,
        viewportCharEnd: 2,
      }}
    />
  )
  const harness = renderCursor(input(4))
  try {
    await waitFor(() => harness.calls.some(([value]) => value?.relativeX === 4))
    const declaration = harness.calls.find(([value]) => value?.relativeX === 4)![0]!
    expect(declaration.relativeY).toBe(0)
    harness.rerender(input(2))
    await waitFor(() => harness.calls.at(-1)?.[0]?.relativeX === 2)
    expect(harness.calls.at(-1)?.[0]?.node).toBe(declaration.node)
    harness.rerender(input(2, false))
    await waitFor(() => harness.calls.at(-1)?.[0] === null)
    expect(harness.calls.at(-1)?.[1]).toBe(declaration.node)
  } finally {
    harness.close()
  }
})

test("migrated list item declares its pointer and releases it when disabled", async () => {
  const harness = renderCursor(<ListItem isFocused>Research</ListItem>)
  try {
    await waitFor(() => harness.calls.some(([value]) => value !== null))
    const declaration = harness.calls.find(([value]) => value !== null)![0]!
    expect(declaration).toMatchObject({ relativeX: 0, relativeY: 0 })
    harness.rerender(<ListItem isFocused disabled>Research</ListItem>)
    await waitFor(() => harness.calls.at(-1)?.[0] === null)
    expect(harness.calls.at(-1)?.[1]).toBe(declaration.node)
  } finally {
    harness.close()
  }
})

test.each([
  { layout: "compact", descriptions: true },
  { layout: "compact", descriptions: false },
  { layout: "compact-vertical", descriptions: true },
  { layout: "expanded", descriptions: true },
] as const)("migrated Select keeps navigation in $layout with descriptions=$descriptions", async (options) => {
  const choices: string[] = []
  const focused: string[] = []
  const harness = renderCursor(
    <Select
      layout={options.layout}
      options={[
        { label: "Research", value: "research", description: options.descriptions ? "Gather sources" : undefined },
        { label: "Design", value: "design", description: options.descriptions ? "Compare options" : undefined },
      ]}
      onFocus={(value) => focused.push(value)}
      onChange={(value) => choices.push(value)}
    />,
  )
  try {
    await waitFor(() => harness.calls.some(([value]) => value !== null))
    harness.stdin.write("\u001b[B")
    await waitFor(() => focused.includes("design"))
    harness.stdin.write("\r")
    await waitFor(() => choices.length > 0)
    expect(choices).toEqual(["design"])
  } finally {
    harness.close()
  }
})

function renderCursor(children: React.ReactNode) {
  const calls: Parameters<CursorDeclarationSetter>[] = []
  const setCursor: CursorDeclarationSetter = (...args) => { calls.push(args) }
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const wrap = (node: React.ReactNode) => (
    <KeybindingSetup loadBindings={loadBindings} subscribeToChanges={subscribeToChanges}>
      <ThemeProvider initialState="dark">
        <ClaudeAppStateProvider>
          <CursorDeclarationContext.Provider value={setCursor}>{node}</CursorDeclarationContext.Provider>
        </ClaudeAppStateProvider>
      </ThemeProvider>
    </KeybindingSetup>
  )
  const instance = renderSync(wrap(children), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  return {
    calls,
    stdin,
    rerender: (node: React.ReactNode) => instance.rerender(wrap(node)),
    close: () => { instance.unmount(); instance.cleanup() },
  }
}

const loadBindings = () => ({
  bindings: parseBindings([{ context: "Select", bindings: { down: "select:next", up: "select:previous", enter: "select:accept" } }]),
  warnings: [],
})
const subscribeToChanges = () => () => {}

async function waitFor(predicate: () => boolean) {
  const deadline = Date.now() + 3_000
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Cursor or selection did not update")
    await Bun.sleep(10)
  }
}
