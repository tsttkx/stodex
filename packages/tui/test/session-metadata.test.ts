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

test("a failed full read cannot produce metadata that would erase fork context", async () => {
  const server = Bun.serve({ port: 0, fetch: () => new Response("unavailable", { status: 503 }) })
  try {
    const client = createOpencodeClient({ baseUrl: server.url.toString() })
    await expect(completeSessionMetadata(client, "ses_probe", { claudeTag: "new" })).rejects.toBeDefined()
  } finally {
    server.stop(true)
  }
})
