import { createHash } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import http from "node:http"
import https from "node:https"
import path from "node:path"
import timers from "node:timers/promises"
import { Schema } from "effect"
import { Workbench } from "@stodex-ai/schema/workbench"

const maxBytes = 1024 * 1024
const defaultTimeout = { connect: 10, read: 60, write: 30 }
const transportHeaders = /^(connection|content-length|host|transfer-encoding|upgrade|expect|proxy-.*|te|trailer|keep-alive)$/i
const decode = Schema.decodeUnknownSync(Workbench.HttpRequest)
const json = Schema.decodeUnknownOption(Schema.UnknownFromJsonString)

type HttpResult = {
  status_code: number
  headers: Record<string, string>
  body: string
  files: { name: string; mime: string; base64: string }[]
}
type Receipt =
  | { key: string; state: "started" }
  | { key: string; state: "complete"; result: HttpResult }
  | { key: string; state: "failed"; message: string }

export function makeWorkflowHttp(input: {
  directory: string
  authorize: (method: string, url: string, signal: AbortSignal) => Promise<void>
}) {
  const directory = path.toNamespacedPath(path.join(input.directory, "http"))
  let calls = 0
  return async (address: string, value: unknown, runSignal: AbortSignal) => {
    if (++calls > 128 || !/^root(?:\/(?:n_[\w-]+|\d+)){1,7}$/.test(address) || address.length > 256)
      throw new Error("HTTP node exceeds the workflow request limit")
    if (Buffer.byteLength(JSON.stringify(value) ?? "") > maxBytes)
      throw new Error("HTTP node input exceeds 1 MiB")
    const config = decode(value)
    const url = URL.canParse(config.url) ? new URL(config.url) : undefined
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password)
      throw new Error("Enter an HTTP(S) URL without embedded credentials")
    url.hash = ""
    fields(config.params).forEach(({ key, value }) => url.searchParams.append(key, value))
    const headers = new Headers()
    fields(config.headers).forEach(({ key, value }) => setHeader(headers, key, value))
    const authorization = config.authorization
    if (authorization?.type === "basic")
      setHeader(headers, "authorization", `Basic ${Buffer.from(`${authorization.username ?? ""}:${authorization.value ?? ""}`).toString("base64")}`)
    if (authorization?.type === "bearer") setHeader(headers, "authorization", `Bearer ${authorization.value ?? ""}`)
    if (authorization?.type === "custom") setHeader(headers, authorization.name ?? "", authorization.value ?? "")
    const body = await requestBody(config, headers)
    if (body && body.length > maxBytes) throw new Error("HTTP request body exceeds 1 MiB")
    if (body) headers.set("content-length", String(body.length))
    const timeout = config.timeout ?? defaultTimeout
    if (Object.values(timeout).some((seconds) => seconds < 1 || seconds > 600))
      throw new Error("HTTP timeouts must be between 1 and 600 seconds")
    const retries = config.retry?.enabled ? config.retry.maxRetries : 0
    const interval = config.retry?.intervalMs ?? 0
    if (retries > 10 || interval > 5000) throw new Error("HTTP retry settings exceed the limit")

    const key = digest(JSON.stringify(config))
    const receiptPath = path.join(directory, digest(address) + ".json")
    const stored = await readFile(receiptPath, "utf8").catch((cause: unknown) => {
      if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return
      throw cause
    })
    const existing: Receipt | undefined = stored === undefined ? undefined : JSON.parse(stored)
    if (existing) {
      if (existing.key !== key || existing.state === "started")
        throw new Error("An earlier HTTP call could have taken effect. Start a new run to send it again.")
      if (existing.state === "failed") throw new Error(existing.message)
      return existing.result
    }

    runSignal.throwIfAborted()
    // Match configured web-fetch permissions against the actual destination.
    await input.authorize(config.method, url.href, runSignal)
    runSignal.throwIfAborted()
    await mkdir(directory, { recursive: true })
    await writeFile(receiptPath, JSON.stringify({ key, state: "started" } satisfies Receipt), { flag: "wx" })
    const signal = AbortSignal.any([runSignal, AbortSignal.timeout(10 * 60 * 1000)])
    const save = async (value: Receipt) => {
      const pending = receiptPath + ".tmp"
      await writeFile(pending, JSON.stringify(value))
      await rename(pending, receiptPath)
    }
    try {
      const request = { url, method: config.method, headers: Object.fromEntries(headers), body, timeout }
      for (let attempt = 0; ; attempt++) {
        const result = await send(request, signal).catch((cause: unknown) =>
          cause instanceof Error ? cause : new Error("HTTP request failed"),
        )
        signal.throwIfAborted()
        if (result instanceof Error || ((config.retry?.enabled || config.failOnStatus) && (result.status_code < 200 || result.status_code >= 300))) {
          if (attempt < retries) {
            await timers.setTimeout(interval, undefined, { signal })
            continue
          }
          throw result instanceof Error ? result : new Error(`HTTP request returned status ${result.status_code}`)
        }
        await save({ key, state: "complete", result })
        return result
      }
    } catch (cause) {
      if (!signal.aborted && cause instanceof Error)
        await save({ key, state: "failed", message: cause.message })
      throw cause
    }
  }
}

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex")
}

