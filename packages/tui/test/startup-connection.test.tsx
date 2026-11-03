import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { instances, renderSync, ThemeProvider } from "@anthropic/ink"
import type { Session } from "@stodex-ai/sdk/v2"
import { ConfigErrorV1 } from "@stodex-ai/core/v1/config/error"
import { wrapClientError } from "../../sdk/js/src/error-interceptor"
import React from "react"
import type { Frame } from "../../ink/src/core/frame"
import { cellAt } from "../../ink/src/core/screen"
import { TuiConfig } from "../src-ink/config"
import { loadBindings, TuiRoot } from "../src-ink/index"
import type { TuiInput } from "../src-ink/types"

test.each([false, true])("startup connection preserves an editable draft across the handshake (resume: %s)", async resume => {
  const harness = setup({ resume })
  try {
    await harness.frameContains("MessageStodex")
    harness.stdin.write("DRAFT_BEFORE_CONNECT")
    await harness.frameContains("DRAFT_BEFORE_CONNECT")
    expect(harness.requests).toEqual([])
    expect(harness.frame()).not.toContain("http:")
    harness.connect()
    await harness.frameContains("StartupTestModel")
    if (resume) await harness.frameContains("RESTORED_HISTORY")
    expect(harness.frame()).toContain("DRAFT_BEFORE_CONNECT")
    harness.stdin.write("_AFTER_CONNECT")
    await harness.frameContains("DRAFT_BEFORE_CONNECT_AFTER_CONNECT")
    harness.stdin.write("\r")
    await waitFor(() => harness.prompts.length === 1)
    expect(harness.prompts[0]).toMatchObject({
      delivery: "steer", prompt: { text: "DRAFT_BEFORE_CONNECT_AFTER_CONNECT" },
    })
    expect(harness.requests.every(request => request.authenticated)).toBe(true)
    expect(harness.requests.some(request => request.path === "/api/session/startup-root/prompt")).toBe(true)
  } finally {
    harness.dispose()
  }
})

test("startup queues every submission in order and waits for adopted runtime readiness and each admission ACK", async () => {
  const runtime = Promise.withResolvers<void>()
  const admission = Promise.withResolvers<void>()
  const harness = setup({ runtime: runtime.promise, admit: index => index === 0 ? admission.promise : Promise.resolve() })
  try {
    await harness.frameContains("MessageStodex")
    await harness.submit("STARTUP_FIRST")
    await harness.submit("STARTUP_SECOND")
    expect(harness.prompts).toEqual([])
    harness.connect()
    await harness.frameContains("StartupTestModel")
    await harness.submit("STARTUP_THIRD")
    expect(harness.prompts).toEqual([])
    expect(harness.requests.filter(request => request.path.endsWith("/runtime/open"))).toEqual([])
    runtime.resolve()
    await waitFor(() => harness.prompts.length === 1)
    await Bun.sleep(100)
    expect(harness.prompts).toHaveLength(1)
    expect(harness.prompts[0]?.prompt.text).toBe("STARTUP_FIRST")
    admission.resolve()
    await waitFor(() => harness.prompts.length === 3)
    expect(harness.prompts.map(prompt => prompt.prompt.text)).toEqual(["STARTUP_FIRST", "STARTUP_SECOND", "STARTUP_THIRD"])
    expect(new Set(harness.prompts.map(prompt => prompt.id)).size).toBe(3)
    expect(harness.prompts.every(prompt => prompt.delivery === "steer")).toBe(true)
    expect(harness.requests.filter(request => request.path.endsWith("/runtime/open"))).toEqual([])
  } finally {
    runtime.resolve()
    admission.resolve()
    harness.dispose()
  }
}, 15_000)

