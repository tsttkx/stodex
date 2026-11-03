import { expect, test } from "bun:test"
import path from "node:path"
import { MemoryScan } from "../../src/memory/scan"
import { tmpdir } from "../fixture/fixture"

test("memory scanning loads Markdown metadata on demand and skips invalid files", async () => {
  await using directory = await tmpdir()
  await Bun.write(path.join(directory.path, "nested", "note.md"), '---\ndescription: "Remember: source context"\ntype: feedback\n---\nBody')
  await Bun.write(path.join(directory.path, "MEMORY.md"), "Index")
  await Bun.write(path.join(directory.path, "broken.md"), "---\ndescription: [unclosed\n---\nBody")
  const records = await MemoryScan.files(directory.path, new AbortController().signal)
  expect(records).toHaveLength(1)
  expect(records[0]).toMatchObject({
    filename: path.join("nested", "note.md"),
    description: "Remember: source context",
    type: "feedback",
  })
  expect(MemoryScan.manifest(records)).toContain("[feedback]")
})

test("memory scanning retains empty-directory and cancellation behavior", async () => {
  await using directory = await tmpdir()
  expect(await MemoryScan.files(directory.path, new AbortController().signal)).toEqual([])
  await Bun.write(path.join(directory.path, "note.md"), "---\ndescription: note\n---\nBody")
  expect(await MemoryScan.files(directory.path, AbortSignal.abort())).toEqual([])
})
