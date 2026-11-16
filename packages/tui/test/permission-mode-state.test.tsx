import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { renderSync, ThemeProvider } from "@anthropic/ink"
import React, { useEffect, useRef } from "react"
import { permissionModeRules } from "../src-ink/permission-mode"
import { AppStateProvider, useAppActions, useAppState } from "../src-ink/state"
import { TuiConfig } from "../src-ink/config"
import type { TuiInput } from "../src-ink/types"
import type { GlobalEvent, PermissionRequest, Session, SessionMessage } from "@stodex-ai/sdk/v2"

test("initial provider loading precedes permission persistence", async () => {
  const requested = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const harness = permissionHarness({ providers: async () => {
    requested.resolve()
    await gate.promise
    return Response.json({ providers: [provider()], default: {} })
  } })
  try {
    await requested.promise
    expect(harness.state().loading).toBe(true)
    expect(harness.state().models).toHaveLength(0)
    expect(harness.updates).toEqual([])
    gate.resolve()
    await harness.ready()
    expect(harness.state().loading).toBe(false)
    expect(harness.state().models).toHaveLength(1)
  } finally { gate.resolve(); harness.dispose() }
})

test("an unconfirmed initial permission save does not hold bootstrap or model display", async () => {
  const gate = Promise.withResolvers<void>()
  const harness = permissionHarness({ update: async () => { await gate.promise } })
  try {
    await waitFor(() => harness.updates.length === 1)
    expect(harness.state().loading).toBe(false)
    expect(harness.state().models).toHaveLength(1)
    expect(harness.state().permissionModePending?.["permission-session"]).toBe("default")
    expect(harness.saved().metadata?.permissionMode).toBeUndefined()
    gate.resolve()
    await harness.ready()
  } finally { gate.resolve(); harness.dispose() }
})

test("permission mode saves remain ordered and prompts wait for the confirmed mode", async () => {
  const gate = Promise.withResolvers<void>()
  const harness = permissionHarness({ update: async (mode) => { if (mode === "acceptEdits") await gate.promise } })
  try {
    await harness.ready()
    harness.actions().cyclePermissionMode()
    await waitFor(() => harness.updates.includes("acceptEdits"))
    harness.actions().cyclePermissionMode()
    void harness.actions().send("Inspect the project")
    await Bun.sleep(80)
    expect(harness.updates).toEqual(["default", "acceptEdits"])
    expect(harness.state().permissionMode).toBe("default")
    expect(harness.prompts).toHaveLength(0)
    gate.resolve()
    await waitFor(() => harness.prompts.length === 1)
    expect(harness.updates).toEqual(["default", "acceptEdits", "plan"])
    expect(harness.saved().metadata?.permissionMode).toBe("plan")
    expect(harness.saved().permission).toEqual(permissionModeRules("plan"))
    expect(harness.prompts[0]?.system).toContain("Plan Mode Active")
  } finally {
    gate.resolve()
    harness.dispose()
  }
})

test("rapid mode choices publish pending feedback and skip writes that have not started", async () => {
  const gate = Promise.withResolvers<void>()
  const harness = permissionHarness({ update: async mode => { if (mode === "acceptEdits") await gate.promise } })
  try {
    await harness.ready()
    harness.actions().cyclePermissionMode()
    await waitFor(() => harness.updates.includes("acceptEdits"))
    // The first write may reload metadata after the lightweight startup refresh.
    const reads = harness.reads()
    harness.actions().cyclePermissionMode()
    harness.actions().cyclePermissionMode()
    await waitFor(() => harness.state().permissionModePending?.["permission-session"] === "auto")
    expect(harness.state().permissionMode).toBe("default")
    expect(harness.reads()).toBe(reads)
    void harness.actions().send("Use the selected mode only after saving")
    expect(harness.prompts).toHaveLength(0)
    gate.resolve()
    await waitFor(() => harness.prompts.length === 1)
    expect(harness.updates).toEqual(["default", "acceptEdits", "auto"])
    expect(harness.state().permissionMode).toBe("auto")
    expect(harness.state().permissionModePending?.["permission-session"]).toBeUndefined()
    expect(harness.saved().agent).toBe("general")
  } finally { gate.resolve(); harness.dispose() }
})

test.each(["event", "refresh"] as const)("mode changes preserve explicit permission updates received after startup through %s", async source => {
  const removed = { permission: "mcp.retired", pattern: "*", action: "allow" as const }
  const deny = { permission: "mcp.private", pattern: "*", action: "deny" as const }
  const harness = permissionHarness({ session: { ...session("permission-session"), permission: [removed] } })
  try {
    await harness.ready()
    harness.updatePermissionsFromServer([deny], source === "event")
    if (source === "refresh") await harness.actions().refreshSessions()
    await waitFor(() => harness.state().sessions.find(item => item.id === "permission-session")?.permission?.some(rule => rule.permission === deny.permission) === true)
    harness.actions().setPermissionMode("acceptEdits")
    await waitFor(() => harness.state().permissionMode === "acceptEdits")
    expect(harness.saved().permission).toContainEqual(deny)
    expect(harness.saved().permission).not.toContainEqual(removed)
  } finally { harness.dispose() }
})

test("queued mode changes use explicit rules received while the previous save was pending", async () => {
  const gate = Promise.withResolvers<void>()
  const deny = { permission: "mcp.private", pattern: "*", action: "deny" as const }
  const harness = permissionHarness({ update: async mode => { if (mode === "acceptEdits") await gate.promise } })
  try {
    await harness.ready()
    harness.actions().setPermissionMode("acceptEdits")
    await waitFor(() => harness.updates.includes("acceptEdits"))
    harness.actions().setPermissionMode("auto")
    harness.updatePermissionsFromServer([deny])
    gate.resolve()
    await waitFor(() => harness.state().permissionMode === "auto")
    expect(harness.saved().permission).toContainEqual(deny)
    expect(harness.updates).toEqual(["default", "acceptEdits", "auto"])
  } finally { gate.resolve(); harness.dispose() }
})

