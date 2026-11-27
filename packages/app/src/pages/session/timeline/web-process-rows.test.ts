import { describe, expect, test } from "bun:test"
import type { Part, SessionMessage } from "@stodex-ai/sdk/v2"
import { partTextKey } from "@stodex-ai/session-ui/message-part-text"
import { TimelineRow } from "./timeline-row"
import {
  isWebCompactionContext,
  isWebMemoryNotification,
  webAssistantRowKeys,
  webProcessRows,
  webMemoryUpdate,
} from "./web-process-rows"
import { adaptSessionMessages } from "@/context/session-v2-messages"
import { webTaskNotification } from "@/utils/web-task-notification"

const parts: Part[] = [
  {
    id: "reason",
    sessionID: "session",
    messageID: "assistant",
    type: "reasoning",
    text: "Inspect input validation",
    time: { start: 2, end: 3 },
  },
  {
    id: "read",
    sessionID: "session",
    messageID: "assistant",
    type: "tool",
    tool: "read",
    callID: "call",
    state: {
      status: "completed",
      input: { filePath: "src/demo.ts" },
      title: "Read",
      output: "export const value = 1",
      metadata: {},
      time: { start: 3, end: 4 },
    },
  },
  { id: "note", sessionID: "session", messageID: "assistant", type: "text", text: "Now update the value" },
  { id: "answer", sessionID: "session", messageID: "assistant", type: "text", text: "The value is now 2" },
]
const refs = parts.map((part) => ({ part }))
const rows = parts.map(
  (part, index) =>
    new TimelineRow.AssistantPart({
      userMessageID: "user",
      previousAssistantPart: index > 0,
      group: { type: "part", key: `part:${part.id}`, ref: { messageID: part.messageID, partID: part.id } },
    }),
)

