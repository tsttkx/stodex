import { expect, test } from "bun:test"
import React, { useState } from "react"
import { PassThrough } from "node:stream"
import { instances, ModalContext, renderSync, ThemeProvider } from "@anthropic/ink"
import type { Frame } from "../../ink/src/core/frame"
import type { DOMNode } from "../../ink/src/core/dom"
import { cellAt } from "../../ink/src/core/screen"
import reconciler from "../../ink/src/core/reconciler"
import { SkillsPanel } from "../src-ink/skills-panel"
import type { SkillInfo } from "../src-ink/state"
import { createClaudeCommandCatalog } from "../src-ink/claude-command-catalog"

const skills: SkillInfo[] = ["docx", "pdf", "pptx", "xlsx"].map((name, i) => ({
  name,
  description: `${name} files `.repeat((i + 1) * 10),
  content: `# ${name}`,
  location: `D:\\project\\.stodex\\skills\\${name}\\SKILL.md`,
}))

function harness(input = skills, options: {
  columns?: number
  rows?: number
  modal?: boolean
  save?: (name: string, mode: NonNullable<SkillInfo["mode"]>) => Promise<void>
} = {}) {
  const stdout = Object.assign(new PassThrough(), { columns: options.columns ?? 100, rows: options.rows ?? 24, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin })
  stdout.resume()
  const saves: Array<{ name: string; mode: NonNullable<SkillInfo["mode"]> }> = []
  const result = { closed: false, frames: 0 }
  function Panel() {
    const [items, setItems] = useState(input)
    return <SkillsPanel skills={items} configDirectory="C:\\config" directory="D:\\project" onDone={() => { result.closed = true }} onModeChange={async (name, mode) => {
      saves.push({ name, mode })
      await options.save?.(name, mode)
      setItems((current) => current.map((skill) => skill.name === name ? { ...skill, mode } : skill))
    }} />
  }
  const instance = renderSync(<ThemeProvider initialState="dark">
    {options.modal ? <ModalContext.Provider value={{ rows: stdout.rows, columns: stdout.columns, scrollRef: null }}><Panel /></ModalContext.Provider> : <Panel />}
  </ThemeProvider>, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
    onFrame: () => { result.frames++ },
  })
  const ink = instances.get(stdout as unknown as NodeJS.WriteStream)!
  ink.setAltScreenActive(true)
  reconciler.flushPassiveEffects()
  const rows = () => {
    const screen = (ink as unknown as { frontFrame: Frame }).frontFrame.screen
    return Array.from({ length: screen.height }, (_, row) => Array.from({ length: screen.width }, (_, col) => cellAt(screen, col, row)?.char ?? "").join(""))
  }
  function searchBox(node: DOMNode): DOMNode | undefined {
    if (node.style.borderStyle === "round") return node
    if (node.nodeName !== "#text") return node.childNodes.map(searchBox).find((child) => child !== undefined)
  }
  return {
    rows, saves, result, stdout, stdin,
    text: () => rows().join("\n"),
    // Read the committed border state because headless runs may omit ANSI styles.
    searchFocused: () => searchBox((ink as unknown as { rootNode: DOMNode }).rootNode)?.style.borderDimColor === false,
    async key(value: string, check?: () => boolean) {
      reconciler.flushPassiveEffects()
      const previous = result.frames
      stdin.write(value)
      await waitFor(check ?? (() => result.frames !== previous || result.closed), () => rows().join("\n"))
    },
    cleanup() { instance.unmount(); instance.cleanup() },
  }
}

async function waitFor(check: () => boolean, output: () => string) {
  const deadline = Date.now() + 5000
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(output())
    await Bun.sleep(10)
  }
}

test("skills is the only manager command without a skill alias", () => {
  const commands = createClaudeCommandCatalog([{ name: "skills", run: () => {} }])
  expect(commands.find((item) => item.name === "skills")).toBeDefined()
  expect(commands.some((item) => item.name === "skill" || item.aliases?.includes("skill"))).toBe(false)
})

test("cycles all four modes with Enter and Space while preserving columns and other rows", async () => {
  const view = harness()
  try {
    await waitFor(() => view.text().includes("docx"), view.text)
    const nameColumn = view.rows().find((line) => line.includes("docx"))!.indexOf("docx")
    for (const mode of ["name-only", "user-only", "off", "on"] as const) {
      await view.key(mode === "user-only" ? " " : "\r", () => view.saves.at(-1)?.mode === mode && view.rows().some((line) => line.includes(` ${mode} `) && line.includes("docx")))
      expect(view.rows().find((line) => line.includes("docx"))!.indexOf("docx")).toBe(nameColumn)
      expect(view.text().match(/❯/g)).toHaveLength(1)
      expect(view.rows().find((line) => line.includes("pdf"))).toMatch(/✔ on\s+pdf/)
    }
    expect(view.saves.map((item) => item.name)).toEqual(["docx", "docx", "docx", "docx"])
  } finally { view.cleanup() }
})