test.each([false, true])("a fresh home view stays independent when an old mode save settles (failure: %s)", async fail => {
  const gate = Promise.withResolvers<void>()
  const harness = permissionHarness({ update: async mode => {
    if (mode !== "plan") return
    await gate.promise
    if (fail) return new Response("OLD_MODE_FAILED", { status: 503 })
  } })
  try {
    await harness.ready()
    harness.actions().setPermissionMode("plan")
    await waitFor(() => harness.updates.includes("plan"))
    harness.actions().newSession()
    harness.actions().cyclePermissionMode()
    await waitFor(() => harness.state().permissionMode === "acceptEdits")
    expect(harness.state().sessionID).toBeUndefined()
    expect(harness.updates).toEqual(["default", "plan"])
    gate.resolve()
    await waitFor(() => !harness.state().permissionModePending?.["permission-session"])
    expect(harness.state().permissionMode).toBe("acceptEdits")
    expect(harness.state().sessionID).toBeUndefined()
    expect(harness.state().error).toBeUndefined()
    expect(harness.saved().agent).toBe(fail ? "general" : "plan")
  } finally { gate.resolve(); harness.dispose() }
})

test("a slow mode save reports its pending state without releasing the write fence", async () => {
  const gate = Promise.withResolvers<void>()
  const harness = permissionHarness({ update: async mode => { if (mode === "acceptEdits") await gate.promise } })
  try {
    await harness.ready()
    harness.actions().cyclePermissionMode()
    await waitFor(() => harness.updates.includes("acceptEdits"))
    void harness.actions().send("Wait for Plan confirmation")
    await Bun.sleep(5100)
    await waitFor(() => Boolean(harness.state().error))
    expect(harness.state().error).toContain("still saving")
    expect(harness.state().permissionMode).toBe("default")
    expect(harness.state().permissionModePending?.["permission-session"]).toBe("acceptEdits")
    harness.actions().cyclePermissionMode()
    await Bun.sleep(50)
    expect(harness.updates).toEqual(["default", "acceptEdits"])
    expect(harness.prompts).toHaveLength(0)
    gate.resolve()
    await waitFor(() => harness.prompts.length === 1)
    expect(harness.saved().agent).toBe("plan")
    expect(harness.state().permissionMode).toBe("plan")
    expect(harness.state().error).toBeUndefined()
  } finally { gate.resolve(); harness.dispose() }
}, 10000)

test("Plan approval cannot skip its queued mode save when a later keyboard choice supersedes it", async () => {
  const gate = Promise.withResolvers<void>()
  const request: PermissionRequest = { id: "required-exit", sessionID: "permission-session", permission: "plan_exit", patterns: ["plan.md"], always: [], metadata: {} }
  const harness = permissionHarness({
    session: { ...session("permission-session"), agent: "plan", metadata: { permissionMode: "plan" }, permission: permissionModeRules("plan") },
    permissions: [request],
    update: async mode => { if (mode === "acceptEdits") await gate.promise },
  })
  try {
    await harness.ready()
    harness.actions().setPermissionMode("acceptEdits")
    await waitFor(() => harness.updates.includes("acceptEdits"))
    harness.actions().setPermissionMode("auto")
    const approval = harness.actions().replyPermission(request, "once", undefined, "auto")
    harness.actions().setPermissionMode("default")
    expect(harness.replies).toHaveLength(0)
    gate.resolve()
    await approval
    await waitFor(() => harness.state().permissionMode === "default")
    expect(harness.updates).toEqual(["acceptEdits", "auto", "default"])
    expect(harness.replies).toHaveLength(1)
  } finally { gate.resolve(); harness.dispose() }
})

test("a mode write after a lightweight refresh preserves fork metadata without reloading it", async () => {
  let lightweight = false
  const forkTranscript = { messages: [], systemPrompt: "Inherited context" }
  const harness = permissionHarness({
    session: { ...session("permission-session"), agent: "general", metadata: { forkTranscript, evidence: { retained: true } } },
    list: saved => lightweight ? { ...saved, metadata: Object.fromEntries(Object.entries(saved.metadata ?? {}).filter(([key]) => key !== "forkTranscript")) } : saved,
  })
  try {
    await harness.ready()
    const reads = harness.reads()
    lightweight = true
    await harness.actions().refreshSessions()
    await waitFor(() => !harness.state().sessions.find(session => session.id === "permission-session")?.metadata?.forkTranscript)
    harness.actions().cyclePermissionMode()
    await waitFor(() => harness.state().permissionMode === "acceptEdits")
    expect(harness.reads()).toBe(reads)
    expect(harness.saved().metadata?.forkTranscript).toEqual(forkTranscript)
    expect(harness.saved().metadata?.evidence).toEqual({ retained: true })
  } finally { harness.dispose() }
})

