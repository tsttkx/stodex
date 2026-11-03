import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { renderSync, ThemeProvider } from "@anthropic/ink"
import React from "react"
import type { GlobalEvent, Session } from "@stodex-ai/sdk/v2"
import { AppStateProvider, selectSessionModel, useAppActions, useAppState, type AppActions, type AppState } from "../src-ink/state"
import { TuiConfig } from "../src-ink/config"
import type { TuiInput } from "../src-ink/types"

test("same model ID across providers follows the selection despite a stale session snapshot", async () => {
  const harness = mount()
  try {
    await harness.ready()
    harness.actions().setModel(harness.choice("second"))
    await harness.actions().send("Use second provider")
    await waitFor(() => harness.sent.length === 1)
    harness.emit({ directory: "D:\\techCode", payload: { type: "session.updated", properties: { info: harness.session } } })
    harness.actions().setModel(harness.choice("first"))
    await harness.actions().send("Return to first provider")
    await waitFor(() => harness.sent.length === 2)
    expect(harness.sent.map(item => item.providerID)).toEqual(["second", "first"])
  } finally { harness.close() }
})

test("context model selection uses the local host choice while keeping a viewed child model", async () => {
  const harness = mount()
  try {
    await harness.ready()
    harness.actions().setModel(harness.choice("second"))
    await waitFor(() => harness.state().modelID === "second/model")
    const current = harness.state()
    const state = { ...current, sessions: [...current.sessions, { ...harness.session, id: "child" }] }
    expect(selectSessionModel(state)?.providerID).toBe("second")
    expect(selectSessionModel(state, harness.session.id)?.providerID).toBe("second")
    expect(selectSessionModel(state, "child")?.providerID).toBe("first")
    expect(state.variant).toBe("high")
    expect(harness.switches).toEqual([])
  } finally { harness.close() }
})

test.each(["Use the latest choice", "/work latest"])("a delayed effort change cannot overwrite the model selected for %s", async (prompt) => {
  const gate = Promise.withResolvers<void>()
  const harness = mount(async (_model, index) => { if (index === 0) await gate.promise })
  try {
    await harness.ready()
    harness.actions().setVariant("low")
    await waitFor(() => harness.switches.length === 1)
    harness.actions().setModel(harness.choice("second"))
    harness.actions().setVariant("high")
    await harness.actions().send(prompt)
    await Bun.sleep(60)
    expect(harness.switches).toHaveLength(1)
    expect(harness.sent).toHaveLength(0)
    gate.resolve()
    await waitFor(() => harness.sent.length === 1)
    expect(harness.sent).toEqual([{ providerID: "second", id: "model", variant: "high" }])
    expect(harness.state().sessions[0]?.model).toEqual(harness.sent[0])
  } finally { gate.resolve(); harness.close() }
})

test("failed model switches block the prompt, report the error, and allow a later retry", async () => {
  const harness = mount(async (_model, index) => index === 0 ? Response.json({ message: "Model unavailable" }, { status: 503 }) : undefined)
  try {
    await harness.ready()
    harness.actions().setModel(harness.choice("second"))
    await harness.actions().send("Blocked request")
    await waitFor(() => Boolean(harness.state().error))
    expect(harness.state().error).toContain("Model unavailable")
    expect(harness.sent).toHaveLength(0)
    expect(harness.state().sessions[0]?.model).toEqual(harness.session.model)
    await harness.actions().send("Retry request")
    await waitFor(() => harness.sent.length === 1)
    expect(harness.sent[0]?.providerID).toBe("second")
  } finally { harness.close() }
})

test.each(["command", "compact"])("a running %s does not block later model changes and prompt admission", async (operation) => {
  const gate = Promise.withResolvers<void>()
  const harness = mount(undefined, () => gate.promise)
  try {
    await harness.ready()
    void (operation === "compact" ? harness.actions().compact() : harness.actions().send("/work latest"))
    await waitFor(() => harness.sent.length + harness.compacted.length === 1)
    harness.actions().setModel(harness.choice("second"))
    await harness.actions().send("Steer while the previous request is running")
    await waitFor(() => harness.sent.length + harness.compacted.length === 2)
    expect(harness.sent.at(-1)?.providerID).toBe("second")
  } finally { gate.resolve(); harness.close() }
})

