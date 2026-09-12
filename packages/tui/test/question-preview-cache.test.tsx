import { expect, spyOn, test } from "bun:test"
import { PassThrough } from "node:stream"
import React from "react"
import { instances, KeybindingSetup, parseBindings, renderSync, ThemeProvider } from "@anthropic/ink"
import { cellAt } from "../../ink/src/core/screen"
import { AskUserQuestionPermissionRequest } from "../src-claude/components/permissions/AskUserQuestionPermissionRequest/AskUserQuestionPermissionRequest"
import type { PermissionRequestProps } from "../src-claude/components/permissions/types"
import type { ToolUseContext } from "../src-claude/Tool"
import { AskUserQuestionTool } from "../src-claude/tools/AskUserQuestionTool/AskUserQuestionTool"
import { ClaudeAppStateProvider } from "../src-claude/stodex/runtime"
import { UiSettingsProvider } from "../src-claude/stodex/ui-settings"
import { createAssistantMessage } from "../src-claude/utils/messages"
import { DEFAULT_BINDINGS } from "../src-ink/claude/defaultBindings"

test("question previews reuse layout during selection and refresh after resize or new input", async () => {
  const markdown = await import("../src-claude/utils/markdown")
  const renderMarkdown = spyOn(markdown, "applyMarkdown")
  const stdout = Object.assign(new PassThrough(), { columns: 120, rows: 45, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin })
  stdout.on("data", () => {})
  const question = {
    question: "Choose the preview to use?", header: "Preview", multiSelect: false,
    options: [
      { label: "First", description: "First preview", preview: "FIRST_PREVIEW" },
      { label: "Second", description: "Second preview", preview: "SECOND_PREVIEW_WITH_A_LONG_LINE_TO_KEEP_THE_PREVIEW_WIDTH_STABLE\nSecond line" },
    ],
  }
  const replies: unknown[] = []
  const completed: boolean[] = []
  // This presentation component never executes a tool or reads its execution context.
  const context = {} as ToolUseContext
  const props: PermissionRequestProps = {
    toolUseContext: context, verbose: false, workerBadge: undefined,
    onDone: () => completed.push(true), onReject: () => {},
    toolUseConfirm: {
      assistantMessage: createAssistantMessage({ content: "Choose a preview" }),
      tool: AskUserQuestionTool, input: { questions: [question] },
      description: "Choose a preview", toolUseContext: context, toolUseID: "preview-question",
      permissionResult: { behavior: "ask", message: "Choose a preview" }, permissionPromptStartTimeMs: 0,
      onUserInteraction: () => {}, onAbort: () => {}, onAllow: input => replies.push(input),
      onReject: () => {}, recheckPermission: async () => {},
    },
  }
  const view = (input: PermissionRequestProps) => <KeybindingSetup
    loadBindings={() => ({ bindings: parseBindings(DEFAULT_BINDINGS), warnings: [] })}
    subscribeToChanges={() => () => {}}>
    <ThemeProvider initialState="dark"><ClaudeAppStateProvider><UiSettingsProvider value={{ syntaxHighlightingDisabled: true }}>
      <AskUserQuestionPermissionRequest {...input} />
    </UiSettingsProvider></ClaudeAppStateProvider></ThemeProvider>
  </KeybindingSetup>
  const instance = renderSync(view(props), {
    stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, patchConsole: false,
  })
  const frame = () => {
    const screen = instances.get(stdout)?.frontFrame.screen
    if (!screen) return ""
    return Array.from({ length: screen.height }, (_, y) => Array.from({ length: screen.width }, (_, x) =>
      cellAt(screen, x, y)?.char ?? " ").join("").trimEnd()).join("\n")
  }
  const press = async (key: string) => { stdin.write(key); await Bun.sleep(100) }
  const measured = (preview: string) => renderMarkdown.mock.calls.filter(call => call[0] === preview).length
  try {
    await Bun.sleep(150)
    expect(frame()).toContain("FIRST_PREVIEW")
    const initial = frame()
    const secondMeasurements = measured(question.options[1]!.preview)
    expect(secondMeasurements).toBeGreaterThan(0)
    instance.rerender(view({ ...props, verbose: true }))
    await Bun.sleep(100)
    expect(frame()).toBe(initial)
    expect(measured(question.options[1]!.preview)).toBe(secondMeasurements)
    await press("\u001b[B")
    expect(frame()).toContain("SECOND_PREVIEW")
    const firstMeasurements = measured(question.options[0]!.preview)
    await press("n")
    await press("reviewed")
    expect(frame()).toContain("reviewed")
    expect(measured(question.options[0]!.preview)).toBe(firstMeasurements)
    await press("\u001b")
    stdout.rows = 35
    stdout.emit("resize")
    await Bun.sleep(150)
    expect(measured(question.options[0]!.preview)).toBeGreaterThan(firstMeasurements)
    expect(frame()).toContain("SECOND_PREVIEW")
    const updated = { ...question, options: question.options.map(option => ({ ...option, preview: option.preview.replace("PREVIEW", "UPDATED_PREVIEW") })) }
    instance.rerender(view({ ...props, toolUseConfirm: { ...props.toolUseConfirm, input: { questions: [updated] } } }))
    await Bun.sleep(100)
    expect(frame()).toContain("SECOND_UPDATED_PREVIEW")
    await press("\r")
    expect(completed).toEqual([true])
    expect(replies).toEqual([{ questions: [updated], answers: { [question.question]: "Second" },
      annotations: { [question.question]: { preview: updated.options[1]!.preview, notes: "reviewed" } } }])
  } finally {
    instance.unmount()
    instance.cleanup()
    renderMarkdown.mockRestore()
  }
})
