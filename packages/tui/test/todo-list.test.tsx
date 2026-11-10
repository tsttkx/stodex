import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import React from "react"
import figures from "figures"
import { Box, instances, KeybindingSetup, parseBindings, renderSync, Text, ThemeProvider } from "@anthropic/ink"
import type { Todo } from "@stodex-ai/sdk/v2"
import { cellAt, CellWidth } from "../../ink/src/core/screen"
import type { Frame } from "../../ink/src/core/frame"
import { ClaudeAppStateProvider } from "../src-claude/stodex/runtime"
import { GlobalKeybindingHandlers } from "../src-claude/hooks/useGlobalKeybindings"
import { TodoList, useExpandedTaskView } from "../src-ink/TaskListV2"
import { BusySpinner } from "../src-ink/busy-spinner"
import { AppStoreContext, type AppState } from "../src-ink/state"
import { createStore } from "../src-ink/store"

test.each(["busy", "standalone"])("%s checklist keeps icons and whole titles together when its footer shrinks and expands", async mode => {
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  stdout.resume()
  const tasks: Todo[] = [
    "准备发布", "完成复核交付包", "执行配对实验", "整理面试材料",
    "独立验收与交付", "实现版本校验", "实现补件复审", "完成工作台",
  ].map((content, index) => ({
    content, status: [0, 1, 5, 7].includes(index) ? "completed" : "in_progress", priority: "medium",
  }))
  const store = createStore({ sessionID: "parent", messages: {}, todos: { parent: tasks }, status: {} } as AppState)
  const started = { current: Date.now() }
  const view = (height: number) => (
    <ThemeProvider initialState="dark">
      <ClaudeAppStateProvider>
        <AppStoreContext.Provider value={store}>
          <Box flexDirection="column">
            <Box height={height} flexDirection="column" overflowY="hidden">
              {mode === "busy"
                ? <BusySpinner mode="thinking" showTodos loadingStartTimeRef={started} />
                : <TodoList tasks={tasks} isStandalone />}
            </Box>
            <Text>Prompt</Text>
          </Box>
        </AppStoreContext.Provider>
      </ClaudeAppStateProvider>
    </ThemeProvider>
  )
  const instance = renderSync(view(8), { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false })
  try {
    for (const height of [11, 8, 6, 9, 11]) {
      instance.rerender(view(height))
      await Bun.sleep(60)
      const screen = instances.get(stdout)!.frontFrame.screen
      const lines = Array.from({ length: height + 1 }, (_, y) => Array.from({ length: screen.width }, (_, x) => {
        const cell = cellAt(screen, x, y)
        return cell?.width === CellWidth.SpacerTail ? "" : cell?.char
      }).join("").trimEnd())
      expect(lines[height]).toBe("Prompt")
      const first = lines.findIndex(line => line.endsWith(tasks[0]!.content))
      expect(first).toBeGreaterThanOrEqual(0)
      const count = Math.min(tasks.length, height - first)
      if (height === 11) expect(count).toBe(tasks.length)
      tasks.slice(0, count).forEach((task, index) => {
        const icon = task.status === "completed" ? figures.tick : figures.squareSmallFilled
        expect(lines[first + index]!.replace(/\s+/gu, "")).toEndWith(icon + task.content)
      })
    }
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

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
