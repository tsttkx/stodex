import { describe, expect, test } from "bun:test"
import { patchSse } from "../script/patch-sse"

describe.each(["v1", "v2"])("%s transport", (version) => {
  test.each(["return", "handler", "validator", "http", "abort"])("SSE closes its source after %s", async (reason) => {
    const module = await import(
      version === "v1" ? "../src/gen/core/serverSentEvents.gen" : "../src/v2/gen/core/serverSentEvents.gen"
    )
    let cancelled = 0
    const abort = new AbortController()
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"value":1}\n\n'))
      },
      cancel() { cancelled++ },
    })
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch: () => new Response(source, { status: reason === "http" ? 503 : 200 }),
    })
    try {
      const result = module.createSseClient({
        url: server.url.href,
        signal: abort.signal,
        sseMaxRetryAttempts: 1,
        onSseEvent: reason === "handler" ? () => { throw new Error("handler failed") } : undefined,
        responseValidator: reason === "validator" ? async () => { throw new Error("invalid event") } : undefined,
      })
      for await (const event of result.stream) {
        expect(event).toEqual({ value: 1 })
        if (reason === "abort") {
          abort.abort()
          continue
        }
        break
      }
      const deadline = Date.now() + 1000
      while (cancelled === 0 && Date.now() < deadline) await Bun.sleep(10)
      expect(cancelled).toBe(1)
    } finally {
      await server.stop(true)
    }
  })

  test("clients without location preserve tuple authorization", async () => {
    const module = await import(version === "v1" ? "../src/client" : "../src/v2/client")
    const headers: [string, string][] = [["Authorization", "Bearer local-test"]]
    const requests: Request[] = []
    const config = {
      baseUrl: "http://sdk.test",
      headers,
      fetch: Object.assign(
        async (request: Request) => {
          requests.push(request)
          return Response.json([])
        },
        { preconnect() {} },
      ),
    }
    const client = module.createStodexClient(config)
    await client.session.list()
    expect(requests[0]!.headers.get("authorization")).toBe("Bearer local-test")
    expect(requests[0]!.headers.has("0")).toBe(false)
    expect(new URL(requests[0]!.url).search).toBe("")
    expect(config.headers).toBe(headers)
  })
  test.each(["record", "headers", "tuples"])("preserves %s headers and caller config", async (format) => {
    const module = await import(version === "v1" ? "../src/client" : "../src/v2/client")
    const headers =
      format === "record"
        ? { Authorization: "Bearer local-test" }
        : format === "headers"
          ? new Headers({ Authorization: "Bearer local-test" })
          : ([["Authorization", "Bearer local-test"]] satisfies [string, string][])
    const requests: Request[] = []
    const config = {
      baseUrl: "http://sdk.test",
      directory: "D:/目录",
      experimental_workspaceID: "wrk_test",
      headers,
      fetch: Object.assign(
        async (request: Request) => {
          requests.push(request)
          return Response.json([])
        },
        { preconnect() {} },
      ),
    }
    const client = module.createStodexClient(config)
    await client.session.list()
    expect(requests[0]!.headers.get("authorization")).toBe("Bearer local-test")
    expect(new URL(requests[0]!.url).searchParams.get("directory")).toBe(config.directory)
    if (version === "v2") expect(new URL(requests[0]!.url).searchParams.get("workspace")).toBe("wrk_test")
    expect(config.headers).toBe(headers)
    expect(new Headers(headers).has("x-stodex-directory")).toBe(false)
    await client.session.create()
    expect(requests[1]!.headers.get("authorization")).toBe("Bearer local-test")
    expect(requests[1]!.headers.get("x-stodex-directory")).toBe(encodeURIComponent(config.directory))
    if (version === "v2") expect(requests[1]!.headers.get("x-stodex-workspace")).toBe("wrk_test")
  })

  if (version === "v2")
    test("workspace-only clients retain tuple authorization", async () => {
      const module = await import("../src/v2/client")
      const requests: Request[] = []
      const client = module.createStodexClient({
        baseUrl: "http://sdk.test",
        experimental_workspaceID: "wrk_only",
        headers: [["Authorization", "Bearer local-test"]],
        fetch: Object.assign(
          async (request: Request) => {
            requests.push(request)
            return Response.json([])
          },
          { preconnect() {} },
        ),
      })
      await client.session.list()
      expect(requests[0]!.headers.get("authorization")).toBe("Bearer local-test")
      expect(new URL(requests[0]!.url).searchParams.get("workspace")).toBe("wrk_only")
    })

  test("SSE CRLF framing survives every byte boundary and preserves metadata", async () => {
    const module = await import(
      version === "v1" ? "../src/gen/core/serverSentEvents.gen" : "../src/v2/gen/core/serverSentEvents.gen"
    )
    const data = new TextEncoder().encode(
      'id: 7\r\nevent: update\r\nretry: 42\r\ndata: {"a":"中文",\r\ndata: "b":2}\r\n\r\ndata: next\r\r',
    )
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const split = Number(new URL(request.url).searchParams.get("split"))
        return new Response(
          new ReadableStream({
            async start(controller) {
              controller.enqueue(data.slice(0, split))
              await Bun.sleep(5)
              controller.enqueue(data.slice(split))
              controller.close()
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        )
      },
    })
    try {
      for (let split = 1; split < data.length; split++) {
        const events: unknown[] = []
        const result = module.createSseClient({
          url: `${server.url}?split=${split}`,
          sseMaxRetryAttempts: 1,
          onSseEvent: (event) => events.push(event),
          fetch: Object.assign(
            async () =>
              new Response(
                new ReadableStream({
                  start(controller) {
                    controller.enqueue(data.slice(0, split))
                    controller.enqueue(data.slice(split))
                    controller.close()
                  },
                }),
              ),
            { preconnect() {} },
          ),
        })
        const values: unknown[] = []
        for await (const event of result.stream) values.push(event)
        expect(values).toEqual([{ a: "中文", b: 2 }, "next"])
        expect(events[0]).toMatchObject({ id: "7", event: "update", retry: 42 })
      }
    } finally {
      await server.stop(true)
    }
  }, 30000)
})

test("SSE generation patch is idempotent and rejects unexpected templates", async () => {
  const source = await Bun.file(new URL("../src/v2/gen/core/serverSentEvents.gen.ts", import.meta.url)).text()
  expect(patchSse(patchSse(source))).toBe(patchSse(source))
  expect(() => patchSse("unexpected generator output")).toThrow("generator output changed")
  expect(() => patchSse("const trailingCarriageReturn = !done")).toThrow("patch is incomplete")
})
