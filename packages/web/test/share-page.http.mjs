import assert from "node:assert/strict"
import { createServer } from "node:http"
import { writeFile } from "node:fs/promises"
import { dev } from "astro"

const requests = []
let reply = { status: 200, body: {} }
const upstream = createServer((request, response) => {
  requests.push(new URL(request.url, "http://127.0.0.1"))
  response.writeHead(reply.status, {
    "content-type": typeof reply.body === "string" ? "text/plain" : "application/json",
  })
  response.end(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body))
})
await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve))
const apiMode = process.env.SHARE_API_FIXTURE
process.env.VITE_API_URL =
  apiMode === "missing"
    ? ""
    : apiMode === "invalid"
      ? "file:///fixture"
      : `http://127.0.0.1:${upstream.address().port}/api`
const server = await dev({
  root: new URL("..", import.meta.url),
  server: { host: "127.0.0.1", port: 23103 },
  logLevel: "error",
})
const results = []
const base = `http://127.0.0.1:${server.address.port}`
const info = {
  id: "ses_fixture",
  slug: "fixture",
  projectID: "project",
  directory: "/project",
  title: "Fixture title",
  version: "1&v=bad",
  time: { created: 1, updated: 1 },
}
async function check(name, run) {
  try {
    await run()
    results.push({ name, status: "pass" })
  } catch (error) {
    results.push({ name, status: "fail", error: String(error) })
  }
  console.log(results.at(-1))
}
const get = (path, headers = {}) =>
  fetch(`${base}${path}`, { headers, redirect: "manual", signal: AbortSignal.timeout(60000) })
try {
  if (apiMode)
    await check(`${apiMode} API URL returns a controlled configuration error`, async () => {
      const response = await get("/docs/s/fixture/")
      assert.equal(response.status, 503)
      assert.equal(requests.length, 0)
      await response.text()
    })
  if (!apiMode) {
    await check("share IDs remain a single upstream query parameter", async () => {
      reply = { status: 200, body: { info, messages: {} } }
      const response = await get("/docs/s/fixture&extra=injected/")
      assert.equal(response.status, 200)
      assert.equal(requests.at(-1).pathname, "/api/share_data")
      assert.deepEqual([...requests.at(-1).searchParams], [["id", "fixture&extra=injected"]])
    })
    for (const [path, id] of [
      ["fixture%26extra%3Dinjected", "fixture&extra=injected"],
      ["fixture%2526literal", "fixture%26literal"],
      ["fixture%2Bplus", "fixture+plus"],
    ]) {
      await check(`encoded share ID roundtrip ${path}`, async () => {
        reply = { status: 200, body: { info, messages: {} } }
        assert.equal((await get(`/docs/s/${path}/`)).status, 200)
        assert.deepEqual([...requests.at(-1).searchParams], [["id", id]])
      })
    }
    await check("single model and version are encoded in social metadata", async () => {
      reply = { status: 200, body: { info, messages: { a: { role: "assistant", modelID: "model&other=injected" } } } }
      const html = await (await get("/docs/s/fixture/")).text()
      const match = html.match(/property="og:image" content="([^"]+)"/)
      assert.ok(match)
      const url = new URL(match[1].replaceAll("&amp;", "&"))
      assert.equal(url.searchParams.get("model"), "model&other=injected")
      assert.equal(url.searchParams.get("version"), "v1&v=bad")
      assert.equal(url.searchParams.has("other"), false)
    })
    await check("share Home and Docs links retain their configured destinations", async () => {
      reply = { status: 200, body: { info, messages: {} } }
      const html = await (await get("/docs/s/fixture/")).text()
      const links = [...html.matchAll(/<a\b[^>]*class="links\b[^>]*>[\s\S]*?<\/a>/g)].map(([tag]) => ({
        href: tag.match(/href="([^"]+)"/)?.[1],
        text: tag.replace(/<[^>]*>/g, "").trim(),
      }))
      assert.deepEqual(links, [
        { href: "/", text: "Home" },
        { href: "/docs/", text: "Docs" },
      ])
    })
    for (const [name, status, body, expected] of [
      ["missing share", 200, { messages: {} }, 404],
      ["upstream missing share", 404, "Not found", 404],
      ["upstream failure", 503, "Unavailable", 502],
      ["non JSON upstream", 200, "Bad data", 502],
      ["null upstream", 200, null, 502],
      ["invalid info", 200, { info: { id: "ses_fixture", title: 5 }, messages: {} }, 502],
    ])
      await check(`${name} returns a controlled HTTP response`, async () => {
        reply = { status, body }
        const response = await get("/docs/s/fixture/", { cookie: "oc_locale=zh-cn" })
        assert.equal(response.status, expected)
        assert.doesNotMatch(await response.text(), /Stack Trace|Astro\.locals|TypeError|SyntaxError/)
      })
    await check("no models never generates an undefined or negative model label", async () => {
      reply = { status: 200, body: { info, messages: {} } }
      const html = await (await get("/docs/s/fixture/")).text()
      assert.equal(/undefined.*-1.*others/.test(html), false)
    })
    await check("legacy session info without newer optional display fields remains usable", async () => {
      reply = { status: 200, body: { info: { id: info.id, title: info.title, time: info.time }, messages: {} } }
      const response = await get("/docs/s/fixture/")
      assert.equal(response.status, 200)
      assert.equal((await response.text()).includes("Fixture title"), true)
    })
    await check("Ukrainian docs preference falls back to an available page", async () => {
      const response = await get("/docs/", { cookie: "oc_locale=uk" })
      assert.equal(response.status, 200)
      await response.text()
    })
    await check("legacy Ukrainian docs URLs redirect to the equivalent English page", async () => {
      const response = await get("/docs/uk/cli/?q=one")
      assert.equal(response.status, 302)
      assert.equal(new URL(response.headers.get("location"), base).pathname, "/docs/cli/")
    })
  }
} finally {
  await server.stop()
  await new Promise((resolve, reject) => upstream.close((error) => (error ? reject(error) : resolve())))
  await writeFile(new URL("../.tmp/share-page-http-results.json", import.meta.url), JSON.stringify(results, null, 2))
}
if (results.some((result) => result.status === "fail")) process.exitCode = 1
