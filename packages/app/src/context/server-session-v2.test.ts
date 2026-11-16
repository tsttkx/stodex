import { readPartText } from "@stodex-ai/session-ui/message-part-text"
import { afterEach, describe, expect, test } from "bun:test"
import { createServer } from "node:http"
import { once } from "node:events"
import { createStodexClient } from "@stodex-ai/sdk/v2/client"
import type { Session, SessionMessage } from "@stodex-ai/sdk/v2/client"
import { createServerSession } from "./server-session"
import { createRefreshQueue } from "./global-sync/queue"
import { sessionPermissionRequest } from "../pages/session/composer/session-request-tree"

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

const streamingAssistant = (text: string): SessionMessage => ({
  ...assistant,
  time: { created: 2 },
  content: [{ id: "stream", type: "text", text }],
})

const streamDelta = (offset: number, delta: string) => ({
  type: "session.next.text.delta",
  properties: { sessionID: "session", assistantMessageID: "msg_2", textID: "stream", timestamp: 3, offset, delta },
})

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
  test("the first open reads runner status independently without delaying history or rereading it on cache hits", async () => {
    const started = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<Response>()
    const fixture = await setup((request) => {
      if (new URL(request.url).pathname !== "/session/status") return
      started.resolve()
      return gate.promise
    })
    const loading = fixture.session.sync("session")
    await started.promise
    await loading
    expect(fixture.session.data.message.session).toEqual([])
    expect(fixture.session.data.session_working("session")).toBe(false)
    gate.resolve(Response.json({ session: { type: "busy" } }))
    await fixture.session.refreshStatus("session")
    expect(fixture.session.data.session_working("session")).toBe(true)
    const reads = fixture.requests.filter(path => path === "/session/status").length
    await fixture.session.sync("session")
    expect(fixture.requests.filter(path => path === "/session/status")).toHaveLength(reads)
  })
  test("status reconciliation repairs a missed CLI idle event and stays directory scoped", async () => {
    const fixture = await setup((request) => {
      if (new URL(request.url).pathname !== "/session/status") return
      expect(new URL(request.url).searchParams.get("directory")).toBe("/repo")
      return Response.json({})
    })
    fixture.session.remember({ ...info, id: "other", directory: "/other" })
    for (const sessionID of ["session", "other"])
      fixture.session.apply({
        type: "session.status",
        properties: { sessionID, status: { type: "busy" } },
      })
    await fixture.session.refreshStatus("session")
    expect(fixture.session.data.session_status.session.type).toBe("idle")
    expect(fixture.session.data.session_status.other.type).toBe("busy")
  })

  test("late idle snapshots cannot erase a new CLI provider step", async () => {
    const started = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<Response>()
    const fixture = await setup((request) => {
      if (new URL(request.url).pathname !== "/session/status") return
      started.resolve()
      return gate.promise
    })
    fixture.session.apply({ type: "session.status", properties: { sessionID: "session", status: { type: "busy" } } })
    const pending = fixture.session.refreshStatus("session")
    await started.promise
    fixture.session.apply({
      type: "session.next.step.started",
      properties: {
        sessionID: "session",
        assistantMessageID: "msg_new",
        timestamp: 10,
        agent: "general",
        model: { id: "model", providerID: "provider" },
      },
    })
    gate.resolve(Response.json({}))
    await pending
    expect(fixture.session.data.session_status.session.type).toBe("busy")
  })

  test.each(["busy", "retry"] as const)("status reconciliation preserves a runner that is still %s", async (type) => {
    const status = type === "busy" ? { type } : { type, attempt: 1, message: "Retrying", next: 100 }
    const fixture = await setup((request) =>
      new URL(request.url).pathname === "/session/status" ? Response.json({ session: status }) : undefined,
    )
    await fixture.session.refreshStatus("session")
    expect(fixture.session.data.session_status.session).toEqual(status)
  })

  test("failed status reads leave the current running state intact", async () => {
    const fixture = await setup((request) =>
      new URL(request.url).pathname === "/session/status" ? new Response("offline", { status: 503 }) : undefined,
    )
    fixture.session.apply({ type: "session.status", properties: { sessionID: "session", status: { type: "busy" } } })
    await expect(fixture.session.refreshStatus("session")).rejects.toBeDefined()
    expect(fixture.session.data.session_status.session.type).toBe("busy")
  })

  test.each(["native", "legacy"] as const)(
    "cold %s permissions restore the child's ancestry for the host dock",
    async (kind) => {
      const fixture = await setup((request) => {
        const path = new URL(request.url).pathname
        if (path === (kind === "native" ? "/api/permission/request" : "/permission")) {
          const item = { id: "cold-permission", sessionID: "child" }
          return Response.json(
            kind === "native"
              ? { data: [{ ...item, action: "bash", resources: ["git status"] }] }
              : [{ ...item, permission: "bash", patterns: ["git status"], metadata: {}, always: [] }],
          )
        }
        if (path === "/session/child") return Response.json({ ...info, id: "child", parentID: "intermediate" })
        if (path === "/session/intermediate") return Response.json({ ...info, id: "intermediate", parentID: "session" })
      })
      expect(fixture.session.data.info.child).toBeUndefined()
      await fixture.session.requests.load("/repo")
      expect(
        sessionPermissionRequest(
          Object.values(fixture.session.data.info).filter((item): item is Session => item !== undefined),
          fixture.session.data.permission,
          "session",
        )?.id,
      ).toBe("cold-permission")
      expect(
        sessionPermissionRequest(
          Object.values(fixture.session.data.info).filter((item): item is Session => item !== undefined),
          fixture.session.data.permission,
          "unrelated",
        ),
      ).toBeUndefined()
      expect(fixture.requests.filter((path) => path === "/session/intermediate")).toHaveLength(1)
    },
  )

  test("a late cold ancestry lookup does not overwrite a newer live parent or another server", async () => {
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<Response>()
    const fixture = await setup((request) => {
      const path = new URL(request.url).pathname
      if (path === "/api/permission/request")
        return Response.json({ data: [{ id: "cold", sessionID: "child", action: "bash", resources: ["git status"] }] })
      if (path === "/session/child") {
        started.resolve()
        return held.promise
      }
    })
    const other = await setup()
    const loading = fixture.session.requests.load("/repo")
    await started.promise
    fixture.session.remember({ ...info, id: "other-parent" })
    fixture.session.remember({ ...info, id: "child", parentID: "other-parent", title: "Live child" })
    held.resolve(Response.json({ ...info, id: "child", parentID: "session", title: "Stale child" }))
    await loading
    expect(fixture.session.data.info.child?.title).toBe("Live child")
    expect(
      sessionPermissionRequest(
        Object.values(fixture.session.data.info).filter((item): item is Session => item !== undefined),
        fixture.session.data.permission,
        "session",
      ),
    ).toBeUndefined()
    expect(
      sessionPermissionRequest(
        Object.values(fixture.session.data.info).filter((item): item is Session => item !== undefined),
        fixture.session.data.permission,
        "other-parent",
      )?.id,
    ).toBe("cold")
    expect(other.session.data.info.child).toBeUndefined()
    expect(other.session.data.permission.child).toBeUndefined()
  })

  test("a live parent change while another ancestor loads warms the newly selected lineage", async () => {
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<Response>()
    const fixture = await setup((request) => {
      const path = new URL(request.url).pathname
      if (path === "/api/permission/request")
        return Response.json({ data: [{ id: "moved-request", sessionID: "child", action: "bash", resources: [] }] })
      if (path === "/session/child") return Response.json({ ...info, id: "child", parentID: "old-parent" })
      if (path === "/session/old-parent") {
        started.resolve()
        return held.promise
      }
      if (path === "/session/new-parent") return Response.json({ ...info, id: "new-parent", parentID: "session" })
    })
    const loading = fixture.session.requests.load("/repo")
    await started.promise
    fixture.session.apply({
      type: "session.updated",
      properties: { info: { ...info, id: "child", parentID: "new-parent" } },
    })
    held.resolve(Response.json({ ...info, id: "old-parent" }))
    await loading
    expect(fixture.session.data.info.child?.parentID).toBe("new-parent")
    expect(fixture.session.data.info["new-parent"]?.parentID).toBe("session")
    expect(
      sessionPermissionRequest(
        Object.values(fixture.session.data.info).filter((item): item is Session => item !== undefined),
        fixture.session.data.permission,
        "session",
      )?.id,
    ).toBe("moved-request")
    expect(
      sessionPermissionRequest(
        Object.values(fixture.session.data.info).filter((item): item is Session => item !== undefined),
        fixture.session.data.permission,
        "old-parent",
      ),
    ).toBeUndefined()
  })

  test.each(["child", "intermediate"])(
    "a deleted %s is not restored by a late cold permission lookup",
    async (deletedID) => {
      const started = Promise.withResolvers<void>()
      const held = Promise.withResolvers<Response>()
      const fixture = await setup((request) => {
        const path = new URL(request.url).pathname
        if (path === "/api/permission/request")
          return Response.json({ data: [{ id: "deleted-request", sessionID: "child", action: "bash", resources: [] }] })
        if (path === "/session/child") return Response.json({ ...info, id: "child", parentID: "intermediate" })
        if (path === "/session/intermediate") {
          started.resolve()
          return held.promise
        }
      })
      const loading = fixture.session.requests.load("/repo")
      await started.promise
      fixture.session.apply({ type: "session.deleted", properties: { info: { ...info, id: deletedID } } })
      held.resolve(Response.json({ ...info, id: "intermediate", parentID: "session" }))
      await loading
      expect(fixture.session.data.info[deletedID]).toBeUndefined()
      expect(fixture.session.data.permission.child).toBeUndefined()
      expect(
        sessionPermissionRequest(
          Object.values(fixture.session.data.info).filter((item): item is Session => item !== undefined),
          fixture.session.data.permission,
          "session",
        ),
      ).toBeUndefined()
    },
  )

  test("reused native text and reasoning IDs isolate messages, sessions, updates and eviction", async () => {
    const makeMessage = (id: string, label: string): SessionMessage => ({
      ...assistant,
      id,
      time: { created: 2 },
      content: [
        { id: "txt-0", type: "text", text: `${label} answer` },
        { id: "reasoning-0", type: "reasoning", text: `${label} thought`, time: { created: 2 } },
      ],
    })
    const fixture = await setup((request) => {
      const path = new URL(request.url).pathname
      if (path === "/api/session/session/message")
        return Response.json({
          data: [makeMessage("msg_2", "First"), makeMessage("msg_3", "Second"), user],
          cursor: {},
        })
      if (path === "/api/session/other/message")
        return Response.json({ data: [makeMessage("msg_4", "Other")], cursor: {} })
      if (path === "/session/other/message") return Response.json([])
      if (path === "/session/other") return Response.json({ ...info, id: "other" })
    })
    fixture.session.remember({ ...info, id: "other" })
    await fixture.session.sync("session")
    await fixture.session.sync("other")
    const text = (messageID: string, id: string) => {
      const part = fixture.session.parts(messageID).find((value) => value.id === id)
      if (part?.type !== "text" && part?.type !== "reasoning") throw new Error("Missing native part")
      return readPartText(fixture.session.data.part_text_accum_delta, part)
    }
    const delta = (sessionID: string, messageID: string, partID: string, suffix: string) =>
      fixture.session.apply({
        type: "message.part.delta",
        properties: { sessionID, messageID, partID, field: "text", delta: suffix },
      })
    for (const partID of ["txt-0", "reasoning-0"]) {
      delta("session", "msg_2", partID, " first delta")
      delta("session", "msg_3", partID, " second delta")
      delta("other", "msg_4", partID, " other delta")
      const kind = partID === "txt-0" ? "answer" : "thought"
      expect(text("msg_2", partID)).toBe(`First ${kind} first delta`)
      expect(text("msg_3", partID)).toBe(`Second ${kind} second delta`)
      expect(text("msg_4", partID)).toBe(`Other ${kind} other delta`)
    }
    // An old HTTP prefix cannot mix either message's accumulated legacy suffix.
    await fixture.session.sync("session", { force: true })
    expect(text("msg_2", "txt-0")).toBe("First answer first delta")
    expect(text("msg_3", "txt-0")).toBe("Second answer second delta")
    fixture.session.apply({
      type: "message.part.removed",
      properties: { sessionID: "session", messageID: "msg_2", partID: "txt-0" },
    })
    expect(text("msg_3", "txt-0")).toBe("Second answer second delta")
    expect(text("msg_4", "txt-0")).toBe("Other answer other delta")
    fixture.session.apply({
      type: "message.part.updated",
      properties: {
        part: { ...fixture.session.parts("msg_3").find((part) => part.id === "txt-0")!, text: "Second canonical" },
      },
    })
    expect(text("msg_3", "txt-0")).toBe("Second canonical")
    expect(text("msg_4", "txt-0")).toBe("Other answer other delta")
    fixture.session.evict("session")
    expect(text("msg_4", "txt-0")).toBe("Other answer other delta")
    expect(text("msg_4", "reasoning-0")).toBe("Other thought other delta")
  })

  test("resumes exact UTF-16 positions from an active snapshot without duplicating overlapping live deltas", async () => {
    const fixture = await setup((request) =>
      new URL(request.url).pathname === "/api/session/session/message"
        ? Response.json({ data: [streamingAssistant("A😀"), user], cursor: {} })
        : undefined,
    )
    await fixture.session.sync("session")
    const reads = fixture.requests.length
    fixture.session.apply(streamDelta(0, "A😀"))
    fixture.session.apply(streamDelta(1, "😀Z"))
    fixture.session.apply(streamDelta(3, "Z"))
    fixture.session.apply(streamDelta(4, " tail"))
    expect(fixture.session.parts("msg_2")[0]).toMatchObject({ text: "A😀Z tail" })
    expect(fixture.requests.length).toBe(reads)
  })

  test("a slow older active snapshot cannot truncate positioned deltas already displayed", async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let held = false
    const fixture = await setup(async (request) => {
      if (new URL(request.url).pathname !== "/api/session/session/message") return
      if (held) {
        started.resolve()
        await release.promise
      }
      return Response.json({ data: [streamingAssistant("pre"), user], cursor: {} })
    })
    await fixture.session.sync("session")
    held = true
    const loading = fixture.session.sync("session", { force: true })
    await started.promise
    fixture.session.apply(streamDelta(3, "fix"))
    fixture.session.apply(streamDelta(6, "!"))
    release.resolve()
    await loading
    expect(fixture.session.parts("msg_2")[0]).toMatchObject({ text: "prefix!" })
  })

  test.each([false, true])(
    "first offset-zero delta hydrates message ownership while preserving later completion (%s)",
    async (completed) => {
      const started = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const refreshed = Promise.withResolvers<void>()
      let reads = 0
      const fixture = await setup(async (request) => {
        if (new URL(request.url).pathname !== "/api/session/session/message") return
        reads++
        if (reads > 1) refreshed.resolve()
        started.resolve()
        await release.promise
        return Response.json({ data: [streamingAssistant("prefix"), user], cursor: {} })
      })
      const loading = fixture.session.sync("session")
      await started.promise
      fixture.session.apply(streamDelta(0, "prefix!"))
      if (completed)
        fixture.session.apply({
          type: "session.next.text.ended",
          properties: {
            sessionID: "session",
            assistantMessageID: "msg_2",
            textID: "stream",
            timestamp: 9,
            text: "prefix!",
          },
        })
      if (completed)
        fixture.session.apply({
          type: "session.next.step.ended",
          properties: {
            sessionID: "session",
            assistantMessageID: "msg_2",
            timestamp: 10,
            finish: "stop",
            cost: 0.5,
            tokens: { input: 7, output: 3, reasoning: 2, cache: { read: 0, write: 0 } },
          },
        })
      release.resolve()
      await loading
      const message = fixture.session.data.message.session.find((item) => item.id === "msg_2")
      expect(message).toMatchObject({
        parentID: user.id,
        modelID: "model",
        providerID: "provider",
        agent: "general",
        time: { created: 2 },
      })
      expect(fixture.session.parts("msg_2")[0]).toMatchObject({ text: "prefix!" })
      if (completed) {
        expect(message).toMatchObject({
          time: { completed: 10 },
          finish: "stop",
          cost: 0.5,
          tokens: { input: 7, output: 3, reasoning: 2 },
        })
        await refreshed.promise
        await fixture.session.sync("session")
      }
      if (!completed) expect(fixture.requests.filter((path) => path === "/api/session/session/message")).toHaveLength(1)
    },
  )

  test("live deltas received before the first history response wait for its missing prefix", async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const refreshed = Promise.withResolvers<void>()
    let reads = 0
    const fixture = await setup(async (request) => {
      if (new URL(request.url).pathname !== "/api/session/session/message") return
      reads++
      if (reads > 1) refreshed.resolve()
      started.resolve()
      await release.promise
      return Response.json({ data: [streamingAssistant("prefix"), user], cursor: {} })
    })
    const loading = fixture.session.sync("session")
    await started.promise
    fixture.session.apply(streamDelta(6, "!"))
    fixture.session.apply(streamDelta(7, "suffix"))
    expect(fixture.session.parts("msg_2")[0]).toMatchObject({ text: "" })
    release.resolve()
    await loading
    expect(fixture.session.data.message.session.find((message) => message.id === "msg_2")).toMatchObject({
      parentID: user.id,
      modelID: "model",
      providerID: "provider",
      agent: "general",
      time: { created: 2 },
    })
    await refreshed.promise
    await fixture.session.sync("session")
    expect(fixture.session.parts("msg_2")[0]).toMatchObject({ text: "prefix!suffix" })
  })

  test("a missing prefix buffers out-of-order deltas and hydrates once before joining the exact offsets", async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let reads = 0
    const fixture = await setup(async (request) => {
      if (new URL(request.url).pathname !== "/api/session/session/message") return
      reads++
      if (reads > 1) {
        started.resolve()
        await release.promise
      }
      return Response.json({ data: [streamingAssistant(reads === 1 ? "pre" : "prefix"), user], cursor: {} })
    })
    await fixture.session.sync("session")
    fixture.session.apply(streamDelta(7, "later"))
    fixture.session.apply(streamDelta(6, "!"))
    await started.promise
    expect(fixture.session.parts("msg_2")[0]).toMatchObject({ text: "pre" })
    const loading = fixture.session.sync("session")
    release.resolve()
    await loading
    expect(fixture.session.parts("msg_2")[0]).toMatchObject({ text: "prefix!later" })
    expect(reads).toBe(2)
  })

  test("canonical completion wins over a longer provisional prefix and ignores late positioned deltas", async () => {
    let done = false
    const fixture = await setup((request) =>
      new URL(request.url).pathname === "/api/session/session/message"
        ? Response.json({
            data: [
              done
                ? { ...streamingAssistant("final"), time: { created: 2, completed: 4 }, finish: "stop" }
                : streamingAssistant("prefix"),
              user,
            ],
            cursor: {},
          })
        : undefined,
    )
    await fixture.session.sync("session")
    fixture.session.apply(streamDelta(6, " provisional"))
    done = true
    await fixture.session.sync("session", { force: true })
    fixture.session.apply(streamDelta(5, " stale"))
    expect(fixture.session.parts("msg_2")[0]).toMatchObject({ text: "final" })
  })

  test("Text.Ended remains canonical when an older active HTTP snapshot finishes afterwards", async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let held = false
    const fixture = await setup(async (request) => {
      if (new URL(request.url).pathname !== "/api/session/session/message") return
      if (held) {
        started.resolve()
        await release.promise
      }
      return Response.json({ data: [streamingAssistant("prefix"), user], cursor: {} })
    })
    await fixture.session.sync("session")
    held = true
    const loading = fixture.session.sync("session", { force: true })
    await started.promise
    fixture.session.apply(streamDelta(6, " provisional"))
    fixture.session.apply({
      type: "session.next.text.ended",
      properties: { sessionID: "session", assistantMessageID: "msg_2", textID: "stream", timestamp: 4, text: "final" },
    })
    release.resolve()
    await loading
    fixture.session.apply(streamDelta(5, " stale"))
    expect(fixture.session.parts("msg_2")[0]).toMatchObject({ text: "final", time: { end: 4 } })
  })

  test("positioned reasoning stays open and uses its own fragment offsets", async () => {
    const fixture = await setup((request) =>
      new URL(request.url).pathname === "/api/session/session/message"
        ? Response.json({
            data: [
              { ...streamingAssistant("answer"), content: [{ id: "stream", type: "reasoning", text: "think" }] },
              user,
            ],
            cursor: {},
          })
        : undefined,
    )
    await fixture.session.sync("session")
    fixture.session.apply({
      type: "session.next.reasoning.delta",
      properties: {
        sessionID: "session",
        assistantMessageID: "msg_2",
        reasoningID: "stream",
        timestamp: 3,
        offset: 0,
        delta: "thinking",
      },
    })
    expect(fixture.session.parts("msg_2")[0]).toMatchObject({ text: "thinking", time: { start: 2 } })
    expect(fixture.session.parts("msg_2")[0]).not.toHaveProperty("time.end")
  })

  test("identical message and fragment IDs on separate servers never share buffered stream state", async () => {
    const first = await setup((request) =>
      new URL(request.url).pathname === "/api/session/session/message"
        ? Response.json({ data: [streamingAssistant("first"), user], cursor: {} })
        : undefined,
    )
    const second = await setup((request) =>
      new URL(request.url).pathname === "/api/session/session/message"
        ? Response.json({ data: [streamingAssistant("other"), user], cursor: {} })
        : undefined,
    )
    await first.session.sync("session")
    await second.session.sync("session")
    first.session.apply(streamDelta(5, "-one"))
    second.session.apply(streamDelta(5, "-two"))
    expect(first.session.parts("msg_2")[0]).toMatchObject({ text: "first-one" })
    expect(second.session.parts("msg_2")[0]).toMatchObject({ text: "other-two" })
  })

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
        fixture.session.requests
          .load(directory)
          .catch((error: unknown) => {
            failures.push(error)
          })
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

  test.each(["clear", "dispose"] as const)(
    "%s aborts an uncached permission lookup without stale writes",
    async (action) => {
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
        if (action === "clear")
          expect(fixture.session.data.permission.child.map((item) => item.id)).toEqual(["current"])
        if (action === "dispose") expect(fixture.session.data.permission.child).toBeUndefined()
      } finally {
        stale.resolve(Response.json({ ...info, id: "child" }))
        fixture.session.requests.dispose()
      }
    },
  )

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

  test("SSE new-turn refresh preserves an older compact notice at the history page boundary", async () => {
    const history: SessionMessage[] = [
      user,
      assistant,
      { id: "msg_3", type: "compaction", reason: "manual", summary: "Remember marker 372", recent: "", time: { created: 4 } },
      { ...user, id: "msg_4", time: { created: 5 } },
      { ...assistant, id: "msg_5", time: { created: 6, completed: 7 } },
    ]
    const fixture = await setup((request) => {
      const url = new URL(request.url)
      if (url.pathname !== "/api/session/session/message") return
      const offset = Number(url.searchParams.get("cursor") ?? 0)
      const limit = Number(url.searchParams.get("limit"))
      const messages = history.toReversed().slice(offset, offset + limit)
      return Response.json({
        data: messages,
        cursor: offset + messages.length < history.length ? { next: String(offset + messages.length) } : {},
      })
    })
    await fixture.session.sync("session", { messageLimit: 5 })
    expect(fixture.session.data.message.session.find((message) => message.id === "msg_3")).toMatchObject({ parentID: "msg_1" })
    history.push(
      { ...user, id: "msg_6", time: { created: 8 } },
      { ...assistant, id: "msg_7", time: { created: 9, completed: 10 } },
    )
    fixture.session.apply({
      type: "session.next.prompted",
      properties: { sessionID: "session", messageID: "msg_6", timestamp: 8, prompt: { text: "Next question" } },
    })
    for (let attempt = 0; attempt < 200; attempt++) {
      if (
        fixture.session.data.message.session.some((message) => message.id === "msg_7") &&
        !fixture.session.history.loading("session")
      )
        break
      await Bun.sleep(5)
    }
    expect(fixture.session.data.message.session.find((message) => message.id === "msg_3")).toMatchObject({ parentID: "msg_1" })
    expect(fixture.session.parts("msg_3")).toEqual([
      { id: "msg_3:compaction", type: "compaction", sessionID: "session", messageID: "msg_3", auto: false },
    ])
    expect(fixture.session.data.message.session.find((message) => message.id === "msg_7")).toMatchObject({ parentID: "msg_6" })
    expect(fixture.session.data.message.session).toHaveLength(7)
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
    expect(fixture.session.data.permission.session[0].permission).toBe("edit")
    expect([...fixture.session.data.permission.session[0].patterns]).toEqual(["file.ts"])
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
