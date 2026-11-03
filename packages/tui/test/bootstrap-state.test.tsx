import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { renderSync, ThemeProvider } from "@anthropic/ink"
import React from "react"
import type { GlobalEvent, Session, SessionMessage } from "@stodex-ai/sdk/v2"
import { adaptSessionMessages, AppStateProvider, useAppActions, useAppState } from "../src-ink/state"
import type { AppState } from "../src-ink/state"
import { TuiConfig } from "../src-ink/config"
import type { StartupCatalog, TuiArgs } from "../src-ink/types"

test("a matching catalog handoff releases startup while live catalog reconciliation remains independent", async () => {
  const gate = Promise.withResolvers<void>()
  let reads = 0
  const harness = setup({ early: true, providers: gate.promise, catalog: {
    directory: "D:/private-startup-test", sessionID: "root",
    take() { reads++; return Promise.resolve({ data: { providers: [], default: {} } }) },
  } })
  try {
    await waitFor(() => harness.state()?.startupPending === false)
    expect(reads).toBe(1)
    expect(harness.state()?.startupError).toBeUndefined()
  } finally {
    gate.resolve()
    harness.dispose()
  }
})

test.each(["failed", "different-directory"])("bootstrap reads the current host after a %s catalog handoff", async (mode) => {
  let reads = 0
  let current = 0
  const harness = setup({ early: true, catalog: {
    directory: mode === "failed" ? "D:/private-startup-test" : "D:/another-project", sessionID: "root",
    take() { reads++; return Promise.reject(new Error("Earlier projection failed")) },
  }, providerResponse: () => { current++; return Response.json({ providers: [], default: {} }) } })
  try {
    await waitFor(() => harness.state()?.startupPending === false)
    expect(reads).toBe(mode === "failed" ? 1 : 0)
    expect(current).toBeGreaterThan(0)
    expect(harness.state()?.startupError).toBeUndefined()
  } finally {
    harness.dispose()
  }
})

test("validated V2 startup displays complete projected history before legacy and retains live updates when legacy completes", async () => {
  const target = Promise.withResolvers<void>()
  const providers = Promise.withResolvers<void>()
  const legacy = Promise.withResolvers<void>()
  const projected: SessionMessage[] = [{ type: "assistant", id: "reply", agent: "plan", model: { providerID: "test", id: "model" },
    time: { created: 1 }, content: [{ type: "text", id: "text", text: "Early projected response" }] }]
  const harness = setup({ early: true, target: target.promise, providers: providers.promise, legacy: legacy.promise, projected })
  try {
    await waitFor(() => harness.state()?.messages.root?.[0]?.parts.some(part => part.type === "text" && part.text === "Early projected response") === true)
    expect(harness.state()?.loading).toBe(true)
    expect(harness.state()?.startupPending).toBe(true)
    expect(harness.state()?.sessionID).toBe("root")
    expect(harness.requests).not.toContain("/api/session/root/runtime/open")
    const live = adaptSessionMessages(projected, harness.root)[0]!
    harness.emit({ directory: harness.root.directory, payload: { type: "message.part.updated", properties: {
      part: { ...live.parts[0]!, type: "text", text: "New live response" },
    } } })
    await waitFor(() => harness.state()?.messages.root?.[0]?.parts.some(part => part.type === "text" && part.text === "New live response") === true)
    target.resolve(); providers.resolve()
    await waitFor(() => harness.state()?.loading === false)
    expect(harness.state()?.startupPending).toBe(true)
    legacy.resolve()
    await waitFor(() => harness.state()?.startupPending === false)
    expect(harness.state()?.messages.root?.[0]?.parts[0]).toMatchObject({ text: "New live response" })
    expect(harness.state()?.messages.root?.some(message => message.info.id === "legacy-only")).toBe(true)
    expect(harness.requests.filter(request => request === "/api/session/root/message")).toHaveLength(1)
  } finally { target.resolve(); providers.resolve(); legacy.resolve(); harness.dispose() }
})

