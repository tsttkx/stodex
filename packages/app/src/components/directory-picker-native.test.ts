import { afterEach, expect, test } from "bun:test"
import { createServer } from "node:http"
import { once } from "node:events"
import { createSdkForServer } from "@/utils/server"
import { localWebDirectoryPicker, pickNativeWebDirectory } from "./directory-picker-native"

const servers: ReturnType<typeof createServer>[] = []
afterEach(() =>
  servers.splice(0).forEach((server) => {
    server.closeAllConnections()
    server.close()
  }),
)

async function host(input: {
  available?: boolean
  capabilityStatus?: number
  status?: number
  paths?: string[] | null
}) {
  const calls: Array<{ method: string; authorization?: string; body: unknown }> = []
  const server = createServer(async (request, response) => {
    response.setHeader("access-control-allow-origin", "*")
    response.setHeader("access-control-allow-methods", "GET, POST, OPTIONS")
    response.setHeader("access-control-allow-headers", "*")
    if (request.method === "OPTIONS") {
      response.writeHead(204)
      response.end()
      return
    }
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString()
    calls.push({
      method: request.method!,
      authorization: request.headers.authorization,
      body: body ? JSON.parse(body) : undefined,
    })
    const status = request.method === "GET" ? (input.capabilityStatus ?? 200) : (input.status ?? 200)
    response.writeHead(status, { "content-type": "application/json" })
    response.end(
      JSON.stringify(
        status >= 400
          ? { message: status === 403 ? "Native selection is forbidden" : "A picker is already open" }
          : request.method === "GET"
            ? { available: input.available ?? true }
            : { paths: input.paths ?? null },
      ),
    )
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  servers.push(server)
  return {
    calls,
    client: createSdkForServer({
      server: {
        url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        username: "stodex",
        password: "local-test",
      },
    }),
  }
}

test("only a local Web page and a local non-SSH/non-WSL host can request native selection", () => {
  const server = { type: "http", http: { url: "http://127.0.0.1:4096" } } as const
  expect(localWebDirectoryPicker(server, "http://localhost:43568/new-session")).toBe(true)
  expect(localWebDirectoryPicker({ type: "http", http: { url: "http://[::1]:4096" } }, "http://[::1]:43568")).toBe(true)
  expect(localWebDirectoryPicker(server, "https://app.stodex.ai")).toBe(false)
  expect(localWebDirectoryPicker({ type: "http", http: { url: "http://192.168.1.2:4096" } }, "http://localhost")).toBe(
    false,
  )
  expect(localWebDirectoryPicker({ type: "ssh", host: "remote", http: server.http }, "http://localhost")).toBe(false)
  expect(
    localWebDirectoryPicker({ type: "sidecar", variant: "wsl", distro: "test", http: server.http }, "http://localhost"),
  ).toBe(false)
})

test("native Web SDK carries existing authorization and literal title/start data", async () => {
  const paths = ["D:\\中文 空目录", "C:\\"]
  const fixture = await host({ paths })
  const input = { title: '选择 $(literal) "project"', start: "D:\\中文 空目录", multiple: true }
  expect(await pickNativeWebDirectory(fixture.client, input)).toEqual(paths)
  expect(fixture.calls.map((call) => call.method)).toEqual(["GET", "POST"])
  expect(fixture.calls.every((call) => call.authorization === `Basic ${btoa("stodex:local-test")}`)).toBe(true)
  expect(fixture.calls[1].body).toEqual(input)
})

test("cancel remains null and does not become an unsupported-host fallback", async () => {
  const fixture = await host({ paths: null })
  expect(await pickNativeWebDirectory(fixture.client, {})).toBeNull()
  expect(fixture.calls.map((call) => call.method)).toEqual(["GET", "POST"])
})

for (const input of [{ available: false }, { capabilityStatus: 404 }])
  test(`unsupported native host uses fallback ${JSON.stringify(input)}`, async () => {
    const fixture = await host(input)
    expect(await pickNativeWebDirectory(fixture.client, {})).toBeUndefined()
    expect(fixture.calls.map((call) => call.method)).toEqual(["GET"])
  })

test("native access refusal does not silently open a different picker", async () => {
  const fixture = await host({ capabilityStatus: 403 })
  await expect(pickNativeWebDirectory(fixture.client, {})).rejects.toThrow("Native selection is forbidden")
  expect(fixture.calls.map((call) => call.method)).toEqual(["GET"])
})

test("a busy native host keeps the server error and sends only one open request", async () => {
  const fixture = await host({ status: 409 })
  await expect(pickNativeWebDirectory(fixture.client, {})).rejects.toThrow("A picker is already open")
  expect(fixture.calls.map((call) => call.method)).toEqual(["GET", "POST"])
})