test("compaction synchronizes the original model after switching away and back", async () => {
  const harness = mount()
  try {
    await harness.ready()
    harness.actions().setModel(harness.choice("second"))
    await harness.actions().compact()
    harness.emit({ directory: "D:\\techCode", payload: { type: "session.updated", properties: { info: harness.session } } })
    harness.actions().setModel(harness.choice("first"))
    await harness.actions().compact()
    expect(harness.compacted.map(model => model.providerID)).toEqual(["second", "first"])
  } finally { harness.close() }
})

test("V2 switch events update session model state without replacing a newer local selection", async () => {
  const harness = mount()
  try {
    await harness.ready()
    harness.actions().setModel(harness.choice("second"))
    harness.emit({ directory: "D:\\techCode", payload: {
      type: "session.next.model.switched",
      properties: { sessionID: harness.session.id, messageID: "model-switch", timestamp: Date.now(), model: { providerID: "first", id: "model", variant: "low" } },
    } })
    await waitFor(() => harness.state().sessions[0]?.model?.variant === "low")
    expect(harness.state().modelID).toBe("second/model")
  } finally { harness.close() }
})

function mount(
  beforeSwitch?: (model: NonNullable<Session["model"]>, index: number) => Promise<Response | undefined | void>,
  finishOperation?: () => Promise<void>,
  options?: { variant?: string; beforeProviders?: (index: number) => Promise<Response | undefined | void> },
) {
  const session = {
    id: "switch-test", slug: "switch-test", projectID: "project", directory: "D:\\techCode",
    title: "Switch test", version: "1", agent: "general", time: { created: 1, updated: 1 },
    model: { providerID: "first", id: "model", variant: options?.variant ?? "high" },
  }
  const switches: NonNullable<Session["model"]>[] = []
  const sent: NonNullable<Session["model"]>[] = []
  const compacted: NonNullable<Session["model"]>[] = []
  let providers = modelProviders()
  let providerRequests = 0
  let selected: NonNullable<Session["model"]> = session.model
  let actions: AppActions
  let state: AppState
  let handle = (_event: GlobalEvent) => {}
  let reconnect = () => {}
  const input: TuiInput = {
    url: "http://stodex.test", directory: session.directory, args: { sessionID: session.id },
    config: TuiConfig.resolve({}, { terminalSuspend: false }),
    events: { subscribe: async (callback, onReconnect) => { handle = callback; reconnect = onReconnect ?? (() => {}); return () => {} } },
    fetch: async request => {
      const value = request instanceof Request ? request : new Request(request)
      const pathname = new URL(value.url).pathname
      if (pathname === "/config/providers") {
        providerRequests++
        const response = await options?.beforeProviders?.(providerRequests)
        return response ?? Response.json({ providers, default: {} })
      }
      if (pathname === "/agent") return Response.json([{ name: "general", mode: "all", hidden: false, permission: [], options: {} }])
      if (pathname === "/session") return Response.json([session])
      if (pathname === `/session/${session.id}/children`) return Response.json([])
      if (pathname === `/session/${session.id}`) return Response.json(session)
      if (pathname === `/api/session/${session.id}/model`) {
        const model = (await value.json()).model as NonNullable<Session["model"]>
        switches.push(model)
        const response = await beforeSwitch?.(model, switches.length - 1)
        if (response) return response
        selected = model
        return new Response(null, { status: 204 })
      }
      if (pathname === `/api/session/${session.id}/prompt`) {
        sent.push(selected)
        return new Response(null, { status: 204 })
      }
      if (pathname === `/session/${session.id}/command`) {
        const body = await value.json()
        expect(body.runtime).toBe("v2")
        expect(body.model).toBe(`${selected.providerID}/${selected.id}`)
        sent.push(selected)
        await finishOperation?.()
        return Response.json({})
      }
      if (pathname === `/api/session/${session.id}/compact`) {
        compacted.push(selected)
        await finishOperation?.()
        return new Response(null, { status: 204 })
      }
      if (pathname === "/session/status") return Response.json({ [session.id]: { type: "busy" } })
      if (pathname === "/api/skill") return Response.json({ location: {}, data: [] })
      if (pathname === "/command") return Response.json([{ name: "work", template: "Do the work" }])
      if (pathname.endsWith("/message") || pathname.endsWith("/todo") || ["/permission", "/question"].includes(pathname)) return Response.json([])
      return Response.json({})
    },
  }
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  stdout.on("data", () => {})
  function Probe() {
    actions = useAppActions()
    state = useAppState(value => value)
    return null
  }
  const instance = renderSync(<ThemeProvider initialState="dark"><AppStateProvider input={input}><Probe /></AppStateProvider></ThemeProvider>, {
    stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false,
  })
  return {
    session, switches, sent, compacted,
    ready: () => waitFor(() => state?.loading === false && providerRequests >= 2),
    providerRequests: () => providerRequests,
    replaceProviders: (value: ReturnType<typeof modelProviders>) => { providers = value },
    actions: () => actions,
    state: () => state,
    choice: (provider: string) => state.models.find(model => model.providerID === provider)!,
    emit: (event: GlobalEvent) => handle(event),
    reconnect: () => reconnect(),
    close: () => { instance.unmount(); instance.cleanup() },
  }
}

