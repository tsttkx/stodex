import { expect, test } from "bun:test"
import type { Message } from "opencode/session/message"
import { fromV1 } from "../src/components/Share"

type AssistantMetadata = NonNullable<Message.Info["metadata"]["assistant"]>

function message(args: unknown, state: "partial-call" | "call" | "result" = "result") {
  return {
    id: "msg_share",
    role: "assistant",
    parts: [
      {
        type: "tool-invocation",
        toolInvocation: {
          state,
          toolCallId: "call_share",
          toolName: "bash",
          args,
          result: "command output",
        },
      },
    ],
    metadata: {
      sessionID: "ses_share" as Message.Info["metadata"]["sessionID"],
      time: { created: 10, completed: 30 },
      tool: { call_share: { title: "Bash", time: { start: 12, end: 25 }, output: "command output" } },
      assistant: {
        system: [],
        modelID: "model" as AssistantMetadata["modelID"],
        providerID: "provider" as AssistantMetadata["providerID"],
        path: { cwd: "/project", root: "/project" },
        cost: 0.02,
        tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 0 } },
      },
    },
  } satisfies Message.Info
}

test.each(["call", "result"] as const)("legacy %s retains object arguments and tool timing", (status) => {
  const input = { command: "git status", options: { paths: ["src"] } }
  const result = fromV1(message(input, status))
  expect(result).toMatchObject({
    id: "msg_share",
    sessionID: "ses_share",
    role: "assistant",
    time: { created: 10, completed: 30 },
    tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 0 } },
    parts: [{ type: "tool", callID: "call_share", state: { input, time: { start: 12 } } }],
  })
  const part = result.parts[0]
  expect(part?.type).toBe("tool")
  if (part?.type !== "tool") throw new Error("Expected a tool part")
  expect(part.state.status).toBe(status === "call" ? "running" : "completed")
  if (part.state.status === "completed") {
    expect(part.state.output).toBe("command output")
    expect(part.state.time.end).toBe(25)
    expect(part.state.metadata).toEqual({ output: "command output" })
  }
})

test.each([null, undefined, "raw input", 42, ["git", "status"]].map((input) => ({ input })))(
  "legacy non-object tool arguments remain renderable: %j",
  (row) => {
    expect(fromV1(message(row.input)).parts).toMatchObject([
      { type: "tool", state: { status: "completed", input: {}, output: "command output" } },
    ])
  },
)

test("legacy partial calls stay pending until arguments are complete", () => {
  expect(fromV1(message({ command: "git" }, "partial-call")).parts).toMatchObject([
    { type: "tool", state: { status: "pending", input: {}, raw: "" } },
  ])
})

test("legacy user text and file attachments retain their content", () => {
  const source = message({})
  const result = fromV1({
    ...source,
    role: "user",
    parts: [
      { type: "text", text: "Review the attachment" },
      { type: "file", mediaType: "text/plain", filename: "notes.txt", url: "data:text/plain,notes" },
    ],
  })
  expect(result).toMatchObject({
    role: "user",
    parts: [
      { type: "text", text: "Review the attachment" },
      { type: "file", mime: "text/plain", filename: "notes.txt", url: "data:text/plain,notes" },
    ],
  })
})

test("legacy tool results survive delayed per-tool metadata", () => {
  const source: Message.Info = message({ command: "echo test" })
  expect(fromV1({ ...source, metadata: { ...source.metadata, tool: {} } }).parts).toMatchObject([
    { type: "tool", state: { status: "completed", output: "command output" } },
  ])
})

test("legacy assistant records may omit optional assistant metadata", () => {
  const source: Message.Info = message({})
  expect(fromV1({ ...source, metadata: { ...source.metadata, assistant: undefined } })).toMatchObject({
    role: "assistant",
    cost: 0,
    path: { cwd: "", root: "" },
  })
})

test("legacy reasoning parts retain their existing content", () => {
  const source: Message.Info = message({})
  expect(fromV1({ ...source, parts: [{ type: "reasoning", text: "Thinking text" }] }).parts).toMatchObject([
    { type: "reasoning", text: "Thinking text" },
  ])
})
