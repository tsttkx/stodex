import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { renderSync, Text } from "@anthropic/ink"
import React from "react"
import { adaptSessionMessages, mergeSessionHistory, mergeSessionMessages, AppStoreContext, useAppState } from "../src-ink/state"
import type { AppState } from "../src-ink/state"
import type { SessionMessage } from "@stodex-ai/sdk/v2"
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
    { type: "synthetic", sessionID: "session", id: "placement", text: "", time: { created: 3 },
      metadata: { modelVisible: false, checklistPlacement: { digest: "test", index: 1, after: "message:user-quote" } } },
    { type: "model-switched", id: "model", model: { providerID: "test", id: "model" }, time: { created: 4 } },
    { type: "agent-switched", id: "agent", agent: "general", time: { created: 5 } },
    { type: "agent-switched", id: "plan-agent", agent: "plan", time: { created: 6 } },
  ]
  const saved = JSON.stringify(messages)
  const projected = adaptSessionMessages(messages, undefined)

  expect(projected.map((bundle) => bundle.info.id)).toEqual(["user-quote", "notice"])
  expect(projected[0]?.parts[0]).toMatchObject({ type: "text", text })
  expect(projected[1]?.parts[0]).toMatchObject({ type: "text", text: "Visible notification" })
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

test("interaction reporting input is hidden only with internal notification provenance", () => {
  const metadata = { workflowNotification: true, workflowInteractionNotification: true, taskNotification: true,
    origin: { kind: "task-notification" } }
  const messages: SessionMessage[] = [
    { type: "user", id: "msg_workflow_notification_internal", text: "Internal progress instructions", time: { created: 1 }, metadata },
    { type: "user", id: "human", text: "Internal progress instructions", time: { created: 2 }, metadata },
    { type: "user", id: "msg_workflow_notification_missing_origin", text: "Keep this visible", time: { created: 3 },
      metadata: { ...metadata, origin: undefined } },
  ]
  expect(adaptSessionMessages(messages, undefined).map(message => message.info.id)).toEqual([
    "human", "msg_workflow_notification_missing_origin",
  ])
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

test("restored files and a queued prompt stay after the compact boundary across partial and mixed snapshots", () => {
  const projected: SessionMessage[] = [
    { type: "user", id: "first", text: "Begin", time: { created: 1 } },
    { type: "compaction", id: "boundary", reason: "auto", summary: "Saved summary", recent: "", time: { created: 110 } },
    { type: "synthetic", sessionID: "session", id: "restored", text: "Read file", time: { created: 100 } },
    { type: "user", id: "queued", text: "Continue", time: { created: 90 } },
  ]
  const known = adaptSessionMessages(projected, undefined)
  expect(mergeSessionHistory({ projected, legacy: [known[0]!] }, undefined)).toEqual(known)
  const simultaneous = adaptSessionMessages(["z-first", "a-second"].map(id => ({
    type: "user", id, text: id, time: { created: 1 },
  })), undefined)
  expect(mergeSessionHistory({ projected, legacy: simultaneous }, undefined)).toEqual([...simultaneous, ...known])
  // History can refresh while the durable projector is catching up to events.
  for (const subset of [[], [known[0]!], [known[1]!], [known[0]!, known[2]!]]) {
    expect(mergeSessionMessages(structuredClone(subset), known, true, known)).toBe(known)
  }
  const later = adaptSessionMessages([{ type: "user", id: "later", text: "Next", time: { created: 140 } }], undefined)
  expect(mergeSessionMessages([known[0]!, known[1]!, ...later], known, true, known)).toEqual([...known, ...later])
})

test.each([false, true])("useAppState refreshes selectors after prop changes without a store event (derived=%j)", async derived => {
  const store = createStore({ todos: {
    first: [{ content: "First task", status: "pending", priority: "medium" }],
    second: [{ content: "Second task", status: "pending", priority: "medium" }],
  } } as AppState)
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true })
  stdout.on("data", () => {})
  const observed: string[][] = []
  function Probe({ sessionID }: { sessionID: string }) {
    const selected = useAppState(state => derived ? state.todos[sessionID]?.map(todo => todo.content) : state.todos[sessionID])
    observed.push(selected?.map(value => typeof value === "string" ? value : value.content) ?? [])
    return null
  }
  const view = (sessionID: string) => <AppStoreContext.Provider value={store}><Probe sessionID={sessionID} /></AppStoreContext.Provider>
  const instance = renderSync(view("first"), { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false })
  try {
    await Bun.sleep(80)
    expect(observed.at(-1)).toEqual(["First task"])
    instance.rerender(view("second"))
    await Bun.sleep(80)
    expect(observed.at(-1)).toEqual(["Second task"])
    const renders = observed.length
    await Bun.sleep(100)
    expect(observed.length).toBe(renders)
    store.setState(current => ({ ...current, todos: { ...current.todos, second: [{ content: "Updated task", status: "pending", priority: "medium" }] } }))
    await Bun.sleep(80)
    expect(observed.at(-1)).toEqual(["Updated task"])
    instance.rerender(view("first"))
    await Bun.sleep(80)
    expect(observed.at(-1)).toEqual(["First task"])
  } finally { instance.unmount(); instance.cleanup() }
})

