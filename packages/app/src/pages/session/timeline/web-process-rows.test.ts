import { describe, expect, test } from "bun:test"
import type { Part } from "@stodex-ai/sdk/v2"
import { TimelineRow } from "./timeline-row"
import { isWebMemoryNotification, webProcessRows } from "./web-process-rows"
import { adaptSessionMessages } from "@/context/session-v2-messages"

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

describe("CodeBuddy Web process projection", () => {
  test.each(["Saved", "Improved"])(
    "keeps the final answer and a durable %s memory notice independently visible",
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
      expect(result.slice(1)).toEqual([rows[3], row])
      const process = result[0]
      if (process._tag !== "Process") throw new Error("Process row missing")
      expect(process.groups.map((group) => group.key)).toEqual(["part:reason", "part:read", "part:note"])
      expect(webProcessRows([row], [{ part: notice }])).toEqual([row])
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

  test("folds reasoning, tool output and intermediate notes while keeping the final answer visible", () => {
    const result = webProcessRows(rows, refs)
    expect(result.map((row) => row._tag)).toEqual(["Process", "AssistantPart"])
    const process = result[0]
    if (process._tag !== "Process") throw new Error("Process row missing")
    expect(process.groups.map((group) => group.key)).toEqual(["part:reason", "part:read", "part:note"])
    expect(TimelineRow.key(process)).toBe("process:user:part:reason")
    expect(result[1]).toBe(rows[3])
  })
  test("preserves interruption and error boundaries outside collapsed process content", () => {
    const divider = new TimelineRow.TurnDivider({ userMessageID: "user", label: "interrupted" })
    const error = new TimelineRow.Error({ userMessageID: "user", text: "Provider unavailable" })
    const result = webProcessRows([rows[0], divider, rows[1], rows[2], rows[3], error], refs)
    expect(result.map((row) => row._tag)).toEqual(["Process", "TurnDivider", "Process", "AssistantPart", "Error"])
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
