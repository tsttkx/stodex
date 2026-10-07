import assert from "node:assert/strict"
import path from "node:path"
import type { SessionMessage } from "@stodex-ai/sdk/v2/client"

export function assertUnchangedSessionHistory(
  before: SessionMessage[],
  after: SessionMessage[],
  input: { sessionID: string; memoryDirectory?: string; forbiddenText?: string },
) {
  assert.equal(new Set(after.map((message) => message.id)).size, after.length, "History contains duplicate IDs")
  assert.deepEqual(
    after.slice(0, before.length),
    before,
    "Original history must remain byte-for-field equal and ordered",
  )
  for (const message of after.slice(before.length)) {
    assert.equal(message.type, "synthetic", "Only independent memory notifications may be appended")
    if (message.type !== "synthetic") throw new Error("Unexpected history message")
    assert.deepEqual(Object.keys(message).sort(), ["id", "metadata", "sessionID", "text", "time", "type"])
    assert.equal(message.sessionID, input.sessionID)
    assert.deepEqual(Object.keys(message.time), ["created"])
    assert.equal(Number.isFinite(message.time.created), true)
    assert.ok(message.time.created >= Math.max(...before.map((item) => item.time.created)))
    const metadata = message.metadata
    assert.ok(metadata)
    assert.deepEqual(Object.keys(metadata).sort(), ["memorySavedPaths", "memorySavedVerb", "modelVisible"])
    assert.equal(metadata.modelVisible, false)
    assert.ok(metadata.memorySavedVerb === "Saved" || metadata.memorySavedVerb === "Improved")
    const paths = metadata.memorySavedPaths
    assert.ok(Array.isArray(paths) && paths.length > 0)
    assert.equal(new Set(paths).size, paths.length)
    assert.ok(input.memoryDirectory, "An exact memory directory must be explicitly allowed for appended notices")
    for (const file of paths) {
      assert.equal(typeof file, "string")
      if (typeof file !== "string") throw new Error("Invalid memory path")
      const normalized = file.replaceAll("\\", "/")
      assert.match(normalized, /^(?:[a-zA-Z]:\/|\/)/)
      const relative = path.posix.relative(input.memoryDirectory.replaceAll("\\", "/"), normalized)
      assert.ok(relative && relative !== ".." && !relative.startsWith("../") && !path.posix.isAbsolute(relative))
      assert.equal(path.posix.extname(relative), ".md")
    }
    assert.equal(
      message.text,
      `${metadata.memorySavedVerb} ${paths.length} ${paths.length === 1 ? "memory" : "memories"}`,
    )
  }
  if (input.forbiddenText)
    assert.equal(JSON.stringify(after).includes(input.forbiddenText), false, "Child result leaked into host history")
}
