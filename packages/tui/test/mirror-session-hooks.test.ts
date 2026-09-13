import { expect, test } from "bun:test"
import { getDefaultAppState } from "../src-ccb/state/AppStateStore"
import type { AppState } from "../src-ccb/state/AppStateStore"
import type { Message } from "../src-ccb/types/message"
import { registerSkillHooks } from "../src-ccb/utils/hooks/registerSkillHooks"
import {
  addFunctionHook,
  addSessionHook,
  clearSessionHooks,
  getSessionFunctionHooks,
  getSessionHookCallback,
  getSessionHooks,
  removeFunctionHook,
  removeSessionHook,
} from "../src-ccb/utils/hooks/sessionHooks"

test("mirror session hooks preserve session isolation and their own state and message contracts", async () => {
  const state = getDefaultAppState()
  state.footerSelection = "bg_agent"
  const update = (apply: (previous: AppState) => AppState) => {
    expect(apply(state)).toBe(state)
  }
  const command = { type: "command", command: "local-hook", timeout: 10 } as const
  const completed: string[] = []
  addSessionHook(
    update,
    "one",
    "PostToolUse",
    "Read",
    command,
    (_hook, result) => {
      if (result.permissionRequestResult?.behavior === "allow") {
        completed.push(result.permissionRequestResult.updatedPermissions?.[0]?.type ?? "")
      }
    },
    "/skills/review",
  )
  addSessionHook(update, "two", "PostToolUse", "Write", command)
  const messages: Message[] = [
    { type: "user", uuid: "00000000-0000-0000-0000-000000000001", message: { content: "evidence" } },
  ]
  const signal = new AbortController().signal
  const id = addFunctionHook(
    update,
    "one",
    "Stop",
    "",
    (input, receivedSignal) => {
      expect(input).toBe(messages)
      expect(receivedSignal).toBe(signal)
      return false
    },
    "Evidence is required",
    { id: "evidence-check", timeout: 20 },
  )

  expect(getSessionHooks(state, "one").get("PostToolUse")).toEqual([
    { matcher: "Read", hooks: [command], skillRoot: "/skills/review" },
  ])
  expect(getSessionHooks(state, "one").get("Stop")?.[0]?.hooks).toEqual([])
  expect(getSessionHooks(state, "missing").size).toBe(0)
  const check = getSessionFunctionHooks(state, "one", "Stop").get("Stop")?.[0]?.hooks[0]
  if (!check) throw new Error("Expected the registered function hook")
  expect(check.errorMessage).toBe("Evidence is required")
  expect(await check.callback(messages, signal)).toBe(false)
  const callback = getSessionHookCallback(state, "one", "PostToolUse", "Read", command)
  if (!callback?.onHookSuccess) throw new Error("Expected the completion callback")
  callback.onHookSuccess(command, {
    permissionRequestResult: {
      behavior: "allow",
      updatedPermissions: [{ type: "setMode", mode: "auto", destination: "session" }],
    },
  })
  expect(completed).toEqual(["setMode"])
  removeFunctionHook(update, "one", "Stop", id)
  expect(getSessionFunctionHooks(state, "one").size).toBe(0)
  removeSessionHook(update, "one", "PostToolUse", command)
  expect(getSessionHooks(state, "one").size).toBe(0)
  expect(getSessionHooks(state, "two").get("PostToolUse")?.[0]?.matcher).toBe("Write")
  clearSessionHooks(update, "one")
  expect(state.sessionHooks.has("one")).toBe(false)
  expect(state.sessionHooks.has("two")).toBe(true)
  expect(state.footerSelection).toBe("bg_agent")
})

test("mirror skill commands register once hooks in the native host session", async () => {
  const nativeState = await import("../src-claude/state/AppStateStore")
  const nativeHooks = await import("../src-claude/utils/hooks/sessionHooks")
  const state = nativeState.getDefaultAppState()
  const update = (apply: (previous: typeof state) => typeof state) => {
    expect(apply(state)).toBe(state)
  }
  const once = { type: "command", command: "first-read", once: true } as const
  const persistent = { type: "command", command: "every-read" } as const
  registerSkillHooks(
    update,
    "host",
    { PostToolUse: [{ matcher: "Read", hooks: [once, persistent] }] },
    "review",
    "/skills/review",
  )
  registerSkillHooks(update, "other", { PostToolUse: [{ matcher: "Read", hooks: [once] }] }, "review", "/skills/review")
  expect(nativeHooks.getSessionHooks(state, "host", "PostToolUse").get("PostToolUse")).toEqual([
    { matcher: "Read", hooks: [once, persistent], skillRoot: "/skills/review" },
  ])
  const callback = nativeHooks.getSessionHookCallback(state, "host", "PostToolUse", "Read", once)
  if (!callback?.onHookSuccess) throw new Error("Expected the once-hook completion callback")
  callback.onHookSuccess(once, {})
  expect(nativeHooks.getSessionHooks(state, "host", "PostToolUse").get("PostToolUse")?.[0]?.hooks).toEqual([persistent])
  expect(nativeHooks.getSessionHooks(state, "other", "PostToolUse").get("PostToolUse")?.[0]?.hooks).toEqual([once])
})

test("mirror skill registration keeps its caller store and removes once hooks only from that session", async () => {
  const nativeState = await import("../src-claude/state/AppStateStore")
  const nativeHooks = await import("../src-claude/utils/hooks/sessionHooks")
  const host = nativeState.getDefaultAppState()
  const copied = getDefaultAppState()
  copied.footerSelection = "bg_agent"
  const update = (apply: (previous: AppState) => AppState) => {
    expect(apply(copied)).toBe(copied)
  }
  const once = { type: "command", command: "registered-read", once: true } as const
  const persistent = { type: "command", command: "persistent-read" } as const
  registerSkillHooks(update, "shared-id", { PostToolUse: [{ matcher: "Read", hooks: [once, persistent] }] }, "review")
  registerSkillHooks(update, "other", { PostToolUse: [{ matcher: "Read", hooks: [once] }] }, "review")
  expect(getSessionHooks(copied, "shared-id").get("PostToolUse")?.[0]?.hooks).toEqual([once, persistent])
  expect(nativeHooks.getSessionHooks(host, "shared-id").size).toBe(0)
  const callback = getSessionHookCallback(copied, "shared-id", "PostToolUse", "Read", once)
  if (!callback?.onHookSuccess) throw new Error("Expected the copied once-hook completion callback")
  callback.onHookSuccess(once, {})
  expect(getSessionHooks(copied, "shared-id").get("PostToolUse")?.[0]?.hooks).toEqual([persistent])
  expect(getSessionHooks(copied, "other").get("PostToolUse")?.[0]?.hooks).toEqual([once])
  expect(copied.footerSelection).toBe("bg_agent")
  expect(host.sessionHooks.size).toBe(0)
})
