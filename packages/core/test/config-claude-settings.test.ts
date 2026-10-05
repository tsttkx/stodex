import { expect, test } from "bun:test"
import { Schema } from "effect"
import { ConfigClaudeSettings } from "@opencode-ai/core/config/claude-settings"
import { ConfigPermissionV1 } from "@opencode-ai/core/v1/config/permission"
import { Permission } from "@opencode-ai/schema/permission"

for (const name of ["__proto__", "constructor", "toString"]) {
  test(`Claude settings retain the custom ${name} tool in V2 permissions`, () => {
    const settings = Schema.decodeUnknownSync(Schema.Struct({ permissions: Permission.Ruleset }))(
      ConfigClaudeSettings.v2({ permissions: { deny: [name], allow: ["Read"] } }),
    )
    expect(settings.permissions).toEqual([
      { action: "read", resource: "*", effect: "allow" },
      { action: name, resource: "*", effect: "deny" },
    ])
  })

  test(`Claude settings retain the custom ${name} tool in V1 permissions`, () => {
    const translated = ConfigClaudeSettings.v1({ permissions: { deny: [name], allow: ["Read"] } })
    const settings = Schema.decodeUnknownSync(Schema.Struct({ permission: ConfigPermissionV1.Info }))(translated)
    expect(Object.hasOwn(settings.permission, name)).toBe(true)
    expect(settings.permission).toEqual({ read: { "*": "allow" }, [name]: { "*": "deny" } })
    expect(JSON.stringify(translated)).toContain(`"${name}":{"*":"deny"}`)
  })
}

test("Claude settings preserve allow, ask, deny precedence and Bash prefix expansion", () => {
  const input = { permissions: { allow: ["Bash(git:*)"], ask: ["Bash(git:*)"], deny: ["Bash(git:*)"] } }
  expect(ConfigClaudeSettings.v1(input)).toMatchObject({ permission: { bash: { git: "deny", "git *": "deny" } } })
  expect(ConfigClaudeSettings.v2(input)).toMatchObject({
    permissions: [
      { action: "bash", resource: "git", effect: "allow" },
      { action: "bash", resource: "git *", effect: "allow" },
      { action: "bash", resource: "git", effect: "ask" },
      { action: "bash", resource: "git *", effect: "ask" },
      { action: "bash", resource: "git", effect: "deny" },
      { action: "bash", resource: "git *", effect: "deny" },
    ],
  })
})
