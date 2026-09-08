import { expect, test } from "bun:test"
import { deriveBranchTitle } from "../src-ink/claude-branch"

test("Claude branch boundary uses an explicit title or source branch suffix", () => {
  expect(deriveBranchTitle("Original", " Feature work ")).toBe("Feature work")
  expect(deriveBranchTitle("Original")).toBe("Original (Branch)")
  expect(deriveBranchTitle(undefined)).toBe("Branched conversation (Branch)")
})
