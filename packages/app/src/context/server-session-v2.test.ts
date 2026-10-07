import { afterEach, describe, expect, test } from "bun:test"
import { createServer } from "node:http"
import { once } from "node:events"
import { createStodexClient } from "@stodex-ai/sdk/v2/client"
import type { Session, SessionMessage } from "@stodex-ai/sdk/v2/client"
import { createServerSession } from "./server-session"
import { createRefreshQueue } from "./global-sync/queue"

const servers: ReturnType<typeof createServer>[] = []
afterEach(() =>
  servers.splice(0).forEach((server) => {
    server.closeAllConnections()
    server.close()
  }),
)
const info: Session = {
  id: "session",
  slug: "session",
  title: "Shared session",
  projectID: "project",
  directory: "/repo",
  version: "1",
  time: { created: 1, updated: 1 },
}
const user: SessionMessage = { id: "msg_1", type: "user", text: "CLI question", time: { created: 1 } }
const assistant: SessionMessage = {
  id: "msg_2",
  type: "assistant",
  agent: "general",
  model: { providerID: "provider", id: "model" },
  time: { created: 2, completed: 3 },
  content: [
    { id: "z-thought", type: "reasoning", text: "Check the file", time: { created: 2, completed: 2.5 } },
    {
      id: "a-tool",
      type: "tool",
      name: "read",
      time: { created: 2, completed: 3 },
      state: {
        status: "completed",
        input: { filePath: "README.md" },
        structured: {},
        content: [{ type: "text", text: "Read content" }],
      },
    },
    { id: "b-answer", type: "text", text: "Shared answer" },
  ],
}

