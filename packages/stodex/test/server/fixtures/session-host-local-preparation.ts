import assert from "node:assert/strict"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { SessionIDValue } from "@stodex-ai/schema/session-id-value"

type Event = { name: string; value: string; detail?: string }
const events: Event[] = []
const ancillary = { directory: "", entered: false, release: () => {} }
process.on("stodex-preparation-ancillary", (directory: string, release: () => void) => {
  if (!ancillary.directory || directory !== ancillary.directory) return release()
  ancillary.entered = true
  ancillary.release = release
})
process.on("stodex-preparation-test", (name: string, value: string, detail?: string) =>
  events.push({ name, value, detail }),
)
// Observe actual TCP requests, Store reads, legacy instance owners, and V1
// projections in this isolated child. Every observed function still runs normally.
Bun.plugin({
  name: "observe-real-session-host-preparation",
  setup(build) {
    const observe = (filter: RegExp, before: string, after: string) =>
      build.onLoad({ filter }, async ({ path }) => {
        const source = (await Bun.file(path).text()).replaceAll("\r\n", "\n")
        assert.equal(source.split(before).length, 2, "Observation changed: " + path)
        return { loader: "ts", contents: source.replace(before, after) }
      })
    observe(
      /[\\/]stodex[\\/]src[\\/]project[\\/]bootstrap\.ts$/,
      "yield* configuredReaders",
      'yield* configuredReaders; yield* Effect.promise(() => new Promise<void>((release) => process.emit("stodex-preparation-ancillary", ctx.directory, release)))',
    )
    observe(
      /[\\/]stodex[\\/]src[\\/]server[\\/]server\.ts$/,
      "const server = createServer()",
      'const server = createServer(); server.on("request", (req) => process.emit("stodex-preparation-test", "http", req.url, req.headers.authorization ? "credential" : "none"))',
    )
    observe(
      /[\\/]core[\\/]src[\\/]session[\\/]store\.ts$/,
      "return row ? fromRow({ ...row, revert: yield* RevertHistory.project(db, sessionID, row.revert) }) : undefined",
      'const value = row ? fromRow({ ...row, revert: yield* RevertHistory.project(db, sessionID, row.revert) }) : undefined; process.emit("stodex-preparation-test","session",sessionID); return value',
    )
    const entry =
      'const load = (input: LoadInput, ready: "deferred" | "placement" | "configured" = "deferred"): Effect.Effect<InstanceContext> => {'
    observe(
      /[\\/]stodex[\\/]src[\\/]project[\\/]instance-store\.ts$/,
      entry,
      entry + 'process.emit("stodex-preparation-test","instance",input.directory,ready);',
    )
    observe(
      /[\\/]core[\\/]src[\\/]location-service-layer\.ts$/,
      "const host = hostServices ? yield* hostServices : undefined",
      'process.emit("stodex-preparation-test","location",ref.directory); const host = hostServices ? yield* hostServices : undefined',
    )
    observe(
      /[\\/]core[\\/]src[\\/]session[\\/]runner[\\/]llm\.ts$/,
      "const unsubscribeHistory = yield* events.listen",
      'process.emit("stodex-preparation-test","runner",location.directory); const unsubscribeHistory = yield* events.listen',
    )
    observe(
      /[\\/]stodex[\\/]src[\\/]provider[\\/]catalog-projection\.ts$/,
      "  const config = yield* Config.Service",
      '  process.emit("stodex-preparation-test","projection","providers"); const config = yield* Config.Service',
    )
  },
})
const { Server } = await import("../../../src/server/server")
const { SessionHostControl } = await import("../../../src/cli/session-host-control")
const root = process.argv[2]!
const fresh = path.join(root, "fresh")
const stored = path.join(root, "stored")
const launch = path.join(root, "launch")
const secret = "Basic " + Buffer.from("stodex:private-listener-test").toString("base64")
const modelCalls: unknown[] = []
const provider = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    modelCalls.push(await req.json())
    const chunks = [
      { choices: [{ index: 0, delta: { role: "assistant", content: "WARM_LOCAL_REPLY" }, finish_reason: null }] },
      {
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 },
      },
    ]
    return new Response(
      chunks
        .map(
          (chunk) =>
            "data: " +
            JSON.stringify({ id: "warm", object: "chat.completion.chunk", created: 1, model: "warm-model", ...chunk }) +
            "\n\n",
        )
        .join("") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } },
    )
  },
})
for (const dir of [fresh, stored, launch]) {
  await mkdir(dir, { recursive: true })
  await Bun.write(
    path.join(dir, "stodex.json"),
    JSON.stringify({
      formatter: false,
      lsp: false,
      autoMemoryEnabled: false,
      autoDreamEnabled: false,
      model: "warm/warm-model",
      provider: {
        warm: {
          npm: "@ai-sdk/openai-compatible",
          options: { baseURL: provider.url.origin + "/v1", apiKey: "local" },
          models: { "warm-model": { limit: { context: 64000, output: 2048 } } },
        },
      },
    }),
  )
}
const id = (name: string) => SessionIDValue.make("ses_local_preparation_" + name)
type Listener = Awaited<ReturnType<typeof Server.listen>>
const listeners = new Set<Listener>()
async function listener(name?: string, directory = launch) {
  const gate = Promise.withResolvers<(signal: AbortSignal) => Promise<boolean | undefined>>()
  const server = await Server.listen({
    hostname: "127.0.0.1",
    port: 0,
    preferDefaultPort: false,
    sessionStartup: name ? { sessionID: id(name), directory, listening: gate.promise } : undefined,
  })
  listeners.add(server)
  return { server, gate }
}
async function close(server: Listener) {
  await server.stop(true)
  listeners.delete(server)
}
async function request(server: Listener, directory: string, route: string, body?: unknown, method = body === undefined ? "GET" : "POST") {
  const response = await fetch(new URL(route, server.url), {
    method,
    headers: {
      authorization: secret,
      "x-stodex-directory": directory,
      "content-type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(20_000),
  })
  assert(response.ok, route + ": " + response.status + " " + (await response.clone().text()))
  return response.status === 204 ? undefined : response.json()
}
async function until(check: () => boolean, label: string) {
  const end = Date.now() + 12_000
  while (!check()) {
    if (Date.now() > end) throw Error(label + ": " + JSON.stringify(events.slice(-12)))
    await Bun.sleep(15)
  }
}
const idle = async () => {
  await new Promise<void>((resolve) => setImmediate(resolve))
  await Bun.sleep(20)
}
let unexpectedRoutes = 0
const fallback = async () => {
  unexpectedRoutes++
  throw Error("Unexpected workspace routing")
}
try {
  const seed = (await listener()).server
  const notListening = Promise.withResolvers<(signal: AbortSignal) => Promise<boolean | undefined>>()
  const bindStart = events.length
  await assert.rejects(
    Server.listen({
      hostname: "127.0.0.1",
      port: seed.port,
      preferDefaultPort: false,
      sessionStartup: { sessionID: id("unbound"), directory: launch, listening: notListening.promise },
    }),
  )
  notListening.resolve(fallback)
  await idle()
  assert(
    !events.slice(bindStart).some((e) => e.name === "session" || e.name === "instance"),
    "Failed listener retained a startup owner",
  )
  await request(seed, stored, "/api/session", {
    id: id("stored"),
    location: { directory: stored },
    agent: "general",
    model: { providerID: "warm", id: "warm-model" },
  })
  const special = [
    ["child", { parentID: id("stored") }],
    ...["sessionWorktree", "taskIsolation", "staticWorkflow", "dynamicWorkflow"].map(
      (key) => [key, { metadata: { [key]: {} } }] as const,
    ),
    ["workspace", { workspaceID: "wrk_preparation_test" }],
  ] as const
  for (const [name, fields] of special) {
    const created = await request(seed, stored, "/session", { id: id(name), ...fields })
    assert.equal(created.id, id(name))
  }
  await close(seed)
  for (const [name, warmDir, launchDir] of [
    ["fresh", fresh, fresh],
    ["stored", stored, launch],
  ]) {
    if (name === "stored") {
      ancillary.directory = stored
      await Bun.write(path.join(stored, ".stodex", "workflow-runs", "wfr_stored", "state.json"), JSON.stringify({
        schemaVersion: 1, run: { runId: "wfr_stored", hostSessionID: id(name), workflowName: "old-run",
          status: "running", paused: true, phases: [], declaredPhases: [], currentPhase: null,
          agents: [{ id: 1, status: "running" }], agentCount: 1, startedAt: 1, updatedAt: 1 },
      }))
    }
    const initial = events.length
    const { server, gate } = await listener(name, launchDir)
    await idle()
    assert(
      !events.slice(initial).some((e) => e.name === "instance" || e.name === "session"),
      "Unreleased listener started a Location",
    )
    gate.resolve(fallback)
    await until(
      () => events.slice(initial).some((e) => e.name === "instance" && e.value === warmDir && e.detail === "deferred") &&
        events.slice(initial).some((e) => e.name === "runner" && e.value === warmDir),
      "Ordinary session did not prepare its stored Location and real execution services",
    )
    const warm = events.slice(initial)
    assert(warm.some((e) => e.name === "session" && e.value === id(name)))
    assert(warm.some((e) => e.name === "instance" && e.value === warmDir && e.detail === "placement"))
    assert(warm.filter((e) => e.name === "instance").every((e) => e.value === warmDir))
    assert.equal(warm.filter((e) => e.name === "location" && e.value === warmDir).length, 1)
    assert(
      !warm.some((e) => e.name === "http" || e.name === "projection"),
      "Preparation sent an HTTP request or projected V1 catalog",
    )
    assert.equal(modelCalls.length, 0)
    const catalog = await request(server, warmDir, "/config/providers")
    assert(catalog.providers.some((p: { id: string }) => p.id === "warm"))
    assert.equal(events.slice(initial).filter((e) => e.name === "projection").length, 1)
    assert.equal(
      events.slice(initial).filter((e) => e.name === "location" && e.value === warmDir).length,
      1,
      "Ordinary API built another Location",
    )
    if (name === "fresh") {
      const response = await fetch(new URL("/api/session/" + id("fresh"), server.url), {
        headers: { authorization: secret },
      })
      assert.equal(response.status, 404, "Prewarming created a durable Session")
    }
    assert.equal(modelCalls.length, 0)
    if (name === "stored") {
      await until(() => ancillary.entered, "Old services did not reach the gate")
      const changes = { complete: false }
      const edit = request(server, stored, "/session/" + id(name), { title: "edited after init" }, "PATCH")
        .then((result) => { changes.complete = true; return result })
      void edit.catch(() => undefined)
      const [coordinator, workflow, permission] = await Promise.all([
        request(server, stored, "/experimental/coordinator/state?sessionID=" + id(name)),
        request(server, stored, "/experimental/dynamic-workflow/state"),
        request(server, stored, "/session/" + id(name), { permissionMode: "default", permission: [] }, "PATCH"),
      ])
      assert.equal(coordinator.executions.length, 0)
      assert(workflow.runs.some((run: { runId: string; status: string; agents: { resultKind?: string }[] }) =>
        run.runId === "wfr_stored" && run.status === "killed" && run.agents[0]?.resultKind === "stopped"))
      assert(!Object.keys(require.cache).some((file) => /[\\/]dynamic-workflow[\\/]runtime\.ts$/.test(file)),
        "Reading the workflow footer initialized the execution engine")
      assert.equal(permission.metadata.permissionMode, "default")
      const subscription = await fetch(new URL("/event", server.url), {
        headers: { authorization: secret, "x-stodex-directory": stored }, signal: AbortSignal.timeout(10_000),
      })
      assert.equal(subscription.status, 200)
      await subscription.body?.cancel()
      const base = "/api/session/" + id(name)
      await request(server, stored, base + "/prompt", {
        id: "msg_local_preparation_prompt",
        prompt: { text: "CHECK_LOCAL_PREPARATION", attachments: [] },
        resume: false,
      })
      await request(server, stored, base + "/resume", {})
      assert(JSON.stringify(await request(server, stored, base + "/message")).includes("WARM_LOCAL_REPLY"))
      assert(modelCalls.some((body) => JSON.stringify(body).includes("CHECK_LOCAL_PREPARATION")))
      assert.equal(events.slice(initial).filter((e) => e.name === "runner" && e.value === warmDir).length, 1)
      assert(!changes.complete, "Other mutations must still wait for full legacy initialization")
      ancillary.directory = ""
      ancillary.release()
      assert.equal((await edit).title, "edited after init")
    }
    await close(server)
  }
  const beforeSpecialCalls = modelCalls.length
  for (const [name] of special.filter(([name]) => name !== "workspace")) {
    const { server, gate } = await listener(name)
    const initial = events.length
    gate.resolve(fallback)
    await until(
      () => events.slice(initial).some((e) => e.name === "session" && e.value === id(name)),
      "Special session was not classified",
    )
    await idle()
    await close(server)
    assert(
      !events.slice(initial).some((e) => ["instance", "projection", "http", "runner"].includes(e.name)),
      name + " unexpectedly opened a Location",
    )
  }
  assert.equal(modelCalls.length, beforeSpecialCalls)
  const routed = await listener("workspace")
  const mark = events.length
  const completed = Promise.withResolvers<void>()
  routed.gate.resolve(async (signal) => {
    try {
      return await SessionHostControl.prepareStartup({
        url: routed.server.url.origin,
        sessionID: id("workspace"),
        directory: launch,
        headers: { Authorization: secret },
        signal,
      })
    } finally {
      completed.resolve()
    }
  })
  await completed.promise
  const requests = events.slice(mark).filter((e) => e.name === "http")
  assert(requests.some((e) => e.value === "/api/session/" + id("workspace") && e.detail === "credential"))
  assert(requests.some((e) => e.value.startsWith("/config/providers?") && e.detail === "credential"))
  await close(routed.server)
  const pending = await listener("workspace")
  const entered = Promise.withResolvers<void>(),
    aborted = Promise.withResolvers<void>()
  pending.gate.resolve(
    (signal) =>
      new Promise<boolean>((resolve) => {
        entered.resolve()
        signal.addEventListener(
          "abort",
          () => {
            aborted.resolve()
            resolve(false)
          },
          { once: true },
        )
      }),
  )
  await entered.promise
  await close(pending.server)
  await aborted.promise
  const neverStarted = await listener("fresh", fresh)
  const stopMark = events.length
  await close(neverStarted.server)
  neverStarted.gate.resolve(fallback)
  await idle()
  assert(
    !events.slice(stopMark).some((e) => e.name === "session" || e.name === "instance"),
    "Stopped listener retained the pending owner",
  )
  assert.equal(modelCalls.length, beforeSpecialCalls)
  assert.equal(unexpectedRoutes, 0)
  console.log("LOCAL_HOST_PREPARATION_CONTRACT_OK")
} finally {
  ancillary.release()
  await Promise.all([...listeners].map((server) => server.stop(true)))
  await provider.stop(true)
}
process.exit(0)
