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
    await waitFor(() => requests.some((item) => item.path === "/session/created/message"))
    const create = requests.find((item) => item.path === "/session" && item.method === "POST")?.body
    const prompt = requests.find((item) => item.path === "/session/created/message")?.body
    expect(create?.permission).toContainEqual({ permission: "edit", pattern: "*", action: "allow" })
    expect(create?.permission).toContainEqual({ permission: "bash", pattern: "*", action: "ask" })
    expect(prompt?.system).toContain("## Auto Mode Active")
    expect(prompt?.system).toContain("Avoid data exfiltration")
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

test("resuming in default mode removes persisted plan mode rules from the session", async () => {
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
      if (url.pathname === "/permission" || url.pathname === "/question" || url.pathname === "/command")
        return Response.json([])
      return Response.json({})
    },
  }
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const instance = renderSync(
    <ThemeProvider initialState="dark">
      <AppStateProvider input={input}>
        <></>
      </AppStateProvider>
    </ThemeProvider>,
    { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false },
  )

  try {
    await waitFor(() => requests.some((item) => item.path === `/session/${existing.id}` && item.method === "PATCH"))
    const permission = requests.find((item) => item.path === `/session/${existing.id}` && item.method === "PATCH")?.body
      ?.permission
    expect(permission).not.toContainEqual({
      permission: "coordinator_execution",
      pattern: "*",
      action: "deny",
    })
    expect(permission?.slice(-permissionModeRules("default").length)).toEqual(permissionModeRules("default"))
    expect(permission?.length).toBeLessThan(existing.permission.length)
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})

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
