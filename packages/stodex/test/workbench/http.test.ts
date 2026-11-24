import { expect, test } from "bun:test"
import path from "node:path"
import { makeWorkflowHttp } from "@/workbench/http"
import { tmpdir } from "../fixture/fixture"

test("sends configured HTTP bytes and reuses the acknowledged result when the run resumes", async () => {
  await using directory = await tmpdir()
  const requests: Array<{ method: string; query: string | null; token: string | null; body: unknown }> = []
  const service = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests.push({
        method: request.method,
        query: new URL(request.url).searchParams.get("profile"),
        token: request.headers.get("authorization"),
        body: await request.json(),
      })
      if (requests.length === 1) return new Response("retry", { status: 503 })
      return Response.json({ result: "accepted" }, { headers: { "x-receipt": "verified" } })
    },
  })
  try {
    const destinations: string[][] = []
    const input = {
      directory: path.join(directory.path, "score-workflow-project-folder".repeat(5), "run", "receipt-store"),
      async authorize(method: string, url: string) { destinations.push([method, url]) },
    }
    const url = new URL("/collect", service.url).href
    const config = {
      method: "POST",
      url,
      params: [{ key: "profile", value: "严格" }],
      authorization: { type: "bearer", value: "fixture-token" },
      body: { type: "json", text: JSON.stringify({ amount: 120, title: '中文"引号' }) },
      retry: { enabled: true, maxRetries: 1, intervalMs: 0 },
      failOnStatus: true,
    }
    const signal = AbortSignal.timeout(5_000)
    const result = await makeWorkflowHttp(input)("root/n_http", config, signal)
    expect(result).toMatchObject({ status_code: 200, headers: { "x-receipt": "verified" }, body: '{"result":"accepted"}' })
    expect(requests).toEqual(Array.from({ length: 2 }, () => ({
      method: "POST", query: "严格", token: "Bearer fixture-token", body: { amount: 120, title: '中文"引号' },
    })))
    expect(destinations).toEqual([["POST", url + "?profile=%E4%B8%A5%E6%A0%BC"]])
    expect(await makeWorkflowHttp(input)("root/n_http", config, signal)).toEqual(result)
    await expect(makeWorkflowHttp(input)("root/n_http", { ...config, body: { type: "raw", text: "changed" } }, signal))
      .rejects.toThrow("earlier HTTP call")
    expect(requests).toHaveLength(2)
  } finally {
    service.stop(true)
  }
})

test("respects authorization, read timeout, and status handling independently", async () => {
  await using directory = await tmpdir()
  let count = 0
  const service = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      count++
      if (new URL(request.url).pathname === "/slow") await Bun.sleep(2_500)
      return new Response("known response", { status: 404 })
    },
  })
  try {
    const config = { method: "GET", url: service.url.href, failOnStatus: false }
    const signal = AbortSignal.timeout(6_000)
    const blocked = makeWorkflowHttp({ directory: directory.path, authorize: async () => { throw new Error("denied") } })
    await expect(blocked("root/n_block", config, signal)).rejects.toThrow("denied")
    expect(count).toBe(0)
    const run = makeWorkflowHttp({ directory: directory.path, authorize: async () => {} })
    expect(await run("root/n_status", config, signal)).toMatchObject({ status_code: 404, body: "known response" })
    await expect(run("root/n_reject", { ...config, failOnStatus: true }, signal)).rejects.toThrow("status 404")
    await expect(run("root/n_slow", {
      ...config, url: new URL("/slow", service.url).href, timeout: { connect: 5, read: 1, write: 5 },
    }, signal)).rejects.toThrow("response timed out")
    expect(count).toBe(3)
  } finally {
    service.stop(true)
  }
})

test("encodes form and binary bodies and returns attachment data to downstream nodes", async () => {
  await using directory = await tmpdir()
  const observed: unknown[] = []
  const bytes = new Uint8Array([0, 127, 255])
  const service = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const pathname = new URL(request.url).pathname
      if (pathname === "/form") observed.push([...await request.formData()])
      if (pathname === "/urlencoded") observed.push(await request.text())
      if (pathname === "/binary") observed.push({
        bytes: [...new Uint8Array(await request.arrayBuffer())],
        key: request.headers.get("x-fixture-key"),
      })
      return new Response(bytes, { headers: {
        "content-type": "application/octet-stream",
        "content-disposition": 'attachment; filename="example.bin"',
      } })
    },
  })
  try {
    const run = makeWorkflowHttp({ directory: directory.path, authorize: async () => {} })
    const config = { method: "POST", failOnStatus: false }
    const signal = AbortSignal.timeout(7_000)
    const fields = [{ key: "scope", value: "a b" }]
    await run("root/n_form", { ...config, url: new URL("/form", service.url).href, body: { type: "form-data", fields } }, signal)
    await run("root/n_encoded", {
      ...config, url: new URL("/urlencoded", service.url).href, body: { type: "urlencoded", fields },
    }, signal)
    const response = await run("root/n_file", {
      ...config, url: new URL("/binary", service.url).href,
      body: { type: "binary", text: Buffer.from(bytes).toString("base64") },
      authorization: { type: "custom", name: "X-Fixture-Key", value: "verified" },
    }, signal)
    expect(observed).toEqual([[["scope", "a b"]], "scope=a+b", { bytes: [0, 127, 255], key: "verified" }])
    expect(response).toMatchObject({
      status_code: 200,
      body: "",
      files: [{ name: "example.bin", mime: "application/octet-stream", base64: "AH//" }],
    })
  } finally {
    service.stop(true)
  }
})
