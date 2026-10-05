import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import React from "react"
import { instances, KeybindingSetup, parseBindings, renderSync, ThemeProvider } from "@anthropic/ink"
import type { AgentViewAnswer, PermissionV2Request, QuestionV2Request } from "@opencode-ai/sdk/v2"
import { cellAt } from "../../ink/src/core/screen"
import { AgentViewRequest } from "../src-ink/agent-view-request"
import { DEFAULT_BINDINGS } from "../src-ink/claude/defaultBindings"

function mount(request: QuestionV2Request | PermissionV2Request, busy = false) {
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  stdout.on("data", () => {})
  const answers: AgentViewAnswer[] = []
  const back: boolean[] = []
  const view = (disabled: boolean) => (
    <KeybindingSetup
      loadBindings={() => ({ bindings: parseBindings(DEFAULT_BINDINGS), warnings: [] })}
      subscribeToChanges={() => () => {}}
    >
      <ThemeProvider initialState="dark">
        <AgentViewRequest
          request={request}
          busy={disabled}
          onAnswer={(answer) => answers.push(answer)}
          onBack={() => back.push(true)}
        />
      </ThemeProvider>
    </KeybindingSetup>
  )
  const instance = renderSync(view(busy), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  return {
    answers,
    back,
    setBusy: (value: boolean) => instance.rerender(view(value)),
    async press(key: string) {
      stdin.write(key)
      await Bun.sleep(80)
    },
    frame() {
      const screen = instances.get(stdout)?.frontFrame.screen
      return screen
        ? Array.from({ length: screen.height }, (_, y) =>
            Array.from({ length: screen.width }, (_, x) => cellAt(screen, x, y)?.char ?? " ")
              .join("")
              .trimEnd(),
          ).join("\n")
        : ""
    },
    close() {
      instance.unmount()
      instance.cleanup()
    },
  }
}

test.each([
  { custom: false, multiple: false },
  { custom: true, multiple: false },
  { custom: false, multiple: true },
  { custom: true, multiple: true },
])("agent view preserves a literal internal-looking answer %j", async ({ custom, multiple }) => {
  const view = mount({
    id: "question",
    sessionID: "session",
    questions: [
      {
        question: "Choose a value",
        header: "Value",
        custom,
        multiple,
        options: [
          { label: "__custom__", description: "A literal value" },
          { label: "Other value", description: "Another value" },
        ],
      },
    ],
  })
  try {
    await Bun.sleep(100)
    expect(view.frame()).toContain("Choose a value")
    if (multiple) {
      await view.press(" ")
      await view.press("\u001b[B")
      await view.press(" ")
    }
    await view.press("\r")
    expect(view.answers).toEqual([
      { kind: "question", requestID: "question", answers: [multiple ? ["__custom__", "Other value"] : ["__custom__"]] },
    ])
  } finally {
    view.close()
  }
})

test.each([
  { multiple: false, label: "__custom__" },
  { multiple: true, label: "__custom__" },
  { multiple: true, label: "Listed answer" },
])("agent view preserves custom answers alongside listed options %j", async ({ multiple, label }) => {
  const view = mount({
    id: "question",
    sessionID: "session",
    questions: [
      {
        question: "Choose a value",
        header: "Value",
        multiple,
        options: [{ label, description: "A literal value" }],
      },
    ],
  })
  try {
    await Bun.sleep(100)
    if (multiple) await view.press(" ")
    await view.press("\u001b[B")
    await view.press("typed answer")
    await view.press("\r")
    expect(view.answers).toEqual([
      { kind: "question", requestID: "question", answers: [multiple ? [label, "typed answer"] : ["typed answer"]] },
    ])
  } finally {
    view.close()
  }
})

test("agent view keeps question order, blocks busy input and supports going back", async () => {
  const view = mount(
    {
      id: "question",
      sessionID: "session",
      questions: [
        {
          question: "First question",
          header: "First",
          custom: false,
          options: [{ label: "0", description: "First choice" }],
        },
        {
          question: "Second question",
          header: "Second",
          custom: false,
          options: [{ label: "__custom__", description: "Second choice" }],
        },
      ],
    },
    true,
  )
  try {
    await Bun.sleep(100)
    await view.press("\r")
    expect(view.frame()).toContain("First question")
    expect(view.answers).toEqual([])
    view.setBusy(false)
    await Bun.sleep(100)
    await view.press("\r")
    expect(view.frame()).toContain("Second question")
    expect(view.answers).toEqual([])
    await view.press("\u001b")
    expect(view.back).toEqual([true])
    await view.press("\r")
    expect(view.answers).toEqual([{ kind: "question", requestID: "question", answers: [["0"], ["__custom__"]] }])
  } finally {
    view.close()
  }
})

test.each([false, true])("agent view preserves permission choices (remember=%j)", async (remember) => {
  const view = mount({
    id: "permission",
    sessionID: "session",
    action: "read",
    resources: ["file.txt"],
    save: remember ? ["*.txt"] : [],
  })
  try {
    await Bun.sleep(100)
    await view.press("\u001b[B")
    await view.press("\r")
    expect(view.answers).toEqual([
      { kind: "permission", requestID: "permission", reply: remember ? "always" : "reject" },
    ])
  } finally {
    view.close()
  }
})
