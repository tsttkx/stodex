import { describe, expect, test } from "bun:test"
import {
  editWebPermission,
  parseWebPermission,
  webPermissionRules,
  webPermissionText,
  webSavedPermissionRules,
  workspacePermissionPattern,
} from "./web-permission-rules"

describe("CCB permission rules at the Stodex boundary", () => {
  test("round trips tool aliases, wildcards, Windows paths and escaped parentheses", () => {
    expect(parseWebPermission("Task")).toEqual({ tool: "task", pattern: "*" })
    expect(parseWebPermission("Bash(*)")).toEqual({ tool: "bash", pattern: "*" })
    expect(parseWebPermission("Read()")).toEqual({ tool: "read", pattern: "*" })
    expect(parseWebPermission("Read(foo\\)bar\\(baz)")).toEqual({ tool: "read", pattern: "foo)bar(baz" })
    const rule = { tool: "bash", pattern: 'python -c "print(1)" C:\\temp\\file' }
    expect(parseWebPermission(webPermissionText(rule))).toEqual(rule)
    expect(parseWebPermission("mcp__project__*")).toEqual({ tool: "mcp__project__*", pattern: "*" })
  })

  test("does not save malformed rules as unknown tool names", () => {
    for (const value of [
      "",
      "(path)",
      "Bash(git",
      "Bash)tail",
      "Bash(git)tail",
      "Read File",
      "Read(foo)bar(baz)",
      "Read(foo(bar))",
    ]) {
      expect(parseWebPermission(value)).toBeUndefined()
    }
  })

  test("adding a pattern preserves scalar wildcard rules and other tools without mutating input", () => {
    const permission = { bash: "ask" as const, read: { "secret/*": "deny" as const } }
    const result = editWebPermission(permission, { tool: "bash", pattern: "git:*", action: "allow" })
    expect(result).toEqual({ bash: { "*": "ask", "git:*": "allow" }, read: { "secret/*": "deny" } })
    expect(permission).toEqual({ bash: "ask", read: { "secret/*": "deny" } })
    expect(editWebPermission("deny", { tool: "bash", pattern: "git:*", action: "allow" })).toEqual({
      "*": "deny",
      bash: { "git:*": "allow" },
    })
  })

  test("deleting a rule removes only the chosen pattern and detects a changed behavior", () => {
    expect(
      editWebPermission(
        { bash: { "*": "ask", "git:*": "allow" } },
        { tool: "bash", pattern: "git:*", action: "allow" },
        true,
      ),
    ).toEqual({ bash: { "*": "ask" } })
    expect(
      editWebPermission(
        { bash: { "git:*": "allow" }, read: "ask" },
        { tool: "bash", pattern: "git:*", action: "allow" },
        true,
      ),
    ).toEqual({ read: "ask" })
    expect(() =>
      editWebPermission({ bash: { "git:*": "deny" } }, { tool: "bash", pattern: "git:*", action: "allow" }, true),
    ).toThrow("changed")
    expect(editWebPermission("allow", { tool: "*", pattern: "*", action: "allow" }, true)).toEqual({})
  })

  test("source and saved project identity are retained", () => {
    expect(webPermissionRules({ bash: { "git:*": "allow" } }, "userSettings")).toEqual([
      { source: "userSettings", tool: "bash", pattern: "git:*", action: "allow" },
    ])
    expect(
      webSavedPermissionRules(
        [
          { id: "mine", projectID: "project-a", action: "read", resource: "docs/*" },
          { id: "other", projectID: "project-b", action: "read", resource: "secrets/*" },
        ],
        "project-a",
      ),
    ).toEqual([{ source: "saved", tool: "read", pattern: "docs/*", action: "allow", id: "mine" }])
  })

  test("workspace permission patterns preserve drive, UNC and POSIX roots", () => {
    expect(workspacePermissionPattern("C:\\")).toBe("C:\\*")
    expect(workspacePermissionPattern("\\\\server\\share\\")).toBe("\\\\server\\share\\*")
    expect(workspacePermissionPattern("/tmp/project/")).toBe("/tmp/project/*")
    expect(workspacePermissionPattern("/")).toBe("/*")
  })
})