test("permission writes use a narrow payload and hydrate concurrent server metadata from the response", async () => {
  const gate = Promise.withResolvers<void>()
  const harness = permissionHarness({ update: async () => { await gate.promise } })
  const forkTranscript = { messages: [{ role: "user", content: "Inherited history" }] }
  const teamTaskBinding = { teamName: "live-team", listID: "live-list", leadSessionID: "permission-session" }
  try {
    await waitFor(() => harness.payloads.length === 1)
    expect(harness.payloads[0]).toEqual({ permissionMode: "default", permission: permissionModeRules("default") })
    expect(harness.state().sessions.find(item => item.id === "permission-session")?.metadata?.teamTaskBinding).toBeUndefined()
    harness.updateMetadataFromServer({ teamTaskBinding, forkTranscript, unrelated: { retained: true } })
    gate.resolve()
    await harness.ready()
    await waitFor(() => harness.state().sessions.find(item => item.id === "permission-session")?.metadata?.teamTaskBinding !== undefined)
    expect(harness.saved().metadata).toMatchObject({ permissionMode: "default", teamTaskBinding, forkTranscript, unrelated: { retained: true } })
    expect(harness.state().sessions.find(item => item.id === "permission-session")?.metadata).toMatchObject(harness.saved().metadata!)
  } finally { gate.resolve(); harness.dispose() }
})

test("failed plan mode save restores the confirmed mode and prevents pending prompts", async () => {
  const gate = Promise.withResolvers<void>()
  const harness = permissionHarness({ update: async (mode) => {
    if (mode !== "plan") return
    await gate.promise
    return new Response("MODE_SAVE_FAILED", { status: 503 })
  } })
  try {
    await harness.ready()
    harness.actions().setPermissionMode("plan")
    void harness.actions().send("Inspect the project")
    await waitFor(() => harness.updates.includes("plan"))
    gate.resolve()
    await waitFor(() => !!harness.state().error)
    expect(harness.state().permissionMode).toBe("default")
    expect(harness.state().permissionModePending?.["permission-session"]).toBeUndefined()
    expect(harness.saved().metadata?.permissionMode).toBe("default")
    expect(harness.prompts).toHaveLength(0)
  } finally {
    gate.resolve()
    harness.dispose()
  }
})

test("a failed save remains visible when its readback stalls, and a later retry can recover", async () => {
  let failed = false
  let retry = false
  const harness = permissionHarness({
    update: async mode => {
      if (mode !== "plan" || retry) return
      failed = true
      return new Response("MODE_SAVE_FAILED", { status: 503 })
    },
    read: request => failed && !retry
      ? new Promise<Response>((_, reject) => request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true }))
      : undefined,
  })
  try {
    await harness.ready()
    harness.actions().setPermissionMode("plan")
    void harness.actions().send("Do not send an unconfirmed mode")
    await waitFor(() => Boolean(harness.state().error))
    expect(harness.state().error).toContain("MODE_SAVE_FAILED")
    await Bun.sleep(5100)
    await waitFor(() => !harness.state().permissionModePending?.["permission-session"])
    expect(harness.state().error).toContain("MODE_SAVE_FAILED")
    expect(harness.state().error).not.toContain("still saving")
    expect(harness.state().permissionMode).toBe("default")
    expect(harness.prompts).toHaveLength(0)
    retry = true
    harness.actions().setPermissionMode("plan")
    await waitFor(() => harness.state().permissionMode === "plan")
    expect(harness.saved().agent).toBe("plan")
  } finally { harness.dispose() }
}, 10000)

test("a late save failure immediately replaces its own notice while readback remains pending", async () => {
  const save = Promise.withResolvers<Response>()
  const readback = Promise.withResolvers<Response>()
  let failed = false
  let reading = false
  const harness = permissionHarness({
    update: async mode => {
      if (mode !== "plan") return
      const response = await save.promise
      failed = true
      return response
    },
    read: () => {
      if (!failed) return
      reading = true
      return readback.promise
    },
  })
  try {
    await harness.ready()
    harness.actions().setPermissionMode("plan")
    void harness.actions().send("Wait for confirmation")
    await Bun.sleep(5100)
    await waitFor(() => Boolean(harness.state().error?.includes("still saving")))
    save.resolve(new Response("LATE_MODE_SAVE_FAILED", { status: 503 }))
    await waitFor(() => reading && Boolean(harness.state().error?.includes("LATE_MODE_SAVE_FAILED")))
    expect(harness.state().error).not.toContain("still saving")
    expect(harness.state().permissionModePending?.["permission-session"]).toBe("plan")
    expect(harness.state().permissionMode).toBe("default")
    expect(harness.prompts).toHaveLength(0)
  } finally {
    save.resolve(new Response("LATE_MODE_SAVE_FAILED", { status: 503 }))
    readback.resolve(Response.json(harness.saved()))
    harness.dispose()
  }
}, 10000)

test("a mode-less interactive session adopts auto but scoped agents retain their original boundary", async () => {
  for (const scope of [{}, { parentID: "parent" }, { metadata: { staticWorkflow: {} } }, { metadata: { dynamicWorkflow: {} } }]) {
    const explicit = { permission: "mcp.private", pattern: "*", action: "deny" as const }
    const harness = permissionHarness({ configured: null, session: { ...session("permission-session"), permission: [explicit], ...scope } })
    try {
      await harness.ready()
      const expected = Object.keys(scope).length ? "default" : "auto"
      expect(harness.saved().metadata?.permissionMode).toBe(expected)
      expect(harness.saved().permission).toEqual([explicit, ...permissionModeRules(expected)])
    } finally { harness.dispose() }
  }
})

test("failure to activate the built-in auto default keeps a mode-less session manual and holds its first prompt", async () => {
  const gate = Promise.withResolvers<void>()
  const harness = permissionHarness({ configured: null, update: async () => {
    await gate.promise
    return new Response("AUTO_SAVE_FAILED", { status: 503 })
  } })
  try {
    await waitFor(() => harness.updates.includes("auto"))
    void harness.actions().send("Inspect the project")
    gate.resolve()
    await waitFor(() => harness.state().permissionMode === "default" && !harness.state().permissionModePending?.["permission-session"])
    expect(harness.prompts).toHaveLength(0)
    expect(harness.saved().metadata?.permissionMode).toBeUndefined()
  } finally { gate.resolve(); harness.dispose() }
})

