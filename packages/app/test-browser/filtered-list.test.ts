import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { useFilteredList } from "@opencode-ai/ui/hooks"

test.each([false, true])("filtered list retains the current item after loading (async=%j)", async (async) => {
  const selected: string[] = []
  const state = createRoot((dispose) => ({
    dispose,
    list: useFilteredList({
      items: async ? () => Promise.resolve(["model-a", "model-b"]) : ["model-a", "model-b"],
      key: (item) => item,
      current: "model-b",
      sortBy: (a, b) => a.localeCompare(b),
      onSelect: (item) => item && selected.push(item),
    }),
  }))
  try {
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(state.list.active()).toBe("model-b")
    state.list.onKeyDown(new KeyboardEvent("keydown", { key: "Enter" }))
    expect(selected).toEqual(["model-b"])
    state.list.onInput("model")
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(state.list.active()).toBe("model-a")
    state.list.clear()
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(state.list.active()).toBe("model-b")
  } finally {
    state.dispose()
  }
})

test.each([false, true])(
  "filtered list handles absent current items and explicit no selection (%j)",
  async (noInitialSelection) => {
    const state = createRoot((dispose) => ({
      dispose,
      list: useFilteredList({
        items: ["first", "second"],
        key: (item) => item,
        current: "missing",
        noInitialSelection,
      }),
    }))
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      expect(state.list.active()).toBe(noInitialSelection ? "" : "first")
      state.list.onInput("absent")
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      expect(state.list.flat()).toEqual([])
      expect(state.list.active()).toBe("")
    } finally {
      state.dispose()
    }
  },
)
