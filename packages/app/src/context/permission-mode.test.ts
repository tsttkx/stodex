import { describe, expect, test } from "bun:test"
import type { Session } from "@stodex-ai/sdk/v2/client"
import { permissionModeRules, permissionModeUpdate, permissionModes, isPermissionMode } from "./permission-mode"

describe("Web permission mode data boundary", () => {
  test("retains explicit restrictions and the complete fork transcript across mode changes", () => {
    const session: Pick<Session, "metadata" | "permission"> = {
      metadata: { permissionMode: "plan", forkTranscript: { messages: [{ id: "original" }] }, custom: true },
      permission: [{ permission: "edit", pattern: "secrets/**", action: "deny" }, ...permissionModeRules("plan")],
    }
    for (const mode of permissionModes) {
      const next = permissionModeUpdate(session, mode)
      expect(next.metadata).toEqual({ ...session.metadata, permissionMode: mode })
      expect(next.permission.filter((rule) => rule.origin !== "mode")).toEqual([session.permission![0]!])
      expect(next.permission.filter((rule) => rule.origin === "mode")).toEqual(permissionModeRules(mode))
    }
  })

  test("uses server classifier mode without turning shell asks into blanket grants", () => {
    expect(permissionModeRules("auto")).toContainEqual({
      permission: "bash",
      pattern: "*",
      action: "ask",
      origin: "mode",
    })
    expect(permissionModeRules("auto")).toContainEqual({
      permission: "workflow.start",
      pattern: "*",
      action: "ask",
      origin: "mode",
    })
    expect(permissionModeRules("auto")).toContainEqual({
      permission: "edit",
      pattern: "*",
      action: "allow",
      origin: "mode",
    })
  })

  test("plan blocks coordinator dispatch and workflow launch as well as project writes", () => {
    const rules = permissionModeRules("plan")
    for (const permission of ["edit", "bash", "workflow.start", "coordinator_execution", "coordinator_graph"]) {
      expect(rules).toContainEqual({ permission, pattern: "*", action: "deny", origin: "mode" })
    }
  })

  test("unimplemented modes cannot be submitted to the server", () => {
    for (const value of ["fullAccess", "delegate", "constructor", undefined, {}])
      expect(isPermissionMode(value)).toBe(false)
  })
})
