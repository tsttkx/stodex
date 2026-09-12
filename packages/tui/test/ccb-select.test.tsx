import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { KeybindingSetup, parseBindings, renderSync, ThemeProvider } from "@anthropic/ink"
import React, { useState } from "react"
import { Select } from "../src-ink/ccb/CustomSelect/index.js"
import { TreeSelect } from "../src-claude/components/ui/TreeSelect"

test.each([0, "root", ""])("tree navigation preserves a valid parent ID %j through expand and return", async (parentID) => {
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin })
  const selected: string[] = []
  const focused: (string | number)[] = []
  const expanded: (string | number)[] = []
  const collapsed: (string | number)[] = []
  const nodes = [{ id: parentID, value: "parent", label: "Parent", children: [{ id: "child", value: "child", label: "Child" }] }]
  function Picker() {
    const [focus, setFocus] = useState<string | number>(parentID)
    const [open, setOpen] = useState(false)
    return <TreeSelect nodes={nodes} focusNodeId={focus} isNodeExpanded={() => open}
      onExpand={id => { expanded.push(id); setOpen(true) }}
      onCollapse={id => { collapsed.push(id); setOpen(false) }}
      onSelect={node => selected.push(node.value)}
      onFocus={node => { focused.push(node.id); setFocus(node.id) }} />
  }
  const instance = renderSync(
    <KeybindingSetup loadBindings={loadBindings} subscribeToChanges={subscribeToChanges}>
      <ThemeProvider initialState="dark"><Picker /></ThemeProvider>
    </KeybindingSetup>,
    { stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, patchConsole: false },
  )
  const press = async (key: string) => { stdin.write(key); await Bun.sleep(70) }
  try {
    await Bun.sleep(70)
    await press("\u001b[C")
    expect(expanded).toEqual([parentID])
    await press("\u001b[B")
    expect(focused.at(-1)).toBe("child")
    await press("\u001b[C")
    expect(expanded).toEqual([parentID])
    await press("\r")
    expect(selected).toEqual(["child"])
    await press("\u001b[D")
    expect(collapsed).toEqual([parentID])
    expect(focused.at(-1)).toBe(parentID)
    await press("\u001b[C")
    expect(expanded).toEqual([parentID, parentID])
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

test("CCB Select handles arrow navigation before Enter", async () => {
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  let selected: string | undefined
  const instance = renderSync(
    <KeybindingSetup loadBindings={loadBindings} subscribeToChanges={subscribeToChanges}>
      <ThemeProvider initialState="dark">
        <Select
          options={[
            { type: "text", label: "One", value: "One" },
            { type: "text", label: "Two", value: "Two" },
          ]}
          onChange={(value) => (selected = value)}
        />
      </ThemeProvider>
    </KeybindingSetup>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  )
  try {
    await Bun.sleep(50)
    stdin.write("\u001b[B")
    await Bun.sleep(50)
    stdin.write("\r")
    for (let waited = 0; !selected && waited < 1000; waited += 25) await Bun.sleep(25)
    expect(selected).toBe("Two")
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

const loadBindings = () => ({
  bindings: parseBindings([
    {
      context: "Select",
      bindings: {
        up: "select:previous",
        down: "select:next",
        j: "select:next",
        k: "select:previous",
        "ctrl+n": "select:next",
        "ctrl+p": "select:previous",
        enter: "select:accept",
        escape: "select:cancel",
      },
    },
  ]),
  warnings: [],
})

const subscribeToChanges = () => () => {}
