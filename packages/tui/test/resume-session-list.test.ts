import { expect, test } from "bun:test"
import { createServer } from "node:http"
import { loadResumeSessions, loadResumeSessionTitle } from "../src-ink/claude-resume"

test("resume reads a bounded title page without loading the full Web transcript", async () => {
  const requests: Request[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      requests.push(request.clone())
      return Response.json({ data: [
        { type: "assistant", text: "Not the title" },
        { type: "user", text: "Internal notification", metadata: { taskNotification: true } },
        { type: "user", text: "hello" },
        { type: "user", text: "Fix Web session switching" },
      ], cursor: { next: "more-history" } })
    },
  })
  try {
    expect(await loadResumeSessionTitle({
      url: server.url.toString(), directory: "D:/CLI current", headers: { Authorization: "Bearer fixture-only" },
    }, "ses_title", new AbortController().signal)).toEqual({ firstPrompt: "Fix Web session switching" })
    expect(requests).toHaveLength(1)
    const url = new URL(requests[0]!.url)
    expect(url.pathname).toBe("/api/session/ses_title/message")
    expect(url.searchParams.get("limit")).toBe("20")
    expect(url.searchParams.get("order")).toBe("asc")
    expect(url.searchParams.has("cursor")).toBe(false)
    expect(requests[0]!.headers.get("authorization")).toBe("Bearer fixture-only")
    expect(url.searchParams.get("location[directory]")).toBe("D:/CLI current")
  } finally {
    await server.stop(true)
  }
})

test("resume scopes every metadata page and search to the current directory while preserving authentication", async () => {
  const requests: Array<{ path: string; directory: string | undefined; authenticated: boolean }> = []
  const server = createServer((request, response) => {
    requests.push({
      path: request.url ?? "",
      directory:
        typeof request.headers["x-stodex-directory"] === "string" ? request.headers["x-stodex-directory"] : undefined,
      authenticated: request.headers.authorization === "Bearer fixture-only",
    })
    const url = new URL(request.url ?? "/", "http://localhost")
    const first = !url.searchParams.has("cursor")
    response.writeHead(200, {
      "content-type": "application/json",
      ...(first ? { "x-next-cursor": "1000", "x-next-cursor-id": "ses_z" } : {}),
    })
    response.end(
      JSON.stringify([
        {
          id: first ? "ses_z" : "ses_a",
          title: first ? "Fresh Web" : "Older Web",
          directory: "D:/CLI current",
          fileSize: first ? 39_322 : 1_468_006,
          time: { created: 1, updated: 1000 },
        },
        { id: "ses_child", parentID: "ses_z", title: "Child", time: { created: 1, updated: 1000 } },
        { id: "ses_archived", title: "Archived", time: { created: 1, updated: 1000, archived: 1 } },
      ]),
    )
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Missing local fixture address")
  const input = {
    url: `http://127.0.0.1:${address.port}`,
    directory: "D:/CLI current",
    headers: { authorization: "Bearer fixture-only", "x-stodex-directory": "D:/stale other directory" },
  }
  try {
    const first = await loadResumeSessions(input, {}, new AbortController().signal)
    expect(first.sessions.map((session) => session.id)).toEqual(["ses_z"])
    expect(first.sessions[0]?.fileSize).toBe(39_322)
    expect(first.next).toEqual({ cursor: 1000, cursorID: "ses_z" })
    const second = await loadResumeSessions(
      input,
      { ...first.next, search: "任务 & older" },
      new AbortController().signal,
    )
    expect(second.sessions.map((session) => session.id)).toEqual(["ses_a"])
    expect(second.sessions[0]?.fileSize).toBe(1_468_006)
    expect(second.next).toBeUndefined()
    expect(requests).toHaveLength(2)
    expect(requests.every((request) => request.directory === undefined && request.authenticated)).toBe(true)
    const urls = requests.map((request) => new URL(request.path, input.url))
    expect(
      urls.every(
        (url) => url.pathname === "/experimental/session" && url.searchParams.get("directory") === input.directory,
      ),
    ).toBe(true)
    expect(urls[0]?.searchParams.get("roots")).toBe("true")
    expect(urls.every((url) => url.searchParams.get("hasConversation") === "true")).toBe(true)
    expect(urls[0]?.searchParams.get("limit")).toBe("100")
    expect(urls[1]?.searchParams.get("cursor")).toBe("1000")
    expect(urls[1]?.searchParams.get("cursorID")).toBe("ses_z")
    expect(urls[1]?.searchParams.get("search")).toBe("任务 & older")
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
      server.closeAllConnections()
    })
  }
})

test("resume keeps directory selection on separate callers and falls back to the CLI working directory", async () => {
  const directories: string[] = []
  const server = createServer((request, response) => {
    const directory = new URL(request.url ?? "/", "http://localhost").searchParams.get("directory") ?? ""
    directories.push(directory)
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify([{ id: directory, title: "Web task", directory, time: { created: 1, updated: 1 } }]))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Missing local fixture address")
  const url = `http://127.0.0.1:${address.port}`
  try {
    const first = await loadResumeSessions({ url, directory: "D:/repo/app" }, {}, new AbortController().signal)
    const second = await loadResumeSessions(
      { url, directory: "D:/repo/app-other" },
      { search: "Web task", cursor: 2, cursorID: "ses_last" },
      new AbortController().signal,
    )
    const fallback = await loadResumeSessions({ url }, {}, new AbortController().signal)
    expect(first.sessions.map((session) => session.directory)).toEqual(["D:/repo/app"])
    expect(second.sessions.map((session) => session.directory)).toEqual(["D:/repo/app-other"])
    expect(fallback.sessions.map((session) => session.directory)).toEqual([process.cwd()])
    expect(directories).toEqual(["D:/repo/app", "D:/repo/app-other", process.cwd()])
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
      server.closeAllConnections()
    })
  }
})

test("resume aborts a pending real metadata HTTP request", async () => {
  const received = Promise.withResolvers<void>()
  const server = createServer(() => received.resolve())
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Missing local fixture address")
  const controller = new AbortController()
  const result = loadResumeSessions({ url: `http://127.0.0.1:${address.port}` }, {}, controller.signal)
  try {
    await received.promise
    controller.abort()
    await expect(result).rejects.toBeDefined()
  } finally {
    controller.abort()
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
      server.closeAllConnections()
    })
  }
})