test("cancelled V2 preview never applies a late transcript or clears the execution gate", async () => {
  const history = Promise.withResolvers<void>()
  const target = Promise.withResolvers<void>()
  const harness = setup({ early: true, target: target.promise, history: history.promise,
    projected: [{ type: "user", id: "late", text: "Late history", time: { created: 1 } }] })
  try {
    await waitFor(() => harness.requests.includes("/api/session/root/message"))
    harness.actions().cancelStartup()
    history.resolve(); target.resolve()
    await Bun.sleep(100)
    expect(harness.state()?.messages.root).toBeUndefined()
    expect(harness.state()?.startupPending).toBe(true)
    expect(harness.state()?.startupError).toContain("Startup cancelled")
  } finally { history.resolve(); target.resolve(); harness.dispose() }
})

test.each(["todo", "coordinator", "workflow"] as const)("ordinary startup overlaps auxiliary reads and still waits for %s", async pending => {
  const providers = Promise.withResolvers<void>()
  const gates = { todo: Promise.withResolvers<void>(), coordinator: Promise.withResolvers<void>(), workflow: Promise.withResolvers<void>() }
  const harness = setup({ early: true, providers: providers.promise,
    readGates: { todo: gates.todo.promise, coordinator: gates.coordinator.promise, workflow: gates.workflow.promise } })
  try {
    await waitFor(() => harness.bootstrapSignals.length === 3)
    expect(harness.state()?.loading).toBe(true)
    expect(harness.state()?.startupPending).toBe(true)
    expect(harness.requests).not.toContain("/api/session/root/runtime/open")
    expect(harness.requests.some(request => request.endsWith("/tasks"))).toBe(false)
    expect(harness.state()?.todos.root).toBeUndefined()
    expect(harness.state()?.dynamicWorkflow).toBeUndefined()
    providers.resolve()
    await waitFor(() => harness.requests.includes("/api/session/root/runtime/open"))
    Object.entries(gates).filter(([name]) => name !== pending).forEach(([, gate]) => gate.resolve())
    await Bun.sleep(50)
    expect(harness.state()?.startupPending).toBe(true)
    gates[pending].resolve()
    await waitFor(() => harness.state()?.startupPending === false)
    expect(harness.state()?.todos.root).toEqual([{ id: "restored-todo", content: "Restored todo", status: "pending", priority: "medium" }])
    expect(harness.state()?.dynamicWorkflow?.named).toEqual(["restored-workflow"])
    expect(harness.bootstrapSignals).toHaveLength(3)
  } finally {
    providers.resolve(); Object.values(gates).forEach(gate => gate.resolve()); harness.dispose()
  }
})

test("cancelling prefetched startup reads aborts all requests and cannot publish late snapshots", async () => {
  const providers = Promise.withResolvers<void>()
  const reads = Promise.withResolvers<void>()
  const harness = setup({ early: true, providers: providers.promise,
    readGates: { todo: reads.promise, coordinator: reads.promise, workflow: reads.promise } })
  try {
    await waitFor(() => harness.bootstrapSignals.length === 3)
    harness.actions().cancelStartup()
    await waitFor(() => harness.bootstrapSignals.every(signal => signal.aborted))
    reads.resolve(); providers.resolve()
    await Bun.sleep(50)
    expect(harness.state()?.startupPending).toBe(true)
    expect(harness.state()?.startupError).toContain("Startup cancelled")
    expect(harness.state()?.todos.root).toBeUndefined()
    expect(harness.state()?.dynamicWorkflow).toBeUndefined()
    expect(harness.state()?.coordinator).toBeUndefined()
  } finally { reads.resolve(); providers.resolve(); harness.dispose() }
})

test("a staged revert keeps the full metadata barrier before exposing projected history", async () => {
  const target = Promise.withResolvers<void>()
  const harness = setup({ early: true, target: target.promise, revert: { messageID: "reverted", boundary: "before" },
    projected: [{ type: "user", id: "reverted", text: "Must stay hidden", time: { created: 1 } }] })
  try {
    await waitFor(() => harness.requests.includes("/session/root"))
    await Bun.sleep(100)
    expect(harness.state()?.messages.root).toBeUndefined()
    expect(harness.requests).not.toContain("/api/session/root/message")
    target.resolve()
    await waitFor(() => harness.state()?.startupPending === false)
    expect(harness.state()?.sessions.find(session => session.id === "root")?.revert).toEqual({ messageID: "reverted", boundary: "before" })
  } finally { target.resolve(); harness.dispose() }
})

