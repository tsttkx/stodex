import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { renderSync, ThemeProvider } from "@anthropic/ink"
import React from "react"
import type { GlobalEvent } from "@opencode-ai/sdk/v2"
import { AppStateProvider, useAppActions, useAppState } from "../src-ink/state"
import { TuiConfig } from "../src-ink/config"
import type { TuiInput } from "../src-ink/types"

test.each(["before", "after"] as const)("interrupt does not wait for HTTP acknowledgement when promotion arrives %s Escape", async timing => {
  const admission = Promise.withResolvers<Response>()
  const harness = interruptHarness({ admission: () => admission.promise })
  try {
    await harness.ready()
    await harness.actions().send("Inspect the project")
    await waitFor(() => harness.prompts.length === 1)
    if (timing === "before") harness.promote(harness.prompts[0]!)
    const interrupted = harness.actions().abortSession(harness.sessionID)
    if (timing === "after") harness.promote(harness.prompts[0]!)
    await waitFor(() => harness.interrupts.length === 1)
    expect(await interrupted).toBe(true)
    expect(harness.interrupts[0]).toEqual(timing === "before" ? [] : [harness.prompts[0]!.id])
    expect(harness.state().liveActivity[harness.sessionID]).toBeUndefined()
  } finally {
    admission.resolve(Response.json({}))
    harness.dispose()
  }
})

test("unknown admissions remain fenced so late wake cannot overtake interruption or the next prompt", async () => {
  const admission = Promise.withResolvers<Response>()
  const harness = interruptHarness({ admission: count => count === 1 ? admission.promise : Promise.resolve(Response.json({})) })
  try {
    await harness.ready()
    await harness.actions().send("Old input")
    await waitFor(() => harness.prompts.length === 1)
    harness.admit(harness.prompts[0]!)
    const interrupted = harness.actions().abortSession(harness.sessionID)
    await harness.actions().send("New input")
    await Bun.sleep(60)
    expect(harness.interrupts).toHaveLength(0)
    expect(harness.prompts).toHaveLength(1)
    admission.resolve(Response.json({}))
    expect(await interrupted).toBe(true)
    await waitFor(() => harness.prompts.length === 2)
    expect(harness.interrupts).toEqual([[harness.prompts[0]!.id]])
  } finally {
    admission.resolve(Response.json({}))
    harness.dispose()
  }
})

test.each(["native", "legacy"] as const)("a timed out %s interrupt remains unconfirmed and releases the lock for retry", async route => {
  const harness = interruptHarness({ interrupt: (request, count) => count === 1
    ? route === "native"
      ? new Promise<Response>((_, reject) => request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true }))
      : Promise.resolve(new Response("Not supported", { status: 404 }))
    : Promise.resolve(Response.json({ cancelled: [] })),
    legacy: request => new Promise<Response>((_, reject) => request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true })),
  })
  try {
    await harness.ready()
    const interrupted = harness.actions().abortSession(harness.sessionID)
    expect(await Promise.race([interrupted, Bun.sleep(6500).then(() => "never-settled")])).toBe(false)
    await waitFor(() => Boolean(harness.state().error))
    expect(harness.state().error).toContain("Failed to interrupt")
    expect(harness.state().status[harness.sessionID]?.type).toBe("busy")
    expect(await harness.actions().abortSession(harness.sessionID)).toBe(true)
    expect(harness.interrupts).toHaveLength(2)
  } finally {
    harness.dispose()
  }
}, 10000)

