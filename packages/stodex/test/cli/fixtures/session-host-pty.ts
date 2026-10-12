import path from "node:path"
import { mkdir } from "node:fs/promises"

const root = path.resolve(process.argv[2]!)
for (const [key, folder] of Object.entries({ XDG_DATA_HOME: "data", XDG_CACHE_HOME: "cache", XDG_CONFIG_HOME: "config", XDG_STATE_HOME: "state", STODEX_TEST_HOME: "home", STODEX_TEST_MANAGED_CONFIG_DIR: "managed" })) {
  process.env[key] = path.join(root, folder)
  await mkdir(process.env[key]!, { recursive: true })
}
process.env.STODEX_DB = ":memory:"
process.env.STODEX_SERVER_PASSWORD = "isolated-pty-test"
const directory = path.join(root, "project")
await mkdir(directory, { recursive: true })
await Bun.write(path.join(directory, "stodex.json"), JSON.stringify({ formatter: false, lsp: false }))
const { Server } = await import("../../../src/server/server")
const listener = await Server.listen({ hostname: "127.0.0.1", port: 0, preferDefaultPort: false })
const headers = { authorization: `Basic ${btoa("stodex:isolated-pty-test")}`, "x-stodex-directory": directory, "content-type": "application/json" }
const created = await fetch(new URL("/pty", listener.url), { method: "POST", headers, body: JSON.stringify({ command: "cmd.exe", args: ["/D", "/Q"] }) })
console.log("create", created.status)
const pty = await created.json() as { id: string }
const ticket = await fetch(new URL(`/pty/${pty.id}/connect-token`, listener.url), { method: "POST", headers: { ...headers, "x-stodex-ticket": "1" } })
console.log("ticket", ticket.status)
const token = await ticket.json() as { ticket: string }
const url = new URL(`/pty/${pty.id}/connect`, listener.url)
url.protocol = "ws:"
url.searchParams.set("directory", directory)
url.searchParams.set("ticket", token.ticket)
const socket = new WebSocket(url)
socket.addEventListener("open", () => { console.log("opened"); socket.send('set "STODEX_PTY_CHECK=OK"\recho COMPILED-PTY-%STODEX_PTY_CHECK%\r') })
socket.addEventListener("message", async (event) => {
  if (typeof event.data !== "string" || !event.data.includes("COMPILED-PTY-OK")) return
  console.log("received output")
  await listener.stop(true)
  process.exit(0)
})
socket.addEventListener("error", () => console.log("socket error"))
setTimeout(async () => { console.log("timed out"); await listener.stop(true); process.exit(1) }, 15000)
