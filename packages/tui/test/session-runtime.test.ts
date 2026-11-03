import { expect, test } from "bun:test"
import { createStodexClient } from "@stodex-ai/sdk/v2"
import { createSessionRuntime } from "../src-ink/session-runtime"

test("adopted pending runtime holds open and exit until its original acknowledgement", async () => {
  const opening = Promise.withResolvers<void>()
  const requests: string[] = []
  const released: string[] = []
  const server = Bun.serve({ port: 0, fetch(request) {
    requests.push(new URL(request.url).pathname)
    return new Response(null, { status: 204 })
  } })
  try {
    const runtime = createSessionRuntime(createStodexClient({ baseUrl: server.url.toString() }), async id => { released.push(id) })
    runtime.adopt("ses_starting", opening.promise)
    const pending = runtime.open("ses_starting")
    expect(runtime.open("ses_starting")).toBe(pending)
    const closed = runtime.close()
    await Promise.resolve()
    expect(requests).toEqual([])
    expect(released).toEqual([])
    opening.resolve()
    await Promise.all([pending, closed])
    expect(requests).toEqual([])
    expect(released).toEqual(["ses_starting"])
  } finally {
    opening.resolve()
    await server.stop(true)
  }
})

test("a rejected adopted runtime can reopen without repeating a successful open", async () => {
  const opening = Promise.withResolvers<void>()
  const requests: string[] = []
  const server = Bun.serve({ port: 0, fetch(request) {
    requests.push(new URL(request.url).pathname)
    return new Response(null, { status: 204 })
  } })
  try {
    const runtime = createSessionRuntime(createStodexClient({ baseUrl: server.url.toString() }))
    runtime.adopt("ses_retry", opening.promise)
    const pending = runtime.open("ses_retry")
    opening.reject(new Error("Runtime initialization failed"))
    await expect(pending).rejects.toThrow("Runtime initialization failed")
    await runtime.close()
    expect(requests).toEqual([])
    await Promise.all([runtime.open("ses_retry"), runtime.open("ses_retry")])
    await runtime.close()
    expect(requests).toEqual(["/api/session/ses_retry/runtime/open", "/api/session/ses_retry/runtime/close"])
  } finally {
    opening.resolve()
    await server.stop(true)
  }
})

test.each([true, false])("exit during a failed adopted open settles and retires only the hosted lease: %s", async hosted => {
  const opening = Promise.withResolvers<void>()
  const requests: string[] = []
  const released: string[] = []
  const server = Bun.serve({ port: 0, fetch(request) {
    requests.push(new URL(request.url).pathname)
    return new Response(null, { status: 204 })
  } })
  try {
    const runtime = createSessionRuntime(createStodexClient({ baseUrl: server.url.toString() }),
      hosted ? async id => { released.push(id) } : undefined)
    runtime.adopt("ses_failed_exit", opening.promise)
    const closing = runtime.close()
    expect(released).toEqual([])
    opening.reject(new Error("Open failed while exiting"))
    await closing
    expect(requests).toEqual([])
    expect(released).toEqual(hosted ? ["ses_failed_exit"] : [])
    await runtime.close()
    expect(released).toHaveLength(hosted ? 1 : 0)
  } finally {
    opening.resolve()
    await server.stop(true)
  }
})

test("prepared runtime is adopted without reopening and still participates in exit", async () => {
  const requests: string[] = []
  const server = Bun.serve({ port: 0, fetch(request) {
    requests.push(new URL(request.url).pathname)
    return new Response(null, { status: 204 })
  } })
  try {
    const runtime = createSessionRuntime(createStodexClient({ baseUrl: server.url.toString() }))
    runtime.adopt("ses_prepared")
    runtime.adopt("ses_prepared")
    await runtime.open("ses_prepared")
    expect(requests).toEqual([])
    await runtime.close()
    expect(requests).toEqual(["/api/session/ses_prepared/runtime/close"])
    await runtime.open("ses_prepared")
    expect(requests.at(-1)).toBe("/api/session/ses_prepared/runtime/open")
  } finally {
    server.stop(true)
  }
})

