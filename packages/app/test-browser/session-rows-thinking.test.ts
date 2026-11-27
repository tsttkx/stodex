import { describe, expect, test } from "bun:test"
import { plugin } from "bun"
import { createRoot, createSignal } from "solid-js"
import { createStore } from "solid-js/store"
import type { AssistantMessage, Part, ReasoningPart, UserMessage } from "@stodex-ai/sdk/v2"
import { reuseTimelineRows } from "../src/pages/session/timeline/row-reconciliation"

// Bun does not implement Vite's URL-only worker imports. These row tests load
// the real renderability/grouping code but never instantiate either worker.
await plugin({
  name: "timeline-worker-url-assets",
  setup(build) {
    build.onResolve(
      { filter: /^(\.\/markdown-shiki\.worker\.ts|@pierre\/diffs\/worker\/worker\.js)\?worker&url$/ },
      (args) => ({
        path: args.path,
        namespace: "timeline-worker-url-assets",
      }),
    )
    build.onLoad({ filter: /.*/, namespace: "timeline-worker-url-assets" }, (args) => ({
      contents: `export default ${JSON.stringify(args.path)}`,
      loader: "js",
    }))
  },
})

const { Timeline } = await import("../src/pages/session/timeline/rows")
const { createTimelineProjection } = await import("../src/pages/session/timeline/projection")

test("Web response actions finish the whole turn after trailing tools and changed files", () => {
  const message = assistant("final", 2, 10)
  const parts: Part[] = [
    { id: "text", sessionID: "session", messageID: "final", type: "text", text: "Opening the result for verification" },
    {
      id: "browser",
      sessionID: "session",
      messageID: "final",
      type: "tool",
      tool: "webfetch",
      callID: "browser",
      state: {
        status: "completed",
        input: { url: "https://example.com" },
        output: "Verified",
        title: "Browser",
        metadata: {},
        time: { start: 5, end: 9 },
      },
    },
  ]
  const request = {
    ...user,
    summary: { diffs: [{ file: "src/a.ts", before: "", after: "const a = 1", additions: 1, deletions: 0 }] },
  }
  const project = (web: boolean, status: "busy" | "idle") =>
    Timeline.constructMessageRows(request, (id) => (id === "final" ? parts : []), [message], false, true, status, true, web)
  expect(project(true, "idle").map((row) => row._tag)).toEqual([
    "UserMessage",
    "AssistantPart",
    "Process",
    "DiffSummary",
    "Footer",
  ])
  expect(project(true, "idle").at(-1)).toMatchObject({ messageID: "final", partID: "text" })
  // Reserve the footer's height during streaming; only a settled footer has controls.
  expect(project(true, "busy").filter(row => row._tag === "Footer")).toEqual([
    expect.objectContaining({ messageID: "final", partID: "text", pending: true }),
  ])
  expect(project(false, "idle").some((row) => row._tag === "Footer")).toBe(false)
})