test("legacy history refresh reconciles unchanged parts while retaining events received during the read", () => {
  const before = adaptSessionMessages([
    { type: "user", id: "msg_shared", text: "Original text", time: { created: 1 } },
  ], undefined)
  const original = before[0]!
  const first = original.parts[0]!
  const second = { ...first, id: "second", text: "Original second part" }
  original.parts.push(second)
  const updated = { ...second, text: "Live second part" }
  const live = [{ ...original, parts: [first, updated] }]
  const remote = [{
    ...original,
    info: { ...original.info, agent: "explore" },
    parts: [{ ...first, text: "Updated durable first part" }, second],
  }]

  const result = mergeSessionMessages(remote, live, false, before)
  expect(result[0]?.info).toBe(remote[0]!.info)
  expect(result[0]?.parts[0]).toBe(remote[0]!.parts[0])
  expect(result[0]?.parts[1]).toBe(updated)
  expect(original.parts[0]).toBe(first)
  expect(original.parts[1]).toBe(second)

  const liveInfo = { ...original.info, agent: "plan" }
  const metadata = mergeSessionMessages(remote, [{ ...original, info: liveInfo }], false, before)
  expect(metadata[0]?.info).toBe(liveInfo)
  expect(metadata[0]?.parts[0]).toBe(remote[0]!.parts[0])
})

test.each([false, true])("unchanged refreshed history retains message identity (projected: %s)", (projected) => {
  const messages = adaptSessionMessages([
    { type: "user", id: "msg_stable", text: "Unchanged history", time: { created: 1 } },
  ], undefined)
  const result = mergeSessionMessages(structuredClone(messages), messages, projected, messages)
  expect(result).toBe(messages)
  expect(result[0]).toBe(messages[0])
})

test.each([false, true])("history reconciliation still publishes additions and ordering changes (projected: %s)", (projected) => {
  const messages = adaptSessionMessages([
    { type: "user", id: "msg_first", text: "First", time: { created: 1 } },
    { type: "user", id: "msg_second", text: "Second", time: { created: 2 } },
  ], undefined)
  const reordered = mergeSessionMessages(structuredClone(messages.toReversed()), messages, projected, messages)
  expect(reordered).not.toBe(messages)
  expect(reordered.map(message => message.info.id)).toEqual(["msg_second", "msg_first"])
  const appended = adaptSessionMessages([
    { type: "user", id: "msg_third", text: "Third", time: { created: 3 } },
  ], undefined)
  const result = mergeSessionMessages([...structuredClone(messages), ...appended], messages, projected, messages)
  expect(result).not.toBe(messages)
  expect(result.map(message => message.info.id)).toEqual(["msg_first", "msg_second", "msg_third"])
  expect(result[0]).toBe(messages[0])
})

