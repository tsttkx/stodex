import { expect, test } from "bun:test"
import { createRequire } from "node:module"
import path from "node:path"

const require = createRequire(import.meta.url)
const source = await Bun.file(path.join(path.dirname(require.resolve("@solidjs/start/server")), "handler.js")).text()
const start = source.indexOf("function produceResponseWithEventHeaders(")
if (start < 0) throw new Error("Missing installed response header implementation")
const load = new Function("getRequestEvent", `${source.slice(start)}\nreturn produceResponseWithEventHeaders;`)

function merge(response: Response, headers: Headers): Response {
  return load(() => ({ response: { headers } }))(response)
}

test("API response preserves both the consumed challenge cookie and the new login cookie", () => {
  const headers = new Headers()
  headers.append("set-cookie", "auth-challenge=; Path=/; HttpOnly; SameSite=Lax")
  headers.append("set-cookie", "auth=fixture; Path=/; HttpOnly")
  const response = merge(Response.redirect("https://console.example.test/bench"), headers)
  expect(response.status).toBe(302)
  expect(response.headers.get("location")).toBe("https://console.example.test/bench")
  expect(response.headers.getSetCookie()).toEqual(headers.getSetCookie())
})

test("cloning a route response retains its separate cookies", () => {
  const headers = new Headers()
  headers.append("set-cookie", "first=fixture; Path=/")
  headers.append("set-cookie", "second=fixture; Path=/")
  expect(merge(new Response("fixture", { headers }), new Headers()).headers.getSetCookie()).toEqual(
    headers.getSetCookie(),
  )
})

test("middleware cookies and route cookies coexist while ordinary headers retain override semantics", async () => {
  const route = new Response("fixture", {
    status: 201,
    headers: { "set-cookie": "route=fixture; Path=/", "x-source": "route" },
  })
  const middleware = new Headers({ "set-cookie": "locale=zh; Path=/", "x-source": "middleware" })
  const response = merge(route, middleware)
  expect(response.status).toBe(201)
  expect(response.headers.get("x-source")).toBe("middleware")
  expect(response.headers.getSetCookie()).toEqual(["route=fixture; Path=/", "locale=zh; Path=/"])
  expect(await response.text()).toBe("fixture")
})
