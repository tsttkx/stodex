import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import React from "react"
import { instances, renderSync, ThemeProvider } from "@anthropic/ink"
import { cellAt } from "../../ink/src/core/screen"
import { FileEditToolDiff } from "../src-claude/components/FileEditToolDiff"
import { UiSettingsProvider } from "../src-claude/stodex/ui-settings"

test("edit approval preview follows replacement edits and files without changing their contents", async () => {
  const directory = await mkdtemp(join(tmpdir(), "stodex-edit-preview-"))
  const first = join(directory, "first.txt")
  const second = join(directory, "second.txt")
  await Bun.write(first, "FIRST_FILE_OLD\n")
  await Bun.write(second, "SECOND_FILE_OLD\n")
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin })
  stdout.on("data", () => {})
  const view = (file: string, oldText: string, newText: string) => <ThemeProvider initialState="dark">
    <UiSettingsProvider value={{ syntaxHighlightingDisabled: true }}>
      <FileEditToolDiff file_path={file} edits={[{ old_string: oldText, new_string: newText }]} />
    </UiSettingsProvider>
  </ThemeProvider>
  const instance = renderSync(view(first, "FIRST_FILE_OLD", "FIRST_PROPOSED_EDIT"), {
    stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, patchConsole: false,
  })
  const frame = () => {
    const screen = instances.get(stdout)?.frontFrame.screen
    if (!screen) return ""
    return Array.from({ length: screen.height }, (_, y) => Array.from({ length: screen.width }, (_, x) =>
      cellAt(screen, x, y)?.char ?? " ").join("")).join("\n")
  }
  const displayed = async (text: string) => {
    for (let waited = 0; waited < 2500 && !frame().includes(text); waited += 25) await Bun.sleep(25)
    expect(frame()).toContain(text)
    return frame()
  }
  try {
    await displayed("FIRST_PROPOSED_EDIT")
    instance.rerender(view(first, "FIRST_FILE_OLD", "REPLACEMENT_PROPOSED_EDIT"))
    expect(await displayed("REPLACEMENT_PROPOSED_EDIT")).not.toContain("FIRST_PROPOSED_EDIT")
    instance.rerender(view(second, "SECOND_FILE_OLD", "SECOND_PROPOSED_EDIT"))
    const next = await displayed("SECOND_PROPOSED_EDIT")
    expect(next).toContain("SECOND_FILE_OLD")
    expect(next).not.toContain("REPLACEMENT_PROPOSED_EDIT")
    expect(next).not.toContain("FIRST_FILE_OLD")
    expect(await Bun.file(first).text()).toBe("FIRST_FILE_OLD\n")
    expect(await Bun.file(second).text()).toBe("SECOND_FILE_OLD\n")
  } finally {
    instance.unmount()
    instance.cleanup()
    await rm(directory, { recursive: true, force: true })
  }
})
