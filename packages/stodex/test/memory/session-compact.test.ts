import { describe, expect, test } from "bun:test"
import { SessionMemoryCompact } from "@/memory/session-compact"

describe("SessionMemoryCompact.summary", () => {
  test("strips analysis and formats summary tags", () => {
    const result = SessionMemoryCompact.summary({
      content: "<analysis>my thought process</analysis>\n<summary>the summary</summary>",
      memoryPath: "/notes.md",
      wasTruncated: false,
    })
    expect(result).not.toContain("<analysis>")
    expect(result).not.toContain("my thought process")
    expect(result).toContain("Summary:")
    expect(result).toContain("the summary")
    expect(result).not.toContain("<summary>")
  })

  test("preserves content between analysis and summary", () => {
    const result = SessionMemoryCompact.summary({
      content: "<analysis>thoughts</analysis>middle text<summary>final</summary>",
      memoryPath: "/notes.md",
      wasTruncated: false,
    })
    expect(result).toContain("middle text")
    expect(result).toContain("final")
  })

  test("adds the truncated-memory path when sections were truncated", () => {
    const result = SessionMemoryCompact.summary({
      content: "<summary>the summary</summary>",
      memoryPath: "/notes.md",
      wasTruncated: true,
    })
    expect(result).toContain("The full session memory can be viewed at: /notes.md")
  })
})
