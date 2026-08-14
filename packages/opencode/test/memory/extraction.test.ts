import { beforeEach, describe, expect, test } from "bun:test"
import { MemoryExtraction } from "@/memory/extraction"
import { SessionID } from "@/session/schema"

function context(label: string) {
  return {
    extraction: {
      sessionID: SessionID.make("ses_test"),
      messages: [],
      memoryDir: `memory-${label}`,
      worktree: `worktree-${label}`,
    },
    instance: { directory: `directory-${label}` },
    user: { agent: `agent-${label}`, model: { providerID: "provider", modelID: `model-${label}` } },
  } as unknown as MemoryExtraction.Context
}

describe("MemoryExtraction queue", () => {
  beforeEach(() => MemoryExtraction.reset())

  test("coalesces to the latest complete extraction context", () => {
    const first = context("first")
    const second = context("second")
    const latest = context("latest")

    expect(MemoryExtraction.enqueue(first)).toBe(true)
    expect(MemoryExtraction.enqueue(second)).toBe(false)
    expect(MemoryExtraction.enqueue(latest)).toBe(false)
    expect(MemoryExtraction.next(first.extraction.sessionID)).toBe(latest)
  })

  test("releases the queue after the pending context is consumed", () => {
    const first = context("first")
    expect(MemoryExtraction.enqueue(first)).toBe(true)
    expect(MemoryExtraction.next(first.extraction.sessionID)).toBeUndefined()
    expect(MemoryExtraction.enqueue(context("next"))).toBe(true)
  })
})