async function setup(
  handler?: (request: Request) => Response | null | Promise<Response | null | undefined> | undefined,
) {
  const requests: string[] = []
  const respond = async (request: Request) => {
    const path = new URL(request.url).pathname
    requests.push(path)
    const result = await handler?.(request)
    if (result !== undefined) return result
    if (path === "/session/session") return Response.json(info)
    if (path === "/session/session/message") return Response.json([])
    if (path === "/api/session/session/message") return Response.json({ data: [], cursor: {} })
    if (path === "/permission" || path === "/question") return Response.json([])
    if (path === "/api/permission/request" || path === "/api/question/request") return Response.json({ data: [] })
    return Response.json({ data: true })
  }
  const server = createServer(async (request, response) => {
    response.setHeader("access-control-allow-origin", "*")
    response.setHeader("access-control-allow-methods", "GET, POST, OPTIONS")
    response.setHeader("access-control-allow-headers", "*")
    if (request.method === "OPTIONS") {
      response.writeHead(204)
      response.end()
      return
    }
    const body = await new Promise<string>((resolve) => {
      const chunks: string[] = []
      request.on("data", (chunk) => chunks.push(chunk.toString()))
      request.on("end", () => resolve(chunks.join("")))
    })
    const result = await respond(
      new Request(`http://127.0.0.1${request.url}`, { method: request.method, ...(body ? { body } : {}) }),
    )
    if (result === null) {
      request.socket.destroy()
      return
    }
    response.writeHead(result.status, Object.fromEntries(result.headers))
    response.end(await result.text())
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  servers.push(server)
  const session = createServerSession(
    createStodexClient({ baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}` }),
    { v2: true, retry: async (fn) => fn() },
  )
  session.remember(info)
  return { session, requests }
}

describe("shared V2 session projection", () => {
  test("a reconnect snapshot recovers an uncached permission session after one HTTP 503", async () => {
    const reads: string[] = []
    const failures: unknown[] = []
    const completed = Promise.withResolvers<void>()
    const fixture = await setup((request) => {
      const url = new URL(request.url)
      if (url.pathname === "/api/permission/request")
        return Response.json({
          data: [{ id: "child-launch", sessionID: "child", action: "workflow.start", resources: [] }],
        })
      if (url.pathname !== "/session/child") return
      reads.push(request.url)
      if (reads.length === 1) return Response.json({ message: "Temporarily unavailable" }, { status: 503 })
      return Response.json({ ...info, id: "child", parentID: "session" })
    })
    const queue = createRefreshQueue({
      paused: () => false,
      bootstrap: async () => {},
      bootstrapInstance: (directory) =>
        fixture.session.requests.load(directory).catch((error: unknown) => { failures.push(error) })
          .finally(() => completed.resolve()),
    })
    try {
      queue.push("/repo")
      await completed.promise
      expect(fixture.session.data.permission.child?.map((item) => item.id)).toEqual(["child-launch"])
      expect(reads).toHaveLength(2)
      expect(failures).toEqual([])
    } finally {
      queue.dispose()
    }
  })

  test.each([
    { status: 404, attempts: 1 },
    { status: 503, attempts: 3 },
    { status: 200, attempts: 1 },
  ])("uncached permission lookups preserve HTTP $status and bound retries", async ({ status, attempts }) => {
    const reads: string[] = []
    const fixture = await setup((request) => {
      const url = new URL(request.url)
      if (url.pathname === "/api/permission/request")
        return Response.json({
          data: [{ id: "child-launch", sessionID: "child", action: "workflow.start", resources: [] }],
        })
      if (url.pathname !== "/session/child") return
      reads.push(request.url)
      return Response.json(status === 200 ? null : { status, message: "Lookup failed" }, { status })
    })
    fixture.session.apply({
      type: "permission.v2.asked",
      properties: { id: "known", sessionID: "session", action: "edit", resources: [] },
    })
    if (status === 200)
      await expect(fixture.session.requests.load("/repo")).rejects.toThrow("Session response is missing data: child")
    if (status !== 200)
      await expect(fixture.session.requests.load("/repo")).rejects.toMatchObject({ status, message: "Lookup failed" })
    expect(reads).toHaveLength(attempts)
    expect(fixture.session.data.permission.child).toBeUndefined()
    expect(fixture.session.data.permission.session.map((item) => item.id)).toEqual(["known"])
  })

  test.each(["clear", "dispose"] as const)("%s aborts an uncached permission lookup without stale writes", async (action) => {
    const started = Promise.withResolvers<void>()
    const stale = Promise.withResolvers<Response>()
    const reads: string[] = []
    const fixture = await setup((request) => {
      const url = new URL(request.url)
      if (url.pathname === "/api/permission/request")
        return Response.json({
          data: [{ id: reads.length === 0 ? "stale" : "current", sessionID: "child", action: "edit", resources: [] }],
        })
      if (url.pathname !== "/session/child") return
      reads.push(request.url)
      if (reads.length !== 1) return Response.json({ ...info, id: "child" })
      started.resolve()
      return stale.promise
    })
    const old = fixture.session.requests.load("/repo")
    try {
      await started.promise
      if (action === "clear") fixture.session.requests.clear("/repo/")
      if (action === "dispose") fixture.session.requests.dispose()
      await old
      expect(fixture.session.data.permission.child).toBeUndefined()
      expect(fixture.session.data.info.child).toBeUndefined()
      await fixture.session.requests.load("/repo")
      stale.resolve(Response.json({ ...info, id: "child" }))
      expect(reads).toHaveLength(action === "clear" ? 2 : 1)
      if (action === "clear") expect(fixture.session.data.permission.child.map((item) => item.id)).toEqual(["current"])
      if (action === "dispose") expect(fixture.session.data.permission.child).toBeUndefined()
    } finally {
      stale.resolve(Response.json({ ...info, id: "child" }))
      fixture.session.requests.dispose()
    }
  })

  test("a permission answered during its uncached session lookup retry stays answered", async () => {
    const failed = Promise.withResolvers<void>()
    const reads: string[] = []
    const fixture = await setup((request) => {
      const url = new URL(request.url)
      if (url.pathname === "/api/permission/request")
        return Response.json({
          data: [{ id: "answered-child", sessionID: "child", action: "workflow.start", resources: [] }],
        })
      if (url.pathname !== "/session/child") return
      reads.push(request.url)
      if (reads.length !== 1) return Response.json({ ...info, id: "child" })
      failed.resolve()
      return Response.json({ message: "Temporarily unavailable" }, { status: 503 })
    })
    const load = fixture.session.requests.load("/repo")
    await failed.promise
    fixture.session.apply({
      type: "permission.v2.replied",
      properties: { sessionID: "child", requestID: "answered-child", reply: "once" },
    })
    await load
    // The live reply also resolves its previously unseen session independently.
    expect(reads).toHaveLength(3)
    expect(fixture.session.data.permission.child).toEqual([])
  })

  test("a dropped snapshot connection recovers through the real SDK without a Response", async () => {
    const reads: string[] = []
    const fixture = await setup((request) => {
      if (new URL(request.url).pathname !== "/api/permission/request") return
      reads.push(request.url)
      if (reads.length === 1) return null
      return Response.json({
        data: [{ id: "reconnected", sessionID: "session", action: "workflow.start", resources: [] }],
      })
    })
    await fixture.session.requests.load("/repo")
    expect(reads).toHaveLength(2)
    expect(fixture.session.data.permission.session.map((item) => item.id)).toEqual(["reconnected"])
  })

  test.each([
    { status: 401, attempts: 1 },
    { status: 503, attempts: 3 },
  ])(
    "permission snapshots bound retries for HTTP $status and retain known pending requests",
    async ({ status, attempts }) => {
      const reads: string[] = []
      const fixture = await setup((request) => {
        if (new URL(request.url).pathname !== "/api/permission/request") return
        reads.push(request.url)
        return Response.json({ _tag: "SnapshotFailure", status }, { status })
      })
      fixture.session.apply({
        type: "permission.v2.asked",
        properties: {
          id: "known",
          sessionID: "session",
          action: "workflow.start",
          resources: [],
        },
      })
      await expect(fixture.session.requests.load("/repo")).rejects.toMatchObject({ status })
      expect(reads).toHaveLength(attempts)
      expect(fixture.session.data.permission.session.map((item) => item.id)).toEqual(["known"])
    },
  )

  test("a replaced directory snapshot cannot overwrite its newer owner", async () => {
    const started = Promise.withResolvers<void>()
    const stale = Promise.withResolvers<Response>()
    const reads: string[] = []
    const fixture = await setup((request) => {
      if (new URL(request.url).pathname !== "/api/permission/request") return
      reads.push(request.url)
      if (reads.length === 1) {
        started.resolve()
        return stale.promise
      }
      return Response.json({ data: [{ id: "current", sessionID: "session", action: "workflow.start", resources: [] }] })
    })
    const old = fixture.session.requests.load("/repo")
    await started.promise
    expect(fixture.session.requests.load("/repo/")).toBe(old)
    fixture.session.requests.clear("/repo/")
    try {
      await fixture.session.requests.load("/repo")
      stale.resolve(Response.json({ data: [{ id: "stale", sessionID: "session", action: "edit", resources: [] }] }))
      await old
      expect(fixture.session.data.permission.session.map((item) => item.id)).toEqual(["current"])
      expect(reads).toHaveLength(2)
      fixture.session.requests.dispose()
      await fixture.session.requests.load("/repo")
      expect(reads).toHaveLength(2)
    } finally {
      stale.resolve(Response.json({ data: [] }))
      fixture.session.requests.dispose()
    }
  })

  test("an approval answered during snapshot retry is not resurrected", async () => {
    const failed = Promise.withResolvers<void>()
    const reads: string[] = []
    const fixture = await setup((request) => {
      if (new URL(request.url).pathname !== "/api/permission/request") return
      reads.push(request.url)
      if (reads.length === 1) {
        failed.resolve()
        return Response.json({ _tag: "SnapshotFailure" }, { status: 503 })
      }
      return Response.json({
        data: [{ id: "answered", sessionID: "session", action: "workflow.start", resources: [] }],
      })
    })
    const load = fixture.session.requests.load("/repo")
    await failed.promise
    fixture.session.apply({
      type: "permission.v2.replied",
      properties: {
        sessionID: "session",
        requestID: "answered",
        reply: "once",
      },
    })
    await load
    expect(reads).toHaveLength(2)
    expect(fixture.session.data.permission.session).toEqual([])
  })

  test("a reconnect refresh recovers a temporarily unavailable workflow permission snapshot", async () => {
    const attempts: string[] = []
    const failures: unknown[] = []
    const completed = Promise.withResolvers<void>()
    const fixture = await setup((request) => {
      if (new URL(request.url).pathname !== "/api/permission/request") return
      attempts.push(request.url)
      if (attempts.length === 1)
        return Response.json(
          { _tag: "ServiceUnavailable", message: "Snapshot temporarily unavailable" },
          { status: 503 },
        )
      return Response.json({
        data: [
          { id: "workflow-launch", sessionID: "session", action: "workflow.start", resources: ["review-project"] },
        ],
      })
    })
    const queue = createRefreshQueue({
      paused: () => false,
      bootstrap: async () => {},
      bootstrapInstance: (directory) =>
        fixture.session.requests
          .load(directory)
          .catch((error: unknown) => {
            failures.push(error)
          })
          .finally(() => completed.resolve()),
    })
    try {
      // server.connected schedules the existing directory bootstrap queue.
      queue.push("/repo")
      await completed.promise
      expect(fixture.session.data.permission.session).toEqual([
        {
          id: "workflow-launch",
          sessionID: "session",
          permission: "workflow.start",
          patterns: ["review-project"],
          metadata: {},
          always: [],
        },
      ])
      expect(attempts).toHaveLength(2)
      expect(failures).toEqual([])
    } finally {
      queue.dispose()
    }
  })

  test.each(["local command", "CLI conversation"])("refreshes an empty session after its first %s", async (kind) => {
    const messages: SessionMessage[] = []
    const limits: number[] = []
    const fixture = await setup((request) => {
      const url = new URL(request.url)
      if (url.pathname !== "/api/session/session/message") return
      const limit = Number(url.searchParams.get("limit"))
      limits.push(limit)
      if (limit < 1)
        return Response.json({ _tag: "InvalidRequestError", message: "limit must be >= 1" }, { status: 400 })
      return Response.json({ data: messages.toReversed(), cursor: {} })
    })
    await fixture.session.sync("session")
    expect(fixture.session.data.message.session).toEqual([])
    messages.push(
      ...(kind === "CLI conversation"
        ? [user, assistant]
        : [
            {
              id: "msg_1",
              sessionID: info.id,
              type: "synthetic" as const,
              text: "/skills",
              time: { created: 1 },
              metadata: {
                modelVisible: false,
                localCommandOutput: true,
                memoryCommandOutput: true,
                displayRole: "user",
                parentID: "msg_1",
              },
            },
            {
              id: "msg_2",
              sessionID: info.id,
              type: "synthetic" as const,
              text: "Skills 4 skills",
              time: { created: 1 },
              metadata: {
                modelVisible: false,
                localCommandOutput: true,
                memoryCommandOutput: true,
                displayRole: "assistant",
                parentID: "msg_1",
              },
            },
          ]),
    )
    await fixture.session.sync("session", { force: true })
    expect(limits).toEqual([2, 2])
    expect(fixture.session.data.message.session.map((item) => item.role)).toEqual(["user", "assistant"])
    expect(fixture.session.data.message.session[1]).toMatchObject({ parentID: "msg_1" })
    expect(
      fixture.session
        .parts("msg_2")
        .some(
          (part) =>
            part.type === "text" && part.text === (kind === "local command" ? "Skills 4 skills" : "Shared answer"),
        ),
    ).toBe(true)
  })

  test("backfills the oldest turn when a page already contains a newer user", async () => {
    const limits: number[] = []
    const fixture = await setup((request) => {
      const url = new URL(request.url)
      if (url.pathname !== "/api/session/session/message") return
      limits.push(Number(url.searchParams.get("limit")))
      if (url.searchParams.has("cursor")) return Response.json({ data: [user], cursor: {} })
      return Response.json({
        data: [
          { ...assistant, id: "msg_4", time: { created: 4 } },
          { ...user, id: "msg_3", time: { created: 3 } },
          assistant,
        ],
        cursor: { next: "older" },
      })
    })
    await fixture.session.sync("session", { messageLimit: 3 })
    expect(limits).toEqual([3, 1])
    expect(fixture.session.data.message.session.find((item) => item.id === "msg_2")).toMatchObject({
      parentID: "msg_1",
    })
    expect(fixture.session.data.message.session.find((item) => item.id === "msg_4")).toMatchObject({
      parentID: "msg_3",
    })
  })

  test("caps each V2 HTTP page at 200 while restoring a larger loaded window", async () => {
    const limits: number[] = []
    const fixture = await setup((request) => {
      const url = new URL(request.url)
      if (url.pathname !== "/api/session/session/message") return
      const limit = Number(url.searchParams.get("limit"))
      limits.push(limit)
      if (limit > 200) return Response.json({ error: "limit must be <= 200" }, { status: 400 })
      const offset = Number(url.searchParams.get("cursor") ?? 0)
      const count = Math.min(limit, 240 - offset)
      return Response.json({
        data: Array.from({ length: count }, (_, index) => ({
          ...user,
          id: `msg_${240 - offset - index}`,
          time: { created: 240 - offset - index },
        })),
        cursor: offset + count < 240 ? { next: String(offset + count) } : {},
      })
    })
    await fixture.session.sync("session", { messageLimit: 240 })
    expect(limits).toEqual([200, 40])
    expect(fixture.session.data.message.session).toHaveLength(240)
    await fixture.session.sync("session", { force: true })
    expect(limits).toEqual([200, 40, 200, 40])
    expect(fixture.session.data.message.session).toHaveLength(240)
  })
  test("keeps legacy-only sessions readable before the runtime adopts them", async () => {
    const fixture = await setup((request) => {
      const path = new URL(request.url).pathname
      if (path === "/api/session/session/message")
        return Response.json({ _tag: "SessionNotFoundError", sessionID: "session" }, { status: 404 })
      if (path === "/session/session/message")
        return Response.json([
          {
            info: {
              id: "legacy",
              sessionID: "session",
              role: "user",
              time: { created: 1 },
              agent: "general",
              model: { providerID: "provider", modelID: "model" },
            },
            parts: [],
          },
        ])
    })
    await fixture.session.sync("session")
    expect(fixture.session.data.message.session.map((item) => item.id)).toEqual(["legacy"])
  })
  test("merges both history stores once and continues their independent cursors", async () => {
    const fixture = await setup((request) => {
      const url = new URL(request.url)
      if (url.pathname === "/api/session/session/message") {
        if (url.searchParams.has("cursor"))
          return Response.json({ data: [{ ...user, id: "msg_0", text: "Older V2", time: { created: 0 } }], cursor: {} })
        return Response.json({ data: [assistant, user], cursor: { next: "projected-older" } })
      }
      if (url.pathname === "/session/session/message") {
        const id = url.searchParams.has("before") ? "msg_old" : "msg_1"
        return Response.json(
          [
            {
              info: {
                id,
                sessionID: "session",
                role: "user",
                time: { created: -1 },
                agent: "general",
                model: { providerID: "provider", modelID: "model" },
              },
              parts: [],
            },
          ],
          url.searchParams.has("before")
            ? undefined
            : { headers: { "x-next-cursor": "legacy-older", "access-control-expose-headers": "x-next-cursor" } },
        )
      }
    })
    await fixture.session.sync("session")
    expect(fixture.session.data.message.session.map((item) => item.id)).toEqual(["msg_1", "msg_2"])
    expect(fixture.session.history.more("session")).toBe(true)
    await fixture.session.history.loadMore("session")
    expect(fixture.session.data.message.session.map((item) => item.id)).toEqual(["msg_0", "msg_1", "msg_2", "msg_old"])
    expect(fixture.session.history.more("session")).toBe(false)
  })

  test("replaces optimistic text with canonical IDs and restores attached file names", async () => {
    const fixture = await setup((request) =>
      new URL(request.url).pathname === "/api/session/session/message"
        ? Response.json({
            data: [{ ...user, files: [{ mime: "text/plain", name: "note.txt", uri: "file:///repo/note.txt" }] }],
            cursor: {},
          })
        : undefined,
    )
    fixture.session.optimistic.add({
      sessionID: "session",
      message: {
        id: "msg_1",
        sessionID: "session",
        role: "user",
        time: { created: 1 },
        agent: "general",
        model: { providerID: "provider", modelID: "model" },
      },
      parts: [{ id: "old_optimistic", messageID: "msg_1", sessionID: "session", type: "text", text: "CLI question" }],
    })
    await fixture.session.sync("session", { force: true })
    expect(fixture.session.parts("msg_1").map((part) => part.id)).toEqual(["msg_1:text", "msg_1:file:0"])
    expect(fixture.session.parts("msg_1")[1]).toMatchObject({
      type: "file",
      filename: "note.txt",
      url: "file:///repo/note.txt",
    })
  })

  test("loads CLI history and preserves tool/reasoning order and turn parent", async () => {
    const fixture = await setup((request) =>
      new URL(request.url).pathname === "/api/session/session/message"
        ? Response.json({ data: [assistant, user], cursor: {} })
        : undefined,
    )
    await fixture.session.sync("session")
    expect(fixture.session.data.message.session.map((item) => item.id)).toEqual(["msg_1", "msg_2"])
    expect(fixture.session.data.message.session[1]).toMatchObject({ parentID: "msg_1", role: "assistant" })
    expect(fixture.session.parts("msg_2").map((part) => part.id)).toEqual(["z-thought", "a-tool", "b-answer"])
    expect(fixture.session.parts("msg_2")[0]).toMatchObject({ text: "Check the file", time: { start: 2, end: 2.5 } })
    expect(fixture.session.parts("msg_2")[1]).toMatchObject({ state: { output: "Read content" } })
  })

  test("streams CLI reasoning/text exactly once without per-token history reads", async () => {
    const fixture = await setup()
    fixture.session.apply({
      type: "session.next.step.started",
      properties: {
        sessionID: "session",
        assistantMessageID: "msg_2",
        timestamp: 2,
        agent: "general",
        model: { providerID: "provider", id: "model" },
      },
    })
    fixture.session.apply({
      type: "session.next.reasoning.started",
      properties: { sessionID: "session", assistantMessageID: "msg_2", reasoningID: "z", timestamp: 2 },
    })
    fixture.session.apply({
      id: "evt_1",
      type: "session.next.reasoning.delta",
      properties: { sessionID: "session", assistantMessageID: "msg_2", reasoningID: "z", timestamp: 2, delta: "Think" },
    })
    fixture.session.apply({
      id: "evt_1",
      type: "session.next.reasoning.delta",
      properties: { sessionID: "session", assistantMessageID: "msg_2", reasoningID: "z", timestamp: 2, delta: "Think" },
    })
    fixture.session.apply({
      type: "session.next.reasoning.ended",
      properties: {
        sessionID: "session",
        assistantMessageID: "msg_2",
        reasoningID: "z",
        timestamp: 3,
        text: "Thought",
      },
    })
    fixture.session.apply({
      type: "session.next.text.delta",
      properties: { sessionID: "session", assistantMessageID: "msg_2", textID: "a", timestamp: 3, delta: "Answer" },
    })
    expect(fixture.session.parts("msg_2").map((part) => ("text" in part ? part.text : ""))).toEqual([
      "Thought",
      "Answer",
    ])
    expect(fixture.requests).toEqual([])
  })

  test("routes V2 approvals and questions to the same session and clears local requests", async () => {
    const bodies: unknown[] = []
    const fixture = await setup(async (request) => {
      if (request.method === "POST") bodies.push(await request.json())
      return undefined
    })
    fixture.session.apply({
      type: "permission.v2.asked",
      properties: { id: "permission", sessionID: "session", action: "edit", resources: ["file.ts"] },
    })
    fixture.session.apply({
      type: "question.v2.asked",
      properties: {
        id: "question",
        sessionID: "session",
        questions: [{ question: "Choose", header: "Choice", options: [{ label: "One", description: "First" }] }],
      },
    })
    expect(fixture.session.data.permission.session[0]).toMatchObject({ permission: "edit", patterns: ["file.ts"] })
    await fixture.session.requests.permission("session", "permission", "once")
    await fixture.session.requests.question("session", "question", [["One"]])
    expect(fixture.requests).toEqual([
      "/api/session/session/permission/permission/reply",
      "/api/session/session/question/question/reply",
    ])
    expect(bodies).toEqual([{ reply: "once" }, { answers: [["One"]] }])
    expect(fixture.session.data.permission.session).toEqual([])
    expect(fixture.session.data.question.session).toEqual([])
  })

  test("does not resurrect approval answered while its reconnect snapshot is in flight", async () => {
    const started = Promise.withResolvers<void>()
    const response = Promise.withResolvers<Response>()
    const fixture = await setup((request) => {
      if (new URL(request.url).pathname !== "/api/permission/request") return
      started.resolve()
      return response.promise
    })
    const loading = fixture.session.requests.load("/repo")
    await started.promise
    fixture.session.apply({
      type: "permission.v2.replied",
      properties: { sessionID: "session", requestID: "permission", reply: "once" },
    })
    response.resolve(
      Response.json({ data: [{ id: "permission", sessionID: "session", action: "edit", resources: ["file.ts"] }] }),
    )
    await loading
    expect(fixture.session.data.permission.session).toEqual([])
  })
})
