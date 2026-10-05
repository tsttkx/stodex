import { expect, test } from "bun:test"
import { createServer } from "node:http"
import { createOpencodeClient, type Event, type VcsInfo } from "@opencode-ai/sdk/v2/client"
import { createVcsRefresh, refreshesVcs } from "./vcs"

const info = (default_branch: string): VcsInfo => ({ branch: "feature", default_branch })
const event = (file: string): Event => ({
  id: "evt_file",
  type: "file.watcher.updated",
  properties: { file, event: "change" },
})

async function until(check: () => boolean) {
  const deadline = Date.now() + 3_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error("VCS fixture did not reach the expected boundary")
    await Bun.sleep(5)
  }
}

async function harness() {
  const reads: Array<{ directory: string; resolve: (response: Response) => void }> = []
  const writes: Array<{ directory: string; value: VcsInfo | undefined }> = []
  const server = createServer((request, response) => {
    response.setHeader("access-control-allow-origin", "*")
    response.setHeader("access-control-allow-headers", "*")
    if (request.method === "OPTIONS") {
      response.writeHead(204).end()
      return
    }
    const url = new URL(request.url ?? "/", "http://127.0.0.1")
    if (url.pathname !== "/vcs") {
      response.writeHead(404).end()
      return
    }
    reads.push({
      directory: url.searchParams.get("directory") ?? "",
      resolve: (value) => {
        void value.text().then((body) => {
          if (response.writableEnded || response.destroyed) return
          response.writeHead(value.status, { "content-type": "application/json" }).end(body)
        })
      },
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("missing loopback address")
  const client = createOpencodeClient({ baseUrl: `http://127.0.0.1:${address.port}`, throwOnError: true })
  const refresh = createVcsRefresh({
    read: (directory, signal) => client.vcs.get({ directory }, { signal }).then((result) => result.data),
    apply: (directory, value) => writes.push({ directory, value }),
  })
  return {
    reads,
    writes,
    refresh,
    respond(index: number, value = info("main")) {
      reads[index].resolve(Response.json(value))
    },
    [Symbol.dispose]() {
      refresh.dispose()
      reads.forEach((read) => read.resolve(new Response(null, { status: 503 })))
      server.closeAllConnections()
      server.close()
    },
  }
}

test.each([
  "C:/repo/.git/HEAD",
  "C:\\repo\\.git\\config",
  "C:/bare-repo.git/config.worktree",
  "/outside/common/packed-refs",
  "/outside/common/refs",
  "/outside/common/refs/heads",
  "/outside/common/refs/heads/topic/nested",
  "/outside/common/refs/remotes",
  "/outside/common/refs/remotes/origin/HEAD",
])("refreshes VCS for metadata %s", (file) => {
  expect(refreshesVcs(event(file))).toBe(true)
})

test.each([
  "/repo/src/main.ts",
  "/repo/.git/config.lock",
  "/repo/.git/index",
  "/repo/.git/objects/aa/hash",
  "/repo/.git/logs/HEAD.lock",
  "/repo/.git/refs/tags/v1",
  "/repo/.git/refs/heads/topic.lock",
])("does not refresh VCS for unrelated files %s", (file) => {
  expect(refreshesVcs(event(file))).toBe(false)
})

test("coalesces metadata bursts and ignores ordinary source events", async () => {
  using h = await harness()
  for (let index = 0; index < 80; index++) {
    if (refreshesVcs(event(`/repo/src/file-${index}.ts`))) h.refresh.push("/repo")
  }
  await Bun.sleep(140)
  expect(h.reads).toHaveLength(0)
  for (let index = 0; index < 40; index++) h.refresh.push("/repo")
  await until(() => h.reads.length === 1)
  h.respond(0)
  await until(() => h.writes.length === 1)
  await Bun.sleep(140)
  expect(h.reads).toHaveLength(1)
  expect(h.writes).toEqual([{ directory: "/repo", value: info("main") }])
})

test("an event supersedes an in-flight bootstrap snapshot with one fresh read", async () => {
  using h = await harness()
  const bootstrap = h.refresh.load("/repo")
  await until(() => h.reads.length === 1)
  for (let index = 0; index < 40; index++) h.refresh.push("/repo")
  h.respond(0, info("old-main"))
  await until(() => h.reads.length === 2)
  expect(h.writes).toEqual([])
  h.respond(1, info("trunk"))
  await bootstrap
  expect(h.writes).toEqual([{ directory: "/repo", value: info("trunk") }])
  expect(h.reads).toHaveLength(2)
})

test("bootstrap shares ordering with an earlier event refresh", async () => {
  using h = await harness()
  h.refresh.push("/repo")
  await until(() => h.reads.length === 1)
  const bootstrap = h.refresh.load("/repo")
  h.respond(0, info("old-main"))
  await until(() => h.reads.length === 2)
  expect(h.writes).toEqual([])
  h.respond(1, info("trunk"))
  await bootstrap
  expect(h.writes).toEqual([{ directory: "/repo", value: info("trunk") }])
})

test("a failed read keeps prior state and a later event can recover", async () => {
  using h = await harness()
  const initial = h.refresh.load("/repo")
  await until(() => h.reads.length === 1)
  h.respond(0)
  await initial
  const failure = h.refresh.load("/repo").catch((error: unknown) => error)
  await until(() => h.reads.length === 2)
  h.reads[1].resolve(Response.json({ error: "offline" }, { status: 503 }))
  expect(await failure).toBeDefined()
  expect(h.writes).toEqual([{ directory: "/repo", value: info("main") }])
  h.refresh.push("/repo")
  await until(() => h.reads.length === 3)
  h.respond(2, info("trunk"))
  await until(() => h.writes.length === 2)
  expect(h.writes[1].value).toEqual(info("trunk"))
})

test("an obsolete failure does not discard the event queued during that request", async () => {
  using h = await harness()
  const initial = h.refresh.load("/repo")
  await until(() => h.reads.length === 1)
  h.refresh.push("/repo")
  h.reads[0].resolve(Response.json({ error: "offline" }, { status: 503 }))
  await until(() => h.reads.length === 2)
  h.respond(1, info("trunk"))
  await initial
  expect(h.writes).toEqual([{ directory: "/repo", value: info("trunk") }])
})

test("clearing a directory invalidates its old request before a replacement loads", async () => {
  using h = await harness()
  const old = h.refresh.load("C:\\repo")
  await until(() => h.reads.length === 1)
  h.refresh.clear("C:/repo")
  const replacement = h.refresh.load("C:/repo")
  await until(() => h.reads.length === 2)
  h.respond(1, info("new-default"))
  await replacement
  h.respond(0, info("obsolete-default"))
  await old
  expect(h.writes).toEqual([{ directory: "C:/repo", value: info("new-default") }])
})

test("different directories refresh independently while one request is stalled", async () => {
  using h = await harness()
  const first = h.refresh.load("/first")
  await until(() => h.reads.length === 1)
  const second = h.refresh.load("/second")
  await until(() => h.reads.length === 2)
  h.respond(1, info("second-default"))
  await second
  expect(h.writes).toEqual([{ directory: "/second", value: info("second-default") }])
  h.respond(0, info("first-default"))
  await first
  expect(h.writes[1]).toEqual({ directory: "/first", value: info("first-default") })
})

test("separate server scopes never share refresh state for the same path", async () => {
  using first = await harness()
  using second = await harness()
  const a = first.refresh.load("/repo")
  const b = second.refresh.load("/repo")
  await until(() => first.reads.length === 1 && second.reads.length === 1)
  first.refresh.dispose()
  second.respond(0, info("other-server"))
  await b
  first.respond(0, info("old-server"))
  await a
  expect(first.writes).toEqual([])
  expect(second.writes).toEqual([{ directory: "/repo", value: info("other-server") }])
})

test("disposal cancels queued refreshes and prevents late writes or restarts", async () => {
  using h = await harness()
  const pending = h.refresh.load("/running")
  await until(() => h.reads.length === 1)
  h.refresh.push("/queued")
  h.refresh.dispose()
  h.respond(0)
  await pending
  await h.refresh.load("/late")
  h.refresh.push("/late")
  await Bun.sleep(140)
  expect(h.reads).toHaveLength(1)
  expect(h.writes).toEqual([])
})

test("an event delivered while applying a result still schedules its follow-up", async () => {
  const applied: VcsInfo[] = []
  const refresh = createVcsRefresh({
    read: async () => info(applied.length === 0 ? "main" : "trunk"),
    apply: (_, value) => {
      if (value) applied.push(value)
      if (applied.length === 1) queueMicrotask(() => refresh.push("/repo"))
    },
  })
  try {
    await refresh.load("/repo")
    await until(() => applied.length === 2)
    expect(applied).toEqual([info("main"), info("trunk")])
  } finally {
    refresh.dispose()
  }
})

test("branch events refresh the full VCS record", () => {
  expect(refreshesVcs({ id: "evt_branch", type: "vcs.branch.updated", properties: { branch: "feature" } })).toBe(true)
  expect(refreshesVcs({ id: "evt_lsp", type: "lsp.updated", properties: {} })).toBe(false)
})

test("disposal during transient retry backoff does not issue another read", async () => {
  const signals: AbortSignal[] = []
  const writes: Array<VcsInfo | undefined> = []
  const refresh = createVcsRefresh({
    read: async (_, signal) => {
      signals.push(signal)
      throw new Error("Failed to fetch")
    },
    apply: (_, value) => writes.push(value),
  })
  try {
    const pending = refresh.load("/repo")
    await until(() => signals.length === 1)
    refresh.dispose()
    await pending
    expect(signals).toHaveLength(1)
    expect(signals[0].aborted).toBe(true)
    expect(writes).toEqual([])
  } finally {
    refresh.dispose()
  }
})