test("explicit startup loads the target and owners before status, then refreshes the full list independently", async () => {
  const target = Promise.withResolvers<void>()
  const children = Promise.withResolvers<void>()
  const providers = Promise.withResolvers<void>()
  const list = Promise.withResolvers<void>()
  const history = Promise.withResolvers<void>()
  const harness = setup({ target: target.promise, children: children.promise, providers: providers.promise, list: list.promise, history: history.promise })
  try {
    await waitFor(() => harness.requests.includes("/session/root") && harness.requests.includes("/config/providers"))
    expect(harness.requests).not.toContain("/session")
    expect(harness.requests).not.toContain("/session/root/children")
    const statusRequests = harness.requests.filter(path => path === "/session/status").length
    target.resolve()
    await waitFor(() => harness.requests.includes("/session/root/children"))
    expect(harness.requests.filter(path => path === "/session/status")).toHaveLength(statusRequests)
    children.resolve()
    await waitFor(() => harness.requests.filter(path => path === "/session/status").length > statusRequests)
    expect(harness.state()?.loading).toBe(true)
    expect(harness.requests).not.toContain("/session")
    await waitFor(() => harness.requests.includes("/api/session/root/message"))
    expect(harness.state()?.messages.root).toBeUndefined()
    providers.resolve()
    await waitFor(() => harness.state()?.loading === false)
    expect(harness.state()?.loading).toBe(false)
    expect(harness.requests).not.toContain("/session")
    history.resolve()
    await waitFor(() => harness.requests.includes("/session") && harness.state()?.sessionID === "root")
    expect(harness.state()?.loading).toBe(false)
    expect(harness.state()?.permissionMode).toBe("plan")
    expect(harness.state()?.sessions.find(item => item.id === "root")?.metadata?.evidence).toEqual({ retained: true })
    expect(harness.state()?.sessions.map(item => item.id)).toEqual(["root", "child"])
    expect(harness.state()?.inactiveSessions.child).toBe(false)
    const updated = { ...harness.child, title: "Live update", time: { created: 1, updated: 3 } }
    harness.emit({ directory: harness.root.directory, payload: { type: "session.updated", properties: { info: updated } } })
    const dream = { ...harness.dream, title: "Dream live update", time: { created: 1, updated: 4 } }
    harness.emit({ directory: harness.root.directory, payload: { type: "session.updated", properties: { info: dream } } })
    const deleted = { ...harness.dream, id: "deleted-dream", title: "Deleted Dream run" }
    harness.emit({ directory: harness.root.directory, payload: { type: "session.deleted", properties: { info: deleted } } })
    await waitFor(() => harness.state()?.sessions.find(item => item.id === "child")?.title === "Live update")
    list.resolve()
    await waitFor(() => harness.state()?.sessions.some(item => item.id === "other") === true)
    expect(harness.state()?.sessions.find(item => item.id === "child")?.title).toBe("Live update")
    expect(harness.state()?.dreamSessions.find(item => item.id === dream.id)?.title).toBe("Dream live update")
    expect(harness.state()?.dreamSessions.find(item => item.id === deleted.id)?.title).toBe("Deleted Dream run")
    expect(harness.state()?.dreamSessions.some(item => item.id === "restored-dream")).toBe(true)
    expect(harness.state()?.sessions.some(item => item.id === deleted.id)).toBe(false)
    expect(harness.state()?.sessionID).toBe("root")
  } finally { target.resolve(); children.resolve(); providers.resolve(); history.resolve(); list.resolve(); harness.dispose() }
})

