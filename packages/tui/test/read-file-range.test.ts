import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

test.each([
  { name: "native", load: () => import("../src-claude/utils/readFileInRange") },
  { name: "reference", load: () => import("../src-ccb/utils/readFileInRange") },
])("$name file reader keeps UTF-8, CRLF, limits and cancellation correct across streaming chunks", async ({ load }) => {
  const reader = await load()
  const directory = await mkdtemp(join(tmpdir(), "stodex-file-range-"))
  try {
    for (const large of [false, true]) {
      // With the BOM, the first Chinese character straddles the 512 KiB read boundary.
      const first = `${large ? "x".repeat(512 * 1024 - 4) : ""}中文🙂`
      const content = `\ufeff${first}\r\n保留第二行\r\n第三行\r\n${large ? "filler".repeat(2 * 1024 * 1024) : "filler"}\r\n结束`
      const file = join(directory, large ? "stream.txt" : "small.txt")
      await Bun.write(file, content)
      const head = await reader.readFileInRange(file, 0, 1)
      expect(head.content).toBe(first)
      expect(head.content).not.toContain("\ufffd")
      expect(head.totalLines).toBe(5)
      const slice = await reader.readFileInRange(file, 1, 2)
      expect(slice.content).toBe("保留第二行\n第三行")
      expect(slice.readBytes).toBe(Buffer.byteLength(slice.content))
      expect(slice.lineCount).toBe(2)
      expect(slice.totalLines).toBe(5)
      expect(slice.totalBytes).toBe(Buffer.byteLength(content) - 3)
      const limited = await reader.readFileInRange(file, 1, 2, Buffer.byteLength("保留第二行"), undefined, { truncateOnByteLimit: true })
      expect(limited.content).toBe("保留第二行")
      expect(limited.lineCount).toBe(1)
      expect(limited.truncatedByBytes).toBe(true)
      expect(limited.totalLines).toBe(5)
      await expect(reader.readFileInRange(file, 0, undefined, 10)).rejects.toBeInstanceOf(reader.FileTooLargeError)
      await expect(reader.readFileInRange(file, 0, 1, undefined, AbortSignal.abort())).rejects.toHaveProperty("name", "AbortError")
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