test.each([false, true])("history refresh keeps locally cancelled prompts in chronological position (projected: %s)", projected => {
  const live = adaptSessionMessages([
    { type: "user", id: "msg_1", text: "Cancelled before promotion", time: { created: 1 } },
    { type: "user", id: "msg_2", text: "Following prompt", time: { created: 2 } },
    { type: "user", id: "msg_3", text: "Another cancelled prompt", time: { created: 3 } },
    { type: "user", id: "msg_4", text: "Latest prompt", time: { created: 4 } },
    { type: "user", id: "msg_5", text: "Pending prompt", time: { created: 5 } },
  ], undefined)
  const remote = structuredClone(live.filter(message => ["msg_2", "msg_4"].includes(message.info.id)))
  const result = mergeSessionMessages(remote, live, projected, live)
  expect(result.map(message => message.info.id)).toEqual(live.map(message => message.info.id))
  expect(result).toBe(live)
  expect(mergeSessionMessages(remote, result, projected, result)).toBe(live)
  expect(mergeSessionMessages([], live, projected, live)).toBe(live)
  expect(mergeSessionMessages([], live, projected)).toBe(live)

  // Durable replies may first arrive in the completion refresh, with no live
  // event. The old local row must still precede those replies.
  const newer = adaptSessionMessages([
    { type: "user", id: "msg_6", text: "New durable prompt", time: { created: 6 } },
  ], undefined)
  expect(mergeSessionMessages([...remote, ...newer], live, projected, live).map(message => message.info.id))
    .toEqual(["msg_1", "msg_2", "msg_3", "msg_4", "msg_5", "msg_6"])
  // Server ordering remains authoritative for rows it owns.
  expect(mergeSessionMessages(remote.toReversed(), live, projected, live)
    .filter(message => ["msg_2", "msg_4"].includes(message.info.id)).map(message => message.info.id))
    .toEqual(["msg_4", "msg_2"])
})

test.each([false, true])("history refresh orders local rows with matching timestamps by message ID (projected: %s)", projected => {
  const live = adaptSessionMessages([
    { type: "user", id: "msg_1", text: "Cancelled", time: { created: 1 } },
    { type: "user", id: "msg_2", text: "Following", time: { created: 1 } },
  ], undefined)
  expect(mergeSessionMessages([structuredClone(live[1]!)], live, projected, live)).toBe(live)
})

test.each([false, true])("partial history snapshots preserve every local message across all missing-row combinations (projected: %s)", projected => {
  const live = adaptSessionMessages(Array.from({ length: 8 }, (_, index) => ({
    type: "user" as const, id: `msg_${index}`, text: `Prompt ${index}`, time: { created: Math.floor(index / 2) },
  })), undefined)
  for (let mask = 0; mask < 256; mask++) {
    const remote = structuredClone(live.filter((_, index) => (mask & (1 << index)) !== 0))
    const result = mergeSessionMessages(remote, live, projected, live)
    expect(result).toBe(live)
    // A cancelled row can remain local indefinitely. A delayed promotion of
    // another row must replace its optimistic version instead of duplicating it.
    expect(mergeSessionMessages(structuredClone(live), result, projected, result)).toBe(live)
  }
})

test.each([false, true])("history order repair retains completion events received during a history read (projected: %s)", projected => {
  const before = adaptSessionMessages([
    { type: "user", id: "cancelled", text: "Cancelled before promotion", time: { created: 1 } },
    { type: "user", id: "following", text: "Following prompt", time: { created: 2 } },
    { type: "assistant", id: "answer", agent: "general", model: { providerID: "test", id: "model" },
      time: { created: 3 }, content: [{ type: "text", id: "text", text: "Partial" }] },
  ], undefined)
  const completed = adaptSessionMessages([
    { type: "assistant", id: "answer", agent: "general", model: { providerID: "test", id: "model" },
      time: { created: 3, completed: 4 }, content: [{ type: "text", id: "text", text: "Complete answer" }] },
  ], undefined)[0]!
  const live = [before[0]!, before[1]!, completed]
  const result = mergeSessionMessages(structuredClone(before.slice(1)), live, projected, before)
  expect(result.map(message => message.info.id)).toEqual(["cancelled", "following", "answer"])
  expect(result[0]).toBe(before[0])
  expect(result[2]?.info).toBe(completed.info)
  expect(result[2]?.parts[0]).toBe(completed.parts[0])
})

test.each([false, true])("long history refresh retains ordering and row identities (projected: %s)", projected => {
  const live = adaptSessionMessages(Array.from({ length: 10_000 }, (_, index) => ({
    type: "user" as const, id: `msg_${index.toString().padStart(5, "0")}`, text: `Prompt ${index}`, time: { created: index },
  })), undefined)
  const remote = structuredClone(live.filter((_, index) => index % 3 !== 0))
  expect(mergeSessionMessages(remote, live, projected, live)).toBe(live)
})