test("targeted history starts during provider loading and is applied only after runtime opens, preserving live events", async () => {
  const providers = Promise.withResolvers<void>()
  const runtime = Promise.withResolvers<void>()
  const projected: SessionMessage[] = [{
    type: "assistant", id: "reply", agent: "plan", model: { providerID: "test", id: "model" },
    time: { created: 1 }, content: [{ type: "text", id: "text", text: "Old response" }],
  }, { type: "user", id: "persisted", text: "Restored history", time: { created: 2 } }]
  const harness = setup({ providers: providers.promise, runtime: runtime.promise, projected })
  try {
    await waitFor(() => harness.requests.includes("/api/session/root/message"))
    await Bun.sleep(30)
    expect(harness.state()?.loading).toBe(true)
    expect(harness.state()?.messages.root).toBeUndefined()
    expect(harness.requests).not.toContain("/api/session/root/runtime/open")
    expect(harness.requests.filter(path => path === "/session/root")).toHaveLength(1)
    const live = adaptSessionMessages(projected, harness.root)[0]!
    harness.emit({ directory: harness.root.directory, payload: { type: "message.updated", properties: { info: live.info } } })
    harness.emit({ directory: harness.root.directory, payload: { type: "message.part.updated", properties: {
      part: { ...live.parts[0]!, type: "text", text: "Live streamed response" },
    } } })
    await waitFor(() => harness.state()?.messages.root?.[0]?.parts.some(part => part.type === "text" && part.text === "Live streamed response") === true)
    providers.resolve()
    await waitFor(() => harness.requests.includes("/api/session/root/runtime/open"))
    expect(harness.requests).not.toContain("/session")
    expect(harness.state()?.messages.root?.some(message => message.info.id === "persisted")).toBe(false)
    runtime.resolve()
    await waitFor(() => harness.requests.includes("/session"))
    expect(harness.requests.filter(path => path === "/api/session/root/message")).toHaveLength(1)
    expect(harness.requests.filter(path => path === "/session/root/message")).toHaveLength(1)
    expect(harness.state()?.messages.root?.[0]?.parts[0]).toMatchObject({ text: "Live streamed response" })
    expect(harness.state()?.messages.root?.some(message => message.info.id === "persisted")).toBe(true)
  } finally { providers.resolve(); runtime.resolve(); harness.dispose() }
})

test("early history failure remains observed until the startup error boundary awaits it", async () => {
  const providers = Promise.withResolvers<void>()
  const harness = setup({ providers: providers.promise, failure: "history" })
  try {
    await waitFor(() => harness.requests.includes("/api/session/root/message"))
    await Bun.sleep(40)
    expect(harness.state()?.startupError).toBeUndefined()
    expect(harness.state()?.messages.root).toBeUndefined()
    providers.resolve()
    await waitFor(() => Boolean(harness.state()?.startupError))
    expect(harness.requests.filter(path => path === "/api/session/root/message")).toHaveLength(1)
    expect(harness.requests).not.toContain("/session")
  } finally { providers.resolve(); harness.dispose() }
})

test("bootstrap shows config issues from a provider failure and recovers after retry", async () => {
  const config = { invalid: true }
  const harness = setup({ providerResponse: () => config.invalid ? Response.json({
    name: "ConfigInvalidError",
    data: { path: "D:/fixture/stodex.json", issues: [{ path: ["models", "0", "effort", "0"], message: "Invalid effort value" }] },
    diagnostics: { apiKey: "SECRET_CONFIG_SENTINEL" },
  }, { status: 400 }) : undefined })
  try {
    await waitFor(() => Boolean(harness.state()?.startupError))
    expect(harness.state()?.startupError).toBe("Configuration is invalid at D:/fixture/stodex.json\n↳ Invalid effort value models.0.effort.0")
    expect(harness.state()?.startupError).not.toContain("SECRET_CONFIG_SENTINEL")
    expect(harness.state()?.loading).toBe(false)
    expect(harness.requests).not.toContain("/api/session/root/runtime/open")
    config.invalid = false
    harness.actions().retryStartup()
    await waitFor(() => harness.state()?.startupPending === false)
    expect(harness.state()?.startupError).toBeUndefined()
    expect(harness.state()?.sessionID).toBe("root")
    expect(harness.requests).toContain("/api/session/root/runtime/open")
  } finally { harness.dispose() }
})

