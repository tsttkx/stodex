import { describe, expect, test } from "bun:test"
import { HookJSONOutputSchema } from "../src-ccb/entrypoints/sdk/coreSchemas"
import type { HookJSONOutput, SyncHookJSONOutput } from "../src-ccb/entrypoints/sdk/coreTypes"
import { hookJSONOutputSchema, isSyncHookJSONOutput } from "../src-claude/types/hooks"
import type { PermissionRequestResult } from "../src-claude/types/hooks"
import type { PermissionUpdate } from "../src-claude/types/permissions"

const mirrorHooks = await import("../src-ccb/types/hooks")

describe.each([
  { name: "SDK", schema: HookJSONOutputSchema },
  { name: "native hooks", schema: hookJSONOutputSchema },
  { name: "mirror hooks", schema: mirrorHooks.hookJSONOutputSchema },
])("$name output protocol", ({ schema }) => {
  test("preserves all permission update variants and their declared scopes", () => {
    const updates = [
      {
        type: "addRules",
        rules: [{ toolName: "Read", ruleContent: "./src/**" }],
        behavior: "allow",
        destination: "session",
      },
      {
        type: "replaceRules",
        rules: [{ toolName: "Bash", ruleContent: "git status" }],
        behavior: "ask",
        destination: "localSettings",
      },
      { type: "removeRules", rules: [{ toolName: "WebFetch" }], behavior: "deny", destination: "projectSettings" },
      { type: "setMode", mode: "acceptEdits", destination: "cliArg" },
      { type: "addDirectories", directories: ["D:/project"], destination: "userSettings" },
      { type: "removeDirectories", directories: ["D:/old-project"], destination: "session" },
    ] satisfies PermissionUpdate[]
    const input = {
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "allow", updatedInput: { file_path: "src/app.ts" }, updatedPermissions: updates },
      },
    }
    const output: HookJSONOutput = schema().parse(input)
    expect(output).toEqual(input)
    if (!isSyncHookJSONOutput(output)) throw new Error("Expected a synchronous hook response")
    const sync: SyncHookJSONOutput = output
    if (sync.hookSpecificOutput?.hookEventName !== "PermissionRequest")
      throw new Error("Expected a permission decision")
    const decision: PermissionRequestResult = sync.hookSpecificOutput.decision
    expect(decision).toEqual(input.hookSpecificOutput.decision)
  })

  test.each([
    null,
    true,
    {},
    { type: "autoApproveAll", destination: "session" },
    { type: "setMode", mode: "unknown-mode", destination: "session" },
    { type: "setMode", mode: "bubble", destination: "session" },
    { type: "setMode", mode: "default", destination: "unknown-scope" },
    { type: "addRules", rules: ["Bash"], behavior: "allow", destination: "session" },
    { type: "replaceRules", rules: [{ toolName: "Bash" }], behavior: "approve", destination: "session" },
    { type: "removeRules", behavior: "deny", destination: "session" },
    { type: "addDirectories", directories: [42], destination: "session" },
  ])("rejects malformed permission updates: %j", (update) => {
    expect(
      schema().safeParse({
        hookSpecificOutput: {
          hookEventName: "PermissionRequest",
          decision: { behavior: "allow", updatedPermissions: [update] },
        },
      }).success,
    ).toBe(false)
  })

  test.each(["allow", "deny", "ask"])("preserves the PreToolUse %s decision", (permissionDecision) => {
    const input = {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision,
        permissionDecisionReason: "Project hook decision",
        updatedInput: { command: "git status" },
      },
    }
    expect(schema().parse(input)).toEqual(input)
  })

  test("preserves denial and interruption without turning it into an allow", () => {
    const input = {
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "deny", message: "Blocked by project policy", interrupt: true },
      },
    }
    expect(schema().parse(input)).toEqual(input)
  })

  test("accepts the existing auto mode for a scoped permission update", () => {
    const input = {
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: {
          behavior: "allow",
          updatedPermissions: [{ type: "setMode", mode: "auto", destination: "session" }],
        },
      },
    }
    expect(schema().parse(input)).toEqual(input)
  })

  test("preserves async responses and empty synchronous output", () => {
    expect(schema().parse({ async: true, asyncTimeout: 5000 })).toEqual({ async: true, asyncTimeout: 5000 })
    expect(schema().parse({})).toEqual({})
  })
})
