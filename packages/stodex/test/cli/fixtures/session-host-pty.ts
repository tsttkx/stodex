import path from "node:path"
import { mkdir } from "node:fs/promises"
import assert from "node:assert/strict"

const root = path.resolve(process.argv[2]!)
for (const [key, folder] of Object.entries({ XDG_DATA_HOME: "data", XDG_CACHE_HOME: "cache", XDG_CONFIG_HOME: "config", XDG_STATE_HOME: "state", STODEX_TEST_HOME: "home", STODEX_TEST_MANAGED_CONFIG_DIR: "managed" })) {
  process.env[key] = path.join(root, folder)
  await mkdir(process.env[key]!, { recursive: true })
}
process.env.STODEX_DB = ":memory:"
process.env.STODEX_SERVER_PASSWORD = "isolated-pty-test"
process.env.STODEX_SERVER_USERNAME = "stodex"
const directory = path.join(root, "project")
await mkdir(directory, { recursive: true })
await Bun.write(path.join(directory, "stodex.json"), JSON.stringify({ formatter: false, lsp: false }))
const { Server } = await import("../../../src/server/server")
const listener = await Server.listen({ hostname: "127.0.0.1", port: 0, preferDefaultPort: false })
const headers = { authorization: `Basic ${btoa("stodex:isolated-pty-test")}`, "x-stodex-directory": directory, "content-type": "application/json" }
try {
  for (const surface of ["/pty", "/api/pty"]) {
    const created = await fetch(route(surface), {
      method: "POST", headers, body: JSON.stringify({ command: "cmd.exe", args: ["/D", "/Q"] }), signal: AbortSignal.timeout(10_000),
    })
    assert.equal(created.status, 200)
    console.log(surface, "create", created.status)
    const value = await created.json() as { id: string } | { data: { id: string } }
    const pty = "data" in value ? value.data : value
    const first = await connect(surface, pty.id)
    const active = await fetch(route("/api/pty", `/${pty.id}`), { headers, signal: AbortSignal.timeout(10_000) })
    assert.equal(active.status, 200)
    assert.equal((await active.json() as { data: { status: string } }).data.status, "running")
    await connect(surface, pty.id, first)
    const removed = await fetch(route("/api/pty", `/${pty.id}`), { method: "DELETE", headers, signal: AbortSignal.timeout(10_000) })
    assert.equal(removed.status, 204)
    console.log(surface, "deleted", removed.status)
  }
} finally {
  await listener.stop(true)
}
process.exit(0)

function route(surface: string, suffix = "") {
  const url = new URL(surface + suffix, listener.url)
  url.searchParams.set(surface === "/api/pty" ? "location[directory]" : "directory", directory)
  return url
}

async function connect(surface: string, id: string, replay?: string) {
  const ticket = await fetch(route(surface, `/${id}/connect-token`), {
    method: "POST", headers: { ...headers, "x-stodex-ticket": "1" }, signal: AbortSignal.timeout(10_000),
  })
  assert.equal(ticket.status, 200)
  console.log(surface, "ticket", ticket.status)
  const value = await ticket.json() as { ticket: string } | { data: { ticket: string } }
  const token = "data" in value ? value.data : value
  const url = route(surface, `/${id}/connect`)
  url.protocol = "ws:"
  url.searchParams.set("ticket", token.ticket)
  url.searchParams.set("cursor", "0")
  const nonce = crypto.randomUUID().replaceAll("-", "")
  const expected = "COMPILED-PTY-" + nonce
  const socket = new WebSocket(url)
  const state = { text: "", closing: false }
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`${surface} timed out waiting for output and close`)), 10_000)
    socket.addEventListener("open", () => {
      console.log(surface, "opened")
      // The expected marker must be produced by cmd expansion, not terminal input echo.
      socket.send(`set "STODEX_PTY_CHECK=${nonce}"\recho COMPILED-PTY-%STODEX_PTY_CHECK%\r`)
    })
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string" || state.closing) return
      state.text += event.data
      if (!state.text.includes(expected) || (replay && !state.text.includes(replay))) return
      console.log(surface, "received output")
      if (replay) console.log(surface, "replayed output")
      state.closing = true
      socket.close(1000)
    })
    socket.addEventListener("close", (event) => {
      clearTimeout(timeout)
      if (!state.closing || event.code !== 1000) {
        reject(new Error(`${surface} closed before successful exchange: ${event.code}`))
        return
      }
      console.log(surface, "closed", event.code)
      resolve()
    })
    socket.addEventListener("error", () => {
      clearTimeout(timeout)
      reject(new Error(`${surface} websocket error`))
    })
  }).finally(() => socket.close())
  return expected
}
