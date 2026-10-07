import { expect, test } from "bun:test"
import type { SessionMessage } from "@stodex-ai/sdk/v2/client"
import { assertUnchangedSessionHistory } from "./session-history-invariant"

const first = { id: "msg_1", type: "user", text: "host marker", time: { created: 1 } } satisfies SessionMessage
const before: SessionMessage[] = [
  first,
  { id: "msg_2", type: "user", text: "second host message", time: { created: 2 } },
]
const notice: Extract<SessionMessage, { type: "synthetic" }> = {
  id: "msg_3",
  sessionID: "ses_host",
  type: "synthetic",
  text: "Saved 1 memory",
  time: { created: 3 },
  metadata: {
    modelVisible: false,
    memorySavedVerb: "Saved",
    memorySavedPaths: ["C:\\config\\projects\\test\\memory\\audit.md"],
  },
}
const input = { sessionID: "ses_host", memoryDirectory: "C:/config/projects/test/memory", forbiddenText: "CHILD_ONLY" }

test("immutable source history accepts only validated independent memory notices", () => {
  expect(() => assertUnchangedSessionHistory(before, before, input)).not.toThrow()
  expect(() => assertUnchangedSessionHistory(before, [...before, notice], input)).not.toThrow()
  expect(() =>
    assertUnchangedSessionHistory(
      before,
      [
        ...before,
        { ...notice, text: "Improved 1 memory", metadata: { ...notice.metadata, memorySavedVerb: "Improved" } },
      ],
      input,
    ),
  ).not.toThrow()
})

test.each([
  [before[1]!, before[0]!],
  [before[0]!],
  [...before, before[0]!],
  [before[0]!, notice, before[1]!],
  [{ ...first, text: "changed" }, before[1]!],
  [...before, { id: "msg_new", type: "user", text: "injected", time: { created: 3 } }],
  [
    ...before,
    {
      id: "msg_new",
      type: "assistant",
      agent: "general",
      model: { providerID: "codemao", id: "gpt-5.6-luna" },
      content: [{ type: "text", id: "part_new", text: "CHILD_ONLY" }],
      time: { created: 3, completed: 4 },
    },
  ],
  [...before, { ...notice, sessionID: "ses_child" }],
  [...before, { ...notice, text: "Saved 2 memories" }],
  [...before, { ...notice, text: "CHILD_ONLY" }],
  [...before, { ...notice, metadata: { ...notice.metadata, modelVisible: true } }],
  [...before, { ...notice, metadata: { ...notice.metadata, extra: "hidden pollution" } }],
  [...before, { ...notice, metadata: { ...notice.metadata, memorySavedVerb: "Unknown" } }],
  [...before, { ...notice, metadata: { ...notice.metadata, memorySavedPaths: [] } }],
  [
    ...before,
    { ...notice, metadata: { ...notice.metadata, memorySavedPaths: ["C:/config/projects/other/memory/audit.md"] } },
  ],
  [
    ...before,
    {
      ...notice,
      metadata: { ...notice.metadata, memorySavedPaths: ["C:/config/projects/test/memory/../../other/audit.md"] },
    },
  ],
  [
    ...before,
    { ...notice, metadata: { ...notice.metadata, memorySavedPaths: ["C:/config/projects/test/memory/CHILD_ONLY.md"] } },
  ],
  [
    ...before,
    { ...notice, metadata: { ...notice.metadata, memorySavedPaths: ["C:/config/projects/test/memory/audit.ts"] } },
  ],
] satisfies SessionMessage[][])("source-history invariant rejects corruption %#", (...after) => {
  expect(() => assertUnchangedSessionHistory(before, after, input)).toThrow()
})

test("memory notifications require an explicitly selected directory", () => {
  expect(() => assertUnchangedSessionHistory(before, [...before, notice], { sessionID: "ses_host" })).toThrow()
})