function fields(rows: readonly Workbench.HttpPair[] = []) {
  if (rows.length > 24) throw new Error("Use at most 24 entries in each HTTP field table")
  return rows.filter((row) => row.key.trim() || row.value).map((row) => {
    const key = row.key.trim()
    if (!key) throw new Error("Each HTTP field needs a name")
    return { key, value: row.value }
  })
}

function setHeader(headers: Headers, key: string, value: string) {
  if (transportHeaders.test(key)) throw new Error("The HTTP transport manages this header")
  http.validateHeaderName(key)
  http.validateHeaderValue(key, value)
  headers.set(key, value)
}

async function requestBody(config: Workbench.HttpRequest, headers: Headers) {
  const body = config.body
  if (!body || body.type === "none") return
  if (config.method === "GET" || config.method === "HEAD") throw new Error(`${config.method} does not accept a body`)
  const text = body.text ?? ""
  if (body.type === "json") {
    if (json(text)._tag !== "Some") throw new Error("Enter a valid JSON request body")
    if (!headers.has("content-type")) headers.set("content-type", "application/json")
    return Buffer.from(text)
  }
  if (body.type === "raw") return Buffer.from(text)
  if (body.type === "binary") {
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text))
      throw new Error("Use Base64-encoded bytes in a binary request body")
    if (!headers.has("content-type")) headers.set("content-type", "application/octet-stream")
    return Buffer.from(text, "base64")
  }
  const values = fields(body.fields)
  if (body.type === "urlencoded") {
    if (!headers.has("content-type")) headers.set("content-type", "application/x-www-form-urlencoded")
    return Buffer.from(new URLSearchParams(values.map(({ key, value }) => [key, value])).toString())
  }
  const form = new FormData()
  values.forEach(({ key, value }) => form.append(key, value))
  const encoded = new Response(form)
  headers.set("content-type", encoded.headers.get("content-type")!)
  return Buffer.from(await encoded.arrayBuffer())
}

function send(
  input: { url: URL; method: string; headers: Record<string, string>; body?: Buffer; timeout: typeof defaultTimeout },
  signal: AbortSignal,
) {
  return new Promise<HttpResult>((resolve, reject) => {
    signal.throwIfAborted()
    const transport = input.url.protocol === "https:" ? https : http
    const request = transport.request(input.url, { method: input.method, headers: input.headers, signal, agent: false })
    let write: ReturnType<typeof setTimeout> | undefined
    let read: ReturnType<typeof setTimeout> | undefined
    const connect = setTimeout(() => stop("HTTP connection timed out"), input.timeout.connect * 1000)
    const cleanup = () => {
      clearTimeout(connect)
      clearTimeout(write)
      clearTimeout(read)
      signal.removeEventListener("abort", abort)
    }
    const failed = (cause: Error) => {
      cleanup()
      const code = "code" in cause && typeof cause.code === "string" ? cause.code : undefined
      reject(new Error(code ? `HTTP transport error (${code})` : cause.message))
    }
    const stop = (message: string) => {
      failed(new Error(message))
      request.destroy()
    }
    const abort = () => stop("HTTP request canceled")
    signal.addEventListener("abort", abort, { once: true })
    const resetRead = () => {
      clearTimeout(read)
      read = setTimeout(() => stop("HTTP response timed out"), input.timeout.read * 1000)
    }
    request.on("error", failed)
    request.once("socket", (socket) => {
      const connected = () => {
        clearTimeout(connect)
        if (!request.writableFinished)
          write = setTimeout(() => stop("HTTP write timed out"), input.timeout.write * 1000)
      }
      if (socket.connecting) socket.once(input.url.protocol === "https:" ? "secureConnect" : "connect", connected)
      if (!socket.connecting) connected()
    })
    request.once("finish", () => {
      clearTimeout(write)
      resetRead()
    })
    request.once("response", (response) => {
      clearTimeout(connect)
      resetRead()
      const chunks: Buffer[] = []
      let bytes = 0
      response.on("data", (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes > maxBytes) {
          stop("HTTP response exceeds 1 MiB")
          return
        }
        chunks.push(chunk)
        resetRead()
      })
      response.on("error", failed)
      response.once("end", () => {
        cleanup()
        const body = Buffer.concat(chunks)
        const mime = response.headers["content-type"]?.split(";")[0] ?? ""
        const disposition = response.headers["content-disposition"] ?? ""
        const isFile = body.length > 0 && (/^attachment\b/i.test(disposition) ||
          /^(image\/|audio\/|video\/|application\/(?:octet-stream|pdf|zip))/.test(mime))
        const name = disposition.match(/filename="?([^";]+)"?/i)?.[1] ?? input.url.pathname.split("/").at(-1) ?? ""
        const headers = Object.fromEntries(Object.entries(response.headers).flatMap(([key, value]) =>
          value === undefined ? [] : [[key, typeof value === "string" ? value : value.join(", ")]],
        ))
        resolve({
          status_code: response.statusCode ?? 0,
          headers,
          body: isFile ? "" : body.toString("utf8"),
          files: isFile ? [{ name: name.split(/[/\\]/).at(-1) || "download", mime, base64: body.toString("base64") }] : [],
        })
      })
    })
    request.end(input.body)
  })
}
