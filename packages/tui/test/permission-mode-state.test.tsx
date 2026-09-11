import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { renderSync, ThemeProvider } from "@anthropic/ink"
import React, { useEffect, useRef } from "react"
import { permissionModeRules } from "../src-ink/permission-mode"
import { AppStateProvider, useAppActions, useAppState } from "../src-ink/state"
import { TuiConfig } from "../src-ink/config"
import type { TuiInput } from "../src-ink/types"

test("auto mode sends session permissions and the CCB system prompt through the SDK", async () => {
  const requests: { path: string; method: string; body?: Record<string, unknown> }[] = []
  const created = session("created")
  const input: TuiInput = {
    url: "http://stodex.test",
    args: { auto: true },
    config: TuiConfig.resolve({}, { terminalSuspend: false }),
    events: { subscribe: async () => () => {} },
    fetch: async (request) => {
      const value = request instanceof Request ? request : new Request(request)
      const url = new URL(value.url)
      const body =
        value.method === "GET" || value.method === "HEAD"
          ? undefined
          : ((await value.clone().json()) as Record<string, unknown>)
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
    args: { sessionID: existing.id },
    config: TuiConfig.resolve({}, { terminalSuspend: false }),
    events: { subscribe: async () => () => {} },
    fetch: async (request) => {
      const value = request instanceof Request ? request : new Request(request)
      const url = new URL(value.url)
      const body =
        value.method === "GET" || value.method === "HEAD"
          ? undefined
          : ((await value.clone().json()) as Record<string, unknown>)
      requests.push({ path: url.pathname, method: value.method, body })
      if (url.pathname === "/config/providers") return Response.json({ providers: [provider()], default: {} })
      if (url.pathname === "/agent") return Response.json([agent("general"), agent("plan")])
      if (url.pathname === "/session") return Response.json([existing])
      if (url.pathname === `/session/${existing.id}/message`) return Response.json([])
      if (url.pathname === `/session/${existing.id}/todo`) return Response.json([])
      if (url.pathname === `/session/${existing.id}` && value.method === "PATCH") return Response.json(existing)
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
    expect(updates[0]?.body?.metadata).toEqual({ permissionMode: "default" })
    expect(updates.at(-1)?.body?.metadata).toEqual({ permissionMode: "acceptEdits" })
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
