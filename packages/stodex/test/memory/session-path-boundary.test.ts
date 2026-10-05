import { expect, test } from "bun:test"
import path from "node:path"
import { MemoryPaths } from "../../src/memory/paths"
import { MemoryDreamTranscripts } from "../../src/memory/dream-transcripts"
import { tmpdir } from "../fixture/fixture"

test("session memory rejects path separators and Windows alternate streams in IDs", () => {
  const instance = {
    directory: path.resolve("project"),
    worktree: path.resolve("project"),
    project: { worktree: path.resolve("project") },
  } as Parameters<typeof MemoryPaths.session>[0]["instance"]
  for (const sessionID of ["ses_/../../escape", "ses_\\..\\..\\escape", "ses_:stream", "ses_\0invalid"]) {
    expect(() => MemoryPaths.session({ instance, sessionID })).toThrow("Invalid session ID")
  }
  expect(MemoryPaths.session({ instance, sessionID: "ses_valid" })).toEndWith(
    path.join("ses_valid", "session-memory") + path.sep,
  )
})

test("dream transcript export cannot escape its target directory", async () => {
  await using tmp = await tmpdir()
  const error = await MemoryDreamTranscripts.write(path.join(tmp.path, "transcripts"), [
    { sessionID: "ses_/../../escaped", messages: [] },
  ]).then(
    () => undefined,
    (cause: unknown) => cause,
  )
  expect(error).toBeInstanceOf(Error)
  expect(await Bun.file(path.join(tmp.path, "escaped.jsonl")).exists()).toBe(false)
})

test("session memory paths preserve exact ID spelling and ordinary IDs", () => {
  const directory = path.resolve("project")
  const instance = { directory, worktree: directory, project: { worktree: directory } } as Parameters<
    typeof MemoryPaths.session
  >[0]["instance"]
  const ids = ["ses_é", "ses_e\u0301", "ses_valid", "ses_a.b-c_123"]
  const paths = ids.map((sessionID) => MemoryPaths.session({ instance, sessionID }))
  expect(new Set(paths).size).toBe(ids.length)
  paths.forEach((file, index) => expect(file).toEndWith(path.join(ids[index], "session-memory") + path.sep))
})
