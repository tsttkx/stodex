import { fetch } from "bun"
import { afterEach, expect, test } from "bun:test"
import { createStodexClient, type Session, type SessionMessage } from "@stodex-ai/sdk/v2/client"
import { loadSessionV2Page } from "./session-v2-history"

// HappyDOM replaces Response; Bun.serve requires Bun's native response constructor.
const NativeResponse = (await fetch("data:,")).constructor as typeof Response

const servers: ReturnType<typeof Bun.serve>[] = []
afterEach(() => servers.splice(0).forEach((server) => server.stop(true)))
const session: Session = {
  id: "ses_history",
  slug: "history",
  projectID: "project",
  directory: "/project",
  title: "History",
  version: "1",
  time: { created: 1, updated: 1 },
}

test("shared native history aborts both in-flight legacy and projected requests before paging", async () => {
  const reached = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const requests: string[] = []
  const client = serve(async (request) => {
    requests.push(new URL(request.url).pathname)
    if (requests.length === 2) reached.resolve()
    await release.promise
    return response(new URL(request.url).pathname.startsWith("/api/") ? { data: [], cursor: { next: "older" } } : [])
  })
  const controller = new AbortController()
  const failed = loadSessionV2Page(client, session, 200, undefined, controller.signal).then(
    () => false,
    () => true,
  )
  await reached.promise
  controller.abort()
  expect(await failed).toBe(true)
  release.resolve()
  expect(requests).toEqual(expect.arrayContaining(["/session/ses_history/message", "/api/session/ses_history/message"]))
  expect(requests).toHaveLength(2)
})

test("shared native history rejects a repeated native cursor instead of requesting indefinitely", async () => {
  const cursors: (string | null)[] = []
  const client = serve((request) => {
    const url = new URL(request.url)
    if (!url.pathname.startsWith("/api/")) return response([])
    cursors.push(url.searchParams.get("cursor"))
    return response({
      data: [{ type: "user", id: `msg_${cursors.length}`, text: "History", time: { created: cursors.length } }],
      cursor: { next: "repeated" },
    })
  })
  await expect(loadSessionV2Page(client, session, 200)).rejects.toThrow("cursor did not advance")
  expect(cursors).toEqual([null, "repeated"])
})

test.each([false, true])("viewport history returns the adjoining complete turn (split across pages: %s)", async (split) => {
  const prompt = { type: "user", id: "prompt", text: "Previous question", time: { created: 1 } }
  const reply = { type: "assistant", id: "reply", agent: "general", model: { providerID: "test", id: "test" },
    time: { created: 2 }, content: [{ type: "text", id: "answer", text: "Previous response" }] }
  const reads: { cursor: string | null; limit: string | null; promptLimit: string | null }[] = []
  const client = serve((request) => {
    const query = new URL(request.url).searchParams
    const cursor = query.get("cursor")
    reads.push({ cursor, limit: query.get("limit"), promptLimit: query.get("promptLimit") })
    if (cursor === "before-latest") return response({
      data: split ? [reply] : [reply, prompt], cursor: { next: split ? "before-reply" : "earlier" },
    })
    if (cursor === "before-reply") return response({ data: [prompt], cursor: { next: "earlier" } })
    return response({ data: [], cursor: {} })
  })
  const result = await loadSessionV2Page(client, session, 8, "projected=before-latest", undefined, "previous-turn")
  expect(reads).toEqual((split ? ["before-latest", "before-reply"] : ["before-latest"])
    .map(cursor => ({ cursor, limit: "8", promptLimit: "32" })))
  expect(result.items.map(item => item.info.id)).toEqual(["prompt", "reply"])
  expect(result.items[1].info).toMatchObject({ parentID: "prompt" })
  expect(result.cursor).toBe("projected=earlier")
})

test("viewport history preserves both cursors when legacy and native history coexist", async () => {
  const client = serve((request) => {
    const url = new URL(request.url)
    if (!url.pathname.startsWith("/api/"))
      return response([], { headers: { "x-next-cursor": "older-legacy" } })
    expect(url.searchParams.has("promptLimit")).toBe(false)
    return response({ data: Array.from({ length: 8 }, (_, index) => ({
      type: "user", id: `question_${8 - index}`, text: "Question", time: { created: 8 - index },
    })), cursor: { next: "older-native" } })
  })
  const result = await loadSessionV2Page(client, session, 8, "legacy=l&projected=p", undefined, "previous-turn")
  expect(result.items).toHaveLength(8)
  expect(result.cursor).toBe("legacy=older-legacy&projected=older-native")
})

