import { expect, test } from "bun:test"
import { clearReadyWatcher, createReadyWatcher, notifyShadowReady } from "@opencode-ai/session-ui/pierre/file-runtime"

const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
const mutations = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

test.each([0, 2])(
  "clearing a ready viewer cancels its pending notification (%i settle frames)",
  async (settleFrames) => {
    const container = document.createElement("div")
    const root = container.attachShadow({ mode: "open" })
    const state = createReadyWatcher()
    const calls: string[] = []
    try {
      notifyShadowReady({
        state,
        container,
        getRoot: () => root,
        isReady: () => true,
        settleFrames,
        onReady: () => calls.push("ready"),
      })
      if (settleFrames) await frame()
      clearReadyWatcher(state)
      await frame()
      await frame()
      await frame()
      expect(calls).toEqual([])
    } finally {
      clearReadyWatcher(state)
    }
  },
)

test("a newly attached ready root notifies once and releases its container observer", async () => {
  const container = document.createElement("div")
  const state = createReadyWatcher()
  const calls: string[] = []
  try {
    notifyShadowReady({
      state,
      container,
      getRoot: () => container.firstElementChild?.shadowRoot ?? undefined,
      isReady: (root) => root.querySelector("[data-line]") !== null,
      onReady: () => calls.push("ready"),
    })
    const host = document.createElement("div")
    host.attachShadow({ mode: "open" }).innerHTML = "<span data-line>ready</span>"
    container.appendChild(host)
    await mutations()
    await frame()
    expect(calls).toEqual(["ready"])
    container.appendChild(document.createElement("div"))
    await mutations()
    await frame()
    expect(calls).toEqual(["ready"])
    expect(state.observer).toBeUndefined()
  } finally {
    clearReadyWatcher(state)
  }
})

test("waiting for shadow content settles once and replacement invalidates the older render", async () => {
  const container = document.createElement("div")
  const root = container.attachShadow({ mode: "open" })
  const state = createReadyWatcher()
  const calls: string[] = []
  try {
    notifyShadowReady({
      state,
      container,
      getRoot: () => root,
      isReady: () => true,
      settleFrames: 2,
      onReady: () => calls.push("old"),
    })
    notifyShadowReady({
      state,
      container,
      getRoot: () => root,
      isReady: (root) => root.childNodes.length > 0,
      settleFrames: 1,
      onReady: () => calls.push("new"),
    })
    root.appendChild(document.createElement("span"))
    await mutations()
    await frame()
    await frame()
    await frame()
    expect(calls).toEqual(["new"])
    expect(state.observer).toBeUndefined()
  } finally {
    clearReadyWatcher(state)
  }
})
