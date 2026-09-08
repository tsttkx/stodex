import { describe, expect, test } from "bun:test"
import { claudeAddDirectoryOptions, claudeAddDirectoryPattern, claudeRememberDirectoryPatch } from "../src-ink/claude-add-dir"

describe("Claude add-dir boundary", () => {
  test("keeps the source three-choice remember contract", () => {
    expect(claudeAddDirectoryOptions.map((item) => item.label)).toEqual([
      "Yes, for this session",
      "Yes, and remember this directory",
      "No",
    ])
  })

  test("maps remember to the Stodex project permission patch", () => {
    const absolute = "C:\\workspace\\shared"
    expect(claudeAddDirectoryPattern(absolute)).toBe("C:\\workspace\\shared\\*")
    expect(claudeRememberDirectoryPatch(absolute)).toEqual({
      permission: {
        external_directory: {
          "C:\\workspace\\shared\\*": "allow",
        },
      },
    })
  })
})
