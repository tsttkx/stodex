import { expect, test } from "bun:test"
import { createOpencodeClient } from "@opencode-ai/sdk/v2"
import { completeSessionMetadata } from "../src-ink/session-metadata"

test("metadata edits recover omitted fork context through the real SDK", async () => {
  const transcript = { systemPrompt: "preserve", messages: [{ text: "child history" }] }
  const requests: string[] = []
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      requests.push(`${request.method} ${new URL(request.url).pathname}`)
      return Response.json({ metadata: { forkTranscript: transcript, claudeTag: "old" } })
    },
  })
  try {
    const client = createOpencodeClient({ baseUrl: server.url.toString() })
    expect(await completeSessionMetadata(client, "ses_probe", { permissionMode: "auto" })).toEqual({
      permissionMode: "auto", forkTranscript: transcript,
    })
    expect(await completeSessionMetadata(client, "ses_probe", { claudeColor: "blue" })).toEqual({
      claudeColor: "blue", forkTranscript: transcript,
    })
    expect(requests).toEqual(["GET /session/ses_probe", "GET /session/ses_probe"])
    const complete = { forkTranscript: transcript, claudeTag: "new" }
    expect(await completeSessionMetadata(client, "ses_probe", complete)).toBe(complete)
    expect(requests).toHaveLength(2)
  } finally {
    server.stop(true)
  }
})

test.each([{}, { forkTranscript: { querySource: "agent:builtin:explore" } }])("a failed full read cannot write metadata that would erase fork context: %j", async (metadata) => {
  const writes: unknown[] = []
  const server = Bun.serve({ port: 0, async fetch(request) {
    if (request.method === "PATCH") writes.push(await request.json())
    return new Response("unavailable", { status: 503 })
  } })
  try {
    const client = createOpencodeClient({ baseUrl: server.url.toString() })
    await expect(completeSessionMetadata(client, "ses_probe", { ...metadata, claudeTag: "new" })
      .then(complete => client.session.update({ sessionID: "ses_probe", metadata: complete }, { throwOnError: true }))).rejects.toBeDefined()
    expect(writes).toEqual([])
  } finally {
    server.stop(true)
  }
})

test.each(["present", "removed"])("lightweight querySource metadata is completed before saving when the fork is %s", async (scenario) => {
  const transcript = {
    querySource: "agent:builtin:explore", messages: [{ role: "user", content: [{ type: "text", text: "Inherited context" }] }],
    systemPrompt: [], userContext: {}, systemContext: {}, agent: "explore", promptCacheKey: "cache", contentReplacements: [],
  }
  const requests: string[] = []
  const writes: unknown[] = []
  const server = Bun.serve({ port: 0, async fetch(request) {
    requests.push(`${request.method} ${new URL(request.url).pathname}`)
    if (request.method === "PATCH") {
      writes.push(await request.json())
      return Response.json({})
    }
    return Response.json({ metadata: scenario === "present" ? { forkTranscript: transcript } : {} })
  } })
  try {
    const client = createOpencodeClient({ baseUrl: server.url.toString() })
    const partial = { forkTranscript: { querySource: "agent:builtin:explore" }, claudeTag: "new", permissionMode: "auto" }
    const complete = await completeSessionMetadata(client, "ses_probe", partial)
    await client.session.update({ sessionID: "ses_probe", metadata: complete }, { throwOnError: true })
    expect(requests).toEqual(["GET /session/ses_probe", "PATCH /session/ses_probe"])
    expect(writes).toEqual([{ metadata: {
      claudeTag: "new", permissionMode: "auto", ...(scenario === "present" ? { forkTranscript: transcript } : {}),
    } }])
    expect(partial.forkTranscript).toEqual({ querySource: "agent:builtin:explore" })
  } finally {
    server.stop(true)
  }
})

test("a complete empty inherited transcript does not trigger another read", async () => {
  const requests: string[] = []
  const server = Bun.serve({ port: 0, fetch(request) {
    requests.push(request.method)
    return Response.json({})
  } })
  try {
    const metadata = { forkTranscript: { querySource: "agent:builtin:explore", messages: [] }, claudeTag: "new" }
    expect(await completeSessionMetadata(createOpencodeClient({ baseUrl: server.url.toString() }), "ses_probe", metadata)).toBe(metadata)
    expect(requests).toEqual([])
  } finally {
    server.stop(true)
  }
})