function interruptHarness(options: {
  admission?: (count: number) => Promise<Response>
  interrupt?: (request: Request, count: number) => Promise<Response>
  legacy?: (request: Request) => Promise<Response>
}) {
  const session = { id: "interrupt-state", slug: "interrupt-state", projectID: "project", directory: "D:\\techCode", title: "Interrupt state", version: "1", time: { created: 1, updated: 1 }, agent: "general" }
  const prompts: Array<{ id: string; prompt: { text: string }; delivery: "steer" | "queue" }> = []
  const interrupts: string[][] = []
  let emit: ((event: GlobalEvent) => void) | undefined
  let savedMode = false
  let stopped = false
  const observed: { actions?: ReturnType<typeof useAppActions>; state?: ReturnType<typeof useSnapshot> } = {}
  function Observe() {
    observed.actions = useAppActions()
    observed.state = useSnapshot()
    return null
  }
  const input: TuiInput = {
    url: "http://stodex.test", args: { sessionID: session.id }, config: TuiConfig.resolve({}, { terminalSuspend: false }),
    events: { subscribe: async handler => { emit = handler; return () => { emit = undefined } } },
    fetch: async request => {
      const value = request instanceof Request ? request : new Request(request)
      const url = new URL(value.url)
      if (url.pathname === "/config/providers") return Response.json({ providers: [{ id: "test", name: "Test", source: "custom", env: [], options: {}, models: { model: { id: "model", providerID: "test", name: "Test model", limit: { context: 128000, output: 8192 } } } }], default: {} })
      if (url.pathname === "/agent") return Response.json([{ name: "general", mode: "all", hidden: false, permission: [], options: {} }])
      if (url.pathname === "/session") return Response.json([session])
      if (url.pathname === `/session/${session.id}/children`) return Response.json([])
      if (url.pathname === `/session/${session.id}`) { if (value.method === "PATCH") savedMode = true; return Response.json(session) }
      if (url.pathname === "/session/status") return Response.json({ [session.id]: { type: stopped ? "idle" : "busy" } })
      if (url.pathname === `/api/session/${session.id}/prompt`) {
        prompts.push(await value.json())
        return options.admission?.(prompts.length) ?? Response.json({})
      }
      if (url.pathname === `/api/session/${session.id}/interrupt`) {
        interrupts.push(url.searchParams.getAll("inputIDs"))
        const response = await (options.interrupt?.(value, interrupts.length) ?? Promise.resolve(Response.json({ cancelled: interrupts.at(-1) })))
        if (response.ok) stopped = true
        return response
      }
      if (url.pathname === `/session/${session.id}/abort`) return options.legacy?.(value) ?? Response.json(false)
      if (url.pathname.includes("/permission-source/")) return Response.json({ permission: [] })
      if (url.pathname === "/api/skill") return Response.json({ location: {}, data: [] })
      if (["/permission", "/question", "/command"].includes(url.pathname) || url.pathname.endsWith("/message") || url.pathname.endsWith("/todo")) return Response.json([])
      return Response.json({})
    },
  }
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const instance = renderSync(<ThemeProvider initialState="dark"><AppStateProvider input={input}><Observe /></AppStateProvider></ThemeProvider>, { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false })
  return {
    sessionID: session.id, prompts, interrupts,
    promote: (prompt: typeof prompts[number]) => emit?.({ directory: session.directory, payload: { id: `promoted-${prompt.id}`, type: "session.next.prompted", properties: { sessionID: session.id, messageID: prompt.id, timestamp: Date.now(), prompt: prompt.prompt, delivery: prompt.delivery } } }),
    admit: (prompt: typeof prompts[number]) => emit?.({ directory: session.directory, payload: { id: `admitted-${prompt.id}`, type: "session.next.prompt.admitted", properties: { sessionID: session.id, messageID: prompt.id, timestamp: Date.now(), prompt: prompt.prompt, delivery: prompt.delivery } } }),
    actions: () => observed.actions!, state: () => observed.state!,
    ready: () => waitFor(() => !observed.state?.loading && savedMode),
    dispose: () => { instance.unmount(); instance.cleanup() },
  }
}

function useSnapshot() { return useAppState(state => state) }

async function waitFor(check: () => boolean) {
  for (let waited = 0; waited < 1500; waited += 25) {
    if (check()) return
    await Bun.sleep(25)
  }
  throw new Error("Timed out waiting for interrupt state")
}