test("interrupt cancels the adopted prefetched HTTP read and a later history reload can complete", async () => {
  const history = Promise.withResolvers<void>()
  const harness = setup({ history: count => count === 1 ? history.promise : Promise.resolve(),
    projected: [{ type: "user", id: "retried", text: "Reloaded history", time: { created: 1 } }],
  })
  try {
    await waitFor(() => harness.requests.includes("/api/session/root/runtime/open") && harness.state()?.sessionID === "root")
    await Bun.sleep(20)
    expect(harness.state()?.messages.root).toBeUndefined()
    expect(await harness.actions().abortSession("root")).toBe(true)
    await waitFor(() => harness.historySignals[0]?.aborted === true)
    await harness.actions().loadSession("root", true)
    await waitFor(() => harness.state()?.messages.root?.[0]?.info.id === "retried")
    expect(harness.requests.filter(path => path === "/api/session/root/message")).toHaveLength(2)
    expect(harness.state()?.startupError).toBeUndefined()
  } finally { history.resolve(); harness.dispose() }
})

test.each(["providers", "runtime", "cancel"] as const)("%s failure cancels prefetched history and never applies its late response", async scenario => {
  const providers = Promise.withResolvers<void>()
  const history = Promise.withResolvers<void>()
  const harness = setup({ providers: providers.promise, history: history.promise,
    projected: [{ type: "user", id: "late", text: "Late history", time: { created: 1 } }],
    failure: scenario === "cancel" ? undefined : scenario,
  })
  try {
    await waitFor(() => harness.requests.includes("/api/session/root/message"))
    if (scenario === "cancel") harness.unmount()
    providers.resolve()
    if (scenario !== "cancel") await waitFor(() => Boolean(harness.state()?.startupError))
    history.resolve()
    await Bun.sleep(50)
    expect(harness.state()?.messages.root).toBeUndefined()
    expect(harness.requests).not.toContain("/session")
    if (scenario !== "runtime") expect(harness.requests).not.toContain("/api/session/root/runtime/open")
  } finally { providers.resolve(); history.resolve(); harness.dispose() }
})

test.each([
  { metadata: { sessionWorktree: { origin: {} } } },
  { metadata: { taskIsolation: { phase: "active" } } },
  { directory: "D:/different-private-directory" },
])("isolated or different placement keeps history after runtime: %j", async options => {
  const providers = Promise.withResolvers<void>()
  const runtime = Promise.withResolvers<void>()
  const harness = setup({ ...options, providers: providers.promise, runtime: runtime.promise })
  try {
    await waitFor(() => harness.requests.includes("/session/root/children"))
    expect(harness.requests).not.toContain("/api/session/root/message")
    expect(harness.requests).not.toContain("/session/root/todo")
    expect(harness.requests).not.toContain("/experimental/coordinator/state")
    expect(harness.requests).not.toContain("/experimental/dynamic-workflow/state")
    providers.resolve()
    await waitFor(() => harness.requests.includes("/api/session/root/runtime/open"))
    expect(harness.requests).not.toContain("/api/session/root/message")
    runtime.resolve()
    await waitFor(() => harness.requests.includes("/api/session/root/message"))
  } finally { providers.resolve(); runtime.resolve(); harness.dispose() }
})

test.each(["target", "children"] as const)("targeted startup reports %s failure without opening a runtime or falling back to the list", async failure => {
  const harness = setup({ failure })
  try {
    await waitFor(() => Boolean(harness.state()?.startupError))
    expect(harness.state()?.loading).toBe(false)
    expect(harness.requests).not.toContain("/session")
    expect(harness.requests.some(path => path.includes("/runtime"))).toBe(false)
    expect(harness.state()?.sessionID).toBeUndefined()
  } finally { harness.dispose() }
})