describe("Web activity projection", () => {
  test("canvas launch approval and successful receipts do not duplicate the canvas status, but errors stay inspectable", () => {
    const entry = parts[1]
    if (entry.type !== "tool") throw new Error("Missing tool fixture")
    const pending: Part = { ...entry, tool: "canvas_workflow_run", state: { status: "pending", input: {}, raw: "" } }
    const running: Part = { ...pending, state: { status: "running", input: {}, time: { start: 3 } } }
    const completed: Part = { ...entry, tool: "canvas_workflow_run" }
    for (const part of [pending, running, completed]) {
      expect(webProcessRows([rows[1], rows[3]], [{ part }, { part: parts[3] }])).toEqual([rows[3]])
    }
    const failed: Part = { ...pending, state: { status: "error", input: {}, error: "Permission denied", time: { start: 3, end: 4 } } }
    const projected = webProcessRows([rows[1], rows[3]], [{ part: failed }, { part: parts[3] }])
    expect(projected.map(row => row._tag)).toEqual(["Process", "AssistantPart"])
  })
  test("a relocated memory notice does not split adjacent tool activity", () => {
    const notice: Part = {
      sessionID: "session",
      messageID: "assistant",
      type: "text",
      id: "saved",
      text: "Saved 1 memory",
      synthetic: true,
      metadata: { modelVisible: false, memorySavedVerb: "Saved", memorySavedPaths: ["D:/memory/a.md"] },
    }
    const later = { ...parts[1], id: "browser-2", messageID: "later" }
    const input = [parts[1], notice, later, parts[3]]
    const grouped = webProcessRows(
      input.map(
        (part) =>
          new TimelineRow.AssistantPart({
            userMessageID: "user",
            previousAssistantPart: true,
            group: { type: "part", key: partTextKey(part), ref: { messageID: part.messageID, partID: part.id } },
          }),
      ),
      input.map((part) => ({ part })),
    )
    expect(grouped.map((row) => row._tag)).toEqual(["Process", "AssistantPart"])
    const process = grouped[0]
    if (process._tag !== "Process") throw new Error("Missing activity")
    expect(process.groups).toHaveLength(2)
  })
  test("the trailing process owns activity instead of a duplicate thinking row", () => {
    const thinking = new TimelineRow.Thinking({ userMessageID: "user" })
    expect(webProcessRows([rows[0], rows[1], thinking], refs).map((row) => row._tag)).toEqual(["Process"])
  })
  test("waiting without a trailing process retains its activity indicator", () => {
    const thinking = new TimelineRow.Thinking({ userMessageID: "user" })
    expect(webProcessRows([thinking], refs)).toEqual([thinking])
    expect(webProcessRows([...rows, thinking], refs).at(-1)).toBe(thinking)
    const other = new TimelineRow.Thinking({ userMessageID: "other" })
    expect(webProcessRows([rows[0], other], refs).at(-1)).toBe(other)
  })
  test("compaction restoration stays in model history but not the Web answer", () => {
    const restored = [
      { compactionAttachment: { type: "file", filename: "lock.json" } },
      { compactionAttachment: { type: "invoked_skills", skills: [] } },
      { compactionAttachmentPart: "file" },
    ].map(
      (metadata, index): SessionMessage => ({
        id: `restore-${index}`,
        sessionID: "session",
        type: "synthetic",
        text: "Internal recovery context",
        metadata: { modelVisible: true, ...metadata },
        time: { created: 2 },
      }),
    )
    const messages = adaptSessionMessages(
      [
        { id: "user", type: "user", text: "Continue", time: { created: 1 } },
        ...restored,
        {
          id: "answer",
          type: "assistant",
          agent: "general",
          model: { providerID: "test", id: "model" },
          time: { created: 3, completed: 4 },
          content: [{ id: "answer-text", type: "text", text: "Internal recovery context" }],
        },
      ],
      undefined,
    )
    const user = messages[0].info
    if (user.role !== "user") throw new Error("Missing user")
    const assistants = messages.flatMap((message) => (message.info.role === "assistant" ? [message.info] : []))
    const getParts = (id: string) => messages.find((message) => message.info.id === id)?.parts ?? []
    expect(assistants.flatMap((message) => getParts(message.id)).map(isWebCompactionContext)).toEqual([
      true,
      true,
      true,
      false,
    ])
    expect(restored).toHaveLength(3)
    expect(getParts("restore-0")[0]).toHaveProperty("text", "Internal recovery context")
    expect(isWebCompactionContext({ ...getParts("restore-0")[0], synthetic: false } as Part)).toBe(false)
  })
  test("answered Workflow permission replaces only its trusted stale waiting record", () => {
    const input = ["requested", "answered", "other", "pasted"].map(
      (event): Part => ({
        type: "text",
        id: event,
        messageID: event,
        sessionID: "session",
        text: event,
        synthetic: event !== "pasted",
        metadata: {
          modelVisible: false,
          workflowInteraction: {
            kind: "permission",
            requestID: event === "other" ? "pending-request" : "approved-request",
            event: event === "answered" ? "answered" : "requested",
          },
        },
      }),
    )
    const entries = input.map(
      (part) =>
        new TimelineRow.AssistantPart({
          userMessageID: "user",
          previousAssistantPart: false,
          group: { type: "part", key: part.id, ref: { messageID: part.messageID, partID: part.id } },
        }),
    )
    expect(
      webProcessRows(
        entries,
        input.map((part) => ({ part })),
      ),
    ).toEqual(entries.slice(1))
    expect(webProcessRows([entries[0]], [{ part: input[0] }])).toEqual([entries[0]])
  })
  test("automatic task notices share the request identity while genuine and pasted-XML prompts start new identities", () => {
    const text =
      "<task-notification><task-id>task-a</task-id><status>completed</status><summary>Audit complete</summary></task-notification>"
    const messages = adaptSessionMessages(
      [
        { id: "real-user", type: "user", text: "Inspect the project", time: { created: 1 } },
        { id: "msg_workflow_notification_a", type: "user", text, time: { created: 2 } },
        {
          id: "origin-notice",
          type: "user",
          text,
          time: { created: 3 },
          metadata: { taskNotification: true, origin: { kind: "task-notification" } },
        },
        { id: "next-user", type: "user", text: "Now inspect another project", time: { created: 4 } },
        { id: "pasted-xml", type: "user", text, time: { created: 5 } },
        {
          id: "msg_task_notification_incomplete",
          type: "user",
          text: "<task-notification><task-id>partial</task-id>",
          time: { created: 6 },
        },
      ],
      undefined,
    )
    const input = messages.flatMap(({ info }) => [
      new TimelineRow.UserMessage({ userMessageID: info.id, anchor: true }),
      new TimelineRow.Thinking({ userMessageID: info.id }),
      new TimelineRow.Retry({ userMessageID: info.id }),
    ])
    const result = webAssistantRowKeys(input, (id) => {
      const bundle = messages.find((item) => item.info.id === id)!
      return bundle.info.role === "user" && !!webTaskNotification(bundle.info, bundle.parts)
    })
    expect([...result.keys()]).toEqual(["real-user", "next-user", "pasted-xml", "msg_task_notification_incomplete"])
    expect([...result.values()]).toEqual([
      "thinking:real-user",
      "thinking:next-user",
      "thinking:pasted-xml",
      "thinking:msg_task_notification_incomplete",
    ])
  })

  test("a history page beginning at a notification has one identity until earlier request rows are prepended", () => {
    const notification = [
      new TimelineRow.UserMessage({ userMessageID: "notice", anchor: true }),
      new TimelineRow.Thinking({ userMessageID: "notice" }),
      new TimelineRow.Error({ userMessageID: "notice", text: "Provider error" }),
    ]
    const isNotification = (id: string) => id === "notice"
    expect([...webAssistantRowKeys(notification, isNotification)]).toEqual([["notice", "thinking:notice"]])
    const earlier = [
      new TimelineRow.UserMessage({ userMessageID: "request", anchor: true }),
      new TimelineRow.Thinking({ userMessageID: "request" }),
    ]
    expect([...webAssistantRowKeys([...earlier, ...notification], isNotification)]).toEqual([
      ["request", "thinking:request"],
    ])
    expect([...webAssistantRowKeys([earlier[0]!, ...notification], isNotification)]).toEqual([
      ["notice", "thinking:notice"],
    ])
    expect(webAssistantRowKeys([], isNotification).size).toBe(0)
  })

  test.each([false, true])(
    "native repeated part IDs keep narration and final text outside Process (notice/error=%s)",
    (adjacent) => {
      const native: SessionMessage[] = [
        { id: "user", type: "user", text: "Inspect then answer", time: { created: 1 } },
        ...["First narration", "Final answer"].map(
          (text, index): SessionMessage => ({
            id: `assistant-${index}`,
            type: "assistant",
            agent: "general",
            model: { providerID: "local", id: "luna" },
            time: { created: 2 + index * 2, completed: 3 + index * 2 },
            finish: "stop",
            ...(adjacent && index === 0 ? { error: { type: "unknown", message: "Provider unavailable" } } : {}),
            content: [
              { id: "reasoning-0", type: "reasoning", text: `Reasoning ${index}` },
              { id: "txt-0", type: "text", text },
            ],
          }),
        ),
        ...(adjacent
          ? [
              {
                id: "memory-notice",
                type: "synthetic" as const,
                sessionID: "session",
                text: "Saved 2 memories",
                time: { created: 7 },
                metadata: { modelVisible: false, memorySavedVerb: "Saved", memorySavedPaths: ["D:/memory/a.md"] },
              },
            ]
          : []),
      ]
      const adapted = adaptSessionMessages(native, undefined)
      const user = adapted[0].info
      if (user.role !== "user") throw new Error("Expected adapted user")
      // Pure projection inputs use the same message-qualified PartGroup identity as
      // the renderer. The browser suite exercises native HTTP -> Timeline -> DOM.
      const refs = adapted.flatMap((item) =>
        item.info.role === "assistant" ? item.parts.map((part) => ({ part })) : [],
      )
      const input = [
        new TimelineRow.UserMessage({ userMessageID: user.id, anchor: true }),
        ...refs.map(
          ({ part }, index) =>
            new TimelineRow.AssistantPart({
              userMessageID: user.id,
              previousAssistantPart: index > 0,
              group: {
                type: "part",
                key: `part:${part.messageID}:${part.id}`,
                ref: { messageID: part.messageID, partID: part.id },
              },
            }),
        ),
        ...(adjacent ? [new TimelineRow.Error({ userMessageID: user.id, text: "Provider unavailable" })] : []),
      ]
      const projected = webProcessRows(input, refs)
      expect(projected.map((row) => row._tag)).toEqual(
        adjacent
          ? ["UserMessage", "Process", "AssistantPart", "Process", "AssistantPart", "Error"]
          : ["UserMessage", "Process", "AssistantPart", "Process", "AssistantPart"],
      )
      const process = projected.find((row) => row._tag === "Process")
      if (!process || process._tag !== "Process") throw new Error("Missing real process")
      expect(process.groups.map((group) => group.key)).toEqual(["part:assistant-0:reasoning-0"])
      expect(TimelineRow.key(process)).toBe("process:user:part:assistant-0:reasoning-0")
      const answer = projected[4]
      if (answer._tag !== "AssistantPart" || answer.group.type !== "part") throw new Error("Missing final answer")
      expect(answer.group.ref).toEqual({ messageID: "assistant-1", partID: "txt-0" })
      if (adjacent) {
        const error = projected.at(-1)
        if (error?._tag !== "Error") throw new Error("Missing independent error")
        expect(error.text).toBe("Provider unavailable")
      }
    },
  )

  test.each(["Saved", "Improved"])(
    "attaches a durable %s memory notice to the final answer without another transcript row",
    (verb) => {
      const notice = adaptSessionMessages(
        [
          {
            id: "memory-notice",
            sessionID: "session",
            type: "synthetic",
            text: `${verb} 2 memories`,
            time: { created: 10 },
            metadata: {
              modelVisible: false,
              memorySavedPaths: ["D:/project/memory/feedback.md", "D:/project/memory/review.md"],
              memorySavedVerb: verb,
            },
          },
        ],
        undefined,
      )[0].parts[0]
      const row = new TimelineRow.AssistantPart({
        userMessageID: "user",
        previousAssistantPart: true,
        group: { type: "part", key: `part:${notice.id}`, ref: { messageID: notice.messageID, partID: notice.id } },
      })
      const result = webProcessRows([...rows, row], [...refs, { part: notice }])
      expect(isWebMemoryNotification(notice)).toBe(true)
      expect(result.map((item) => item._tag)).toEqual(["Process", "AssistantPart", "AssistantPart"])
      const paths = ["D:/project/memory/feedback.md", "D:/project/memory/review.md"]
      expect(result.slice(1)).toMatchObject([rows[2], { ...rows[3], memoryPaths: paths }])
      expect(webMemoryUpdate([...parts, notice, notice])).toEqual({
        anchor: '["assistant","answer"]',
        paths,
      })
      const process = result[0]
      if (process._tag !== "Process") throw new Error("Process row missing")
      expect(process.groups.map((group) => group.key)).toEqual(["part:reason", "part:read"])
      expect(webProcessRows([row], [{ part: notice }])).toMatchObject([{ ...row, memoryPaths: paths }])
    },
  )

  test("does not classify ordinary answers, local commands, task notifications or malformed metadata as memory notices", () => {
    const text = {
      id: "text",
      sessionID: "session",
      messageID: "assistant",
      type: "text" as const,
      text: "Saved 2 memories",
    }
    const metadata = { modelVisible: false, memorySavedVerb: "Saved", memorySavedPaths: ["D:/memory/a.md"] }
    const candidates: Part[] = [
      { ...text, metadata },
      { ...text, synthetic: true },
      { ...text, synthetic: true, metadata: { memoryCommandOutput: true } },
      { ...text, synthetic: true, metadata: { taskNotification: true } },
      { ...text, synthetic: true, metadata: { ...metadata, modelVisible: true } },
      { ...text, synthetic: true, metadata: { ...metadata, memorySavedVerb: "Other" } },
      { ...text, synthetic: true, metadata: { ...metadata, memorySavedPaths: [] } },
      { ...text, synthetic: true, metadata: { ...metadata, memorySavedPaths: [1] } },
      { ...text, synthetic: true, metadata: { ...metadata, memorySavedPaths: [""] } },
    ]
    candidates.forEach((part) => {
      expect(isWebMemoryNotification(part)).toBe(false)
      const row = new TimelineRow.AssistantPart({
        userMessageID: "user",
        previousAssistantPart: true,
        group: { type: "part", key: `part:${part.id}`, ref: { messageID: part.messageID, partID: part.id } },
      })
      expect(webProcessRows([...rows, row], [...refs, { part }]).at(-1)).toBe(row)
    })
  })

  test("folds only reasoning and tools and leaves narration and final text visible", () => {
    const result = webProcessRows(rows, refs)
    expect(result.map((row) => row._tag)).toEqual(["Process", "AssistantPart", "AssistantPart"])
    const process = result[0]
    if (process._tag !== "Process") throw new Error("Process row missing")
    expect(process.groups.map((group) => group.key)).toEqual(["part:reason", "part:read"])
    expect(TimelineRow.key(process)).toBe("process:user:part:reason")
    expect(result[1]).toBe(rows[2])
    expect(result[2]).toBe(rows[3])
  })
  test("preserves interruption and error boundaries outside collapsed process content", () => {
    const divider = new TimelineRow.TurnDivider({ userMessageID: "user", label: "interrupted" })
    const error = new TimelineRow.Error({ userMessageID: "user", text: "Provider unavailable" })
    const result = webProcessRows([rows[0], divider, rows[1], rows[2], rows[3], error], refs)
    expect(result.map((row) => row._tag)).toEqual([
      "Process",
      "TurnDivider",
      "Process",
      "AssistantPart",
      "AssistantPart",
      "Error",
    ])
    expect(result[1]).toBe(divider)
    expect(result.at(-1)).toBe(error)
  })
  test("keeps group identity stable as new steps arrive", () => {
    expect(TimelineRow.key(webProcessRows(rows.slice(0, 1), refs)[0])).toBe(
      TimelineRow.key(webProcessRows(rows, refs)[0]),
    )
    expect(rows.map((row) => row.group.key)).toEqual(["part:reason", "part:read", "part:note", "part:answer"])
  })
})