test.each(["history", "runtime"] as const)("early resume history is read once while the initial prompt waits for %s", async pending => {
  const providers = Promise.withResolvers<void>()
  const legacy = Promise.withResolvers<void>()
  const runtime = Promise.withResolvers<void>()
  const harness = setup({
    resume: true, preview: { providers: providers.promise, legacy: legacy.promise },
    runtime: runtime.promise, initialPrompt: "AFTER_COMPLETE_RESUME",
  })
  const reads = (path: string) => harness.requests.filter(request => request.path === path)
  try {
    await harness.frameContains("MessageStodex")
    harness.connect()
    await harness.frameContains("PROJECTED_PREVIEW")
    expect(harness.frame()).not.toContain("StartupTestModel")
    expect(harness.prompts).toEqual([])
    expect(reads("/api/session/startup-root/message")).toHaveLength(1)
    expect(reads("/session/startup-root/message")).toHaveLength(1)
    providers.resolve()
    await harness.frameContains("StartupTestModel")
    if (pending === "runtime") legacy.resolve()
    if (pending === "history") runtime.resolve()
    await Bun.sleep(100)
    expect(harness.prompts).toEqual([])
    expect(reads("/api/session/startup-root/message")).toHaveLength(1)
    expect(reads("/session/startup-root/message")).toHaveLength(1)
    legacy.resolve(); runtime.resolve()
    await waitFor(() => harness.prompts.length === 1)
    expect(harness.prompts[0]?.prompt.text).toBe("AFTER_COMPLETE_RESUME")
    expect(harness.frame()).toContain("PROJECTED_PREVIEW")
    expect(reads("/api/session/startup-root/message")).toHaveLength(1)
    expect(reads("/session/startup-root/message")).toHaveLength(1)
  } finally {
    providers.resolve(); legacy.resolve(); runtime.resolve(); harness.dispose()
  }
})

test.each(["todo", "coordinator", "workflow"] as const)("the first real prompt waits for the prefetched %s response", async pending => {
  const providers = Promise.withResolvers<void>()
  const gates = { todo: Promise.withResolvers<void>(), coordinator: Promise.withResolvers<void>(), workflow: Promise.withResolvers<void>() }
  const harness = setup({ resume: true, preview: { providers: providers.promise, legacy: Promise.resolve() },
    initialPrompt: "AFTER_AUXILIARY_READS", readGates: {
      todo: gates.todo.promise, coordinator: gates.coordinator.promise, workflow: gates.workflow.promise,
    } })
  try {
    await harness.frameContains("MessageStodex")
    harness.connect()
    await waitFor(() => ["/session/startup-root/todo", "/experimental/coordinator/state", "/experimental/dynamic-workflow/state"]
      .every(path => harness.requests.some(request => request.path === path)))
    expect(harness.prompts).toEqual([])
    providers.resolve()
    await harness.frameContains("StartupTestModel")
    Object.entries(gates).filter(([name]) => name !== pending).forEach(([, gate]) => gate.resolve())
    await Bun.sleep(50)
    expect(harness.prompts).toEqual([])
    gates[pending].resolve()
    await waitFor(() => harness.prompts.length === 1)
    expect(harness.prompts[0]?.prompt.text).toBe("AFTER_AUXILIARY_READS")
  } finally { providers.resolve(); Object.values(gates).forEach(gate => gate.resolve()); harness.dispose() }
})

test("a failed startup retains submitted input and the editable draft for an Enter retry", async () => {
  const harness = setup()
  try {
    await harness.frameContains("MessageStodex")
    await harness.submit("QUEUED_BEFORE_FAILURE")
    harness.stdin.write("DRAFT_BEFORE_FAILURE")
    await harness.frameContains("DRAFT_BEFORE_FAILURE")
    harness.attempts[0]!.reject(new Error("STARTUP_CONNECTION_FAILED"))
    await harness.frameContains("STARTUP_CONNECTION_FAILED")
    expect(harness.frame()).toContain("DRAFT_BEFORE_FAILURE")
    expect(harness.prompts).toEqual([])
    harness.stdin.write("\r")
    await harness.frameContains("MessageStodex")
    expect(harness.attempts).toHaveLength(1)
    harness.stdin.write("\r")
    await waitFor(() => harness.attempts.length === 2)
    harness.connect(1)
    await waitFor(() => harness.prompts.length === 2)
    expect(harness.prompts.map(prompt => prompt.prompt.text)).toEqual(["QUEUED_BEFORE_FAILURE", "DRAFT_BEFORE_FAILURE"])
  } finally {
    harness.dispose()
  }
})

