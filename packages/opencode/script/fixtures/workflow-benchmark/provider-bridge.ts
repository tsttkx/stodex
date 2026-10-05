import assert from "node:assert/strict"
import path from "node:path"
import { mkdir } from "node:fs/promises"

const routes = new Set(["/responses", "/v1/responses", "/chat/completions", "/v1/chat/completions"])

// This controller runs outside the task container. Only a fixed provider/model
// can be reached through the pipe; provider credentials never enter the task.
export async function startProviderBridge(input: {
  containerID?: string
  baseURL: string
  model: string
  headers: Record<string, string>
  evidence: string
  maxRequests: number
  allowProviderRequests?: boolean
}) {
  if (input.containerID) assert.match(input.containerID, /^[a-f0-9]{64}$/)
  assert.ok(Number.isInteger(input.maxRequests) && input.maxRequests > 0 && input.maxRequests <= 1000)
  const upstream = new URL(input.baseURL)
  assert.ok(["http:", "https:"].includes(upstream.protocol) && !upstream.username && !upstream.password)
  assert.ok(!upstream.search && !upstream.hash)
  assert.ok(!(await Bun.file(path.join(input.evidence, "transport.json")).exists()), "Bridge evidence already exists")
  await mkdir(input.evidence, { recursive: true })
  const command = input.containerID
    ? ["docker", "exec", "-i", input.containerID, "python3", "/opt/stodex/provider-relay.py"]
    : ["python", path.join(import.meta.dir, "agentbench-provider-relay.py")]
  const child = Bun.spawn(command, {
    stdin: "pipe",
    stdout: "pipe",
    stderr: Bun.file(path.join(input.evidence, "relay.stderr.log")),
  })
  const ready = Promise.withResolvers<number>()
  const state = { count: 0, accepting: true, forwarding: true, ready: false }
  const active = new Map<string, AbortController>()
  const jobs = new Set<Promise<void>>()
  const records: Array<Record<string, unknown>> = []
  const send = async (value: unknown) => {
    child.stdin.write(JSON.stringify(value) + "\n")
    await child.stdin.flush()
  }
  const request = async (message: Record<string, unknown>) => {
    assert.ok(typeof message.id === "string")
    const id = message.id
    if (!state.accepting || active.has(id)) throw new Error("Invalid bridge request state")
    const abort = new AbortController()
    active.set(id, abort)
    state.count++
    const entry: Record<string, unknown> = { index: state.count, id, startedAt: Date.now(), complete: false }
    records.push(entry)
    const directory = path.join(input.evidence, String(state.count))
    try {
      assert.ok(state.count <= input.maxRequests, "Global provider request budget exceeded")
      assert.ok(typeof message.path === "string" && routes.has(message.path), "Provider route is not allowed")
      assert.ok(typeof message.body === "string")
      assert.ok(message.body.length <= 24 * 1024 * 1024)
      const body = Buffer.from(message.body, "base64")
      assert.ok(body.length <= 16 * 1024 * 1024)
      const parsed = object(JSON.parse(body.toString("utf8")))
      assert.equal(parsed.model, input.model, "Provider model is not allowed")
      assert.ok(parsed.stream === undefined || typeof parsed.stream === "boolean")
      await Bun.write(path.join(directory, "request.json"), body)
      entry.requestSHA256 = new Bun.CryptoHasher("sha256").update(body).digest("hex")
      entry.route = message.path
      entry.model = parsed.model
      if (input.allowProviderRequests === false) {
        entry.blocked = "preflight"
        throw new Error("Provider forwarding is disabled for this preflight")
      }
      if (!state.forwarding) {
        entry.blocked = "draining"
        throw new Error("Provider forwarding stopped for experiment cleanup")
      }
      // Do not accept an arbitrary destination, redirect or incoming auth header.
      const url = input.baseURL.replace(/\/$/, "") + "/" + message.path.replace(/^\/(?:v1\/)?/, "")
      entry.dispatched = true
      const response = await fetch(url, {
        method: "POST",
        headers: { ...input.headers, "Content-Type": "application/json" },
        body,
        redirect: "error",
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(600_000)]),
      })
      entry.status = response.status
      entry.contentType = response.headers.get("content-type") ?? "application/json"
      const headers: Record<string, string> = {}
      response.headers.forEach((value, name) => {
        if (
          ["retry-after", "x-request-id", "request-id", "openai-processing-ms"].includes(name) ||
          name.startsWith("x-ratelimit-")
        )
          headers[name] = value
      })
      entry.headers = headers
      await send({
        type: "headers",
        id,
        status: response.status,
        contentType: entry.contentType,
        headers: entry.headers,
      })
      const writer = Bun.file(path.join(directory, "response.body")).writer()
      const received = { bytes: 0 }
      try {
        if (response.body)
          for await (const chunk of chunks(response.body)) {
            received.bytes += chunk.byteLength
            assert.ok(received.bytes <= 64 * 1024 * 1024, "Provider response exceeded transport limit")
            writer.write(chunk)
            // Keep control packets bounded even if fetch supplies a large chunk.
            for (let offset = 0; offset < chunk.byteLength; offset += 64 * 1024)
              await send({
                type: "chunk",
                id,
                data: Buffer.from(chunk.subarray(offset, offset + 64 * 1024)).toString("base64"),
              })
          }
      } finally {
        await writer.end()
        entry.bytes = received.bytes
      }
      entry.complete = true
      await send({ type: "end", id })
    } catch (error) {
      // Retain a failure and missing usage; never infer a free/successful call.
      entry.errorType = error instanceof Error ? error.name : "UnknownError"
      await send({ type: "error", id }).catch(() => undefined)
    } finally {
      entry.finishedAt = Date.now()
      active.delete(id)
      await Bun.write(path.join(directory, "transport.json"), JSON.stringify(entry, null, 2))
    }
  }
  const consuming = (async () => {
    const decoder = new TextDecoder()
    let buffer = ""
    for await (const bytes of chunks(child.stdout)) {
      buffer += decoder.decode(bytes, { stream: true })
      assert.ok(buffer.length <= 25 * 1024 * 1024, "Oversized relay frame")
      while (buffer.includes("\n")) {
        const end = buffer.indexOf("\n")
        const message = object(JSON.parse(buffer.slice(0, end)))
        buffer = buffer.slice(end + 1)
        if (message.type === "ready") {
          assert.ok(
            !state.ready &&
              typeof message.port === "number" &&
              Number.isInteger(message.port) &&
              message.port > 0 &&
              message.port <= 65535,
          )
          state.ready = true
          ready.resolve(message.port)
          continue
        }
        assert.ok(state.ready)
        assert.ok(typeof message.id === "string")
        assert.match(message.id, /^[a-f0-9-]{36}$/)
        if (message.type === "closed") {
          active.get(message.id)?.abort()
          continue
        }
        assert.equal(message.type, "request")
        const job = request(message)
        jobs.add(job)
        void job.finally(() => jobs.delete(job)).catch(() => undefined)
      }
    }
    assert.equal(buffer.trim(), "", "Incomplete relay frame")
  })()
  const ended = consuming
    .catch((error) => {
      ready.reject(error)
      throw error
    })
    .finally(() => {
      state.accepting = false
      for (const abort of active.values()) abort.abort()
      ready.reject(new Error("Relay ended before readiness"))
    })
  // Attach a handler while the caller is still awaiting readiness.
  void ended.catch(() => undefined)
  // Freeze paid admission before stopping the task host. Already dispatched
  // responses can finish with real usage instead of being cut off by cleanup.
  // A finite timeout remains explicit unknown usage, never a free completed call.
  const drain = async (timeoutMs = 60_000) => {
    assert.ok(Number.isInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= 180_000)
    state.forwarding = false
    const startedAt = Date.now()
    const deadline = Promise.withResolvers<false>()
    const timer = setTimeout(() => deadline.resolve(false), timeoutMs)
    const completed = await Promise.race([
      Promise.allSettled([...jobs]).then(() => true),
      deadline.promise,
    ]).finally(() => clearTimeout(timer))
    const pending = records.filter(record => record.dispatched === true && !record.finishedAt).map(record => record.id)
    const report = { drained: completed && pending.length === 0, startedAt, elapsedMs: Date.now() - startedAt, timeoutMs, pending }
    await Bun.write(path.join(input.evidence,"drain.json"),JSON.stringify(report,null,2))
    return report
  }
  const close = async () => {
    state.accepting = false
    for (const abort of active.values()) abort.abort()
    child.stdin.end()
    await Promise.allSettled([...jobs])
    const deadline = Promise.withResolvers<undefined>()
    const timer = setTimeout(() => deadline.resolve(undefined), 5000)
    const completed = await Promise.race([child.exited, deadline.promise]).finally(() => clearTimeout(timer))
    if (completed === undefined) child.kill()
    const settled = await Promise.allSettled([ended, child.exited])
    const report = {
      requests: state.count,
      providerRequests: records.filter((record) => record.dispatched === true).length,
      records,
      transportEnded: settled[0].status === "fulfilled",
      exitCode: settled[1].status === "fulfilled" ? settled[1].value : null,
    }
    await Bun.write(path.join(input.evidence, "transport.json"), JSON.stringify(report, null, 2))
    return report
  }
  const timer = setTimeout(() => ready.reject(new Error("Relay readiness timeout")), 15_000)
  const port = await ready.promise
    .catch(async (error) => {
      await close()
      throw error
    })
    .finally(() => clearTimeout(timer))
  return { port, drain, close }
}

function object(value: unknown): Record<string, unknown> {
  assert.ok(value && typeof value === "object" && !Array.isArray(value))
  return value as Record<string, unknown>
}

async function* chunks(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader()
  try {
    for (;;) {
      const item = await reader.read()
      if (item.done) return
      yield item.value
    }
  } finally {
    // An early parser/size failure must cancel the network reader as well as
    // release its lock; otherwise the provider can continue work unseen.
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}
