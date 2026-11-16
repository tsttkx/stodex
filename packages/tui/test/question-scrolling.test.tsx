import { expect, test } from "bun:test"
import React from "react"
import figures from "figures"
import { PassThrough } from "node:stream"
import { instances, KeybindingSetup, parseBindings, renderSync, ThemeProvider } from "@anthropic/ink"
import type { QuestionInfo } from "@stodex-ai/sdk/v2"
import type { Frame } from "../../ink/src/core/frame"
import { cellAt } from "../../ink/src/core/screen"
import { TuiApp } from "../src-ink/app"
import { ClaudeAppStateProvider } from "../src-claude/stodex/runtime"
import { AppStateProvider } from "../src-ink/state"
import { TuiConfig } from "../src-ink/config"
import { DEFAULT_BINDINGS } from "../src-ink/claude/defaultBindings"
import type { TuiInput } from "../src-ink/types"

const title =
  "Choose the deployment configuration for this project, taking into account the target environment and any additional rollout requirements?"
const options = Array.from({ length: 4 }, (_, i) => ({
  label: `Option ${i + 1}`,
  description:
    "This option provides a complete description of its deployment requirements and limitations. This includes project configuration, deployment settings, rollback behavior, and monitoring requirements.",
}))

test.each([18, 24])("question selection stays visible with long content at %i rows", async (rows) => {
  const h = renderQuestion([{ header: "Deploy", question: title, custom: false, options }], rows)
  try {
    await h.ready()
    expect(h.frame()).toContain("Choose the deployment")
    for (let i = 1; i <= 4; i++) {
      if (i > 1) await h.key("\u001b[B")
      expect(h.frame()).toContain(`${figures.pointer} ${i}. Option ${i}`)
    }
    await h.key("\u001b[B")
    expect(h.frame()).toContain(`${figures.pointer} 5. Chat about this`)
    await h.key("\u001b[A")
    expect(h.frame()).toContain(`${figures.pointer} 4. Option 4`)
    for (let i = 0; i < 8; i++) await h.key("\u001b[5~")
    expect(h.frame()).toContain("Choose the deployment")
    await h.key("\u001b[B")
    expect(h.frame()).toContain(`${figures.pointer} 5. Chat about this`)
    h.stdout.rows = 14
    h.stdout.emit("resize")
    await Bun.sleep(150)
    expect(h.frame()).toContain(`${figures.pointer} 5. Chat about this`)
  } finally {
    h.cleanup()
  }
})

test("preview footer and notes have one active selection and scroll into view", async () => {
  const h = renderQuestion(
    [
      {
        header: "Preview",
        question: title,
        custom: false,
        options: options.map((o) => ({
          ...o,
          preview: Array.from({ length: 30 }, (_, i) => `Preview line ${i}`).join("\n"),
        })),
      },
    ],
    18,
  )
  try {
    await h.ready()
    for (let i = 0; i < 4; i++) await h.key("\u001b[B")
    expect(h.frame()).toContain(`${figures.pointer} Chat about this`)
    expect(h.frame().split(figures.pointer)).toHaveLength(2)
    await h.key("\u001b[A")
    expect(h.frame()).toContain(`${figures.pointer} 4. Option 4`)
    await h.key("n")
    expect(h.frame()).toContain("Notes:")
    expect(h.frame()).not.toContain(figures.pointer)
    await h.key("note text")
    expect(h.frame()).toContain("note text")
    await h.key("\u001b")
    expect(h.frame()).toContain(`${figures.pointer} 4. Option 4`)
  } finally {
    h.cleanup()
  }
})

test("long review answers remain scrollable and submit the actual selected values", async () => {
  const questions = Array.from({ length: 3 }, (_, i) => ({
    header: `Q${i + 1}`,
    question: `Question ${i + 1}: ${title}`,
    custom: false,
    options: [
      { label: `Answer ${i + 1}: ${options[0]!.description}`, description: "" },
      { label: "Alternative", description: "" },
    ],
  }))
  const h = renderQuestion(questions, 18)
  try {
    await h.ready()
    for (let i = 0; i < 3; i++) await h.key("\r")
    expect(h.frame()).toContain("Submit answers")
    for (let i = 0; i < 8; i++) await h.key("\u001b[5~")
    expect(h.frame()).toContain("Review your answers")
    for (let i = 0; i < 8; i++) await h.key("\u001b[6~")
    expect(h.frame()).toContain("Submit answers")
    await h.key("\r")
    expect(h.replies).toHaveLength(1)
    expect(h.replies[0]).toMatchObject({ answers: questions.map((q) => [q.options[0]!.label]) })
  } finally {
    h.cleanup()
  }
})