test("explicit session prompts also wait for that session's queued mode save", async () => {
  const gate = Promise.withResolvers<void>()
  const harness = permissionHarness({ update: async mode => { if (mode === "plan") await gate.promise } })
  try {
    await harness.ready()
    harness.actions().setPermissionMode("plan")
    void harness.actions().send("Inspect the selected session", "permission-session")
    await waitFor(() => harness.updates.includes("plan"))
    expect(harness.prompts).toHaveLength(0)
    gate.resolve()
    await waitFor(() => harness.prompts.length === 1)
    expect(harness.saved().agent).toBe("plan")
  } finally {
    gate.resolve()
    harness.dispose()
  }
})

test.each([
  { explicit: undefined, expected: "plan" },
  { explicit: "acceptEdits" as const, expected: "acceptEdits" },
])("resume preserves saved plan mode unless CLI explicitly overrides it: $expected", async ({ explicit, expected }) => {
  const harness = permissionHarness({
    session: { ...session("permission-session"), metadata: { permissionMode: "plan" }, permission: permissionModeRules("plan") },
    args: explicit ? { permissionMode: explicit } : {},
    configured: "bypassPermissions",
  })
  try {
    await harness.ready()
    expect(harness.state().permissionMode).toBe(expected)
    expect(harness.saved().metadata?.permissionMode).toBe(expected)
  } finally {
    harness.dispose()
  }
})

test.each(["default", "auto", "plan"] as const)("resume reuses confirmed %s mode, rules and agent without PATCH", async mode => {
  const gate = Promise.withResolvers<void>()
  const harness = permissionHarness({
    session: { ...session("permission-session"), agent: mode === "plan" ? "plan" : "general",
      metadata: { permissionMode: mode }, permission: permissionModeRules(mode) },
    update: () => gate.promise,
  })
  try {
    await harness.ready()
    void harness.actions().send("Continue with the confirmed mode")
    await waitFor(() => harness.prompts.length === 1)
    expect(harness.updates).toEqual([])
    expect(harness.state().permissionMode).toBe(mode)
    expect(harness.state().permissionModePending?.["permission-session"]).toBeUndefined()
    expect(harness.state().error).toBeUndefined()
  } finally { gate.resolve(); harness.dispose() }
})

test("resume repairs mismatching rules even when the saved mode label matches", async () => {
  const deny = { permission: "mcp.private", pattern: "*", action: "deny" as const }
  const harness = permissionHarness({ session: { ...session("permission-session"), agent: "general",
    metadata: { permissionMode: "auto" }, permission: [deny, ...permissionModeRules("plan")] } })
  try {
    await harness.ready()
    expect(harness.updates).toEqual(["auto"])
    expect(harness.saved().permission).toEqual([deny, ...permissionModeRules("auto")])
  } finally { harness.dispose() }
})

test("plan exit does not approve or dismiss the request when saving the new mode fails", async () => {
  const request: PermissionRequest = {
    id: "permission-exit", sessionID: "permission-session", permission: "plan_exit", patterns: ["plan.md"], always: [], metadata: {},
  }
  const harness = permissionHarness({
    session: { ...session("permission-session"), metadata: { permissionMode: "plan" }, permission: permissionModeRules("plan") },
    args: { permissionMode: "plan" },
    permissions: [request],
    update: async (mode) => mode === "acceptEdits" ? new Response("MODE_SAVE_FAILED", { status: 503 }) : undefined,
  })
  try {
    await harness.ready()
    await harness.actions().replyPermission(request, "once", undefined, "acceptEdits")
    await waitFor(() => !!harness.state().error)
    expect(harness.replies).toHaveLength(0)
    expect(harness.state().permissions.map(item => item.id)).toContain(request.id)
    expect(harness.state().permissionMode).toBe("plan")
    expect(harness.saved().metadata?.permissionMode).toBe("plan")
    expect(harness.state().error).toContain("MODE_SAVE_FAILED")
  } finally {
    harness.dispose()
  }
})

test("entering, resuming, and leaving plan mode retain explicit permission denials", async () => {
  const deny = { permission: "mcp.private", pattern: "*", action: "deny" as const }
  const entered = permissionHarness({ session: { ...session("permission-session"), permission: [deny] } })
  let persisted: Session
  try {
    await entered.ready()
    entered.actions().setPermissionMode("plan")
    await waitFor(() => entered.saved().metadata?.permissionMode === "plan")
    expect(entered.saved().permission).toContainEqual(deny)
    persisted = entered.saved()
  } finally {
    entered.dispose()
  }
  const resumed = permissionHarness({ session: persisted })
  try {
    await resumed.ready()
    expect(resumed.state().permissionMode).toBe("plan")
    expect(resumed.saved().permission).toContainEqual(deny)
    resumed.actions().setPermissionMode("acceptEdits")
    await waitFor(() => resumed.saved().metadata?.permissionMode === "acceptEdits")
    expect(resumed.saved().permission).toContainEqual(deny)
    expect(resumed.saved().permission).not.toContainEqual({ permission: "bash", pattern: "*", action: "deny", origin: "mode" })
  } finally {
    resumed.dispose()
  }
})

test("server plan transitions update the active mode and the next prompt preserves it", async () => {
  const harness = permissionHarness()
  try {
    await harness.ready()
    harness.updateFromServer("plan")
    await waitFor(() => harness.state().permissionMode === "plan")
    await harness.actions().send("Review without editing")
    await waitFor(() => harness.prompts.length === 1)
    expect(harness.saved().metadata?.permissionMode).toBe("plan")
    expect(harness.prompts[0]?.system).toContain("Plan Mode Active")
    harness.updateFromServer("acceptEdits")
    await waitFor(() => harness.state().permissionMode === "acceptEdits")
    expect(harness.saved().metadata?.permissionMode).toBe("acceptEdits")
  } finally {
    harness.dispose()
  }
})