test.each(["wrapped", "direct"] as const)("startup displays %s config issues and preserves input for retry", async kind => {
  const harness = setup()
  try {
    await harness.frameContains("MessageStodex")
    await harness.submit("QUEUED_BEFORE_CONFIG_FAILURE")
    harness.stdin.write("DRAFT_BEFORE_CONFIG_FAILURE")
    await harness.frameContains("DRAFT_BEFORE_CONFIG_FAILURE")
    const invalid = new ConfigErrorV1.InvalidError({
      path: "D:/fixture/stodex.json",
      issues: [{ path: ["models", "0", "effort", "0"], message: "Invalid effort value" }],
    }, { cause: { config: { apiKey: "SECRET_CONFIG_SENTINEL" } } })
    harness.attempts[0]!.reject(kind === "direct" ? invalid : wrapClientError(
      { ...invalid.toObject(), diagnostics: { apiKey: "SECRET_CONFIG_SENTINEL" } },
      new Response(null, { status: 400 }), new Request("http://fixture.test/config/providers"), { throwOnError: true },
    ))
    await harness.frameContains("ConfigurationisinvalidatD:/fixture/stodex.json")
    await harness.frameContains("Invalideffortvaluemodels.0.effort.0")
    expect(harness.frame()).toContain("DRAFT_BEFORE_CONFIG_FAILURE")
    expect(harness.frame()).not.toContain("SECRET_CONFIG_SENTINEL")
    expect(harness.prompts).toEqual([])
    harness.stdin.write("\r")
    await harness.frameContains("MessageStodex")
    expect(harness.attempts).toHaveLength(1)
    harness.stdin.write("\r")
    await waitFor(() => harness.attempts.length === 2)
    harness.connect(1)
    await waitFor(() => harness.prompts.length === 2)
    expect(harness.prompts.map(prompt => prompt.prompt.text)).toEqual(["QUEUED_BEFORE_CONFIG_FAILURE", "DRAFT_BEFORE_CONFIG_FAILURE"])
    expect(harness.frame()).not.toContain("Configurationisinvalid")
  } finally { harness.dispose() }
})

test("Escape cancels pending startup and an obsolete connection cannot replace the retry", async () => {
  const harness = setup()
  try {
    await harness.frameContains("MessageStodex")
    harness.stdin.write("DRAFT_AFTER_ESCAPE")
    await harness.frameContains("DRAFT_AFTER_ESCAPE")
    harness.stdin.write("\u001b")
    await harness.frameContains("Startupcancelled")
    expect(harness.cancelled()).toBe(1)
    expect(harness.frame()).toContain("DRAFT_AFTER_ESCAPE")
    harness.connect()
    await Bun.sleep(100)
    expect(harness.requests).toEqual([])
    expect(harness.frame()).toContain("Startupcancelled")
    harness.stdin.write("\r")
    await harness.frameContains("MessageStodex")
    expect(harness.attempts).toHaveLength(1)
    harness.stdin.write("\r")
    await waitFor(() => harness.attempts.length === 2)
    harness.connect(1)
    await waitFor(() => harness.prompts.length === 1)
    expect(harness.prompts[0]?.prompt.text).toBe("DRAFT_AFTER_ESCAPE")
  } finally {
    harness.dispose()
  }
})

test("failed admission retains the queued submissions and retries the same durable message ID", async () => {
  const harness = setup({ admit: async index => index === 0
    ? new Response("ADMISSION_RETRY_REQUIRED", { status: 503 }) : undefined })
  try {
    await harness.frameContains("MessageStodex")
    await harness.submit("RETRY_FIRST")
    await harness.submit("RETRY_SECOND")
    harness.connect()
    await harness.frameContains("ADMISSION_RETRY_REQUIRED")
    expect(harness.prompts).toHaveLength(1)
    harness.stdin.write("\r")
    await waitFor(() => harness.prompts.length === 3)
    expect(harness.prompts.map(prompt => prompt.prompt.text)).toEqual(["RETRY_FIRST", "RETRY_FIRST", "RETRY_SECOND"])
    expect(harness.prompts[1]?.id).toBe(harness.prompts[0]?.id)
    expect(harness.prompts[2]?.id).not.toBe(harness.prompts[0]?.id)
  } finally {
    harness.dispose()
  }
})

