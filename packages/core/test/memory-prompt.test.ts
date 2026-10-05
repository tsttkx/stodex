import { expect, test } from "bun:test"
import path from "node:path"
import { MemoryPrompt } from "../src/memory/prompt"
import { tmpdir } from "./fixture/tmpdir"

test.each(["界".repeat(10_000), "x" + "🙂".repeat(12_500), "header\n" + "界".repeat(10_000)])(
  "memory truncation measures and bounds UTF-8 without splitting characters %#",
  (content) => {
    const result = MemoryPrompt.truncateEntrypointContent(content)
    expect(result.byteCount).toBe(Buffer.byteLength(content))
    expect(result.wasByteTruncated).toBe(true)
    const retained = result.content.split("\n\n> WARNING:")[0]!
    expect(Buffer.byteLength(retained)).toBeLessThanOrEqual(MemoryPrompt.MAX_ENTRYPOINT_BYTES)
    expect(retained.isWellFormed()).toBe(true)
    expect(content.startsWith(retained)).toBe(true)
    expect(result.content).toContain("Only part of it was loaded")
  },
)

test("memory keeps exact byte and line boundaries and uses the first exceeded limit", () => {
  const exact = "🙂".repeat(6250)
  expect(MemoryPrompt.truncateEntrypointContent(exact)).toMatchObject({
    content: exact,
    byteCount: 25000,
    wasByteTruncated: false,
    wasLineTruncated: false,
  })
  const lines = Array.from({ length: 200 }, (_, index) => `line-${index}`)
  expect(MemoryPrompt.truncateEntrypointContent(lines.join("\n")).content).toBe(lines.join("\n"))
  const truncated = MemoryPrompt.truncateEntrypointContent([...lines, "界".repeat(10000)].join("\n"))
  expect(truncated.content.split("\n\n> WARNING:")[0]).toBe(lines.join("\n"))
  expect(truncated.wasByteTruncated).toBe(true)
  expect(truncated.wasLineTruncated).toBe(true)
})

test("the file-backed memory prompt applies the UTF-8 bound", async () => {
  await using tmp = await tmpdir()
  await Bun.write(path.join(tmp.path, "MEMORY.md"), "界".repeat(10000))
  const prompt = await MemoryPrompt.buildMemoryPrompt({
    displayName: "Memory",
    memoryDir: tmp.path,
    transcriptDir: tmp.path,
  })
  const index = prompt.split("## MEMORY.md\n\n")[1]!
  expect(index).toContain("Only part of it was loaded")
  expect(Buffer.byteLength(index.split("\n\n> WARNING:")[0]!)).toBeLessThanOrEqual(MemoryPrompt.MAX_ENTRYPOINT_BYTES)
})
