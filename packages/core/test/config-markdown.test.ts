import { expect, test } from "bun:test"
import { ConfigMarkdown } from "../src/config/markdown"

test("repairing an unquoted description preserves inline YAML configuration", () => {
  const parsed = ConfigMarkdown.parse(`---
description: Review code: check correctness
permission: { read: allow, edit: ask }
hooks: [{ type: command, command: verify }]
---
Review the code.
`)
  expect(parsed.data.description).toBe("Review code: check correctness")
  expect(parsed.data.permission).toEqual({ read: "allow", edit: "ask" })
  expect(parsed.data.hooks).toEqual([{ type: "command", command: "verify" }])
  expect(parsed.content.trim()).toBe("Review the code.")
})

test("malformed YAML collections are not silently converted into strings", () => {
  expect(ConfigMarkdown.parseOption(`---
description: Review code: check correctness
permission: { read: allow
---
`)).toBeUndefined()
})