test("Ctrl-C exits and cancels an unresolved startup without waiting for a connection", async () => {
  const harness = setup()
  try {
    await harness.frameContains("MessageStodex")
    harness.stdin.write("\u0003")
    await waitFor(() => harness.exited() === 1)
    expect(harness.cancelled()).toBeGreaterThanOrEqual(1)
    harness.connect()
    await Bun.sleep(100)
    expect(harness.requests).toEqual([])
  } finally {
    harness.dispose()
  }
})

test.each([false, true])("Ctrl-C after the handshake retires the lease after runtime settles, even on failure: %s", async failed => {
  const runtime = Promise.withResolvers<void>()
  const harness = setup({ runtime: runtime.promise })
  try {
    await harness.frameContains("MessageStodex")
    harness.connect()
    await harness.frameContains("StartupTestModel")
    harness.stdin.write("\u0003")
    await waitFor(() => harness.cancelled() > 0)
    expect(harness.exited()).toBe(0)
    expect(harness.closed()).toEqual([])
    if (failed) runtime.reject(new Error("Runtime failed while exiting"))
    if (!failed) runtime.resolve()
    await waitFor(() => harness.exited() === 1)
    expect(harness.closed()).toEqual(["startup-root"])
    expect(harness.requests.some(request => request.path.endsWith("/runtime/close"))).toBe(false)
  } finally {
    runtime.resolve()
    harness.dispose()
  }
})

test.each(["ready", "legacy-failure", "cancel"])("local resume publishes complete V2 history with safe navigation gates: %s", async scenario => {
  const legacy = Promise.withResolvers<void>()
  const runtime = Promise.withResolvers<void>()
  const page = Promise.withResolvers<void>()
  const failure = { active: scenario === "legacy-failure" }
  const harness = setup({ navigation: { legacy: legacy.promise, runtime: runtime.promise, page: page.promise, failure } })
  try {
    await harness.frameContains("MessageStodex")
    harness.connect()
    await harness.frameContains("StartupTestModel")
    harness.stdin.write("/resume\r")
    await harness.frameContains("Secondconversation")
    harness.stdin.write("\r")
    await waitFor(() => harness.requests.some(request => request.path === "/api/session/selected/runtime/open"))
    expect(harness.frame()).not.toContain("DESTINATION_FINAL_PAGE")
    runtime.resolve()
    expect(harness.frame()).not.toContain("DESTINATION_FINAL_PAGE")
    if (scenario === "cancel") {
      harness.stdin.write("\u001b")
      await harness.frameContains("MessageStodex")
      page.resolve(); legacy.resolve()
      await waitFor(() => harness.released().includes("selected"))
      expect(harness.released()).not.toContain("startup-root")
      expect(harness.frame()).not.toContain("DESTINATION_FINAL_PAGE")
      return
    }
    page.resolve()
    await harness.frameContains("DESTINATION_FINAL_PAGE")
    expect(harness.released()).toContain("startup-root")
    expect(harness.requests.filter(request => request.path === "/api/session/selected/runtime/open")).toHaveLength(1)
    await harness.submit("DESTINATION_ONLY_INPUT")
    expect(harness.prompts).toEqual([])
    legacy.resolve()
    if (scenario === "legacy-failure") {
      await harness.frameContains("DESTINATION_LEGACY_FAILED")
      expect(harness.frame()).toContain("DESTINATION_FINAL_PAGE")
      expect(harness.prompts).toEqual([])
      failure.active = false
      harness.stdin.write("\r")
    }
    await waitFor(() => harness.prompts.length === 1)
    expect(harness.prompts[0]?.prompt.text).toBe("DESTINATION_ONLY_INPUT")
    expect(harness.requests.filter(request => request.path.endsWith("/prompt")).map(request => request.path))
      .toEqual(["/api/session/selected/prompt"])
    expect(harness.requests.filter(request => request.path === "/api/session/selected/runtime/open")).toHaveLength(1)
  } finally {
    legacy.resolve(); runtime.resolve(); page.resolve(); harness.dispose()
  }
}, 15_000)