test.each([14, 18, 24])("multi-select reveals its submit row and preserves choices through review at %i rows", async (rows) => {
  const h = renderQuestion([{ header: "Multi", question: title, custom: false, multiple: true, options }], rows)
  try {
    await h.ready()
    await h.key(" ")
    for (let index = 0; index < 4; index++) await h.key("\u001b[B")
    expect(h.frame().replace(/\s/g, "")).toContain(`${figures.pointer}Submit`)
    await h.key("\u001b[A")
    expect(h.frame()).toContain("Option 4")
    expect(h.frame().replace(/\s/g, "")).toContain(`${figures.pointer}4.`)
    await h.key(" ")
    await h.key("\u001b[B")
    h.stdout.rows = 12
    h.stdout.emit("resize")
    await Bun.sleep(150)
    expect(h.frame().replace(/\s/g, "")).toContain(`${figures.pointer}Submit`)
    await h.key("\r")
    expect(h.frame()).toContain("Submit answers")
    for (let index = 0; index < 4; index++) await h.key("\u001b[5~")
    expect(h.frame()).toContain("Review your answers")
    for (let index = 0; index < 4; index++) await h.key("\u001b[6~")
    expect(h.frame()).toContain("Submit answers")
    await h.key("\r")
    expect(h.replies[0]).toMatchObject({ answers: [["Option 1", "Option 4"]] })
  } finally {
    h.cleanup()
  }
})

function renderQuestion(questions: QuestionInfo[], rows: number) {
  const previous = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "1"
  const stdout = Object.assign(new PassThrough(), { columns: 60, rows, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  stdout.on("data", () => {})
  const replies: unknown[] = []
  const session = {
    id: "question-review",
    slug: "review",
    projectID: "project",
    directory: "D:\\techCode",
    title: "Question test",
    version: "1",
    time: { created: 1, updated: 1 },
  }
  const input: TuiInput = {
    url: "http://stodex.test",
    args: { sessionID: session.id },
    config: TuiConfig.resolve({}, { terminalSuspend: false }),
    events: { subscribe: async () => () => {} },
    fetch: async (request) => {
      const value = request instanceof Request ? request : new Request(request)
      const pathname = new URL(value.url).pathname
      if (pathname === "/config/providers") return Response.json({ providers: [], default: {} })
      if (pathname === "/session") return Response.json([session])
      if (pathname === `/session/${session.id}` && value.method === "GET") return Response.json(session)
      if (pathname === "/session/status") return Response.json({})
      if (pathname === "/question") return Response.json([{ id: "question-dialog", sessionID: session.id, questions }])
      if (pathname.endsWith("/reply")) {
        replies.push(await value.json())
        return Response.json(true)
      }
      if (pathname === "/experimental/coordinator/state") return Response.json({ tasks: [], jobs: [] })
      if (pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
      return Response.json([])
    },
  }
  const instance = renderSync(
    <ThemeProvider initialState="dark">
      <KeybindingSetup
        loadBindings={() => ({ bindings: parseBindings(DEFAULT_BINDINGS), errors: [] })}
        subscribeToChanges={() => () => {}}
      >
        <ClaudeAppStateProvider>
          <AppStateProvider input={input}>
            <TuiApp input={input} onExit={() => {}} />
          </AppStateProvider>
        </ClaudeAppStateProvider>
      </KeybindingSetup>
    </ThemeProvider>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  )
  const frame = () => {
    const screen = (instances.get(stdout as unknown as NodeJS.WriteStream) as unknown as { frontFrame: Frame })
      .frontFrame.screen
    return Array.from({ length: screen.height }, (_, y) =>
      Array.from({ length: screen.width }, (_, x) => cellAt(screen, x, y)?.char ?? " ").join(""),
    ).join("\n")
  }
  return {
    stdout,
    stdin,
    replies,
    frame,
    ready: async () => {
      for (let i = 0; i < 40 && !frame().includes("Option") && !frame().includes("Answer"); i++) await Bun.sleep(100)
      await Bun.sleep(100)
    },
    key: async (value: string) => {
      stdin.write(value)
      await Bun.sleep(100)
    },
    cleanup: () => {
      instance.unmount()
      instance.cleanup()
      if (previous === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
      else process.env.CLAUDE_CODE_NO_FLICKER = previous
    },
  }
}
