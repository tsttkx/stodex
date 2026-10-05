import { afterAll, beforeEach, expect, test } from "bun:test"
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http"
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { ViteDevServer } from "vite"
import { playgroundCss } from "../.storybook/playground-css-plugin"

const root = fileURLToPath(new URL("../../session-ui/src/components", import.meta.url))
const name = `review-${crypto.randomUUID()}.css`
const file = path.join(root, name)
const outside = await mkdtemp(`${root}-review-`)
const other = path.join(outside, "target.css")
const linked = path.join(root, `link-${name}`)
const linkError = await symlink(other, linked).catch((error: unknown) => error)
const source = ".fixture { background-color: black; color: red; margin: 0; }"
const hook = playgroundCss().configureServer
if (typeof hook !== "function") throw new Error("Missing plugin hook")
let middleware: (req: IncomingMessage, res: ServerResponse, next: () => void) => void
await hook.call(
  {} as never,
  {
    middlewares: {
      use(value: typeof middleware) {
        middleware = value
      },
    },
  } as unknown as ViteDevServer,
)
const server = createServer((req, res) =>
  middleware(req, res, () => {
    res.statusCode = 404
    res.end()
  }),
)
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
const address = server.address()
if (!address || typeof address === "string") throw new Error("Missing server address")
const url = `http://127.0.0.1:${address.port}/__playground/apply-css`
const post = (body: unknown, headers: Record<string, string> = {}) =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(3000),
  })
const edit = (overrides = {}) => ({ file: name, anchor: ".fixture", prop: "color", value: "blue", ...overrides })
beforeEach(async () => {
  await writeFile(file, source)
  await writeFile(other, source)
})
afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  await rm(file, { force: true })
  await rm(linked, { force: true })
  await rm(`${file}.txt`, { force: true })
  if (!path.resolve(outside).startsWith(`${path.resolve(root)}-review-`)) throw new Error("Unsafe fixture cleanup")
  await rm(outside, { recursive: true, force: true })
})

test("same-origin writes update the exact CSS property", async () => {
  const response = await post({ edits: [edit()] }, { origin: new URL(url).origin })
  expect(response.status).toBe(200)
  expect(await readFile(file, "utf8")).toBe(".fixture { background-color: black; color: blue; margin: 0; }")
})
test.each([path.relative(root, other), other])("rejects writes outside the component roots: %s", async (target) => {
  const response = await post({ edits: [edit({ file: target })] })
  const result = await response.json()
  expect(result.results).toMatchObject([{ ok: false }])
  expect(await readFile(other, "utf8")).toBe(source)
})
test("cross-origin requests cannot change local source", async () => {
  expect((await post({ edits: [edit()] }, { origin: "https://untrusted.example.test" })).status).toBe(403)
  expect(await readFile(file, "utf8")).toBe(source)
})
test("form-compatible content types cannot change source", async () => {
  expect((await post({ edits: [edit()] }, { "content-type": "text/plain" })).status).toBe(415)
  expect(await readFile(file, "utf8")).toBe(source)
})
test("request bodies have a finite byte limit", async () => {
  expect((await post({ edits: [edit({ value: "x".repeat(1024 * 1024) })] })).status).toBe(413)
  expect(await readFile(file, "utf8")).toBe(source)
})
test("split UTF-8 request chunks preserve the CSS value", async () => {
  const body = Buffer.from(JSON.stringify({ edits: [edit({ prop: "margin", value: "中文" })] }))
  const split = body.indexOf(Buffer.from("中")) + 1
  await new Promise<void>((resolve, reject) => {
    const req = request(url, { method: "POST", headers: { "content-type": "application/json" } }, (res) => {
      res.resume()
      res.on("end", resolve)
    })
    req.on("error", reject)
    req.write(body.subarray(0, split))
    setTimeout(() => req.end(body.subarray(split)), 20)
  })
  expect(await readFile(file, "utf8")).toContain("margin: 中文;")
})
test.skipIf(!!linkError)("symlinked CSS cannot escape its component root", async () => {
  const response = await post({ edits: [edit({ file: path.basename(linked) })] })
  expect((await response.json()).results).toMatchObject([{ ok: false }])
  expect(await readFile(other, "utf8")).toBe(source)
})
test("non-CSS files are rejected without modification", async () => {
  await writeFile(`${file}.txt`, source)
  expect((await (await post({ edits: [edit({ file: `${name}.txt` })] })).json()).results).toMatchObject([{ ok: false }])
  expect(await readFile(`${file}.txt`, "utf8")).toBe(source)
})
test("unsupported methods and malformed JSON leave source unchanged", async () => {
  expect((await fetch(url)).status).toBe(405)
  expect(
    (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{" })).status,
  ).toBe(400)
  expect(await readFile(file, "utf8")).toBe(source)
})
test("CSS variables and multiple valid edits retain per-edit results", async () => {
  await writeFile(file, ".fixture { --color: red; color: black; }")
  const response = await post({
    edits: [edit({ prop: "--color", value: "green" }), edit({ value: "blue" }), edit({ anchor: ".absent" })],
  })
  expect((await response.json()).results).toMatchObject([{ ok: true }, { ok: true }, { ok: false }])
  expect(await readFile(file, "utf8")).toBe(".fixture { --color: green; color: blue; }")
})
test.each([null, { edits: [null] }, { edits: [edit({ file: 4 })] }, { edits: [edit({ prop: {} })] }])(
  "invalid input returns 400 without changing source: %j",
  async (body) => {
    expect((await post(body)).status).toBe(400)
    expect(await readFile(file, "utf8")).toBe(source)
  },
)
