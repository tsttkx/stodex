import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { renderSync, Text } from "@anthropic/ink"
import React from "react"
import { adaptSessionMessages, mergeSessionHistory, AppStoreContext, useAppState } from "../src-ink/state"
import type { AppState } from "../src-ink/state"
import type { SessionMessage } from "@opencode-ai/sdk/v2"
import { createStore } from "../src-ink/store"

test.each([
  "Instructions from: C:\\Users\\PC\\.config\\stodex\\projects\\D--ts4\\memory\\MEMORY.md\n# Memory Index\n- Saved preference",
  "These instructions replace all previously loaded ambient instructions.\n\nUpdated memory",
  "Previously loaded instructions no longer apply.",
])("internal context updates stay out of the UI projection: %s", (text) => {
  const messages: SessionMessage[] = [
    { type: "system", id: "context-update", text, time: { created: 1 } },
    { type: "user", id: "user-quote", text, time: { created: 2 } },
    { type: "synthetic", sessionID: "session", id: "notice", text: "Visible notification", time: { created: 3 } },
    { type: "model-switched", id: "model", model: { providerID: "test", id: "model" }, time: { created: 4 } },
    { type: "agent-switched", id: "agent", agent: "general", time: { created: 5 } },
  ]
  const saved = JSON.stringify(messages)
  const projected = adaptSessionMessages(messages, undefined)

  expect(projected.map((bundle) => bundle.info.id)).toEqual(["user-quote", "notice", "model", "agent"])
  expect(projected[0]?.parts[0]).toMatchObject({ type: "text", text })
  expect(projected[1]?.parts[0]).toMatchObject({ type: "text", text: "Visible notification" })
  expect(projected[2]?.parts[0]).toMatchObject({ type: "text", text: "Model switched to test/model" })
  expect(projected[3]?.parts[0]).toMatchObject({ type: "text", text: "Agent switched to general" })
  expect(JSON.stringify(messages)).toBe(saved)
  expect(adaptSessionMessages(JSON.parse(saved) as SessionMessage[], undefined)).toEqual(projected)
})

test("restored local command output and Static notifications keep their original message roles", () => {
  const history: SessionMessage[] = [
    { type: "synthetic", sessionID: "ses_test", id: "msg_command", text: "/summary", time: { created: 1 }, metadata: { displayRole: "user", memoryCommandOutput: true, modelVisible: false } },
    { type: "synthetic", sessionID: "ses_test", id: "msg_output", text: "Session summary updated.", time: { created: 1 }, metadata: { displayRole: "assistant", memoryCommandOutput: true, modelVisible: false, parentID: "msg_command" } },
    { type: "synthetic", sessionID: "ses_test", id: "msg_notice", text: "Workflow completed", time: { created: 2 }, metadata: { displayRole: "user", taskNotification: true, modelVisible: true } },
  ]
  const restored = adaptSessionMessages(JSON.parse(JSON.stringify(history)) as SessionMessage[], undefined)
  expect(restored.map((message) => message.info.role)).toEqual(["user", "assistant", "user"])
  expect(restored[1]?.info).toMatchObject({ parentID: "msg_command", time: { completed: 1 } })
  expect(restored[1]?.parts[0]).toMatchObject({ text: "Session summary updated.", synthetic: false })
  expect(restored[2]?.parts[0]).toMatchObject({ synthetic: false, metadata: { taskNotification: true } })
})

test("mixed legacy history survives local commands and prefers canonical duplicates", () => {
  const legacy = adaptSessionMessages([
    { type: "user", id: "msg_old", text: "Original conversation", time: { created: 1 } },
    { type: "user", id: "msg_shared", text: "Stale legacy version", time: { created: 2 } },
  ], undefined)
  const projected: SessionMessage[] = [
    { type: "user", id: "msg_shared", text: "Canonical version", time: { created: 2 } },
    { type: "synthetic", sessionID: "ses_test", id: "msg_local", text: "/lm", time: { created: 3 }, metadata: { displayRole: "user", modelVisible: false } },
    { type: "synthetic", sessionID: "ses_test", id: "msg_reply", text: "Memory settings", time: { created: 3 }, metadata: { displayRole: "assistant", modelVisible: false } },
    { type: "synthetic", sessionID: "ses_test", id: "msg_notification", text: "Workflow completed", time: { created: 4 }, metadata: { taskNotification: true } },
  ]
  const before = JSON.stringify({ legacy, projected })
  const result = mergeSessionHistory({ legacy, projected }, undefined)
  expect(result.map((message) => message.info.id)).toEqual(["msg_old", "msg_shared", "msg_local", "msg_reply", "msg_notification"])
  expect(result[1]?.parts[0]).toMatchObject({ text: "Canonical version" })
  expect(JSON.stringify({ legacy, projected })).toBe(before)
  expect(mergeSessionHistory({ legacy, projected: [] }, undefined)).toEqual(legacy)
  expect(mergeSessionHistory({ projected }, undefined)).toEqual(adaptSessionMessages(projected, undefined))
})

test("useAppState only rerenders when its selected slice changes", async () => {
  const store = createStore({ loading: true } as AppState)
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin })
  stdout.on("data", () => {})
  let renders = 0

  function Probe() {
    renders++
    const loading = useAppState((state) => state.loading)
    return <Text>{loading ? "loading" : "ready"}</Text>
  }

  const instance = renderSync(
    <AppStoreContext.Provider value={store}><Probe /></AppStoreContext.Provider>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  )
  try {
    await Bun.sleep(30)
    const initialRenders = renders

    store.setState((current) => ({ ...current, error: "unrelated" }))
    await Bun.sleep(30)
    expect(renders).toBe(initialRenders)

    store.setState((current) => ({ ...current, loading: false }))
    await Bun.sleep(30)
    expect(renders).toBeGreaterThan(initialRenders)
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})