test("legacy history refresh replaces stale contents when no live event changes the message", () => {
  const before = adaptSessionMessages([
    { type: "user", id: "msg_old", text: "Old history", time: { created: 1 } },
  ], undefined)
  const remote = adaptSessionMessages([
    { type: "user", id: "msg_old", text: "Updated history", time: { created: 1 } },
  ], undefined)
  expect(mergeSessionMessages(remote, before, false, before)[0]).toBe(remote[0])
})

test.each(["text", "reasoning"] as const)("projected history refresh retains streaming %s received during the read", (type) => {
  const before = adaptSessionMessages([{
    type: "assistant", id: "msg_stream", agent: "general", model: { providerID: "test", id: "model" },
    time: { created: 1 }, content: [{ type, id: "text", text: "Old text" }],
  }], undefined)
  const original = before[0]!
  const first = original.parts[0]!
  const live = [{ ...original, parts: [{ ...first, text: "New streamed text" }] }]
  const result = mergeSessionMessages(structuredClone(before), live, true, before)
  expect(result[0]?.parts[0]).toBe(live[0]!.parts[0])
  expect(mergeSessionMessages(structuredClone(before), live, true, [])[0]?.parts[0]).toBe(live[0]!.parts[0])

  const refreshed = mergeSessionMessages(live, before, true, before)
  expect(refreshed[0]?.parts[0]).toBe(live[0]!.parts[0])
})

test("a stale history read cannot reopen completed thinking while the reply is still streaming", () => {
  const message = { type: "assistant" as const, id: "owner", agent: "general",
    model: { providerID: "test", id: "model" }, time: { created: 1 } }
  const part = { id: "rs_123", type: "reasoning" as const, text: "thinking", time: { created: 20 } }
  const live = adaptSessionMessages([{ ...message, content: [{ ...part, time: { created: 20, completed: 350 } }] }], undefined)
  const stale = adaptSessionMessages([{ ...message, content: [part] }], undefined)
  expect(mergeSessionMessages(stale, live, true, live)[0]?.parts[0]).toMatchObject({ time: { start: 20, end: 350 } })
})

test("projected history refresh cannot regress a completed live assistant while its projector catches up", () => {
  const before = adaptSessionMessages([{
    type: "assistant", id: "msg_completed", agent: "general", model: { providerID: "test", id: "model" },
    time: { created: 1, completed: 2 }, content: [{ type: "text", id: "text", text: "Completed text" }],
  }], undefined)
  const remote = adaptSessionMessages([{
    type: "assistant", id: "msg_completed", agent: "general", model: { providerID: "test", id: "model" },
    time: { created: 1 }, content: [{ type: "text", id: "text", text: "Stale text" }],
  }], undefined)
  const result = mergeSessionMessages(remote, before, true, before)
  expect(result[0]?.info).toBe(before[0]?.info)
  expect(result[0]?.parts[0]).toBe(before[0]?.parts[0])
})

test.each(["running", "completed", "error"] as const)("projected history preserves a live tool transition to %s and accepts it from a fresh snapshot", (status) => {
  const before = adaptSessionMessages([{
    type: "assistant", id: "msg_tool", agent: "general", model: { providerID: "test", id: "model" },
    time: { created: 1 }, content: [{
      type: "tool", id: "read", name: "read", time: { created: 1 },
      state: status === "running"
        ? { status: "pending", input: "{}" }
        : { status: "running", input: {}, content: [], structured: {} },
    }],
  }], undefined)
  const remote = adaptSessionMessages([{
    type: "assistant", id: "msg_tool", agent: "general", model: { providerID: "test", id: "model" },
    time: { created: 1 }, content: [{
      type: "tool", id: "read", name: "read", time: { created: 1 },
      state: status === "error"
        ? { status, input: {}, content: [], structured: {}, error: { type: "unknown", message: "Read failed" } }
        : { status, input: {}, content: [{ type: "text", text: "New output" }], structured: {} },
    }],
  }], undefined)
  const live = [{ ...before[0]!, parts: remote[0]!.parts }]
  expect(mergeSessionMessages(structuredClone(before), live, true, before)[0]?.parts[0]).toBe(live[0]?.parts[0])
  expect(mergeSessionMessages(remote, before, true, before)[0]?.parts[0]).toBe(remote[0]?.parts[0])
  // Compaction event merging supplies no read snapshot and stays authoritative.
  expect(mergeSessionMessages(before, live, true)[0]?.parts[0]).toBe(before[0]?.parts[0])
})