test("unmount cancels initial target loading before children and list discovery", async () => {
  const target = Promise.withResolvers<void>()
  const harness = setup({ target: target.promise })
  try {
    await waitFor(() => harness.requests.includes("/session/root"))
    harness.unmount()
    target.resolve()
    await Bun.sleep(50)
    expect(harness.requests).not.toContain("/session/root/children")
    expect(harness.requests).not.toContain("/session")
    expect(harness.requests.some(path => path.includes("/runtime"))).toBe(false)
  } finally { target.resolve(); harness.dispose() }
})

test.each(["cancel", "runtime-error"] as const)("targeted startup does not discover the full list after %s", async scenario => {
  const history = Promise.withResolvers<void>()
  const harness = setup({ history: history.promise, failure: scenario === "runtime-error" ? "runtime" : undefined })
  try {
    if (scenario === "runtime-error") await waitFor(() => Boolean(harness.state()?.startupError))
    else {
      await waitFor(() => harness.requests.includes("/api/session/root/message"))
      harness.unmount()
    }
    history.resolve()
    await Bun.sleep(50)
    expect(harness.requests).not.toContain("/session")
  } finally { history.resolve(); harness.dispose() }
})

test.each([
  { continue: true },
  { sessionID: "root", continue: true },
  { sessionID: "root", fork: true },
])("special startup keeps full-list discovery: %j", async args => {
  const list = Promise.withResolvers<void>()
  const harness = setup({ args, list: list.promise })
  try {
    await waitFor(() => harness.requests.includes("/session"))
    expect(harness.requests).not.toContain("/session/root")
    expect(harness.requests).not.toContain("/session/root/children")
    expect(harness.requests).not.toContain("/session/root/todo")
    expect(harness.requests).not.toContain("/experimental/coordinator/state")
    expect(harness.requests).not.toContain("/experimental/dynamic-workflow/state")
    expect(harness.state()?.loading).toBe(true)
  } finally { harness.unmount(); list.resolve(); harness.dispose() }
})

