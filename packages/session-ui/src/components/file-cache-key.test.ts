import { expect, test } from "bun:test"
import { sampledChecksum } from "@opencode-ai/core/util/encode"
import { FileRenderer } from "@pierre/diffs"

test.each([0, 75000, 300000, 599999])("large file cache invalidates a same-length edit at offset %i", (offset) => {
  const contents = "a".repeat(600000)
  const changed = contents.slice(0, offset) + "b" + contents.slice(offset + 1)
  const before = { name: "large.txt", contents, cacheKey: sampledChecksum(contents) }
  const after = { name: "large.txt", contents: changed, cacheKey: sampledChecksum(changed) }
  const renderer = new FileRenderer()
  try {
    renderer.getOrCreateLineCache(before)
    expect(renderer.getOrCreateLineCache(after).join("") === changed).toBe(true)
  } finally {
    renderer.cleanUp()
  }
})

test("unchanged large content and small content retain stable cache keys", () => {
  const contents = "a".repeat(600000)
  expect(sampledChecksum(contents)).toBe(sampledChecksum(contents.slice()))
  expect(sampledChecksum("small")).toBe(sampledChecksum("small", 5))
  expect(sampledChecksum("")).toBeUndefined()
})

test.each([600000, 5000000, 10000000])("records file cache checksum cost for %i characters", (size) => {
  const content = "a".repeat(size)
  sampledChecksum(content)
  const start = performance.now()
  for (let i = 0; i < 10; i++) sampledChecksum(content)
  console.info(`file checksum ${size}: ${((performance.now() - start) / 10).toFixed(2)}ms mean`)
})
