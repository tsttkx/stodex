import { describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { claudeAddDirectoryOptions, claudeAddDirectoryPattern, claudeRememberDirectoryPatch, getClaudeDirectoryCompletions } from "../src-ink/claude-add-dir"

describe("Claude add-dir boundary", () => {
  test("directory completion can find a prefix beyond the first hundred siblings", async () => {
    const root = await mkdtemp(join(tmpdir(), "stodex-directory-completion-"))
    try {
      await Promise.all(Array.from({ length: 105 }, (_, index) => mkdir(join(root, `folder-${String(index).padStart(3, "0")}`))))
      await mkdir(join(root, "target"))
      expect(await getClaudeDirectoryCompletions("tar", root)).toEqual([
        { id: join(root, "target"), displayText: "target/", description: "directory" },
      ])
      expect(await getClaudeDirectoryCompletions("folder-", root, 3)).toHaveLength(3)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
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
