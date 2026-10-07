import { describe, expect, test } from "bun:test"
import {
  normalizeWebSessionTag,
  webSessionTag,
  webSessionTagDescription,
  webSessionTagMetadata,
} from "./web-session-tag"

describe("CLI-compatible Web session tags", () => {
  test("normalizes full width text and strips invisible controls without slugifying user tags", () => {
    expect(normalizeWebSessionTag("  Ｒｅｖｉｅｗ\u200b\u202e 项目\u0000  ")).toBe("Review 项目")
    expect(normalizeWebSessionTag("\u200b\u2066\n")).toBe("")
    expect(normalizeWebSessionTag("#Mixed-Case / Notes")).toBe("#Mixed-Case / Notes")
  })
  test("tag updates and removal preserve the full fork transcript and unrelated runtime metadata", () => {
    const metadata = {
      claudeTag: "old",
      permissionMode: "plan",
      forkTranscript: { querySource: "agent:fork", messages: [{ id: "original", text: "inherited context" }] },
      custom: { retained: true },
    }
    const replaced = webSessionTagMetadata(metadata, "new")
    expect(webSessionTag(replaced)).toBe("new")
    expect(replaced.forkTranscript).toEqual(metadata.forkTranscript)
    const removed = webSessionTagMetadata(replaced)
    expect(Object.hasOwn(removed, "claudeTag")).toBe(false)
    expect(removed).toEqual({
      permissionMode: "plan",
      forkTranscript: metadata.forkTranscript,
      custom: { retained: true },
    })
    expect(metadata.claudeTag).toBe("old")
  })
  test("resume descriptions expose searchable tags and leave untagged or invalid metadata unchanged", () => {
    expect(webSessionTagDescription("Project workspace", { claudeTag: "release-audit" })).toBe(
      "Project workspace · #release-audit",
    )
    expect(webSessionTagDescription("Project workspace", { claudeTag: null })).toBe("Project workspace")
    expect(webSessionTagDescription("Project workspace", undefined)).toBe("Project workspace")
  })
})