test("prompt index keeps reply excerpts and partial revert boundaries without building tool previews", async () => {
  const records = [
    { type: "assistant", id: "reply", time: { created: 2 }, model: { providerID: "test", id: "test" }, agent: "general",
      content: [
        { id: "first", type: "text", text: "Visible start" },
        { id: "write", type: "tool", name: "write", time: { created: 2 }, state: { status: "pending", input: "" } },
        { id: "last", type: "text", text: "Later text" },
      ] },
    { type: "user", id: "question", text: "Show the file", time: { created: 1 } },
  ]
  const projections: (string | null)[] = []
  const client = serve((request) => {
    projections.push(new URL(request.url).searchParams.get("assistantContent"))
    return response({ data: records, cursor: {} })
  })
  const read = (current: Session, view: "transcript" | "prompt-index") =>
    loadSessionV2Page(client, current, 4, "projected=older", undefined, view)
  const full = await read(session, "transcript")
  const index = await read(session, "prompt-index")
  expect(index.items[0]).toEqual(full.items[0])
  expect(index.items[1].info).toEqual(full.items[1].info)
  expect(index.items[1].parts.map((part) => part.id)).toEqual(["first", "last"])
  const cut = await read({ ...session, revert: { messageID: "reply", partID: "write" } }, "prompt-index")
  expect(cut.items[1].parts).toEqual(full.items[1].parts)
  expect(cut.items[1].parts[1].id).toBe("write")
  expect(projections).toEqual([null, "text", null])
})

test("shared native history retains the legacy page when the native session does not exist", async () => {
  const client = serve((request) =>
    new URL(request.url).pathname.startsWith("/api/")
      ? response({ _tag: "SessionNotFoundError" }, { status: 404 })
      : response([
          {
            info: {
              id: "msg_legacy",
              sessionID: session.id,
              role: "user",
              time: { created: 1 },
              agent: "general",
              model: { providerID: "provider", modelID: "model" },
            },
            parts: [],
          },
        ]),
  )
  const result = await loadSessionV2Page(client, session, 200)
  expect(result.items.map((message) => message.info.id)).toEqual(["msg_legacy"])
  expect(result.cursor).toBeUndefined()
})

test.each(["compaction", "synthetic"] as const)(
  "native %s page boundaries include their preceding prompt across hidden control records",
  async (type) => {
    const boundary: SessionMessage = type === "compaction"
      ? { type, id: "boundary", reason: "manual", summary: "Remember 372", recent: "", time: { created: 3 } }
      : { type, id: "boundary", sessionID: session.id, text: "Memory saved", metadata: { memoryCommandOutput: true }, time: { created: 3 } }
    const cursors: (string | null)[] = []
    const client = serve((request) => {
      const url = new URL(request.url)
      if (!url.pathname.startsWith("/api/")) return response([])
      const cursor = url.searchParams.get("cursor")
      cursors.push(cursor)
      expect(url.searchParams.get("limit")).toBe("1")
      if (cursor === "prompt")
        return response({ data: [{ type: "user", id: "user", text: "Question", time: { created: 1 } }], cursor: {} })
      if (cursor === "control")
        return response({ data: [{ type: "system", id: "control", text: "Internal context", time: { created: 2 } }], cursor: { next: "prompt" } })
      return response({ data: [boundary], cursor: { next: "control" } })
    })
    const page = await loadSessionV2Page(client, session, 1)
    expect(cursors).toEqual([null, "control", "prompt"])
    expect(page.items.find((item) => item.info.id === "boundary")?.info).toMatchObject({ parentID: "user" })
  },
)

test.each(["synthetic", "shell"] as const)("native %s user boundaries do not load unrelated older turns", async (type) => {
  const boundary: SessionMessage = type === "synthetic"
    ? { type, id: "boundary", sessionID: session.id, text: "Question", metadata: { displayRole: "user" }, time: { created: 3 } }
    : { type, id: "boundary", callID: "shell", command: "echo hello", output: "hello", time: { created: 3 } }
  const cursors: (string | null)[] = []
  const client = serve((request) => {
    const url = new URL(request.url)
    if (!url.pathname.startsWith("/api/")) return response([])
    cursors.push(url.searchParams.get("cursor"))
    return response({ data: [boundary], cursor: { next: "older" } })
  })
  const page = await loadSessionV2Page(client, session, 1)
  expect(cursors).toEqual([null])
  expect(page.items[0].info.role).toBe("user")
  expect(page.cursor).toBe("projected=older")
})

test.each([undefined, "parent"])("a hidden workflow input cannot orphan its visible answer (parent: %s)", async (parentID) => {
  const saved = { type: "assistant", id: "answer", time: { created: 3 }, agent: "general",
    model: { providerID: "provider", id: "model" }, content: [] }
  const hidden = { type: "user", id: "msg_workflow_notification_1", time: { created: 2 }, text: "internal",
    metadata: { workflowNotification: true, taskNotification: true, workflowInteractionNotification: true,
      origin: { kind: "task-notification" } } }
  const client = serve((request) => {
    const url = new URL(request.url)
    if (!url.pathname.startsWith("/api/")) return response([])
    expect(url.searchParams.get("promptLimit")).toBe("32")
    return url.searchParams.has("cursor")
      ? response({ data: [{ type: "user", id: "prompt", text: "Question", time: { created: 1 } }], cursor: {} })
      : response({ data: [saved, hidden], cursor: { next: "older" } })
  })
  const result = await loadSessionV2Page(client, { ...session, parentID }, 2)
  expect(result.items.map((item) => item.info.id)).toEqual(["prompt", "answer"])
  expect(result.items[1].info).toMatchObject({ parentID: "prompt" })
})