function setup(options: {
  catalog?: StartupCatalog
  args?: TuiArgs
  target?: Promise<void>
  children?: Promise<void>
  providers?: Promise<void>
  providerResponse?: () => Response | undefined
  list?: Promise<void>
  history?: Promise<void> | ((count: number) => Promise<void>)
  runtime?: Promise<void>
  early?: boolean
  revert?: Session["revert"]
  legacy?: Promise<void>
  projected?: SessionMessage[]
  metadata?: Session["metadata"]
  directory?: string
  failure?: "target" | "children" | "runtime" | "providers" | "history"
  readGates?: { todo: Promise<void>; coordinator: Promise<void>; workflow: Promise<void> }
} = {}) {
  const root: Session = {
    id: "root", slug: "root", projectID: "project", directory: "D:/private-startup-test", title: "Root", version: "test",
    agent: "plan", metadata: { permissionMode: "plan", evidence: { retained: true }, ...options.metadata }, time: { created: 1, updated: 2 },
    revert: options.revert,
  }
  const child: Session = { ...root, id: "child", parentID: root.id, title: "Child", time: { created: 1, updated: 1 } }
  const dream: Session = { ...root, id: "dream", title: "Dream snapshot", metadata: { memoryInternal: "dream" } }
  const requests: string[] = []
  const historySignals: AbortSignal[] = []
  const bootstrapSignals: AbortSignal[] = []
  const observed: { state?: AppState; actions?: ReturnType<typeof useAppActions>; emit?: (event: GlobalEvent) => void } = {}
  const server = Bun.serve({ port: 0, async fetch(request) {
    const url = new URL(request.url)
    requests.push(url.pathname)
    if (options.readGates && ["/session/root/todo", "/experimental/coordinator/state", "/experimental/dynamic-workflow/state"].includes(url.pathname)) {
      bootstrapSignals.push(request.signal)
      if (url.pathname.endsWith("/todo")) {
        await options.readGates.todo
        return Response.json([{ id: "restored-todo", content: "Restored todo", status: "pending", priority: "medium" }])
      }
      if (url.pathname.includes("/coordinator/")) {
        await options.readGates.coordinator
        return Response.json({ tasks: [], jobs: [] })
      }
      await options.readGates.workflow
      return Response.json({ named: ["restored-workflow"], runs: [] })
    }
    if (url.pathname === "/session/root") {
      await options.target
      if (options.failure === "target") return new Response("TARGET_FAILED", { status: 503 })
      return Response.json(root)
    }
    if (url.pathname === "/session/root/children") {
      await options.children
      if (options.failure === "children") return new Response("CHILDREN_FAILED", { status: 503 })
      return Response.json([child])
    }
    if (url.pathname === "/session") { await options.list; return Response.json([
      root, child, { ...root, id: "other" }, dream, { ...dream, id: "restored-dream" }, { ...dream, id: "deleted-dream" },
    ]) }
    if (url.pathname === "/session/status") return Response.json({ child: { type: "busy" } })
    if (url.pathname === "/config/providers") {
      await options.providers
      return options.providerResponse?.() ?? (options.failure === "providers" ? new Response("PROVIDERS_FAILED", { status: 503 }) : Response.json({ providers: [], default: {} }))
    }
    if (url.pathname === "/agent") return Response.json([{ id: "plan", name: "plan", mode: "primary", permission: {}, options: {} }])
    if (url.pathname === "/api/session/root/runtime/open") { await options.runtime; return options.failure === "runtime" ? new Response("RUNTIME_FAILED", { status: 503 }) : Response.json({}) }
    if (url.pathname === "/api/session/root/message") {
      historySignals.push(request.signal)
      await (typeof options.history === "function" ? options.history(historySignals.length) : options.history)
      return options.failure === "history" ? new Response("HISTORY_FAILED", { status: 503 }) : Response.json({ data: options.projected ?? [] })
    }
    if (url.pathname === "/api/session/root/interrupt") return Response.json({ cancelled: [] })
    if (url.pathname === "/session/root/message" && options.legacy) {
      await options.legacy
      return Response.json([{ info: { id: "legacy-only", sessionID: root.id, role: "user", time: { created: 2 }, agent: "plan", model: { providerID: "test", modelID: "model" } },
        parts: [{ id: "legacy-text", sessionID: root.id, messageID: "legacy-only", type: "text", text: "Legacy-only response" }] }])
    }
    if (url.pathname === "/api/skill") return Response.json({ data: [] })
    if (url.pathname.includes("permission-source")) return Response.json({ permission: [] })
    if (["/permission", "/question", "/command", "/session/recent-activity"].includes(url.pathname) || url.pathname.endsWith("/message") || url.pathname.endsWith("/todo")) return Response.json([])
    return Response.json({})
  } })
  function Observe() { observed.state = useAppState(state => state); observed.actions = useAppActions(); return null }
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  stdout.on("data", () => {})
  const instance = renderSync(<ThemeProvider initialState="dark"><AppStateProvider input={{
    url: server.url.toString(), args: options.args ?? { sessionID: root.id }, directory: options.directory ?? (options.early ? root.directory : undefined),
    startupCatalog: options.catalog,
    ...(options.early ? { startupSession: { id: root.id, projectID: root.projectID, agent: root.agent, time: root.time, title: root.title,
      location: { directory: root.directory }, metadata: root.metadata, revert: root.revert, cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } } } : {}),
    config: TuiConfig.resolve({}, { terminalSuspend: false }),
    events: { subscribe: async handler => { observed.emit = handler; return () => { observed.emit = undefined } } },
  }}><Observe /></AppStateProvider></ThemeProvider>, { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false })
  return {
    root, child, dream, requests, historySignals, bootstrapSignals, state: () => observed.state, actions: () => observed.actions!, emit: (event: GlobalEvent) => observed.emit?.(event),
    unmount: () => instance.unmount(), dispose: () => { instance.unmount(); instance.cleanup(); server.stop(true) },
  }
}

async function waitFor(check: () => boolean) {
  const limit = Date.now() + 5000
  while (!check()) { if (Date.now() > limit) throw new Error("Expected bootstrap state was not observed"); await Bun.sleep(10) }
}
