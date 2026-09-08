import { describe, expect, test } from "bun:test"
import {
  applyStodexPermissionUpdate,
  toClaudePermissionContext,
} from "../src-ink/claude-permissions-panel"

describe("Claude permissions data boundary", () => {
  test("maps Stodex global, project, session, and workspace rules into Claude sources", () => {
    const context = toClaudePermissionContext({
      global: {
        permission: {
          bash: { "git *": "allow" },
          read: "deny",
          external_directory: { "/global/*": "allow" },
        },
      },
      project: {
        permission: {
          webfetch: "ask",
          bash: { "rm *": "deny" },
          external_directory: { "/project/*": "allow" },
        },
      },
      saved: [
        { id: "saved-agent", projectID: "project", action: "task", resource: "general" },
        { id: "saved-dir", projectID: "project", action: "external_directory", resource: "/session/*" },
      ],
    })

    expect(context.alwaysAllowRules.userSettings).toEqual(["Bash(git *)"])
    expect(context.alwaysAllowRules.localSettings).toEqual([])
    expect(context.alwaysAllowRules.session).toEqual(["Agent(general)"])
    expect(context.alwaysAskRules.localSettings).toEqual(["WebFetch"])
    expect(context.alwaysDenyRules.userSettings).toEqual(["Read"])
    expect(context.alwaysDenyRules.localSettings).toEqual(["Bash(rm *)"])
    expect(Array.from(context.additionalWorkingDirectories.entries())).toEqual([
      ["/global", { path: "/global", source: "userSettings" }],
      ["/project", { path: "/project", source: "localSettings" }],
      ["/session", { path: "/session", source: "session" }],
    ])
  })

  test("applies Claude rule updates to the matching Stodex permission config", () => {
    const config = {
      name: "preserved",
      permission: {
        bash: { "git *": "allow", "rm *": "deny" },
      },
    }
    const added = applyStodexPermissionUpdate(config, {
      type: "addRules",
      destination: "userSettings",
      behavior: "allow",
      rules: [{ toolName: "WebFetch", ruleContent: "domain:example.com" }],
    })
    expect(added).toEqual({
      name: "preserved",
      permission: {
        bash: { "git *": "allow", "rm *": "deny" },
        webfetch: { "domain:example.com": "allow" },
      },
    })

    const removed = applyStodexPermissionUpdate(added, {
      type: "removeRules",
      destination: "userSettings",
      behavior: "allow",
      rules: [{ toolName: "Bash", ruleContent: "git *" }],
    })
    expect(removed.permission).toEqual({
      bash: { "rm *": "deny" },
      webfetch: { "domain:example.com": "allow" },
    })

    const replaced = applyStodexPermissionUpdate(removed, {
      type: "replaceRules",
      destination: "userSettings",
      behavior: "allow",
      rules: [{ toolName: "Read" }],
    })
    expect(replaced.permission).toEqual({
      bash: { "rm *": "deny" },
      read: "allow",
    })
  })

  test("maps Claude workspace updates to external_directory patterns", () => {
    const added = applyStodexPermissionUpdate({}, {
      type: "addDirectories",
      destination: "localSettings",
      directories: ["D:\\workspace\\shared"],
    })
    expect(added.permission).toEqual({
      external_directory: { "D:\\workspace\\shared\\*": "allow" },
    })
    expect(applyStodexPermissionUpdate(added, {
      type: "removeDirectories",
      destination: "session",
      directories: ["D:\\workspace\\shared"],
    }).permission).toEqual({})
  })
})
