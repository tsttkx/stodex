import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { createInlineEditorController } from "../src/pages/layout/inline-editor"

test.each(["Enter", "Escape"])("inline rename preserves composition on %s", (key) => {
  const state = createRoot((dispose) => ({ dispose, editor: createInlineEditorController() }))
  const saved: string[] = []
  try {
    state.editor.openEditor("project", "输入中的项目名")
    const composing = new KeyboardEvent("keydown", { key, isComposing: true, cancelable: true })
    state.editor.editorKeyDown(composing, (value) => saved.push(value))
    expect(saved).toEqual([])
    expect(state.editor.editorOpen("project")).toBe(true)
    expect(composing.defaultPrevented).toBe(false)

    const finished = new KeyboardEvent("keydown", { key, cancelable: true })
    state.editor.editorKeyDown(finished, (value) => saved.push(value))
    expect(saved).toEqual(key === "Enter" ? ["输入中的项目名"] : [])
    expect(state.editor.editorOpen("project")).toBe(false)
    expect(finished.defaultPrevented).toBe(true)
  } finally {
    state.dispose()
  }
})