test("search consumes letters and spaces; Enter returns to list before toggling", async () => {
  const view = harness()
  try {
    await waitFor(() => view.text().includes("docx"), view.text)
    await view.key("/")
    await view.key("pptx", () => view.text().includes("1/4 skills"))
    expect(view.saves).toEqual([])
    await view.key("\r")
    await view.key(" ", () => view.saves.at(-1)?.name === "pptx")
    expect(view.saves.at(-1)?.mode).toBe("name-only")
    await view.key("\u001b", () => view.result.closed)
  } finally { view.cleanup() }
})

test("sorting retains the selected skill and only changes ordering", async () => {
  const view = harness()
  try {
    await waitFor(() => view.text().includes("docx"), view.text)
    await view.key("t", () => view.text().includes("tokens ↓"))
    expect(view.rows().find((line) => line.includes("❯"))).toContain("docx")
    expect(view.text().indexOf("xlsx")).toBeLessThan(view.text().indexOf("docx"))
    await view.key("\r", () => view.saves.length === 1)
    expect(view.saves[0]?.name).toBe("docx")
  } finally { view.cleanup() }
})

test.each([100, 40])("long skill lists scroll through every item at %s columns without duplicate carets", async (columns) => {
  const view = harness(Array.from({ length: 45 }, (_, i) => ({ ...skills[0]!, name: `skill-${String(i).padStart(2, "0")}` })), { columns, rows: 16 })
  try {
    await waitFor(() => view.text().includes("skill-00"), view.text)
    for (let i = 1; i < 45; i++) {
      await view.key("\u001b[B", () => view.rows().some((line) => line.includes("❯") && line.includes(`skill-${String(i).padStart(2, "0")}`)))
      expect(view.text().match(/❯/g)).toHaveLength(1)
    }
    await view.key("\r", () => view.saves.length === 1)
    expect(view.saves[0]?.name).toBe("skill-44")
    expect(view.rows().filter((line) => line.trim()).length).toBeLessThanOrEqual(16)
  } finally { view.cleanup() }
}, 20000)

test("saves rapid changes in order without blocking navigation", async () => {
  const first = Promise.withResolvers<void>()
  const view = harness(skills, { save: () => first.promise })
  try {
    await waitFor(() => view.text().includes("docx"), view.text)
    await view.key("\r", () => view.text().includes("name-only"))
    await view.key("\r", () => view.text().includes("user-only"))
    await view.key("\r", () => view.rows().some((line) => line.includes("off") && line.includes("docx")))
    await view.key("\u001b[B", () => view.rows().some((line) => line.includes("❯") && line.includes("pdf")))
    expect(view.saves).toHaveLength(1)
    first.resolve()
    await waitFor(() => view.saves.length === 3, view.text)
    expect(view.saves.map((item) => item.mode)).toEqual(["name-only", "user-only", "off"])
  } finally { first.resolve(); view.cleanup() }
})

test("save errors restore the original mode and leave the panel usable", async () => {
  const view = harness(skills, { save: async () => { throw new Error("Save failed") } })
  try {
    await waitFor(() => view.text().includes("docx"), view.text)
    await view.key("\r", () => view.text().includes("Save failed"))
    expect(view.rows().find((line) => line.includes("docx"))).toMatch(/✔ on\s+docx/)
    await view.key("\u001b[B", () => view.rows().some((line) => line.includes("❯") && line.includes("pdf")))
  } finally { view.cleanup() }
})

test("empty search results cannot toggle the former selection", async () => {
  const view = harness()
  try {
    await waitFor(() => view.text().includes("docx"), view.text)
    expect(view.searchFocused()).toBe(false)
    await view.key("/", view.searchFocused)
    await view.key("missing", () => view.text().includes("No matching skills"))
    // A repaint may precede parsing the buffered Esc. Wait for the search
    // field to lose focus before sending Enter, so it cannot become Alt+Enter.
    await view.key("\u001b", () => !view.searchFocused())
    view.stdin.write("\r")
    // An empty-list Enter produces no frame; wait for stdin to consume it.
    await waitFor(() => view.stdin.readableLength === 0, view.text)
    expect(view.saves).toEqual([])
    await view.key("\u001b", () => view.result.closed)
    expect(view.saves).toEqual([])
    expect(view.text()).not.toContain("❯")
  } finally { view.cleanup() }
})

test("modal rendering contributes no extra top divider", async () => {
  const view = harness(skills, { modal: true })
  try {
    await waitFor(() => view.text().includes("docx"), view.text)
    expect(view.rows().some((line) => /─{5}/.test(line) && !line.includes("╭") && !line.includes("╰"))).toBe(false)
  } finally { view.cleanup() }
})