test("external startup hands every pending prompt and the draft to the newly created root", async () => {
  const metadata = Promise.withResolvers<void>()
  const harness = setup({ external: metadata.promise })
  try {
    await harness.frameContains("StartupTestModel")
    await harness.submit("EXTERNAL_FIRST")
    await waitFor(() => harness.requests.some(request => request.path.endsWith("/runtime/open")))
    await harness.submit("EXTERNAL_SECOND")
    harness.stdin.write("DRAFT_DURING_NAVIGATION")
    await harness.frameContains("DRAFT_DURING_NAVIGATION")
    expect(harness.prompts).toEqual([])
    metadata.resolve()
    await waitFor(() => harness.prompts.length === 2)
    expect(harness.prompts.map(prompt => prompt.prompt.text)).toEqual(["EXTERNAL_FIRST", "EXTERNAL_SECOND"])
    expect(new Set(harness.prompts.map(prompt => prompt.id)).size).toBe(2)
    expect(harness.frame()).toContain("DRAFT_DURING_NAVIGATION")
  } finally { metadata.resolve(); harness.dispose() }
})

test("a running server command does not hold the prompt admission queue", async () => {
  const command = Promise.withResolvers<void>()
  const runtime = Promise.withResolvers<void>()
  const harness = setup({ command: command.promise, runtime: runtime.promise, initialPrompt: "/slow" })
  try {
    await harness.frameContains("MessageStodex")
    harness.connect()
    await harness.frameContains("StartupTestModel")
    await waitFor(() => harness.requests.some(request => request.path === "/command"))
    await Bun.sleep(50)
    runtime.resolve()
    await waitFor(() => harness.requests.some(request => request.path === "/session/startup-root/command"))
    await harness.submit("STEER_DURING_COMMAND")
    await waitFor(() => harness.prompts.length === 1)
    expect(harness.prompts[0]?.prompt.text).toBe("STEER_DURING_COMMAND")
  } finally { runtime.resolve(); command.resolve(); harness.dispose() }
})

test("the CLI initial prompt keeps its order before messages typed during startup", async () => {
  const harness = setup({ initialPrompt: "CLI_INITIAL_PROMPT" })
  try {
    await harness.frameContains("MessageStodex")
    await harness.submit("TYPED_DURING_STARTUP")
    harness.connect()
    await waitFor(() => harness.prompts.length === 2)
    expect(harness.prompts.map(prompt => prompt.prompt.text)).toEqual(["CLI_INITIAL_PROMPT", "TYPED_DURING_STARTUP"])
  } finally { harness.dispose() }
})

