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
    "⏸ Manual mode on",
    "⏵⏵ Accept edits on",
    "⏸ Plan Mode on",
    "⏵⏵ Auto mode on",
  ])
  expect(permissionModeDisplay.bypassPermissions).toMatchObject({ title: "Bypass Permissions", color: "error" })
  expect(permissionModeDisplay.dontAsk).toMatchObject({ title: "Don't Ask", symbol: "⏵⏵", color: "error" })
})

test("permission modes apply conservative Stodex rules", () => {
  expect(permissionModeRules("default")).toContainEqual({ permission: "edit", pattern: "*", action: "ask", origin: "mode" })
  expect(permissionModeRules("acceptEdits")).toContainEqual({ permission: "edit", pattern: "*", action: "allow", origin: "mode" })
  expect(permissionModeRules("plan")).toContainEqual({ permission: "bash", pattern: "*", action: "deny", origin: "mode" })
  expect(permissionModeRules("plan")).toContainEqual({
    permission: "coordinator_control",
    pattern: "*",
    action: "deny",
    origin: "mode",
  })
  expect(permissionModeRules("plan")).toContainEqual({ permission: "workflow.start", pattern: "*", action: "deny", origin: "mode" })
  expect(permissionModeRules("plan", false)).toContainEqual({ permission: "edit", pattern: "*", action: "deny", origin: "mode" })
  expect(permissionModeRules("auto")).toContainEqual({ permission: "bash", pattern: "*", action: "ask", origin: "mode" })
  expect(permissionModeRules("default")).toContainEqual({ permission: "workflow.start", pattern: "*", action: "ask", origin: "mode" })
  expect(permissionModeRules("acceptEdits")).toContainEqual({
    permission: "workflow.start",
    pattern: "*",
    action: "ask",
    origin: "mode",
  })
  expect(permissionModeRules("auto")).toContainEqual({ permission: "workflow.start", pattern: "*", action: "ask", origin: "mode" })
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

test("mode changes preserve explicit rules even when they resemble a generated block", () => {
  const custom = permissionModeRules("default").map((rule) => ({ permission: rule.permission, pattern: rule.pattern, action: rule.action }))
  const automatic = [...custom, ...permissionModeRules("auto")]
  const manual = withPermissionModeRules(automatic, "default")
  const editing = withPermissionModeRules(manual, "acceptEdits")
  expect(withPermissionModeRules(editing, "auto")).toEqual(automatic)
  expect(manual.slice(0, custom.length)).toEqual(custom)
  expect(editing.slice(0, custom.length)).toEqual(custom)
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
    ...permissionModeRules("plan").map(({ permission, pattern, action }) => ({ permission, pattern, action })),
    legacyExternalAsk,
    ...permissionModeRules("acceptEdits").map(({ permission, pattern, action }) => ({ permission, pattern, action })),
    ...permissionModeRules("plan").map(({ permission, pattern, action }) => ({ permission, pattern, action })),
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

test("plan mode replaces generated rules while preserving explicit rules", () => {
  expect(
    withPermissionModeRules(
      [{ permission: "project_custom", pattern: "*", action: "allow" }, ...permissionModeRules("default")],
      "plan",
    ),
  ).toEqual([{ permission: "project_custom", pattern: "*", action: "allow" }, ...permissionModeRules("plan")])
})

test.each([false, true])("historical plan block with edit appended %s is removed on exit", edit => {
  const legacy = ["bash", "external_directory", "coordinator_execution", "coordinator_graph", "coordinator_tick", "coordinator_control", "coordinator_operations", "workflow.start"]
    .map(permission => ({ permission, pattern: "*", action: "deny" as const }))
  if (edit) legacy.push({ permission: "edit", pattern: "*", action: "deny" })
  const explicit = { permission: "mcp.private", pattern: "*", action: "deny" as const }
  expect(withPermissionModeRules([explicit, ...legacy], "default")).toEqual([explicit, ...permissionModeRules("default")])
})

test("plan and auto prompts carry the corresponding CCB instructions", () => {
  expect(permissionModeSystemPrompt("default")).toContain("user-selected permission mode")
  expect(permissionModeSystemPrompt("plan")).toContain("Plan Mode Active")
  expect(permissionModeSystemPrompt("plan")).toContain("MUST NOT make any edits")
  expect(permissionModeSystemPrompt("auto")).toContain("Auto Mode Active")
  expect(permissionModeSystemPrompt("auto")).toContain("Execute immediately")
  expect(permissionModeSystemPrompt("auto")).toContain("Avoid data exfiltration")
})
