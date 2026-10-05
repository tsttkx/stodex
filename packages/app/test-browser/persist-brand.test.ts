import { beforeAll, beforeEach, expect, mock, test } from "bun:test"
import { createRoot } from "solid-js"
import { createStore } from "solid-js/store"

let persist: typeof import("../src/utils/persist")

beforeAll(async () => {
  mock.module("@/context/platform", () => ({ usePlatform: () => ({ platform: "web" }) }))
  persist = await import("../src/utils/persist")
})

beforeEach(() => localStorage.clear())

test.each(["global", "workspace", "draft"])("migrates old %s storage without changing user content", kind => {
  const target = kind === "global" ? persist.Persist.global("renamed") : kind === "workspace" ? persist.Persist.workspace("D:/project", "renamed") : persist.Persist.draft("draft-id", "renamed")
  const current = `${target.storage}:${target.key}`
  const legacy = current.replace(/^stodex\./, "opencode.")
  localStorage.setItem(legacy, JSON.stringify({ text: "opencode is part of my draft" }))
  createRoot(dispose => {
    const [state] = persist.persisted(target, createStore({ text: "" }))
    expect(state.text).toBe("opencode is part of my draft")
    expect(localStorage.getItem(current)).toBe(JSON.stringify({ text: "opencode is part of my draft" }))
    expect(localStorage.getItem(legacy)).toBeNull()
    dispose()
  })
})

test("new storage wins and deletion removes both names to prevent resurrection", () => {
  const target = persist.Persist.global("rename-precedence")
  localStorage.setItem(`opencode.global.dat:${target.key}`, '{"text":"old"}')
  localStorage.setItem(`stodex.global.dat:${target.key}`, '{"text":"new"}')
  createRoot(dispose => {
    const [state] = persist.persisted(target, createStore({ text: "" }))
    expect(state.text).toBe("new")
    persist.removePersisted(target)
    expect(localStorage.getItem(`stodex.global.dat:${target.key}`)).toBeNull()
    expect(localStorage.getItem(`opencode.global.dat:${target.key}`)).toBeNull()
    dispose()
  })
})

test("failed rename migration retains the old draft", () => {
  const target = { storage: "stodex.rename-quota", key: "draft" }
  const storage = localStorage
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
  if (!descriptor) throw new Error("Browser storage is not installed")
  const failed: string[] = []
  localStorage.setItem("opencode.rename-quota:draft", '{"text":"unsaved"}')
  // HappyDOM binds Storage methods, so inject failure at the storage boundary.
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    get length() { return storage.length },
    clear: () => storage.clear(),
    key: (index: number) => storage.key(index),
    getItem: (key: string) => storage.getItem(key),
    removeItem: (key: string) => storage.removeItem(key),
    setItem: (key: string, value: string) => {
      if (key.startsWith("stodex.rename-quota:")) {
        failed.push(key)
        throw new DOMException("quota", "QuotaExceededError")
      }
      storage.setItem(key, value)
    },
  } satisfies Storage })
  try {
    createRoot(dispose => {
      const [state] = persist.persisted(target, createStore({ text: "" }))
      expect(state.text).toBe("unsaved")
      expect(failed.length).toBeGreaterThan(0)
      expect(localStorage.getItem("opencode.rename-quota:draft")).toBe('{"text":"unsaved"}')
      dispose()
    })
  } finally {
    Object.defineProperty(globalThis, "localStorage", descriptor)
  }
})
