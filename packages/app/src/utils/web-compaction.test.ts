import { describe, expect, test } from "bun:test"
import type { Message, Part, Session } from "@stodex-ai/sdk/v2/client"
import { adaptSessionMessages } from "../context/session-v2-messages"
import { createSessionV2Events } from "../context/session-v2-events"
import { getSessionContext } from "../components/session/session-context-metrics"
import { message } from "./diffs"
import {
  updateWebCompaction,
  webCompaction,
  webCompactionFailure,
  type WebCompactionEvent,
  type WebCompactionProgress,
} from "./web-compaction"

const session: Session = {
  id: "ses_compact",
  slug: "compact",
  title: "Compact",
  projectID: "project",
  directory: "/repo",
  version: "1",
  model: { providerID: "test", id: "grok-4.7", variant: "high" },
  time: { created: 1, updated: 4 },
}
const providers = [{ id: "test", models: { "grok-4.7": { limit: { context: 200000 } } } }]
const native = {
  id: "msg_003",
  type: "compaction" as const,
  reason: "manual" as const,
  summary: "Keep constraints, pending tasks and source references.",
  recent: "Latest request verbatim.",
  tokenEstimate: { before: 160000, after: 10000 },
  time: { created: 3 },
}
const before = adaptSessionMessages(
  [
    {
      id: "msg_002",
      type: "assistant",
      agent: "general",
      model: session.model!,
      time: { created: 2 },
      content: [],
      usageKnown: true,
      tokens: { input: 160000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
  ],
  session,
)[0].info
const started = {
  id: "event_started",
  type: "session.next.compaction.started",
  properties: { sessionID: session.id, messageID: native.id, reason: "manual", timestamp: 3 },
} satisfies WebCompactionEvent
const ended = {
  id: "event_ended",
  type: "session.next.compaction.ended",
  properties: {
    ...started.properties,
    reason: "manual",
    timestamp: 4,
    text: native.summary,
    recent: native.recent,
    tokenEstimate: native.tokenEstimate,
  },
} satisfies WebCompactionEvent

describe("Web compaction", () => {
  test("only durable structured failure metadata changes presentation, never ordinary quoted text", () => {
    const bundle = adaptSessionMessages([{
      type: "synthetic", id: "msg_compact_failure", sessionID: session.id, text: "Compaction interrupted before the summary was saved.",
      time: { created: 4 }, metadata: { modelVisible: false, compactionFailure: { reason: "auto", interrupted: true } },
    }], session)[0]
    const failure = bundle.parts[0]
    if (failure.type !== "text") throw new Error("Compaction failure was not projected as text")
    expect(bundle.info.time).toMatchObject({ completed: 4 })
    expect(webCompactionFailure(failure)).toEqual({ interrupted: true })
    const stored = JSON.parse(JSON.stringify(failure)) as Part
    expect(webCompactionFailure(stored)).toEqual({ interrupted: true })
    expect(webCompactionFailure({ ...failure, metadata: undefined })).toBeUndefined()
    expect(webCompactionFailure({ ...failure, metadata: { compactionFailure: { reason: "unknown" } } })).toBeUndefined()
    expect(webCompactionFailure({ ...failure, metadata: { compactionFailure: { reason: "manual" } } })).toEqual({ interrupted: false })
  })
  test("real ISO event timestamps remain finite across progress and history projection", () => {
    const timestamp = "2026-10-23T07:11:28.840Z"
    const real = JSON.parse(JSON.stringify({ ...ended, properties: { ...ended.properties, timestamp } })) as WebCompactionEvent
    expect(updateWebCompaction(undefined, real).started).toBe(Date.parse(timestamp))
    const messages: Message[] = []
    createSessionV2Events({ session: () => session, messages: () => [], parts: () => [], refresh: () => {}, apply: event => {
      if (event.type === "message.updated") messages.push((event.properties as { info: Message }).info)
    } })(real)
    expect(messages[0].time.created).toBe(Date.parse(timestamp))
  })
  test("summary and estimate survive the actual display storage projection and reload", () => {
    const stored = message(adaptSessionMessages([native], session)[0].info)
    expect(webCompaction(stored)).toEqual({
      reason: "manual",
      summary: native.summary,
      recent: native.recent,
      tokenEstimate: native.tokenEstimate,
    })
    const reloaded = JSON.parse(JSON.stringify(stored)) as Message
    expect(getSessionContext([before, reloaded], providers)).toMatchObject({ usage: 5, total: 10000, estimated: true })
    expect(getSessionContext([before], providers)?.usage).toBe(80)
    const olderSession = adaptSessionMessages([native], { ...session, model: undefined })[0].info
    expect(getSessionContext([before, olderSession], providers)).toMatchObject({ usage: 5, estimated: true })
  })

  test("missing estimates cannot expose old usage; zero estimates and later measured replies work", () => {
    const missing = adaptSessionMessages([{ ...native, tokenEstimate: undefined }], session)[0].info
    expect(getSessionContext([before, missing], providers)).toBeUndefined()
    const zero = adaptSessionMessages([{ ...native, tokenEstimate: { before: 160000, after: 0 } }], session)[0].info
    expect(getSessionContext([before, zero], providers)).toMatchObject({ usage: 0, estimated: true })
    const compact = adaptSessionMessages([native], session)[0].info
    const unknown = { ...before, usageKnown: false }
    expect(getSessionContext([compact, unknown], providers)?.usage).toBe(5)
    expect(getSessionContext([compact, before], providers)).toMatchObject({ usage: 80, estimated: false })
  })

  test("stream deltas update progress without fetching history and terminal events publish the summary immediately", () => {
    const messages: Message[] = [before]
    const parts: Part[] = []
    const refreshed: string[] = []
    let progress: WebCompactionProgress | undefined
    const apply = createSessionV2Events({
      session: () => session,
      messages: () => messages,
      parts: () => parts,
      refresh: (id) => refreshed.push(id),
      apply: (change) => {
        if (change.type === "session.compaction")
          progress = updateWebCompaction(progress, change.properties as WebCompactionEvent)
        if (change.type === "message.updated") messages.push((change.properties as { info: Message }).info)
        if (change.type === "message.part.updated") parts.push((change.properties as { part: Part }).part)
      },
    })
    apply(started)
    const delta = {
      id: "event_delta",
      type: "session.next.compaction.delta",
      properties: { sessionID: session.id, messageID: native.id, text: "Hello", timestamp: 3 },
    }
    apply(delta)
    apply(delta)
    expect(progress).toMatchObject({ status: "running", chars: 5 })
    expect(refreshed).toHaveLength(1)
    apply(ended)
    expect(progress).toMatchObject({ status: "completed", chars: native.summary.length })
    expect(webCompaction(messages.at(-1))?.summary).toBe(native.summary)
    expect(getSessionContext(messages, providers)?.usage).toBe(5)
    expect(parts).toMatchObject([{ type: "compaction", auto: false }])
    expect(refreshed).toHaveLength(2)
  })

  test("late events do not reopen completion or replace a newer compaction", () => {
    const complete = updateWebCompaction(undefined, ended)
    expect(updateWebCompaction(complete, started)).toEqual(complete)
    expect(
      updateWebCompaction(complete, {
        id: "late",
        type: "session.next.compaction.delta",
        properties: { ...started.properties, text: "late" },
      }),
    ).toEqual(complete)
    const newer = updateWebCompaction(complete, {
      ...started,
      properties: { ...started.properties, messageID: "msg_004", timestamp: 10 },
    })
    expect(updateWebCompaction(newer, ended)).toEqual(newer)
  })

  test("replayed chunks do not inflate progress or reopen a cancelled summary", () => {
    const delta: WebCompactionEvent = {
      id: "delta", type: "session.next.compaction.delta",
      properties: { ...started.properties, text: "x", responseLength: 400 },
    }
    const progress = updateWebCompaction(updateWebCompaction(undefined, started), delta)
    expect(updateWebCompaction(progress, delta).chars).toBe(400)
    const cancellation: WebCompactionEvent = {
      id: "cancel", type: "session.next.compaction.failed",
      properties: { ...started.properties, error: "Interrupted", interrupted: true, reason: "manual" },
    }
    const interrupted = updateWebCompaction(progress, cancellation)
    expect(interrupted).toMatchObject({ status: "interrupted", error: undefined })
    expect(updateWebCompaction(interrupted, delta)).toEqual(interrupted)
    const committed = updateWebCompaction(progress, ended)
    expect(updateWebCompaction(committed, cancellation)).toEqual(committed)
  })

  test.each([false, true])("failure retains commit status %s without inventing a summary", (committed) => {
    const state = updateWebCompaction(undefined, {
      id: "failed",
      type: "session.next.compaction.failed",
      properties: { ...started.properties, reason: "manual", error: "Upstream disconnected", committed },
    })
    expect(state).toMatchObject({ status: committed ? "completed" : "failed", error: "Upstream disconnected" })
  })
})