test("live history reload hides model switches without changing durable events or visible notices", async () => {
  const harness = permissionHarness()
  try {
    await harness.ready()
    harness.history.push({ type: "model-switched", id: "model-change", model: { providerID: "test", id: "changed" }, time: { created: 1 } })
    harness.publishNotice("Visible workflow notification")
    await waitFor(() => harness.state().messages["permission-session"]?.some(message => message.info.id === "notice-1") === true)
    expect(harness.state().messages["permission-session"]?.map(message => message.info.id)).toEqual(["notice-1"])
    expect(harness.history[0]).toMatchObject({ type: "model-switched", model: { providerID: "test", id: "changed" } })
  } finally {
    harness.dispose()
  }
})

test("manual plan transitions order the mode guard around the actual agent switch", async () => {
  const harness = permissionHarness()
  try {
    await harness.ready()
    harness.actions().setPermissionMode("plan")
    await waitFor(() => harness.state().agentName === "plan")
    expect(harness.saved().agent).toBe("plan")
    harness.publishNotice("Plan enabled")
    await waitFor(() => harness.state().messages["permission-session"]?.some(message => message.parts.some(part => part.type === "text" && part.text === "Plan enabled")) === true)
    expect(harness.state().messages["permission-session"]?.map(message => message.info.id)).toEqual(["notice-1"])
    harness.actions().setPermissionMode("acceptEdits")
    await waitFor(() => harness.state().permissionMode === "acceptEdits")
    expect(harness.saved().agent).toBe("general")
    expect(harness.operations).toEqual(["mode:default", "mode:plan", "agent:plan", "agent:general", "mode:acceptEdits"])
    harness.publishNotice("Edits enabled")
    await waitFor(() => harness.state().messages["permission-session"]?.some(message => message.parts.some(part => part.type === "text" && part.text === "Edits enabled")) === true)
    expect(harness.state().messages["permission-session"]?.map(message => message.info.id)).toEqual(["notice-1", "notice-3"])
    expect(harness.history.filter(message => message.type === "agent-switched").map(message => message.agent)).toEqual(["plan", "general"])
  } finally {
    harness.dispose()
  }
})

test("failed startup override never displays an unconfirmed mode when readback also fails", async () => {
  let failed = false
  const harness = permissionHarness({
    session: { ...session("permission-session"), agent: "plan", metadata: { permissionMode: "plan" }, permission: permissionModeRules("plan") },
    args: { permissionMode: "acceptEdits" },
    update: async () => { failed = true; return new Response("MODE_SAVE_FAILED", { status: 503 }) },
    read: () => failed ? new Response("READ_FAILED", { status: 503 }) : undefined,
  })
  try {
    await waitFor(() => !!harness.state()?.error)
    expect(harness.state().permissionMode).toBe("plan")
    expect(harness.saved().metadata?.permissionMode).toBe("plan")
    await harness.actions().send("Must stay blocked")
    expect(harness.prompts).toHaveLength(0)
  } finally {
    harness.dispose()
  }
})

test.each([
  { name: "child", parentID: "parent", metadata: {} },
  { name: "static", metadata: { staticWorkflow: {} } },
  { name: "dynamic", metadata: { dynamicWorkflow: {} } },
])("permission-mode saves do not change the execution role of a $name session", async scope => {
  const harness = permissionHarness({
    session: { ...session("permission-session"), agent: "explore", ...(scope.parentID ? { parentID: scope.parentID } : {}), metadata: scope.metadata },
  })
  try {
    await harness.ready()
    harness.actions().setPermissionMode("plan")
    await waitFor(() => harness.state().permissionMode === "plan")
    expect(harness.saved().agent).toBe("explore")
    expect(harness.operations.filter(operation => operation.startsWith("agent:"))).toEqual([])
  } finally {
    harness.dispose()
  }
})

test.each(["plan", "default"] as const)("resume actual plan agent with explicit %s avoids unnecessary switches", async mode => {
  const harness = permissionHarness({
    session: { ...session("permission-session"), agent: "plan", metadata: { permissionMode: "plan" }, permission: permissionModeRules("plan") },
    args: { permissionMode: mode },
  })
  try {
    await harness.ready()
    await waitFor(() => harness.state().permissionMode === mode)
    expect(harness.saved().agent).toBe(mode === "plan" ? "plan" : "general")
    expect(harness.operations).toEqual(mode === "plan" ? [] : ["agent:general", "mode:default"])
  } finally {
    harness.dispose()
  }
})

test.each([false, true])("partial plan entry reads back actual state and blocks prompts until retry (read failure: %s)", async readFailure => {
  let failed = false
  let retry = false
  const harness = permissionHarness({
    switchAgent: async agent => {
      if (agent !== "plan" || retry) return
      failed = true
      return new Response("AGENT_SWITCH_FAILED", { status: 503 })
    },
    read: () => failed && readFailure && !retry ? new Response("READ_FAILED", { status: 503 }) : undefined,
  })
  try {
    await harness.ready()
    harness.actions().setPermissionMode("plan")
    await waitFor(() => !!harness.state().error)
    expect(harness.saved().metadata?.permissionMode).toBe("plan")
    expect(harness.saved().agent).toBe("general")
    expect(harness.state().permissionMode).toBe(readFailure ? "default" : "plan")
    await harness.actions().send("Must wait until mode is confirmed")
    expect(harness.prompts).toHaveLength(0)
    retry = true
    harness.actions().setPermissionMode("plan")
    await waitFor(() => harness.state().agentName === "plan")
    await harness.actions().send("Inspect the project")
    await waitFor(() => harness.prompts.length === 1)
    expect(harness.saved().agent).toBe("plan")
    expect(harness.prompts[0]?.system).toContain("Plan Mode Active")
  } finally {
    harness.dispose()
  }
})

