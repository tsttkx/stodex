import { expect, test } from "bun:test"
import { normalizeDiffFiles } from "../src-ink/claude-diff-panel"

test("Claude diff boundary orders files and parses source hunks", () => {
  const files = normalizeDiffFiles([
    { file: "z.ts", additions: 1, deletions: 0, status: "modified", patch: "@@ -1,1 +1,1 @@\n-old\n+new\n" },
    { file: "a.ts", additions: 0, deletions: 1, status: "deleted" },
  ])
  expect(files.map((file) => file.file)).toEqual(["a.ts", "z.ts"])
  expect(files[1].hunks).toHaveLength(1)
  expect(files[1].hunks[0]?.newStart).toBe(1)
  expect(normalizeDiffFiles([{ file: "broken", additions: 0, deletions: 0, patch: "not a patch" }])[0]?.hunks).toEqual([])
})