test.each(["opened", "adopted"])("hosted %s runtime exit delegates lease retirement without directly closing the shared runtime", async (source) => {
  const closing = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const requests: string[] = []
  const releases: string[] = []
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      requests.push(new URL(request.url).pathname)
      return new Response(null, { status: 204 })
    },
  })
  try {
    const runtime = createSessionRuntime(
      createStodexClient({ baseUrl: server.url.toString() }),
      async (sessionID) => {
        releases.push(sessionID)
        entered.resolve()
        await closing.promise
        if (releases.length === 1) throw new Error("Last attachment still settling")
      },
    )
    if (source === "adopted") runtime.adopt("ses_shared")
    if (source === "opened") await runtime.open("ses_shared")
    const pending = runtime.close()
    const failed = pending.catch((error: unknown) => error)
    expect(runtime.close()).toBe(pending)
    await entered.promise
    expect(() => runtime.adopt("ses_other")).toThrow("Session runtime is closing")
    expect(requests).toEqual(source === "opened" ? ["/api/session/ses_shared/runtime/open"] : [])
    closing.resolve()
    expect(await failed).toMatchObject({ message: "Last attachment still settling" })
    await runtime.close()
    await runtime.close()
    expect(releases).toEqual(["ses_shared", "ses_shared"])
    expect(requests).toEqual(source === "opened" ? ["/api/session/ses_shared/runtime/open"] : [])
  } finally {
    closing.resolve()
    await server.stop(true)
  }
})

test("runtime SDK coalesces open requests and close waits for both server acknowledgements", async () => {
  const opening = Promise.withResolvers<void>()
  const openStarted = Promise.withResolvers<void>()
  const closing = Promise.withResolvers<void>()
  const closeStarted = Promise.withResolvers<void>()
  const requests: string[] = []
  const closed: boolean[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const pathname = new URL(request.url).pathname
      requests.push(`${request.method} ${pathname}`)
      if (pathname.endsWith("/open")) {
        openStarted.resolve()
        await opening.promise
      }
      if (pathname.endsWith("/close")) {
        closeStarted.resolve()
        await closing.promise
      }
      return new Response(null, { status: 204 })
    },
  })
  try {
    const runtime = createSessionRuntime(createStodexClient({ baseUrl: server.url.toString() }))
    const first = runtime.open("ses_runtime")
    expect(runtime.open("ses_runtime")).toBe(first)
    await openStarted.promise
    const close = runtime.close().then(() => {
      closed.push(true)
    })
    expect(requests).toEqual(["POST /api/session/ses_runtime/runtime/open"])
    expect(closed).toEqual([])
    opening.resolve()
    await closeStarted.promise
    expect(closed).toEqual([])
    expect(requests).toEqual([
      "POST /api/session/ses_runtime/runtime/open",
      "POST /api/session/ses_runtime/runtime/close",
    ])
    closing.resolve()
    await close
    expect(closed).toEqual([true])
    await runtime.close()
    expect(requests).toHaveLength(2)
  } finally {
    opening.resolve()
    closing.resolve()
    server.stop(true)
  }
})

test("runtime SDK retries a rejected open before attaching and never closes the failed attempt", async () => {
  const requests: string[] = []
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      requests.push(`${request.method} ${new URL(request.url).pathname}`)
      return requests.length === 1
        ? Response.json({ message: "Open unavailable" }, { status: 503 })
        : new Response(null, { status: 204 })
    },
  })
  try {
    const runtime = createSessionRuntime(createStodexClient({ baseUrl: server.url.toString() }))
    await expect(runtime.open("ses_retry")).rejects.toMatchObject({ message: "Open unavailable" })
    await runtime.close()
    expect(requests).toEqual(["POST /api/session/ses_retry/runtime/open"])
    await runtime.open("ses_retry")
    await runtime.close()
    expect(requests).toEqual([
      "POST /api/session/ses_retry/runtime/open",
      "POST /api/session/ses_retry/runtime/open",
      "POST /api/session/ses_retry/runtime/close",
    ])
  } finally {
    server.stop(true)
  }
})

