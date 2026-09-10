import { expect, test } from "bun:test"
import { Schema } from "effect"
import path from "node:path"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { MemoryWrites } from "@opencode-ai/core/session/runner/memory-writes"

const directory = path.resolve("memory-fixture")

function message(status: string, files: string[], name = "write") {
  return Schema.decodeUnknownSync(SessionMessage.Assistant)({
    type: "assistant",
    id: "msg_memory_test",
    agent: "build",
    model: { providerID: "test", id: "test" },
    time: { created: 0 },
    content: files.map((file, index) => ({
      type: "tool",
      id: `write-${index}`,
      name,
      time: { created: 0 },
      state:
        status === "pending"
          ? { status, input: JSON.stringify({ path: file }) }
          : {
              status,
              input: { file_path: file },
              content: [],
              structured: {},
              ...(status === "error" ? { error: { type: "unknown", message: "Write failed" } } : {}),
            },
    })),
  })
}

test.each(["pending", "running", "error", "completed"])("memory writes count only successful tools: %s", (status) => {
  const file = path.join(directory, "feedback.md")
  expect(MemoryWrites.paths([message(status, [file])], directory, process.cwd())).toEqual(
    status === "completed" ? [file] : [],
  )
})

test("memory write paths exclude reads and traversal, resolve relative paths and deduplicate", () => {
  const file = path.join(directory, "feedback.md")
  expect(
    MemoryWrites.paths(
      [
        message("completed", ["feedback.md", file, "../outside.md", path.join(directory + "-other", "feedback.md")]),
        message("completed", ["feedback.md"], "edit"),
        message("completed", ["read-only.md"], "read"),
      ],
      directory,
      directory,
    ),
  ).toEqual([file])
})
