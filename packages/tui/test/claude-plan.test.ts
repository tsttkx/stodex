import { expect, test } from "bun:test"
import path from "node:path"
import { planPathForSession } from "../src-ink/state"

test("Claude plan boundary derives the Stodex plan path from session identity", () => {
  expect(planPathForSession("C:/Users/PC/.local/share/stodex/plans", { slug: "calm-otter", time: { created: 123 } })).toBe(
    path.join("C:/Users/PC/.local/share/stodex/plans", "123-calm-otter.md"),
  )
})
