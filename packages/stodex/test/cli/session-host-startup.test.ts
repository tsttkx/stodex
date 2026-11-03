import { expect, test } from "bun:test"
import { SessionID } from "@stodex-ai/schema/session-id"
import { SessionHost } from "../../src/cli/session-host"

test.each([
  { name: "fresh session", status: 404, body: {}, directory: "launch" },
  { name: "stored placement", status: 200, body: { data: { location: { directory: "stored" } } }, directory: "stored" },
  { name: "metadata failure", status: 500, body: {}, directory: undefined },
  { name: "invalid metadata", status: 200, body: { data: {} }, directory: undefined },
  { name: "child", status: 200, body: { data: { location: { directory: "stored" }, parentID: "parent" } }, directory: undefined },
  ...["sessionWorktree", "taskIsolation", "staticWorkflow", "dynamicWorkflow"].map((key) => ({
    name: key,
    status: 200,
    body: { data: { location: { directory: "stored" }, metadata: { [key]: {} } } },
    directory: undefined,
  })),
])("startup preparation respects $name", async (fixture) => {
  const requests: { pathname: string; directory: string | null; authorization: string | null }[] = []
  const sessionID = SessionID.create()
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      const url = new URL(request.url)
      requests.push({ pathname: url.pathname, directory: url.searchParams.get("directory"), authorization: request.headers.get("authorization") })
      return url.pathname === `/api/session/${sessionID}`
        ? Response.json(fixture.body, { status: fixture.status })
        : Response.json({ providers: [], default: {} })
    },
  })
  try {
    await SessionHost.prepareStartup({ url: server.url.origin, sessionID, directory: "launch", headers: { Authorization: "Basic test" }, signal: AbortSignal.timeout(5000) })
    expect(requests).toEqual([
      { pathname: `/api/session/${sessionID}`, directory: null, authorization: "Basic test" },
      ...(fixture.directory ? [{ pathname: "/config/providers", directory: fixture.directory, authorization: "Basic test" }] : []),
    ])
    await expect(SessionHost.prepareStartup({ url: server.url.origin, sessionID, directory: "launch", headers: {}, signal: AbortSignal.abort() })).rejects.toThrow()
    expect(requests).toHaveLength(fixture.directory ? 2 : 1)
  } finally {
    await server.stop(true)
  }
})