test("partial plan exit keeps the request pending and retries the selected mode before approving", async () => {
  let retry = false
  const request: PermissionRequest = {
    id: "permission-exit", sessionID: "permission-session", permission: "plan_exit", patterns: ["plan.md"], always: [], metadata: {},
  }
  const harness = permissionHarness({
    session: { ...session("permission-session"), agent: "plan", metadata: { permissionMode: "plan" }, permission: permissionModeRules("plan") },
    permissions: [request],
    update: async mode => mode === "auto" && !retry ? new Response("MODE_SAVE_FAILED", { status: 503 }) : undefined,
  })
  try {
    await harness.ready()
    await harness.actions().replyPermission(request, "once", undefined, "auto")
    await waitFor(() => !!harness.state().error)
    expect(harness.saved().agent).toBe("general")
    expect(harness.saved().metadata?.permissionMode).toBe("plan")
    expect(harness.state().agentName).toBe("general")
    expect(harness.state().permissionMode).toBe("plan")
    expect(harness.replies).toHaveLength(0)
    expect(harness.state().permissions.map(item => item.id)).toContain(request.id)
    retry = true
    await harness.actions().replyPermission(request, "once", undefined, "auto")
    await waitFor(() => harness.replies.length === 1 && harness.state().permissionMode === "auto")
    expect(harness.saved().metadata?.permissionMode).toBe("auto")
    expect(harness.state().permissionMode).toBe("auto")
    expect(harness.operations).toEqual(["agent:general", "mode:auto", "mode:auto"])
  } finally {
    harness.dispose()
  }
})

function permissionHarness(options: {
  providers?: () => Promise<Response>
  session?: Session
  args?: TuiInput["args"]
  configured?: string | null
  permissions?: PermissionRequest[]
  update?: (mode: string) => Promise<Response | undefined | void>
  switchAgent?: (agent: string) => Promise<Response | undefined | void>
  read?: (request: Request) => Response | Promise<Response> | undefined
  list?: (saved: Session) => Session
} = {}) {
  let saved: Session = options.session ?? { ...session("permission-session"), agent: "general" }
  const updates: string[] = []
  const payloads: Record<string, unknown>[] = []
  const prompts: Record<string, unknown>[] = []
  const replies: string[] = []
  const operations: string[] = []
  const history: SessionMessage[] = []
  let reads = 0
  let emit: ((event: GlobalEvent) => void) | undefined
  const observed: { actions?: ReturnType<typeof useAppActions>; state?: ReturnType<typeof usePermissionSnapshot> } = {}
  function Observe() {
    observed.actions = useAppActions()
    observed.state = usePermissionSnapshot()
    return null
  }
  const input: TuiInput = {
    url: "http://stodex.test", args: { sessionID: saved.id, ...options.args },
    config: TuiConfig.resolve({}, { terminalSuspend: false }),
    events: { subscribe: async handler => { emit = handler; return () => { emit = undefined } } },
    fetch: async request => {
      const value = request instanceof Request ? request : new Request(request)
      const url = new URL(value.url)
      if (url.pathname === "/config/providers") return options.providers?.() ?? Response.json({ providers: [provider()], default: {} })
      if (url.pathname === "/agent") return Response.json([agent("general"), agent("plan")])
      if (url.pathname === "/session") return Response.json([options.list?.(saved) ?? saved])
      if (url.pathname === `/session/${saved.id}/children`) return Response.json([])
      if (url.pathname === `/session/${saved.id}` && value.method === "PATCH") {
        const body = await value.json() as { permissionMode?: string; metadata?: Record<string, unknown>; permission: Session["permission"] }
        payloads.push(body)
        const mode = String(body.permissionMode ?? body.metadata?.permissionMode)
        updates.push(mode)
        operations.push(`mode:${mode}`)
        const failure = await options.update?.(mode)
        if (failure) return failure
        saved = { ...saved, permission: body.permission,
          metadata: { ...(body.metadata ?? saved.metadata), ...(body.permissionMode ? { permissionMode: body.permissionMode } : {}) } }
        return Response.json(saved)
      }
      if (url.pathname === `/session/${saved.id}`) { reads++; return options.read?.(value) ?? Response.json(saved) }
      if (url.pathname === `/api/session/${saved.id}/agent`) {
        const body = await value.json() as { agent: string }
        operations.push(`agent:${body.agent}`)
        const failure = await options.switchAgent?.(body.agent)
        if (failure) return failure
        saved = { ...saved, agent: body.agent }
        history.push({ type: "agent-switched", id: `agent-${history.length}`, agent: body.agent, time: { created: history.length + 1 } })
        return Response.json(saved)
      }
      if (url.pathname === `/api/session/${saved.id}/message`) return Response.json({ data: history })
      if (url.pathname === `/api/session/${saved.id}/prompt`) {
        const body = await value.json() as { prompt: Record<string, unknown> }
        prompts.push(body.prompt)
        return Response.json({})
      }
      if (url.pathname.includes("/reply")) replies.push(url.pathname)
      if (url.pathname === "/session/status") return Response.json({})
      if (url.pathname.includes("/permission-source/")) return Response.json({ permission: [], permissionMode: options.configured === null ? undefined : options.configured ?? "default" })
      if (url.pathname === "/api/skill") return Response.json({ location: {}, data: [] })
      if (url.pathname === "/permission") return Response.json(options.permissions ?? [])
      if (url.pathname === "/question" || url.pathname === "/command" || url.pathname.endsWith("/message") || url.pathname.endsWith("/todo")) return Response.json([])
      return Response.json({})
    },
  }
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const instance = renderSync(<ThemeProvider initialState="dark"><AppStateProvider input={input}><Observe /></AppStateProvider></ThemeProvider>, {
    stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false,
  })
  return {
    updates, payloads, prompts, replies, operations, history, saved: () => saved, reads: () => reads,
    updateMetadataFromServer: (metadata: Record<string, unknown>) => {
      saved = { ...saved, metadata: { ...saved.metadata, ...metadata } }
    },
    publishNotice: (text: string) => {
      const id = `notice-${history.length}`
      history.push({ type: "synthetic", sessionID: saved.id, id, text, time: { created: history.length + 1 } })
      emit?.({ directory: saved.directory, payload: { type: "session.next.synthetic", properties: {
        sessionID: saved.id, messageID: id, text, timestamp: Date.now(),
      } } })
    },
    updateFromServer: (mode: "plan" | "acceptEdits") => {
      saved = { ...saved, metadata: { ...saved.metadata, permissionMode: mode } }
      emit?.({ directory: saved.directory, payload: { type: "session.updated", properties: { info: saved } } })
    },
    updatePermissionsFromServer: (permission: Session["permission"], publish = true) => {
      saved = { ...saved, permission }
      if (publish) emit?.({ directory: saved.directory, payload: { type: "session.updated", properties: { info: saved } } })
    },
    actions: () => observed.actions!, state: () => observed.state!,
    ready: () => waitFor(() => !!observed.state && !observed.state.loading && !observed.state.startupPending &&
      !observed.state.permissionModePending?.[saved.id] && saved.metadata?.permissionMode !== undefined),
    dispose: () => { instance.unmount(); instance.cleanup() },
  }
}