test("runtime SDK retains a failed close for retry without closing successfully detached roots again", async () => {
  const requests: string[] = []
  const firstClose = Promise.withResolvers<void>()
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const pathname = new URL(request.url).pathname
      requests.push(`${request.method} ${pathname}`)
      if (pathname === "/api/session/ses_first/runtime/close") firstClose.resolve()
      if (
        pathname === "/api/session/ses_second/runtime/close" &&
        requests.filter((item) => item.endsWith(pathname)).length === 1
      ) {
        await firstClose.promise
        return Response.json({ message: "Members still settling" }, { status: 503 })
      }
      return new Response(null, { status: 204 })
    },
  })
  try {
    const runtime = createSessionRuntime(createStodexClient({ baseUrl: server.url.toString() }))
    await Promise.all([runtime.open("ses_first"), runtime.open("ses_second")])
    await expect(runtime.close()).rejects.toMatchObject({ message: "Members still settling" })
    await runtime.close()
    expect(requests.filter((item) => item.endsWith("/ses_first/runtime/close"))).toHaveLength(1)
    expect(requests.filter((item) => item.endsWith("/ses_second/runtime/close"))).toHaveLength(2)
    await runtime.close()
    expect(requests).toHaveLength(5)
    await runtime.open("ses_second")
    expect(requests.filter((item) => item.endsWith("/ses_second/runtime/open"))).toHaveLength(2)
  } finally {
    server.stop(true)
  }
})

test("runtime SDK shares concurrent close through an HTTP failure and rejects opening until every close settles", async () => {
  const blocked = Promise.withResolvers<void>()
  const closeStarted = Promise.withResolvers<void>()
  const failedResponse = Promise.withResolvers<void>()
  const requests: string[] = []
  const completions: unknown[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const pathname = new URL(request.url).pathname
      requests.push(`${request.method} ${pathname}`)
      if (pathname === "/api/session/ses_blocked/runtime/close") {
        closeStarted.resolve()
        await blocked.promise
      }
      if (
        pathname === "/api/session/ses_failed/runtime/close" &&
        requests.filter((item) => item.endsWith(pathname)).length === 1
      )
        return Response.json({ message: "Close failed while another root is settling" }, { status: 503 })
      return new Response(null, { status: 204 })
    },
  })
  try {
    const runtime = createSessionRuntime(
      createStodexClient({
        baseUrl: server.url.toString(),
        fetch: async (request, init) => {
          const response = await fetch(request, init)
          if (response.status === 503) {
            // Observe the real response body before checking that allSettled still holds the shared close open.
            await response.clone().text()
            failedResponse.resolve()
          }
          return response
        },
      }),
    )
    await Promise.all([runtime.open("ses_blocked"), runtime.open("ses_failed")])
    const closing = runtime.close()
    const observed = closing.then(
      () => completions.push("closed"),
      (error: unknown) => completions.push(error),
    )
    expect(runtime.close()).toBe(closing)
    await Promise.all([closeStarted.promise, failedResponse.promise])
    await expect(runtime.open("ses_new")).rejects.toThrow("Session runtime is closing")
    await expect(runtime.open("ses_blocked")).rejects.toThrow("Session runtime is closing")
    expect(runtime.close()).toBe(closing)
    expect(completions).toEqual([])
    expect(requests.filter((item) => item.endsWith("/runtime/close"))).toHaveLength(2)
    expect(requests.some((item) => item.includes("ses_new"))).toBe(false)
    blocked.resolve()
    await observed
    expect(completions).toHaveLength(1)
    expect(completions[0]).toMatchObject({ message: "Close failed while another root is settling" })
    await runtime.close()
    expect(requests.filter((item) => item.endsWith("/ses_blocked/runtime/close"))).toHaveLength(1)
    expect(requests.filter((item) => item.endsWith("/ses_failed/runtime/close"))).toHaveLength(2)
    await runtime.open("ses_new")
    expect(requests.filter((item) => item.endsWith("/ses_new/runtime/open"))).toHaveLength(1)
    await runtime.close()
    expect(requests.filter((item) => item.endsWith("/ses_new/runtime/close"))).toHaveLength(1)
  } finally {
    blocked.resolve()
    server.stop(true)
  }
})
