import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { KeybindingSetup, Tab, Tabs, Text, parseBindings, renderSync } from "../src/index"
import instances from "../src/core/instances"
import type { Frame } from "../src/core/frame"
import { cellAt } from "../src/core/screen"

function harness(
  initial: string[],
  selected = initial.at(-1),
  control?: { selectedTab: string; onTabChange: (id: string) => void },
) {
  const stdout = Object.assign(new PassThrough(), { columns: 60, rows: 20, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const stderr = new PassThrough()
  const errors: string[] = []
  stderr.on("data", (data) => errors.push(data.toString()))
  const loadBindings = () => ({
    bindings: parseBindings([{ context: "Tabs", bindings: { right: "tabs:next", left: "tabs:previous" } }]),
    warnings: [],
  })
  const subscribeToChanges = () => () => {}
  const view = (items: string[], controlled = control?.selectedTab) => (
    <KeybindingSetup loadBindings={loadBindings} subscribeToChanges={subscribeToChanges}>
      <Tabs defaultTab={selected} selectedTab={controlled} onTabChange={control?.onTabChange}>
        {items.map((item) => (
          <Tab key={item} id={item} title={item}>
            <Text>body-{item}</Text>
          </Tab>
        ))}
      </Tabs>
    </KeybindingSetup>
  )
  const instance = renderSync(view(initial), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    stderr: stderr as unknown as NodeJS.WriteStream,
    patchConsole: false,
  })
  const ink = instances.get(stdout as unknown as NodeJS.WriteStream) as unknown as { frontFrame: Frame }
  return {
    errors,
    async render(items: string[], controlled?: string) {
      instance.rerender(view(items, controlled))
      await Bun.sleep(40)
    },
    async key(value: string) {
      stdin.write(value)
      await Bun.sleep(40)
    },
    text() {
      if (!ink) return ""
      const screen = ink.frontFrame.screen
      return Array.from({ length: screen.height }, (_, y) =>
        Array.from({ length: screen.width }, (_, x) => cellAt(screen, x, y)?.char ?? "").join(""),
      ).join("\n")
    },
    close() {
      instance.unmount()
      instance.cleanup()
    },
  }
}

test("uncontrolled tab identity survives reorder, removal and an empty interval", async () => {
  const view = harness(["a", "b", "c"], "b")
  try {
    await view.render(["c", "a", "b"])
    expect(view.text()).toContain("body-b")
    await view.render(["a"])
    expect(view.text()).toContain("body-a")
    await view.render([])
    await view.key("\x1b[C")
    expect(view.errors).toEqual([])
    await view.render(["x", "y"])
    expect(view.text()).toContain("body-x")
    await view.key("\x1b[C")
    expect(view.text()).toContain("body-y")
  } finally {
    view.close()
  }
})

test("removing the selected final tab keeps the remaining tab usable", async () => {
  const view = harness(["a", "b"])
  try {
    await view.render(["a"])
    expect(view.text()).toContain("body-a")
    expect(view.errors).toEqual([])
  } finally {
    view.close()
  }
})

test("empty tab lists can receive their first children later", async () => {
  const view = harness([])
  try {
    await view.render(["first"])
    expect(view.text()).toContain("body-first")
    expect(view.errors).toEqual([])
  } finally {
    view.close()
  }
})

test("controlled tabs notify once and wait for their parent's selected value", async () => {
  const changes: string[] = []
  const view = harness(["a", "b"], "a", { selectedTab: "a", onTabChange: (id) => changes.push(id) })
  try {
    await view.key("\x1b[C")
    expect(changes).toEqual(["b"])
    expect(view.text()).toContain("body-a")
    await view.render(["a", "b"], "b")
    expect(view.text()).toContain("body-b")
    await view.render(["a"], "b")
    expect(view.text()).toContain("body-a")
    expect(changes).toEqual(["b"])
  } finally {
    view.close()
  }
})

test("an empty string remains a usable explicit tab ID", async () => {
  const changes: string[] = []
  const view = harness(["a", ""], "a", { selectedTab: "a", onTabChange: (id) => changes.push(id) })
  try {
    await view.key("\x1b[C")
    expect(changes).toEqual([""])
    await view.render(["a", ""], "")
    expect(view.text()).not.toContain("body-a")
    expect(view.text()).toContain("body-")
  } finally {
    view.close()
  }
})
