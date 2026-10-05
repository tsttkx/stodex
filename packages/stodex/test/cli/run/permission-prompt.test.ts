import { describe, expect, test } from "bun:test"
import path from "node:path"
import {
  applyClaudePermissionUpdateToSettings,
  parseClaudePermissionPromptResult,
  permissionSettingsRules,
  type PermissionSettings,
  type PermissionUpdate,
} from "../../../src/cli/claude-permission-prompt"

describe("Claude permission prompt tool result", () => {
  test("parses allow and deny results", () => {
    expect(
      parseClaudePermissionPromptResult(
        JSON.stringify({
          behavior: "allow",
          updatedInput: { command: "pwd" },
          updatedPermissions: [
            {
              type: "addRules",
              rules: [{ toolName: "Bash", ruleContent: "pwd" }],
              behavior: "allow",
              destination: "session",
            },
          ],
          toolUseID: "call-1",
          decisionClassification: "user_temporary",
        }),
      ),
    ).toMatchObject({ behavior: "allow", updatedInput: { command: "pwd" } })
    expect(
      parseClaudePermissionPromptResult(
        JSON.stringify({ behavior: "deny", message: "not allowed", interrupt: true }),
      ),
    ).toEqual({ behavior: "deny", message: "not allowed", interrupt: true })
  })

  test("ignores malformed optional permission metadata like Claude", () => {
    expect(
      parseClaudePermissionPromptResult(
        JSON.stringify({
          behavior: "allow",
          updatedInput: {},
          updatedPermissions: [{ type: "unknown" }],
          decisionClassification: "unknown",
        }),
      ),
    ).toEqual({
      behavior: "allow",
      updatedInput: {},
      updatedPermissions: undefined,
      decisionClassification: undefined,
    })
  })

  test("rejects malformed JSON and required fields", () => {
    expect(() => parseClaudePermissionPromptResult("not-json")).toThrow()
    expect(() => parseClaudePermissionPromptResult(JSON.stringify({ behavior: "allow" }))).toThrow()
    expect(() => parseClaudePermissionPromptResult(JSON.stringify({ behavior: "deny" }))).toThrow()
  })

  test("applies all Claude permission update variants in order", () => {
    const directoryA = path.resolve("permission-directory-a")
    const directoryB = path.resolve("permission-directory-b")
    const updates: PermissionUpdate[] = [
      {
        type: "addRules",
        rules: [{ toolName: "Bash", ruleContent: "git:*" }],
        behavior: "deny",
        destination: "session",
      },
      {
        type: "replaceRules",
        rules: [{ toolName: "Read", ruleContent: "new.txt" }],
        behavior: "ask",
        destination: "session",
      },
      {
        type: "removeRules",
        rules: [{ toolName: "Bash", ruleContent: "old" }],
        behavior: "allow",
        destination: "session",
      },
      { type: "addDirectories", directories: [directoryB], destination: "session" },
      { type: "removeDirectories", directories: [directoryA], destination: "session" },
      { type: "setMode", mode: "plan", destination: "session" },
    ]
    const settings = updates.reduce<PermissionSettings>(
      (current, update) => applyClaudePermissionUpdateToSettings(current, update, ["bash", "read"]),
      {
        permission: {
          bash: { old: "allow" as const },
          read: { "old.txt": "ask" as const },
          external_directory: { [path.join(directoryA, "*")]: "allow" as const },
        },
      },
    )

    expect(settings.permissionMode).toBe("plan")
    expect(permissionSettingsRules(settings, ["bash", "read"])).toEqual([
      { permission: "edit", pattern: "*", action: "deny" },
      { permission: "bash", pattern: "*", action: "deny" },
      { permission: "bash", pattern: "git", action: "deny" },
      { permission: "bash", pattern: "git *", action: "deny" },
      { permission: "external_directory", pattern: path.join(directoryB, "*"), action: "allow" },
      { permission: "read", pattern: "new.txt", action: "ask" },
    ])
  })
})