function modelProviders(levels = ["low", "high"], ids = ["first", "second"]) {
  return ids.map(id => ({
    id, name: id, models: { model: { id: "model", name: `${id} Model`,
      variants: Object.fromEntries(levels.map(level => [level, {}])), limit: { context: 100000 } } },
  }))
}

test("catalog updates refresh controls without changing the selected model or saved effort", async () => {
  const harness = mount(undefined, undefined, { variant: "max" })
  try {
    await harness.ready()
    expect(harness.state().variant).toBe("max")
    harness.actions().setModel(harness.choice("second"))
    harness.replaceProviders(modelProviders(["low"]))
    harness.emit({ directory: harness.session.directory, payload: { type: "catalog.updated", properties: {} } })
    await waitFor(() => Object.keys(harness.choice("second").model.variants ?? {}).length === 1)
    expect(harness.state().modelID).toBe("second/model")
    expect(harness.state().variant).toBe("max")
    expect(harness.switches).toEqual([])
    expect(harness.sent).toEqual([])
  } finally { harness.close() }
})

test("global catalog updates refresh this directory while other directories remain isolated", async () => {
  const harness = mount()
  try {
    await harness.ready()
    const before = harness.providerRequests()
    harness.replaceProviders(modelProviders(["low", "high", "max"]))
    harness.emit({ directory: "D:\\other", payload: { type: "catalog.updated", properties: {} } })
    await Bun.sleep(50)
    expect(harness.providerRequests()).toBe(before)
    harness.emit({ payload: { type: "catalog.updated", properties: {} } })
    await waitFor(() => Object.hasOwn(harness.choice("first").model.variants ?? {}, "max"))
    expect(harness.providerRequests()).toBe(before + 1)
    expect(harness.state().variant).toBe("high")
  } finally { harness.close() }
})

test("overlapping catalog updates are coalesced and a failed refresh preserves the usable snapshot", async () => {
  const gate = Promise.withResolvers<void>()
  const harness = mount(undefined, undefined, { beforeProviders: async index => {
    if (index === 3) { await gate.promise; return Response.json({}, { status: 503 }) }
  } })
  try {
    await harness.ready()
    harness.emit({ payload: { type: "catalog.updated", properties: {} } })
    await waitFor(() => harness.providerRequests() === 3)
    for (let index = 0; index < 5; index++) harness.emit({ payload: { type: "catalog.updated", properties: {} } })
    expect(harness.providerRequests()).toBe(3)
    expect(harness.state().models).toHaveLength(2)
    harness.replaceProviders(modelProviders(["low", "high", "max"]))
    gate.resolve()
    await waitFor(() => Object.hasOwn(harness.choice("first").model.variants ?? {}, "max"))
    expect(harness.providerRequests()).toBe(4)
    expect(harness.state().variant).toBe("high")
    expect(harness.switches).toEqual([])
  } finally { gate.resolve(); harness.close() }
})

