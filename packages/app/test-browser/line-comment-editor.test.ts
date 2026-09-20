import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { fileURLToPath, pathToFileURL } from "node:url"
import path from "node:path"
import { createComponent } from "solid-js"
import { render } from "solid-js/web"
import { build } from "vite"
import solid from "vite-plugin-solid"

let directory: string
let comment: typeof import("@opencode-ai/ui/v2/line-comment-v2")

beforeAll(async () => {
  directory = await mkdtemp(fileURLToPath(new URL("./.comment-", import.meta.url)))
  await build({
    configFile: false,
    logLevel: "silent",
    plugins: [solid({ hot: false, dev: false })],
    build: {
      outDir: directory,
      minify: false,
      lib: {
        entry: fileURLToPath(new URL("../../ui/src/v2/components/line-comment-v2.tsx", import.meta.url)),
        formats: ["es"],
        fileName: () => "comment.js",
      },
      rollupOptions: { external: ["solid-js", "solid-js/store", "solid-js/web", "@kobalte/core/button"] },
    },
  })
  comment = await import(pathToFileURL(path.join(directory, "comment.js")).href)
}, 30000)

afterAll(async () => {
  if (!directory) return
  const parent = fileURLToPath(new URL(".", import.meta.url))
  if (path.dirname(directory) !== path.resolve(parent) || !path.basename(directory).startsWith(".comment-")) {
    throw new Error("Refusing to remove a directory outside the comment test fixture")
  }
  await rm(directory, { recursive: true, force: true })
})

function mount(value = "  中文批注  ") {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const submissions: string[] = []
  const cancellations: boolean[] = []
  const dispose = render(
    () =>
      createComponent(comment.LineCommentEditorV2, {
        value,
        onInput: () => {},
        onSubmit: (value) => submissions.push(value),
        onCancel: () => cancellations.push(true),
        selection: "Line 1",
        autofocus: false,
      }),
    container,
  )
  const textarea = container.querySelector("textarea")
  if (!textarea) throw new Error("Comment editor was not mounted")
  return {
    textarea,
    submissions,
    cancellations,
    dispose: () => {
      dispose()
      container.remove()
    },
  }
}

test.each([
  { key: "Enter", isComposing: true },
  { key: "Escape", isComposing: true },
  { key: "Enter", keyCode: 229 },
])("IME key %j does not submit or cancel a comment", (input) => {
  const state = mount()
  try {
    const event = new KeyboardEvent("keydown", { ...input, bubbles: true, cancelable: true })
    state.textarea.dispatchEvent(event)
    expect(state.submissions).toEqual([])
    expect(state.cancellations).toEqual([])
    expect(event.defaultPrevented).toBe(false)
  } finally {
    state.dispose()
  }
})

test("Enter submits, Shift+Enter inserts a line, and Escape cancels outside composition", () => {
  const state = mount()
  try {
    const newline = new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true })
    state.textarea.dispatchEvent(newline)
    expect(newline.defaultPrevented).toBe(false)
    expect(state.submissions).toEqual([])
    state.textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))
    expect(state.submissions).toEqual(["中文批注"])
    state.textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))
    expect(state.cancellations).toEqual([true])
  } finally {
    state.dispose()
  }
})
