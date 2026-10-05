import { beforeAll, expect, mock, test } from "bun:test"
import { createMemo, createRoot } from "solid-js"
import { ServerScope } from "../src/utils/server-scope"

let views: typeof import("../src/context/file/view-cache")
let persist: typeof import("../src/utils/persist")

beforeAll(async () => {
  mock.module("@/context/platform", () => ({ usePlatform: () => ({ platform: "web" }) }))
  views = await import("../src/context/file/view-cache")
  persist = await import("../src/utils/persist")
})

test.each(["constructor", "__proto__", "toString"])("file view persists prototype-named file %s", (name) => {
  const inherited = Reflect.get({}, name)
  const descriptor = Object.getOwnPropertyDescriptor(inherited, "scrollTop")
  const directory = `/file-view-${crypto.randomUUID()}`
  const target = persist.Persist.workspace(directory, "file-view")
  const state = createRoot((dispose) => {
    const cache = views.createFileViewCache(ServerScope.local)
    const view = cache.load(directory, undefined)
    return {
      dispose,
      cache,
      scroll: createMemo(() => view.scrollTop(name)),
      selection: createMemo(() => view.selectedLines(name)),
    }
  })
  try {
    const view = state.cache.load(directory, undefined)
    view.setScrollTop(name, 42)
    view.setScrollLeft(name, 7)
    view.setSelectedLines(name, { start: 8, end: 3, side: "additions" })
    expect(view.scrollTop(name)).toBe(42)
    expect(state.scroll()).toBe(42)
    expect(state.selection()).toMatchObject({ start: 3, end: 8 })
    view.setScrollTop(name, 43)
    expect(state.scroll()).toBe(43)
    view.setScrollTop(name, 42)
    const saved = JSON.parse(localStorage.getItem(`${target.storage}:${target.key}`)!)
    expect(Object.hasOwn(saved.file, name)).toBe(true)
    expect(saved.file[name].scrollTop).toBe(42)
    expect(saved.file[name].scrollLeft).toBe(7)
    expect(saved.file[name].selectedLines).toMatchObject({ start: 3, end: 8, side: "additions" })
    state.cache.clear()
    const restored = state.cache.load(directory, undefined)
    expect(restored.scrollTop(name)).toBe(42)
    expect(restored.scrollLeft(name)).toBe(7)
    expect(restored.selectedLines(name)).toMatchObject({ start: 3, end: 8 })
  } finally {
    state.cache.clear()
    state.dispose()
    persist.removePersisted(target)
    if (descriptor) Object.defineProperty(inherited, "scrollTop", descriptor)
    if (!descriptor) Reflect.deleteProperty(inherited, "scrollTop")
  }
})