test("catalog updates received during bootstrap reconcile after the initial snapshot", async () => {
  const gate = Promise.withResolvers<void>()
  const harness = mount(undefined, undefined, { variant: "max", beforeProviders: async index => {
    if (index !== 1) return
    await gate.promise
    return Response.json({ providers: modelProviders(), default: {} })
  } })
  try {
    await waitFor(() => harness.providerRequests() === 1)
    harness.replaceProviders(modelProviders(["low", "high", "max"]))
    harness.emit({ payload: { type: "catalog.updated", properties: {} } })
    expect(harness.providerRequests()).toBe(1)
    gate.resolve()
    await harness.ready()
    await waitFor(() => Object.hasOwn(harness.choice("first").model.variants ?? {}, "max"))
    expect(harness.state().variant).toBe("max")
    expect(harness.switches).toEqual([])
  } finally { gate.resolve(); harness.close() }
})

test("reconnecting reconciles catalog changes missed while disconnected", async () => {
  const harness = mount()
  try {
    await harness.ready()
    harness.replaceProviders(modelProviders(["low", "high", "max"]))
    harness.reconnect()
    await waitFor(() => Object.hasOwn(harness.choice("first").model.variants ?? {}, "max"))
    expect(harness.state().variant).toBe("high")
    expect(harness.switches).toEqual([])
  } finally { harness.close() }
})

test("a stale session update cannot restore the prior model's effort after an explicit switch", async () => {
  const harness = mount()
  try {
    await harness.ready()
    harness.replaceProviders(modelProviders().map(provider => ({
      ...provider,
      models: { model: { ...provider.models.model, capabilities: { reasoning: provider.id === "first" } } },
    })))
    harness.emit({ payload: { type: "catalog.updated", properties: {} } })
    await waitFor(() => harness.choice("second").model.capabilities?.reasoning === false)
    harness.actions().setModel(harness.choice("second"))
    await waitFor(() => harness.state().modelID === "second/model" && harness.state().variant === undefined)
    harness.emit({ directory: harness.session.directory, payload: { type: "session.updated", properties: { info: harness.session } } })
    await Bun.sleep(30)
    expect(harness.state().variant).toBeUndefined()
    await harness.actions().send("Use the explicitly selected model")
    await waitFor(() => harness.sent.length === 1)
    expect(harness.sent[0]).toEqual({ providerID: "second", id: "model", variant: undefined })
  } finally { harness.close() }
})

test.each([false, true])("a missing %s explicit model cannot silently switch to a different provider", async selected => {
  const harness = mount()
  try {
    await harness.ready()
    if (selected) harness.actions().setModel(harness.choice("first"))
    harness.replaceProviders(modelProviders(["low", "high"], ["second"]))
    harness.emit({ payload: { type: "catalog.updated", properties: {} } })
    await waitFor(() => harness.state().models.length === 1)
    await harness.actions().send("Keep my configured model")
    await waitFor(() => Boolean(harness.state().error))
    expect(harness.state().error).toContain("The selected model is unavailable")
    expect(harness.switches).toEqual([])
    expect(harness.sent).toEqual([])
    expect(harness.state().sessions[0]?.model?.providerID).toBe("first")
    expect(harness.state().variant).toBe("high")
  } finally { harness.close() }
})

async function waitFor(check: () => boolean) {
  for (let waited = 0; waited < 4000; waited += 20) {
    if (check()) return
    await Bun.sleep(20)
  }
  throw new Error("Timed out waiting for model synchronization")
}