function usePermissionSnapshot() {
  return useAppState(state => state)
}

test.each([{}, { auto: true }])("interactive auto mode sends its actual permissions and system prompt through the SDK: %j", async args => {
  const requests: { path: string; method: string; body?: Record<string, unknown> }[] = []
  const created = session("created")
  const input: TuiInput = {
    url: "http://stodex.test",
    args,
    config: TuiConfig.resolve({}, { terminalSuspend: false }),
    events: { subscribe: async () => () => {} },
    fetch: async (request) => {
      const value = request instanceof Request ? request : new Request(request)
      const url = new URL(value.url)
      const body = value.body ? ((await value.clone().json()) as Record<string, unknown>) : undefined
      requests.push({ path: url.pathname, method: value.method, body })
      if (url.pathname === "/config/providers") return Response.json({ providers: [provider()], default: {} })
      if (url.pathname === "/agent") return Response.json([agent("general"), agent("plan")])
      if (url.pathname === "/session" && value.method === "POST") return Response.json(created)
      if (url.pathname === "/session")
        return Response.json(
          requests.some((item) => item.path === "/session" && item.method === "POST") ? [created] : [],
        )
      if (url.pathname === "/session/status") return Response.json({})
      if (url.pathname === "/api/skill") return Response.json({ location: {}, data: [] })
      if (url.pathname === "/permission" || url.pathname === "/question" || url.pathname === "/command")
        return Response.json([])
      return Response.json({})
    },
  }
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const instance = renderSync(
    <ThemeProvider initialState="dark">
      <AppStateProvider input={input}>
        <SendWhenReady />
      </AppStateProvider>
    </ThemeProvider>,
    { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false },
  )

  try {
    await waitFor(() => requests.some((item) => item.path === "/api/session/created/prompt"))
    const create = requests.find((item) => item.path === "/session" && item.method === "POST")?.body
    const prompt = requests.find((item) => item.path === "/api/session/created/prompt")?.body?.prompt as
      | Record<string, unknown>
      | undefined
    expect(create?.permission).toContainEqual({ permission: "edit", pattern: "*", action: "allow", origin: "mode" })
    expect(create?.permission).toContainEqual({ permission: "bash", pattern: "*", action: "ask", origin: "mode" })
    expect(create?.metadata).toEqual({ permissionMode: "auto" })
    expect(prompt?.system).toContain("## Auto Mode Active")
    expect(prompt?.system).toContain("Avoid data exfiltration")
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

test("resuming a session removes persisted plan rules when switching to acceptEdits", async () => {
  const requests: { path: string; method: string; body?: Record<string, unknown> }[] = []
  const legacyExternalAsk = { permission: "external_directory", pattern: "*", action: "ask" as const }
  const existing = {
    ...session("existing"),
    permission: [
      legacyExternalAsk,
      ...permissionModeRules("plan"),
      legacyExternalAsk,
      ...permissionModeRules("acceptEdits"),
      ...permissionModeRules("plan"),
      legacyExternalAsk,
    ],
  }
  const input: TuiInput = {
    url: "http://stodex.test",
    args: { sessionID: existing.id, permissionMode: "default" },
    config: TuiConfig.resolve({}, { terminalSuspend: false }),
    events: { subscribe: async () => () => {} },
    fetch: async (request) => {
      const value = request instanceof Request ? request : new Request(request)
      const url = new URL(value.url)
      const body = value.body ? ((await value.clone().json()) as Record<string, unknown>) : undefined
      requests.push({ path: url.pathname, method: value.method, body })
      if (url.pathname === "/config/providers") return Response.json({ providers: [provider()], default: {} })
      if (url.pathname === "/agent") return Response.json([agent("general"), agent("plan")])
      if (url.pathname === "/session") return Response.json([existing])
      if (url.pathname === `/session/${existing.id}/children`) return Response.json([])
      if (url.pathname === `/session/${existing.id}/message`) return Response.json([])
      if (url.pathname === `/session/${existing.id}/todo`) return Response.json([])
      if (url.pathname === `/session/${existing.id}`) return Response.json(existing)
      if (url.pathname === "/session/status") return Response.json({})
      if (url.pathname === "/api/skill") return Response.json({ location: {}, data: [] })
      if (url.pathname === "/permission" || url.pathname === "/question" || url.pathname === "/command")
        return Response.json([])
      return Response.json({})
    },
  }
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const instance = renderSync(
    <ThemeProvider initialState="dark">
      <AppStateProvider input={input}>
        <SwitchToAcceptEditsWhenReady />
      </AppStateProvider>
    </ThemeProvider>,
    { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false },
  )

  try {
    await waitFor(
      () => requests.filter((item) => item.path === `/session/${existing.id}` && item.method === "PATCH").length >= 2,
    )
    const updates = requests.filter((item) => item.path === `/session/${existing.id}` && item.method === "PATCH")
    const defaultPermission = updates[0]?.body?.permission
    const acceptEditsPermission = updates.at(-1)?.body?.permission
    expect(updates[0]?.body?.permissionMode).toBe("default")
    expect(updates.at(-1)?.body?.permissionMode).toBe("acceptEdits")
    expect(updates.every(update => update.body?.metadata === undefined)).toBe(true)
    expect(defaultPermission).not.toContainEqual({
      permission: "coordinator_execution",
      pattern: "*",
      action: "deny",
    })
    expect(defaultPermission?.slice(-permissionModeRules("default").length)).toEqual(permissionModeRules("default"))
    expect(acceptEditsPermission).not.toContainEqual({
      permission: "coordinator_execution",
      pattern: "*",
      action: "deny",
    })
    expect(acceptEditsPermission?.slice(-permissionModeRules("acceptEdits").length)).toEqual(
      permissionModeRules("acceptEdits"),
    )
    expect(acceptEditsPermission).toContainEqual({ permission: "edit", pattern: "*", action: "allow", origin: "mode" })
    expect(acceptEditsPermission?.length).toBeLessThan(existing.permission.length)
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

test("startup restores the highest-precedence persisted Claude permission mode", async () => {
  const modes = new Map([
    ["userSettings", "plan"],
    ["projectSettings", "acceptEdits"],
    ["localSettings", "bypassPermissions"],
  ])
  const current = session("configured-mode")
  const input: TuiInput = {
    url: "http://stodex.test",
    args: { sessionID: current.id },
    config: TuiConfig.resolve({}, { terminalSuspend: false }),
    events: { subscribe: async () => () => {} },
    fetch: async (request) => {
      const value = request instanceof Request ? request : new Request(request)
      const url = new URL(value.url)
      if (url.pathname === "/config/providers") return Response.json({ providers: [provider()], default: {} })
      if (url.pathname === "/agent") return Response.json([agent("general"), agent("plan")])
      if (url.pathname === "/session") return Response.json([current])
      if (url.pathname === `/session/${current.id}`) return Response.json(current)
      if (url.pathname === `/session/${current.id}/children`) return Response.json([])
      if (url.pathname === `/session/${current.id}/message`) return Response.json([])
      if (url.pathname === "/session/status") return Response.json({})
      if (url.pathname === "/api/skill") return Response.json({ location: {}, data: [] })
      const source = [...modes.keys()].find((item) => url.pathname.endsWith(`/permission-source/${item}`))
      if (source) return Response.json({ permission: [], permissionMode: modes.get(source) })
      if (url.pathname === "/permission" || url.pathname === "/question" || url.pathname === "/command") return Response.json([])
      return Response.json({})
    },
  }
  let observed: string | undefined
  function Observe() {
    observed = useAppState((state) => state.permissionMode)
    return null
  }
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const instance = renderSync(
    <ThemeProvider initialState="dark">
      <AppStateProvider input={input}><Observe /></AppStateProvider>
    </ThemeProvider>,
    { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false },
  )
  try {
    await waitFor(() => observed === "bypassPermissions")
    expect(observed).toBe("bypassPermissions")
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

function SwitchToAcceptEditsWhenReady() {
  const loading = useAppState((state) => state.loading)
  const actions = useAppActions()
  const switched = useRef(false)
  useEffect(() => {
    if (loading || switched.current) return
    switched.current = true
    actions.cyclePermissionMode()
  }, [actions, loading])
  return null
}

function SendWhenReady() {
  const loading = useAppState((state) => state.loading)
  const actions = useAppActions()
  const sent = useRef(false)
  useEffect(() => {
    if (loading || sent.current) return
    sent.current = true
    void actions.send("Build the requested tool")
  }, [actions, loading])
  return null
}

async function waitFor(check: () => boolean) {
  for (let waited = 0; waited < 4000; waited += 50) {
    if (check()) return
    await Bun.sleep(50)
  }
  throw new Error("Timed out waiting for the SDK request")
}

function agent(name: "general" | "plan") {
  return {
    name,
    mode: name === "general" ? "all" : "primary",
    hidden: false,
    permission: [],
    options: {},
  }
}

function provider() {
  return {
    id: "test",
    name: "Test provider",
    source: "custom",
    env: [],
    options: {},
    models: {
      model: {
        id: "model",
        providerID: "test",
        name: "DeepSeek V4 Flash (New)",
        limit: { context: 128_000, output: 8_192 },
        variants: { max: {} },
      },
    },
  }
}

function session(id: string) {
  return {
    id,
    slug: id,
    projectID: "project",
    directory: "D:\\techCode",
    title: "New session",
    version: "1",
    time: { created: 1, updated: 1 },
  }
}
