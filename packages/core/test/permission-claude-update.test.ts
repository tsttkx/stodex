import { expect, test } from "bun:test"
import { ClaudePermissionUpdate } from "@opencode-ai/core/permission/claude-update"

for (const name of ["constructor", "toString", "valueOf", "__proto__"]) {
  test(`permission updates retain literal tool name ${name}`, () => {
    expect(ClaudePermissionUpdate.resolveToolName(name, [])).toBe(name)
    expect(ClaudePermissionUpdate.resolveToolName(name, ["read", name])).toBe(name)
    const updated = ClaudePermissionUpdate.apply(
      { permission: {} },
      {
        type: "addRules",
        rules: [{ toolName: name, ruleContent: "private" }],
        behavior: "deny",
        destination: "session",
      },
      ["read", name],
    )
    expect(ClaudePermissionUpdate.settingsRules(updated, [])).toEqual([
      { permission: name, pattern: "private", action: "deny" },
    ])
    expect(Object.getPrototypeOf(updated.permission)).toBe(Object.prototype)
  })
}

test("permission settings retain own keys while round-tripping multiple rules", () => {
  const rules = [
    { permission: "__proto__", pattern: "private", action: "deny" },
    { permission: "__proto__", pattern: "shared", action: "ask" },
    { permission: "constructor", pattern: "*", action: "deny" },
  ] as const
  const settings = ClaudePermissionUpdate.rulesSettings([...rules])
  expect(ClaudePermissionUpdate.settingsRules(settings, [])).toEqual([...rules])
  expect(Object.getPrototypeOf(settings.permission)).toBe(Object.prototype)
})

test("permission updates preserve aliases, replace and remove semantics", () => {
  const initial = ClaudePermissionUpdate.apply(
    { permission: {} },
    {
      type: "addRules",
      rules: [{ toolName: "Bash", ruleContent: "git:*" }],
      behavior: "allow",
      destination: "session",
    },
    ["bash"],
  )
  expect(ClaudePermissionUpdate.settingsRules(initial, [])).toEqual([
    { permission: "bash", pattern: "git", action: "allow" },
    { permission: "bash", pattern: "git *", action: "allow" },
  ])
  const replaced = ClaudePermissionUpdate.apply(
    initial,
    {
      type: "replaceRules",
      rules: [{ toolName: "Read" }],
      behavior: "allow",
      destination: "session",
    },
    ["read"],
  )
  expect(ClaudePermissionUpdate.settingsRules(replaced, [])).toEqual([
    { permission: "read", pattern: "*", action: "allow" },
  ])
  const removed = ClaudePermissionUpdate.apply(
    replaced,
    {
      type: "removeRules",
      rules: [{ toolName: "Read" }],
      behavior: "allow",
      destination: "session",
    },
    ["read"],
  )
  expect(ClaudePermissionUpdate.settingsRules(removed, [])).toEqual([])
})
