import { describe, expect, test } from "bun:test"
import {
  dynamicWorkflowApprovalMetadata,
  dynamicWorkflowApprovalScope,
  dynamicWorkflowToolAllowed,
  evaluateDynamicWorkflowToolPermission,
  isDynamicWorkflowInteractive,
  readDynamicWorkflowSessionPermission,
} from "../../src/dynamic-workflow/permission"

describe("Dynamic Workflow permissions", () => {
  test("multi-file denies remain dominant regardless of resource order or rule source", () => {
    for (const patterns of [["secret.txt", "public.txt"], ["public.txt", "secret.txt"], ["secret.txt", "ask.txt", "public.txt"]]) {
      for (const source of ["agentPermission", "inheritedPermission"] as const) {
        const permissions = {
          agentPermission: [{ permission: "*", pattern: "*", action: "allow" as const }],
          inheritedPermission: [{ permission: "*", pattern: "*", action: "allow" as const }],
        }
        expect(evaluateDynamicWorkflowToolPermission({
          permission: "edit", patterns, ...permissions,
          [source]: [
            { permission: "*", pattern: "*", action: "allow" },
            { permission: "edit", pattern: "secret.txt", action: "deny" },
            { permission: "edit", pattern: "ask.txt", action: "ask" },
          ],
        })).toBe("deny")
      }
    }
  })
  test("script tool allowlist only removes capabilities", () => {
    const permission = {
      workflowID: "run-1",
      hostSessionID: "session-1",
      interactive: true,
      allowedTools: ["read", "edit", "bash"],
    }
    expect(dynamicWorkflowToolAllowed(permission, "read")).toBe(true)
    expect(dynamicWorkflowToolAllowed(permission, "write")).toBe(true)
    expect(dynamicWorkflowToolAllowed(permission, "apply_patch")).toBe(true)
    expect(dynamicWorkflowToolAllowed(permission, "bash")).toBe(true)
    expect(dynamicWorkflowToolAllowed(permission, "webfetch")).toBe(false)
  })

  test("inherited and agent denies dominate allows", () => {
    expect(
      evaluateDynamicWorkflowToolPermission({
        permission: "bash",
        patterns: ["git status"],
        agentPermission: [{ permission: "*", pattern: "*", action: "allow" }],
        inheritedPermission: [{ permission: "bash", pattern: "*", action: "deny" }],
      }),
    ).toBe("deny")
    expect(
      evaluateDynamicWorkflowToolPermission({
        permission: "read",
        patterns: ["secret.env"],
        agentPermission: [{ permission: "read", pattern: "*", action: "deny" }],
        inheritedPermission: [{ permission: "read", pattern: "*", action: "allow" }],
      }),
    ).toBe("deny")
  })

  test("project edits use acceptEdits while other asks stay interactive", () => {
    const agentPermission = [{ permission: "*", pattern: "*", action: "allow" }] as const
    const inheritedPermission = [
      { permission: "edit", pattern: "*", action: "ask" },
      { permission: "bash", pattern: "*", action: "ask" },
    ] as const
    expect(
      evaluateDynamicWorkflowToolPermission({
        permission: "edit",
        patterns: ["src/app.ts"],
        agentPermission,
        inheritedPermission,
      }),
    ).toBe("allow")
    expect(
      evaluateDynamicWorkflowToolPermission({
        permission: "edit",
        patterns: ["../outside.txt"],
        agentPermission,
        inheritedPermission,
      }),
    ).toBe("ask")
    expect(
      evaluateDynamicWorkflowToolPermission({
        permission: "edit",
        patterns: ["src/../../outside.txt", "C:outside.txt"],
        agentPermission,
        inheritedPermission,
      }),
    ).toBe("ask")
    expect(
      evaluateDynamicWorkflowToolPermission({
        permission: "bash",
        patterns: ["bun test"],
        agentPermission,
        inheritedPermission,
      }),
    ).toBe("ask")
  })

  test("session metadata controls interactive scope", () => {
    const permission = readDynamicWorkflowSessionPermission({
      dynamicWorkflow: {
        workflowID: "run-1",
        hostSessionID: "session-1",
        interactive: false,
        allowedTools: ["read", 1],
      },
    })
    expect(permission).toEqual({
      workflowID: "run-1",
      hostSessionID: "session-1",
      interactive: false,
      allowedTools: ["read"],
    })
    const metadata = dynamicWorkflowApprovalMetadata(permission!, "read")
    expect(dynamicWorkflowApprovalScope(metadata)).toBe("session-1")
  })

  test("TUI permission rules remain interactive through the shared daemon", () => {
    const grantKey = "dynamic:source-hash"
    expect(
      isDynamicWorkflowInteractive("cli", grantKey, [{ permission: "workflow.start", pattern: "*", action: "ask" }]),
    ).toBe(true)
    expect(isDynamicWorkflowInteractive("cli", grantKey, [])).toBe(false)
    expect(isDynamicWorkflowInteractive("tui", grantKey, [])).toBe(true)
  })
})
