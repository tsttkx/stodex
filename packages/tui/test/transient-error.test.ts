import { expect, test } from "bun:test"
import type { AppState } from "../src-ink/state"
import { adaptSessionMessages } from "../src-ink/state"
import { createStore } from "../src-ink/store"
import {
  captureTransientError,
  clearTransientError,
  clearTransientProviderError,
  footerError,
  isTransientErrorSession,
  setTransientErrorView,
} from "../src-ink/transient-error"

test("a provider failure leaves the fixed footer when the same error reaches the transcript", () => {
  const cause = 'Provider request failed with HTTP 400: {"request_id":"first","message":"No tool output found"}'
  const notice = "RequestExecutor.execute: " + cause
  const prompt = { type: "user" as const, id: "user", text: "Continue", time: { created: 1 } }
  const failed = { type: "assistant" as const, id: "failed", agent: "general", model: { providerID: "test", id: "test" },
    content: [], time: { created: 2, completed: 3 }, error: { type: "unknown" as const, message: cause } }
  const history = adaptSessionMessages([prompt, failed], undefined)
  expect(footerError(notice, undefined)).toBe(notice)
  expect(footerError(notice, history.slice(0, 1))).toBe(notice)
  expect(footerError(notice, history)).toBeUndefined()
  expect(footerError(cause, history)).toBeUndefined()
  const other = notice.replace("first", "second")
  expect(footerError(other, history)).toBe(other)
  expect(footerError("Failed to load history", history)).toBe("Failed to load history")
  expect(footerError(notice, adaptSessionMessages([prompt, failed, { ...prompt, id: "retry" }], undefined))).toBe(notice)
})

test("a new provider step clears only its visible session's transport notice and preserves the recorded failure", () => {
  const cause = "Failed to read codemao/openai-responses stream: The socket connection was closed unexpectedly."
  const notice = "HttpTransport.frames: " + cause
  const history = adaptSessionMessages([{ type: "assistant", id: "failed", sessionID: "main", agent: "general",
    model: { providerID: "codemao", id: "gpt-6-astra" }, content: [], time: { created: 1, completed: 2 },
    error: { type: "unknown", message: cause } }], undefined)
  const store = createStore({ sessionID: "main", messages: { main: history } } as unknown as AppState)
  captureTransientError(store).set(notice)
  expect(footerError(notice, [])).toBe(notice)
  expect(footerError(notice, history)).toBeUndefined()
  clearTransientProviderError(store, "child")
  expect(store.getState().error).toBe(notice)
  clearTransientProviderError(store, "main")
  expect(store.getState().error).toBeUndefined()
  expect(store.getState().messages.main).toBe(history)
  captureTransientError(store).set("Failed to save configuration")
  clearTransientProviderError(store, "main")
  expect(store.getState().error).toBe("Failed to save configuration")
})

test("capturing and clearing empty transient scopes do not notify the UI", () => {
  const initial = { sessionID: undefined, error: undefined } as AppState
  const store = createStore(initial)
  let updates = 0
  store.subscribe(() => {
    updates++
  })
  const previous = captureTransientError(store)
  for (let index = 0; index < 100; index++) {
    captureTransientError(store).clear()
    clearTransientError(store)
  }
  expect(previous.isCurrent()).toBe(false)
  expect(store.getState()).toBe(initial)
  expect(updates).toBe(0)
  previous.set(new Error("Late failure from the previous blank view"))
  previous.clear()
  expect(store.getState()).toBe(initial)
  expect(updates).toBe(0)
})

test("a recovered operation clears only the error it owns", () => {
  const store = createStore({ error: undefined } as AppState)
  const background = captureTransientError(store)
  const provider = captureTransientError(store)
  background.set(new Error("Shell polling unavailable"))
  provider.set({ message: "Provider unavailable" })
  background.clear()
  expect(store.getState().error).toBe("Provider unavailable")
  provider.clear()
  expect(store.getState().error).toBeUndefined()
  background.set("Shell polling unavailable again")
  background.clear()
  expect(store.getState().error).toBeUndefined()
})

test("an empty successful operation does not dismiss an existing error", () => {
  const store = createStore({ error: "Existing provider error" } as AppState)
  const initial = store.getState()
  let updates = 0
  store.subscribe(() => {
    updates++
  })
  captureTransientError(store).clear()
  expect(store.getState()).toBe(initial)
  expect(updates).toBe(0)
})

test("a new interaction invalidates both late failures and late recovery from the old interaction", () => {
  const store = createStore({ sessionID: "same-session", error: undefined } as AppState)
  const old = captureTransientError(store)
  old.set("Old request failed")
  clearTransientError(store)
  const current = captureTransientError(store)
  current.set("Current request failed", "Request: ")
  old.set("Late failure")
  old.clear()
  expect(old.isCurrent()).toBe(false)
  expect(current.isCurrent()).toBe(true)
  expect(store.getState().error).toBe("Request: Current request failed")
})

test("scope changes preserve historical messages and remain isolated between stores", () => {
  const history = { session: [{ info: { error: { message: "Historical provider failure" } }, parts: [] }] }
  const first = createStore({ error: undefined, messages: history } as unknown as AppState)
  const second = createStore({ error: undefined } as AppState)
  const previous = captureTransientError(first)
  const other = captureTransientError(second)
  previous.set("Temporary error")
  clearTransientError(first)
  expect(first.getState().messages).toBe(history)
  expect(first.getState().messages.session[0].info).toEqual({ error: { message: "Historical provider failure" } })
  expect(other.isCurrent()).toBe(true)
  other.set(new Error("Other session error"), "Read failed: ")
  expect(second.getState().error).toBe("Read failed: Other session error")
  expect(first.getState().error).toBeUndefined()
})

test("Agent view scopes filter session errors and invalidate callbacks when returning to Main", () => {
  const store = createStore({ sessionID: "parent", error: undefined } as AppState)
  const parent = captureTransientError(store)
  let updates = 0
  store.subscribe(() => {
    updates++
  })
  setTransientErrorView(store, "child")
  expect(updates).toBe(0)
  expect(isTransientErrorSession(store, "parent")).toBe(false)
  expect(isTransientErrorSession(store, "child")).toBe(true)
  expect(parent.isCurrent()).toBe(false)
  const child = captureTransientError(store)
  child.set("Child read failed")
  setTransientErrorView(store)
  expect(store.getState().error).toBeUndefined()
  expect(isTransientErrorSession(store, "parent")).toBe(true)
  expect(isTransientErrorSession(store, "child")).toBe(false)
  child.set("Late child failure")
  expect(store.getState().error).toBeUndefined()
})

test("blank Main views reject session errors and view ownership stays local to each store", () => {
  const first = createStore({ sessionID: undefined, error: undefined } as AppState)
  const second = createStore({ sessionID: "second-parent", error: undefined } as AppState)
  setTransientErrorView(first, "first-child")
  expect(isTransientErrorSession(first, "first-child")).toBe(true)
  expect(isTransientErrorSession(second, "first-child")).toBe(false)
  expect(isTransientErrorSession(second, "second-parent")).toBe(true)
  setTransientErrorView(first)
  expect(isTransientErrorSession(first, "first-child")).toBe(false)
  expect(isTransientErrorSession(first, "second-parent")).toBe(false)
})