function setup(options: {
  resume?: boolean
  runtime?: Promise<void>
  admit?: (index: number) => Promise<Response | void>
  navigation?: { legacy: Promise<void>; runtime: Promise<void>; page: Promise<void>; failure: { active: boolean } }
  external?: Promise<void>
  command?: Promise<void>
  initialPrompt?: string
  preview?: { providers: Promise<void>; legacy: Promise<void> }
  readGates?: { todo: Promise<void>; coordinator: Promise<void>; workflow: Promise<void> }
} = {}) {
  const session: Session = {
    id: "startup-root", slug: "startup-root", projectID: "startup-project", directory: process.cwd(),
    title: "Startup connection", version: "test", agent: "general", metadata: { permissionMode: "default" },
    model: { providerID: "test", id: "model" }, time: { created: 1, updated: 2 },
  }
  const prompts: { id: string; prompt: { text: string }; delivery: string }[] = []
  const closed: string[] = []
  const released: string[] = []
  const selected = { ...session, id: "selected", slug: "selected", title: "Second conversation", time: { created: 3, updated: 4 } }
  const requests: { path: string; authenticated: boolean }[] = []
  const server = Bun.serve({ port: 0, async fetch(request) {
    const path = new URL(request.url).pathname
    requests.push({ path, authenticated: request.headers.get("x-startup-test") === "connected" })
    if (options.readGates && ["/session/startup-root/todo", "/experimental/coordinator/state", "/experimental/dynamic-workflow/state"].includes(path)) {
      await (path.endsWith("/todo") ? options.readGates.todo : path.includes("/coordinator/") ? options.readGates.coordinator : options.readGates.workflow)
      return Response.json(path.endsWith("/todo") ? [] : {})
    }
    if (path === "/global/event") return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(": connected\n\n"))
        request.signal.addEventListener("abort", () => controller.close(), { once: true })
      },
    }), { headers: { "content-type": "text/event-stream" } })
    if (path === `/api/session/${session.id}/prompt` || path === "/api/session/selected/prompt") {
      const index = prompts.length
      prompts.push(await request.json())
      return await options.admit?.(index) ?? new Response(null, { status: 204 })
    }
    if (options.command && path === "/command") return Response.json([{ name: "slow", description: "Slow command", template: "Run slowly", hints: [], source: "command" }])
    if (options.command && path === "/session/startup-root/command") { await options.command; return Response.json({}) }
    if (path === `/session/${session.id}`) { await options.external; return Response.json(session) }
    if (path === `/session/${session.id}/children`) return Response.json([])
    if (path === "/session" && request.method === "POST") return Response.json(session)
    if (path === "/session" || path === "/experimental/session") return Response.json(options.navigation ? [selected, session] : options.external ? [] : [session])
    if (options.navigation && path === "/api/session/selected") return Response.json({ data: {
      id: selected.id, projectID: selected.projectID, title: selected.title, agent: selected.agent, model: selected.model,
      time: selected.time, location: { directory: selected.directory }, metadata: selected.metadata,
      cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    } })
    if (options.navigation && path === "/session/selected") {
      if (request.method === "GET") await options.navigation.legacy
      if (request.method === "GET" && options.navigation.failure.active) return new Response("DESTINATION_LEGACY_FAILED", { status: 503 })
      return Response.json(selected)
    }
    if (options.navigation && path === "/api/session/selected/runtime/open") {
      await options.navigation.runtime
      return new Response(null, { status: 204 })
    }
    if (options.navigation && path === "/api/session/selected/message") {
      if (new URL(request.url).searchParams.has("cursor")) {
        await options.navigation.page
        return Response.json({ data: [{ type: "user", id: "last", text: "DESTINATION_FINAL_PAGE", time: { created: 2 } }] })
      }
      return Response.json({ data: [{ type: "user", id: "first", text: "DESTINATION_FIRST_PAGE", time: { created: 1 } }], cursor: { next: "second" } })
    }
    if (path === `/api/session/${session.id}/message`) return Response.json({ data: options.preview ? [
      { type: "user", id: "projected-preview", text: "PROJECTED_PREVIEW", time: { created: 2 } },
    ] : [] })
    if (path === `/session/${session.id}/message`) {
      await options.preview?.legacy
      return Response.json(options.resume ? [{
      info: { id: "previous-user", sessionID: session.id, role: "user", agent: "general",
        model: { providerID: "test", modelID: "model" }, time: { created: 1 } },
      parts: [{ id: "previous-text", messageID: "previous-user", sessionID: session.id, type: "text", text: "RESTORED_HISTORY" }],
      }] : [])
    }
    if (path === `/api/session/${session.id}/runtime/open` || path === `/api/session/${session.id}/runtime/close`) return new Response(null, { status: 204 })
    if (path === `/api/session/${session.id}/shell`) return Response.json({ data: [] })
    if (path === "/config/providers") {
      await options.preview?.providers
      return Response.json({
      providers: [{ id: "test", name: "Startup test", source: "custom", env: [], options: {}, models: {
        model: { id: "model", providerID: "test", name: "Startup Test Model", limit: { context: 128_000, output: 8192 } },
      } }], default: { test: "model" },
      })
    }
    if (path === "/agent") return Response.json([{ id: "general", name: "general", mode: "all", permission: {}, options: {} }])
    if (path.includes("permission-source")) return Response.json({ permission: [] })
    if (path === "/api/skill") return Response.json({ data: [] })
    if (path === "/path") return Response.json({ home: process.cwd(), state: process.cwd(), config: process.cwd(), worktree: process.cwd(), directory: process.cwd() })
    if (path === "/project/current") return Response.json({ id: "startup-project", worktree: process.cwd(), time: { created: 1 } })
    if (path === "/session/status" || path === "/config" || path === "/global/config") return Response.json({})
    if (path === "/web/connection") return Response.json({ clients: 0 })
    if (path.endsWith("/goal")) return Response.json(null)
    return Response.json([])
  } })
  const connection = {
    url: server.url.toString(), directory: session.directory, sessionID: session.id,
    headers: { "x-startup-test": "connected" },
    host: {
      connect: async () => ({ url: server.url.toString(), headers: { "x-startup-test": "connected" } }),
      release: async (id: string) => { released.push(id) }, close: async (id: string) => { closed.push(id) },
    },
    runtime: options.runtime ? { sessionID: session.id, pending: options.runtime } : undefined,
    startupSession: options.preview ? {
      id: session.id, projectID: session.projectID, title: session.title, agent: session.agent, model: session.model,
      time: session.time, location: { directory: session.directory }, metadata: session.metadata,
      cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    } : undefined,
  }
  const attempts: ReturnType<typeof Promise.withResolvers<typeof connection>>[] = []
  const calls = { cancel: 0, exit: 0 }
  const stdout = Object.assign(new PassThrough(), { columns: 110, rows: 36, isTTY: true })
  stdout.on("data", () => {})
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin,
  })
  const input: TuiInput = {
    url: options.external ? server.url.toString() : "", directory: session.directory,
    args: { ...(options.resume ? { sessionID: session.id } : {}), ...(options.initialPrompt ? { prompt: options.initialPrompt } : {}) },
    headers: options.external ? { "x-startup-test": "connected" } : undefined,
    config: TuiConfig.resolve({}, { terminalSuspend: false }),
    startup: options.external ? undefined : {
      connect: () => {
        const attempt = Promise.withResolvers<typeof connection>()
        attempts.push(attempt)
        return attempt.promise
      },
      cancel: () => { calls.cancel++ },
    },
  }
  const instance = renderSync(<ThemeProvider initialState="dark"><TuiRoot input={input}
    onExit={() => { calls.exit++; instance.unmount() }}
    keybindings={{ load: loadBindings, subscribe: () => () => {}, initWatcher: () => {}, setDirectory: () => {}, dispose: () => {} }}
  /></ThemeProvider>, {
    stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false, exitOnCtrlC: false,
  })
  const frame = () => {
    const renderer = instances.get(stdout as unknown as NodeJS.WriteStream) as unknown as { frontFrame: Frame } | undefined
    if (!renderer) return ""
    const screen = renderer.frontFrame.screen
    return Array.from({ length: screen.height }, (_, y) =>
      Array.from({ length: screen.width }, (_, x) => cellAt(screen, x, y)?.char ?? " ").join(""),
    ).join("\n").replace(/\s/g, "")
  }
  const frameContains = async (text: string) => {
    await waitFor(() => frame().includes(text), () => `Expected ${text} in frame:\n${frame()}`)
    await Bun.sleep(10)
  }
  return {
    requests, prompts, stdin, frame, frameContains, attempts,
    cancelled: () => calls.cancel, exited: () => calls.exit,
    closed: () => closed,
    released: () => released,
    connect: (index = 0) => attempts[index]!.resolve(connection),
    submit: async (text: string) => {
      stdin.write(text)
      await frameContains(text)
      stdin.write("\r")
      await frameContains("MessageStodex")
    },
    dispose: () => {
      instance.unmount()
      instance.cleanup()
      attempts.forEach(attempt => attempt.resolve(connection))
      server.stop(true)
    },
  }
}

async function waitFor(check: () => boolean, message: () => string = () => "Expected startup interaction was not observed") {
  const deadline = Date.now() + 5000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(message())
    await Bun.sleep(10)
  }
}
