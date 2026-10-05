import { expect, test } from "bun:test"
import { Schema } from "effect"
import path from "node:path"
import fs from "node:fs/promises"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { MemoryWrites } from "@opencode-ai/core/session/runner/memory-writes"
import { tmpdir } from "./fixture/tmpdir"

const directory = path.resolve("memory-fixture")

test("memory write authorization allows new directories and two-dot or Unicode basenames", async () => {
  await using tmp = await tmpdir()
  const root = path.join(tmp.path, "new", "memory")
  expect(await MemoryWrites.canWrite(root, "..notes.md", root)).toBeTrue()
  expect(await MemoryWrites.canWrite(root, "nested/反馈.md", root)).toBeTrue()
  expect(await MemoryWrites.canWrite(root, "../outside.md", root)).toBeFalse()
  expect(await MemoryWrites.canWrite(root, path.join(root + "-other", "notes.md"), root)).toBeFalse()
  expect(await MemoryWrites.canWrite(root, undefined, root)).toBeFalse()
})

test("memory write authorization resolves internal and external links before accepting missing descendants", async () => {
  await using tmp = await tmpdir()
  const root = path.join(tmp.path, "memory")
  const inside = path.join(root, "inside")
  const outside = path.join(tmp.path, "outside")
  await Promise.all([fs.mkdir(inside, { recursive: true }), fs.mkdir(outside)])
  await Promise.all([
    fs.symlink(inside, path.join(root, "internal"), "junction"),
    fs.symlink(outside, path.join(root, "external"), "junction"),
    fs.symlink(root, path.join(tmp.path, "root-alias"), "junction"),
  ])
  expect(await MemoryWrites.canWrite(root, "internal/new/notes.md", root)).toBeTrue()
  expect(await MemoryWrites.canWrite(root, "external/new/notes.md", root)).toBeFalse()
  const alias = path.join(tmp.path, "root-alias")
  expect(await MemoryWrites.canWrite(alias, "internal/new/notes.md", alias)).toBeTrue()
  expect(await MemoryWrites.canWrite(alias, "external/new/notes.md", alias)).toBeFalse()
})

test("memory write authorization rejects dangling links without creating their targets", async () => {
  await using tmp = await tmpdir()
  const root = path.join(tmp.path, "memory")
  const absent = path.join(tmp.path, "absent")
  await fs.mkdir(root)
  await fs.symlink(absent, path.join(root, "dangling"), "junction")
  expect(await MemoryWrites.canWrite(root, "dangling/new/notes.md", root)).toBeFalse()
  expect(await Bun.file(path.join(absent, "new", "notes.md")).exists()).toBeFalse()
})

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
