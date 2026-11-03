import { expect, test } from "bun:test"
import { classifyGuiEditor } from "../src-ink/memory/external"

test.each([
  ["start /wait notepad", "notepad"],
  ["notepad.exe", "notepad"],
  ['"C:\\Program Files\\Notepad++\\notepad++.exe" -multiInst', "notepad++"],
  ["code -w", "code"],
  ["vim -f", undefined],
  ["/opt/code/bin/nvim", undefined],
  ["start /wait vim", undefined],
])("selects the terminal handoff for %s", (command, family) => {
  expect(classifyGuiEditor(command!)).toBe(family)
})