const user: UserMessage = {
  id: "user",
  sessionID: "session",
  role: "user",
  time: { created: 1 },
  agent: "general",
  model: { providerID: "codemao", modelID: "gpt-5.6-luna" },
}
const assistant = (id: string, created: number, completed?: number): AssistantMessage => ({
  id,
  sessionID: "session",
  role: "assistant",
  parentID: user.id,
  time: { created, completed },
  agent: "general",
  mode: "general",
  modelID: "gpt-5.6-luna",
  providerID: "codemao",
  path: { cwd: "/project", root: "/project" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
})

test("prepending history only rebuilds the turn that gains a leading gap", () => {
  createRoot(dispose => {
    const old = { ...user, id: "older" }
    const stable = { ...user, id: "already-visible" }
    const [users, setUsers] = createSignal([user, stable])
    const replies = [{ ...assistant("archive-reply", 3, 4), parentID: stable.id }]
    let reads = 0
    const projection = createTimelineProjection({
      messages: () => [...users(), ...replies], userMessages: users,
      parts: id => {
        if (id !== replies[0].id) return []
        reads++
        return [{ type: "text", sessionID: "session", messageID: id, id: "text", text: "A settled response." }]
      },
      status: () => ({ type: "idle" }), showReasoningSummaries: () => false, groupProcess: () => true,
    })
    const previous = projection.rowByKey().get("footer:" + stable.id)
    expect(previous).toBeDefined()
    expect(reads).toBeGreaterThan(0)
    reads = 0
    setUsers([old, user, stable])
    expect(projection.rowByKey().get("turn-gap:" + user.id)).toBeDefined()
    expect(projection.rowByKey().get("footer:" + stable.id)).toBe(previous)
    expect(reads).toBe(0)
    dispose()
  })
})

test("a revised stored diff updates the turn card without replacing its source message", () => {
  createRoot(dispose => {
    const [state, setState] = createStore({
      users: [{ ...user, summary: { diffs: [{ file: "a.ts", patch: "original", additions: 1, deletions: 0 }] } }],
    })
    const projection = createTimelineProjection({
      messages: () => state.users, userMessages: () => state.users, parts: () => [],
      status: () => ({ type: "idle" }), showReasoningSummaries: () => false, groupProcess: () => true,
    })
    const card = () => projection.rows().find(row => row._tag === "DiffSummary")
    expect(card()?.diffs[0]).toMatchObject({ additions: 1, patch: "original" })
    setState("users", 0, "summary", "diffs", 0, { additions: 3, patch: "revised" })
    expect(card()?.diffs[0]).toMatchObject({ additions: 3, patch: "revised" })
    dispose()
  })
})

test("a background notification continuation keeps one footer and correct row indexes", () => {
  createRoot((dispose) => {
    const notice = { ...user, id: "msg_task_notification_review", time: { created: 4 } }
    const first = assistant("first", 2, 3)
    const last = { ...assistant("last", 5, 6), parentID: notice.id }
    const projection = createTimelineProjection({
      messages: () => [user, first, notice, last],
      userMessages: () => [user, notice],
      parts: (id): Part[] => [
        {
          id: `text_${id}`,
          sessionID: "session",
          messageID: id,
          type: "text",
          text:
            id === notice.id
              ? '<task-notification><task-id>task_review</task-id><status>completed</status><summary>Agent "Review" completed</summary></task-notification>'
              : `Visible ${id}`,
        },
      ],
      status: () => ({ type: "idle" }),
      showReasoningSummaries: () => true,
      groupProcess: () => true,
    })
    expect(projection.rows().filter((row) => row._tag === "Footer")).toEqual([
      expect.objectContaining({ messageID: last.id, userMessageID: notice.id }),
    ])
    expect(projection.rows()[projection.messageLastRowIndex().get(notice.id)!]._tag).toBe("Footer")
    expect(projection.rows().filter((row) => row._tag === "AssistantPart")).toHaveLength(2)
    dispose()
  })
})
const reasoning = (messageID: string, id: string, text: string, start: number, end?: number): ReasoningPart => ({
  id,
  sessionID: "session",
  messageID,
  type: "reasoning",
  text,
  time: { start, end },
})

test.each(["idle", "busy"] as const)("compaction occupies one measured thinking row while the provider is %s", status => {
  createRoot(dispose => {
    const older = { ...user, id: "older-user", time: { created: 0 } }
    const reply = assistant("compact-reply", 2, 3)
    const [state, setState] = createStore({ compacting: false })
    const projection = createTimelineProjection({
      messages: () => [older, user, reply], userMessages: () => [older, user],
      parts: id => id === reply.id ? [{ id: "compact-text", sessionID: user.sessionID, messageID: id, type: "text", text: "Keep the original reply" }] : [],
      status: () => ({ type: status }), showReasoningSummaries: () => false, groupProcess: () => true,
      compacting: () => state.compacting,
    })
    const previous = projection.rows()
    setState("compacting", true)
    const rows = projection.rows()
    const activity = rows.filter(row => row._tag === "Thinking")
    expect(activity).toHaveLength(1)
    expect(activity[0].userMessageID).toBe(user.id)
    expect(projection.rowByKey().get(`thinking:${user.id}`)).toBe(activity[0])
    const message = rows.find(row => row._tag === "AssistantPart")
    expect(message).toBe(previous.find(row => row._tag === "AssistantPart"))
    if (status === "busy") expect(activity[0]).toBe(previous.find(row => row._tag === "Thinking"))
    setState("compacting", false)
    expect(projection.rows().filter(row => row._tag === "Thinking")).toHaveLength(status === "busy" ? 1 : 0)
    dispose()
  })
})

function rows(
  messages: AssistantMessage[],
  parts: Part[],
  input: { active?: boolean; status?: "busy" | "idle"; show?: boolean; web?: boolean } = {},
) {
  return Timeline.constructMessageRows(
    user,
    (id) => parts.filter((part) => part.messageID === id),
    messages,
    false,
    input.show ?? false,
    input.status ?? "busy",
    input.active ?? true,
    input.web ?? true,
  )
}

describe("Web notification timeline order", () => {
  test("hash IDs never reorder questions and replies, including incremental arrivals", () => {
    createRoot((dispose) => {
      const first = assistant("msg_z_requested", 2, 2)
      const reply = assistant("msg_a_answered", 3, 3)
      const [state, setState] = createStore({ messages: [reply, first, user] })
      const projection = createTimelineProjection({
        messages: () => state.messages,
        userMessages: () => [user],
        parts: (messageID) =>
          messageID === user.id
            ? []
            : [
                {
                  id: `part_${messageID}`,
                  messageID,
                  sessionID: user.sessionID,
                  type: "text",
                  text: messageID,
                },
              ],
        status: () => ({ type: "idle" }),
        showReasoningSummaries: () => false,
        groupProcess: () => true,
      })
      const ids = () =>
        projection
          .assistantMessagesByParent()
          .get(user.id)
          ?.map((message) => message.id)
      expect(ids()).toEqual([first.id, reply.id])
      expect(state.messages.map((message) => message.id)).toEqual([reply.id, first.id, user.id])
      const published = assistant("msg_0_published", 4, 4)
      setState("messages", [published, reply, first, user])
      expect(ids()).toEqual([first.id, reply.id, published.id])
      expect(
        projection
          .rows()
          .filter((row) => row._tag === "AssistantPart")
          .map((row) => row.group.key),
      ).toEqual([first, reply, published].map((message) => `part:${message.id}:part_${message.id}`))
      // Equal timestamps remain deterministic after a reconnect or reordered SSE delivery.
      const sameTime = assistant("msg_b_equal_time", 3, 3)
      setState("messages", [published, reply, sameTime, first, user])
      expect(ids()).toEqual([first.id, reply.id, sameTime.id, published.id])
      dispose()
    })
  })
})

describe("Web current reasoning activity", () => {
  test("completed multi-step reasoning does not reuse the first or last historical heading", () => {
    const messages = [assistant("old", 2, 3), assistant("middle", 4, 5), assistant("last", 6, 7)]
    const parts = [
      reasoning("old", "a", "**Planning AGENTS project inspection**", 2, 3),
      reasoning("middle", "b", "**Locating SDK in packages directory**", 4, 5),
      reasoning("last", "c", "**Exploring SDK health check methods**", 6, 7),
    ]
    expect(rows(messages, parts).find((row) => row._tag === "Thinking")?.reasoningHeading).toBeUndefined()
    expect(rows(messages, parts).filter((row) => row._tag === "Thinking")).toHaveLength(1)
  })

  test("the current assistant and open reasoning use time order rather than lexical IDs or the first match", () => {
    const messages = [assistant("msg_a_current", 8), assistant("msg_z_old", 2)]
    const parts = [
      reasoning("msg_z_old", "prt_z_old", "**Old unclosed title**", 2),
      reasoning("msg_a_current", "prt_a_new", "**Current task**", 10),
      reasoning("msg_a_current", "prt_z_previous", "**Previous block**", 9),
    ]
    expect(rows(messages, parts).find((row) => row._tag === "Thinking")?.reasoningHeading).toBe("Current task")
  })

  test("a tool-running assistant does not claim its completed reasoning is still running", () => {
    const parts: Part[] = [
      reasoning("current", "reason", "**Finished thinking**", 2, 3),
      {
        id: "tool",
        sessionID: "session",
        messageID: "current",
        type: "tool",
        callID: "call_read",
        tool: "read",
        state: { status: "running", input: { filePath: "src/server.ts" }, time: { start: 4 } },
      },
    ]
    expect(
      rows([assistant("current", 2)], parts).find((row) => row._tag === "Thinking")?.reasoningHeading,
    ).toBeUndefined()
  })

  test("a completed assistant cannot keep an unterminated reasoning part active", () => {
    expect(
      rows([assistant("current", 2, 4)], [reasoning("current", "reason", "**Stale open block**", 2)]).find(
        (row) => row._tag === "Thinking",
      )?.reasoningHeading,
    ).toBeUndefined()
  })

  test("a new empty reasoning block does not fall back to an earlier open title", () => {
    const parts = [reasoning("current", "older", "**Earlier title**", 2), reasoning("current", "newer", "", 4)]
    expect(
      rows([assistant("current", 2)], parts).find((row) => row._tag === "Thinking")?.reasoningHeading,
    ).toBeUndefined()
  })

  test("plain current activity uses its own first line without requiring a Markdown heading", () => {
    const parts = [reasoning("current", "reason", "Checking the current files\nDetails stay in the transcript", 2)]
    expect(rows([assistant("current", 2)], parts).find((row) => row._tag === "Thinking")?.reasoningHeading).toBe(
      "Checking the current files",
    )
    expect(
      rows([assistant("current", 2)], [reasoning("current", "reason", "  \n ", 2)]).find(
        (row) => row._tag === "Thinking",
      )?.reasoningHeading,
    ).toBeUndefined()
  })

  test("ending the current reasoning replaces the reconciled activity heading", () => {
    const messages = [assistant("current", 2)]
    const parts = [reasoning("current", "reason", "**Current work**", 2)]
    const previous = rows(messages, parts)
    expect(previous.find((row) => row._tag === "Thinking")?.reasoningHeading).toBe("Current work")
    const updated = reuseTimelineRows(previous, rows(messages, [{ ...parts[0], time: { start: 2, end: 3 } }]))
    expect(updated.find((row) => row._tag === "Thinking")?.reasoningHeading).toBeUndefined()
    expect(updated.find((row) => row._tag === "Thinking")).not.toBe(previous.find((row) => row._tag === "Thinking"))
  })

  test.each([{ active: false }, { status: "idle" as const }, { show: true }])(
    "inactive, idle and expanded reasoning retain their existing row behavior (%j)",
    (input) => {
      expect(
        rows([assistant("current", 2)], [reasoning("current", "reason", "**Title**", 2)], input).filter(
          (row) => row._tag === "Thinking",
        ),
      ).toEqual([])
    },
  )

  test("the existing non-Web heading behavior stays unchanged", () => {
    expect(
      rows([assistant("old", 2, 3)], [reasoning("old", "reason", "**Previous title**", 2, 3)], { web: false }).find(
        (row) => row._tag === "Thinking",
      )?.reasoningHeading,
    ).toBe("Previous title")
  })
})
