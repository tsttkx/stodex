import { expect, test } from "bun:test"
import {
  nextPermissionMode,
  permissionModeDisplay,
  permissionModes,
  permissionModeRules,
  withPermissionModeRules,
} from "../src-ink/permission-mode"
import { permissionModeSystemPrompt } from "../src-ink/permission-mode-prompts"

test("permission modes follow the Claude Code 2.1.251 shift+tab cycle", () => {
  expect(nextPermissionMode("default")).toBe("acceptEdits")
  expect(nextPermissionMode("acceptEdits")).toBe("plan")
  expect(nextPermissionMode("plan")).toBe("auto")
  expect(nextPermissionMode("auto")).toBe("default")
  expect(Object.values(permissionModes).map((mode) => `${mode.symbol} ${mode.title} on`.trim())).toEqual([
    "Default on",
    "⏵⏵ Accept edits on",
    "⏸ Plan Mode on",
    "⏵⏵ Auto mode on",
  ])
  expect(permissionModeDisplay.bypassPermissions).toMatchObject({ title: "Bypass Permissions", color: "error" })
  expect(permissionModeDisplay.dontAsk).toMatchObject({ title: "Don't Ask", symbol: "⏵⏵", color: "error" })
})

test("permission modes apply conservative Stodex rules", () => {
  expect(permissionModeRules("default")).toContainEqual({ permission: "edit", pattern: "*", action: "ask" })
  expect(permissionModeRules("acceptEdits")).toContainEqual({ permission: "edit", pattern: "*", action: "allow" })
  expect(permissionModeRules("plan")).toContainEqual({ permission: "bash", pattern: "*", action: "deny" })
  expect(permissionModeRules("plan")).toContainEqual({
    permission: "coordinator_control",
    pattern: "*",
    action: "deny",
  })
  expect(permissionModeRules("plan")).toContainEqual({ permission: "workflow.start", pattern: "*", action: "deny" })
  expect(permissionModeRules("plan", false)).toContainEqual({ permission: "edit", pattern: "*", action: "deny" })
  expect(permissionModeRules("auto")).toContainEqual({ permission: "bash", pattern: "*", action: "ask" })
  expect(permissionModeRules("default")).toContainEqual({ permission: "workflow.start", pattern: "*", action: "ask" })
  expect(permissionModeRules("acceptEdits")).toContainEqual({
    permission: "workflow.start",
    pattern: "*",
    action: "ask",
  })
  expect(permissionModeRules("auto")).toContainEqual({ permission: "workflow.start", pattern: "*", action: "ask" })
  expect(withPermissionModeRules([{ permission: "project_custom", pattern: "*", action: "allow" }], "auto")[0]).toEqual(
    { permission: "project_custom", pattern: "*", action: "allow" },
  )
  expect(withPermissionModeRules([{ permission: "*", pattern: "*", action: "allow" }], "plan")).not.toContainEqual({
    permission: "*",
    pattern: "*",
    action: "allow",
  })
})

test("default mode removes persisted plan mode rules", () => {
  expect(withPermissionModeRules(permissionModeRules("plan"), "default")).toEqual(permissionModeRules("default"))
  expect(withPermissionModeRules(permissionModeRules("plan", false), "default")).toEqual(permissionModeRules("default"))
  expect(withPermissionModeRules(permissionModeRules("plan"), "default")).not.toContainEqual({
    permission: "coordinator_execution",
    pattern: "*",
    action: "deny",
  })
})

test("permission mode changes remove accumulated TUI suffixes without changing custom rules", () => {
  const custom = [
    { permission: "project_custom", pattern: "*", action: "allow" as const },
    { permission: "coordinator_execution", pattern: "*", action: "deny" as const },
  ]
  expect(
    withPermissionModeRules(
      [...custom, ...permissionModeRules("plan"), ...permissionModeRules("default")],
      "acceptEdits",
    ),
  ).toEqual([...custom, ...permissionModeRules("acceptEdits")])
})

test("default mode migrates accumulated historical mode blocks from resumed sessions", () => {
  const legacyExternalAsk = { permission: "external_directory", pattern: "*", action: "ask" as const }
  const accumulated = [
    legacyExternalAsk,
    ...permissionModeRules("plan"),
    legacyExternalAsk,
    ...permissionModeRules("acceptEdits"),
    ...permissionModeRules("plan"),
    legacyExternalAsk,
  ]
  const migrated = withPermissionModeRules(accumulated, "default")
  expect(migrated).not.toContainEqual({
    permission: "coordinator_execution",
    pattern: "*",
    action: "deny",
  })
  expect(withPermissionModeRules(migrated, "default")).toEqual(migrated)
})

test("plan mode still replaces permissive and stale base rules", () => {
  expect(
    withPermissionModeRules(
      [{ permission: "project_custom", pattern: "*", action: "allow" }, ...permissionModeRules("default")],
      "plan",
    ),
  ).toEqual(permissionModeRules("plan"))
})

test("plan and auto prompts carry the corresponding CCB instructions", () => {
  expect(permissionModeSystemPrompt("default")).toContain("user-selected permission mode")
  expect(permissionModeSystemPrompt("plan")).toContain("Plan Mode Active")
  expect(permissionModeSystemPrompt("plan")).toContain("MUST NOT make any edits")
  expect(permissionModeSystemPrompt("auto")).toContain("Auto Mode Active")
  expect(permissionModeSystemPrompt("auto")).toContain("Execute immediately")
  expect(permissionModeSystemPrompt("auto")).toContain("Avoid data exfiltration")
})
