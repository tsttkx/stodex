import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import React from "react"
import { instances, KeybindingSetup, parseBindings, renderSync, Text, ThemeProvider } from "@anthropic/ink"
import type { Todo } from "@opencode-ai/sdk/v2"
import { cellAt } from "../../ink/src/core/screen"
import type { Frame } from "../../ink/src/core/frame"
import { ClaudeAppStateProvider } from "../src-claude/stodex/runtime"
import { GlobalKeybindingHandlers } from "../src-claude/hooks/useGlobalKeybindings"
import { TodoList, useExpandedTaskView } from "../src-ink/TaskListV2"

const loadBindings = () => ({
  bindings: parseBindings([{ context: "Global", bindings: { "ctrl+t": "app:toggleTodos" } }]),
  warnings: [],
})

function List({ tasks }: { tasks: Todo[] }) {
  return useExpandedTaskView() === "tasks" ? <TodoList tasks={tasks} isStandalone /> : <Text>Collapsed</Text>
}

test("Claude Ctrl+T toggles the real Todo list and retains updates while hidden", async () => {
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const tasks: Todo[] = [
    { content: "Inspect tools", status: "completed", priority: "high" },
    { content: "Repair list", status: "in_progress", priority: "high" },
    { content: "Verify behavior", status: "pending", priority: "medium" },
  ]
  const view = (tasks: Todo[]) => (
    <KeybindingSetup loadBindings={loadBindings} subscribeToChanges={() => () => {}}>
      <ThemeProvider initialState="dark">
        <ClaudeAppStateProvider>
          <GlobalKeybindingHandlers
            screen="prompt"
            setScreen={() => {}}
            showAllInTranscript={false}
            setShowAllInTranscript={() => {}}
            messageCount={0}
            virtualScrollActive={false}
          />
          <List tasks={tasks} />
        </ClaudeAppStateProvider>
      </ThemeProvider>
    </KeybindingSetup>
  )
  const instance = renderSync(view(tasks), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  const frame = () => {
    const current = instances.get(stdout as unknown as NodeJS.WriteStream) as unknown as { frontFrame: Frame }
    const screen = current.frontFrame.screen
    return Array.from({ length: screen.height }, (_, row) =>
      Array.from({ length: screen.width }, (_, col) => cellAt(screen, col, row)?.char ?? " ").join(""),
    ).join("\n")
  }
  const waitFor = async (text: string) => {
    for (let elapsed = 0; elapsed < 3000; elapsed += 25) {
      await Bun.sleep(25)
      if (frame().includes(text)) return frame()
    }
    throw new Error(`Todo list did not show ${text}: ${frame()}`)
  }
  try {
    await waitFor("Collapsed")
    await Bun.sleep(150)
    stdin.write("\u0014")
    const expanded = await waitFor("3 tasks (1 done, 1 in progress, 1 open)")
    expect(expanded).toContain("Inspect tools")
    expect(expanded).toContain("Repair list")
    expect(expanded).toContain("Verify behavior")
    stdin.write("\u0014")
    await waitFor("Collapsed")
    instance.rerender(view(tasks.map((task) => ({ ...task, status: "completed" }))))
    await waitFor("Collapsed")
    stdin.write("\u0014")
    await waitFor("3 tasks (3 done, 0 open)")

    instance.rerender(
      view(
        Array.from({ length: 100 }, (_, index) => ({
          content: `Task ${index + 1}`,
          status: "pending",
          priority: "medium",
        })),
      ),
    )
    const bounded = await waitFor("90 pending")
    expect(bounded).toContain("Task 10")
    expect(bounded).not.toContain("Task 11")
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})
