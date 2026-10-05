import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { renderSync, ThemeProvider } from "@anthropic/ink"
import React from "react"
import type { GlobalEvent, Session, SessionMessage } from "@opencode-ai/sdk/v2"
import { adaptSessionMessages, AppStateProvider, useAppActions, useAppState } from "../src-ink/state"
import type { AppState } from "../src-ink/state"
import { TuiConfig } from "../src-ink/config"
import type { TuiArgs } from "../src-ink/types"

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
    expect(harness.state()?.loading).toBe(true)
  } finally { harness.unmount(); list.resolve(); harness.dispose() }
})

function setup(options: {
  args?: TuiArgs
  target?: Promise<void>
  children?: Promise<void>
  providers?: Promise<void>
  list?: Promise<void>
  history?: Promise<void> | ((count: number) => Promise<void>)
  runtime?: Promise<void>
  projected?: SessionMessage[]
  metadata?: Session["metadata"]
  directory?: string
  failure?: "target" | "children" | "runtime" | "providers" | "history"
} = {}) {
  const root: Session = {
    id: "root", slug: "root", projectID: "project", directory: "D:/private-startup-test", title: "Root", version: "test",
    agent: "plan", metadata: { permissionMode: "plan", evidence: { retained: true }, ...options.metadata }, time: { created: 1, updated: 2 },
  }
  const child: Session = { ...root, id: "child", parentID: root.id, title: "Child", time: { created: 1, updated: 1 } }
  const dream: Session = { ...root, id: "dream", title: "Dream snapshot", metadata: { memoryInternal: "dream" } }
  const requests: string[] = []
  const historySignals: AbortSignal[] = []
  const observed: { state?: AppState; actions?: ReturnType<typeof useAppActions>; emit?: (event: GlobalEvent) => void } = {}
  const server = Bun.serve({ port: 0, async fetch(request) {
    const url = new URL(request.url)
    requests.push(url.pathname)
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
    if (url.pathname === "/config/providers") { await options.providers; return options.failure === "providers" ? new Response("PROVIDERS_FAILED", { status: 503 }) : Response.json({ providers: [], default: {} }) }
    if (url.pathname === "/agent") return Response.json([{ id: "plan", name: "plan", mode: "primary", permission: {}, options: {} }])
    if (url.pathname === "/api/session/root/runtime/open") { await options.runtime; return options.failure === "runtime" ? new Response("RUNTIME_FAILED", { status: 503 }) : Response.json({}) }
    if (url.pathname === "/api/session/root/message") {
      historySignals.push(request.signal)
      await (typeof options.history === "function" ? options.history(historySignals.length) : options.history)
      return options.failure === "history" ? new Response("HISTORY_FAILED", { status: 503 }) : Response.json({ data: options.projected ?? [] })
    }
    if (url.pathname === "/api/session/root/interrupt") return Response.json({ cancelled: [] })
    if (url.pathname === "/api/skill") return Response.json({ data: [] })
    if (url.pathname.includes("permission-source")) return Response.json({ permission: [] })
    if (["/permission", "/question", "/command", "/session/recent-activity"].includes(url.pathname) || url.pathname.endsWith("/message") || url.pathname.endsWith("/todo")) return Response.json([])
    return Response.json({})
  } })
  function Observe() { observed.state = useAppState(state => state); observed.actions = useAppActions(); return null }
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  stdout.on("data", () => {})
  const instance = renderSync(<ThemeProvider initialState="dark"><AppStateProvider input={{
    url: server.url.toString(), args: options.args ?? { sessionID: root.id }, directory: options.directory,
    config: TuiConfig.resolve({}, { terminalSuspend: false }),
    events: { subscribe: async handler => { observed.emit = handler; return () => { observed.emit = undefined } } },
  }}><Observe /></AppStateProvider></ThemeProvider>, { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false })
  return {
    root, child, dream, requests, historySignals, state: () => observed.state, actions: () => observed.actions!, emit: (event: GlobalEvent) => observed.emit?.(event),
    unmount: () => instance.unmount(), dispose: () => { instance.unmount(); instance.cleanup(); server.stop(true) },
  }
}

async function waitFor(check: () => boolean) {
  const limit = Date.now() + 5000
  while (!check()) { if (Date.now() > limit) throw new Error("Expected bootstrap state was not observed"); await Bun.sleep(10) }
}