test.each([undefined, "parent"])("older hosts retain the exact turn and older cursor (parent: %s)", async (parentID) => {
  const client = serve((request) => {
    const url = new URL(request.url)
    if (!url.pathname.startsWith("/api/")) return response([])
    const cursor = url.searchParams.get("cursor")
    const count = Number(url.searchParams.get("limit"))
    const start = Number(cursor ?? 0)
    const records = [
      { id: "final", type: "synthetic", time: { created: 4 }, text: "Final", sessionID: session.id },
      { id: "step", type: "synthetic", time: { created: 3 }, text: "Step", sessionID: session.id },
      { id: "question", type: "user", time: { created: 2 }, text: "Question" },
      { id: "older", type: "user", time: { created: 1 }, text: "Older" },
    ]
    return response({ data: records.slice(start, start + count), cursor: { next: String(start + count) } })
  })
  const page = await loadSessionV2Page(client, { ...session, parentID }, 2)
  expect(page.items.map((item) => item.info.id)).toEqual(["question", "step", "final"])
  expect(page.cursor).toBe("projected=3")
})

test("a head refresh ending at a queued workflow receipt includes the preceding visible reply", async () => {
  const notice = {
    type: "user", id: "msg_workflow_notification_run", time: { created: 2 },
    text: "<task-notification><task-id>run</task-id><status>completed</status><summary>Workflow completed</summary></task-notification>",
    metadata: { workflowNotification: true, taskNotification: true, origin: { kind: "task-notification" } },
  }
  const answer = { type: "assistant", id: "answer", time: { created: 3, completed: 4 }, agent: "general",
    model: { providerID: "provider", id: "model" }, content: [{ type: "text", text: "交付已完成" }] }
  const question = { type: "user", id: "question", text: "检查交付", time: { created: 1 } }
  const cursors: (string | null)[] = []
  const client = serve((request) => {
    const url = new URL(request.url)
    if (!url.pathname.startsWith("/api/")) return response([])
    const cursor = url.searchParams.get("cursor")
    cursors.push(cursor)
    return cursor
      ? response({ data: [answer, question], cursor: { next: "previous-turn" } })
      : response({ data: [notice], cursor: { next: "before-receipt" } })
  })
  const page = await loadSessionV2Page(client, session, 1)
  expect(cursors).toEqual([null, "before-receipt"])
  expect(page.items.map((item) => item.info.id)).toEqual(["question", notice.id, "answer"])
  expect(page.items.at(-1)?.info).toMatchObject({ parentID: "question" })
  expect(page.items.at(-1)?.parts).toContainEqual(expect.objectContaining({ type: "text", text: "交付已完成" }))
  expect(page.cursor).toBe("projected=previous-turn")
})

test.each([undefined, "parent"])("long latest turns use bounded prompt pages without loading older turns (parent: %s)", async (parentID) => {
  const records = [
    ...Array.from({ length: 45 }, (_, i) => ({
      type: "synthetic", id: `step_${i}`, sessionID: session.id, text: `Step ${i}`, time: { created: 50 - i },
    })),
    { type: "user", id: "question", text: "Question", time: { created: 2 } },
    { type: "user", id: "older", text: "Older turn", time: { created: 1 } },
  ]
  const cursors: number[] = []
  const client = serve((request) => {
    const url = new URL(request.url)
    if (!url.pathname.startsWith("/api/")) return response([])
    const start = Number(url.searchParams.get("cursor") ?? 0)
    cursors.push(start)
    expect(url.searchParams.get("promptLimit")).toBe("32")
    const end = Math.min(start + 32, 46)
    return response({ data: records.slice(start, end), cursor: { next: String(end) } })
  })
  const page = await loadSessionV2Page(client, { ...session, parentID }, 2)
  expect(cursors).toEqual([0, 32])
  expect(page.items).toHaveLength(46)
  expect(page.items[0].info.id).toBe("question")
  expect(page.items.slice(1).every((item) => item.info.role === "assistant" && item.info.parentID === "question")).toBe(true)
  expect(page.cursor).toBe("projected=46")
})

function serve(fetch: (request: Request) => Response | Promise<Response>) {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => (request.method === "OPTIONS" ? response(null) : fetch(request)),
  })
  servers.push(server)
  return createStodexClient({ baseUrl: server.url.toString() })
}

function response(data: unknown, init?: ResponseInit) {
  return NativeResponse.json(data, {
    ...init,
    headers: {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "*",
      "access-control-allow-methods": "GET, OPTIONS",
      "access-control-expose-headers": "x-next-cursor",
      ...init?.headers,
    },
  })
}
