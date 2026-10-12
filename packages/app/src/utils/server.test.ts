import { describe, expect, test } from "bun:test"
import { authFromToken, authTokenFromCredentials, createSdkForServer, webAuth } from "./server"

test("keeps Web link authentication across reloads in the current tab and server", () => {
  const url = "http://127.0.0.1:49157"
  const key = `stodex.web-auth:${url}`
  sessionStorage.removeItem(key)
  const auth = { username: "stodex", password: "secret:with:colons" }
  expect(webAuth(url, `?auth_token=${encodeURIComponent(authTokenFromCredentials(auth))}`)).toEqual(auth)
  expect(webAuth(url, "")).toEqual(auth)
  expect(webAuth("http://127.0.0.1:49158", "")).toBeUndefined()
  expect(localStorage.getItem(key)).toBeNull()
  const replacement = { username: "stodex", password: "new-secret" }
  expect(webAuth(url, `?auth_token=${encodeURIComponent(authTokenFromCredentials(replacement))}`)).toEqual(replacement)
  expect(webAuth(url, "")).toEqual(replacement)
  expect(webAuth(url, "?auth_token=invalid")).toBeUndefined()
  expect(webAuth(url, "")).toBeUndefined()
  expect(sessionStorage.getItem(key)).toBeNull()
})

describe("authFromToken", () => {
  test("decodes basic auth credentials from auth_token", () => {
    expect(authFromToken(btoa("kit:secret"))).toEqual({ username: "kit", password: "secret" })
  })

  test("defaults blank username to stodex", () => {
    expect(authFromToken(btoa(":secret"))).toEqual({ username: "stodex", password: "secret" })
  })

  test("ignores malformed tokens", () => {
    expect(authFromToken("not base64")).toBeUndefined()
    expect(authFromToken(btoa("missing-separator"))).toBeUndefined()
  })
})

describe("authTokenFromCredentials", () => {
  test.each([
    { username: "用户", password: "密码🔑:尾部" },
    { username: "café", password: "résumé" },
    { password: "中文密码" },
  ])("encodes UTF-8 credentials compatibly with the server: %j", (credentials) => {
    const username = credentials.username ?? "stodex"
    const token = authTokenFromCredentials(credentials)
    expect(token).toBe(Buffer.from(`${username}:${credentials.password}`, "utf8").toString("base64"))
    expect(authFromToken(token)).toEqual({ username, password: credentials.password })
  })

  test("encodes credentials with the default username", () => {
    expect(authTokenFromCredentials({ password: "secret" })).toBe(btoa("stodex:secret"))
  })
})

test("server SDK preserves tuple headers and overrides stale authorization", async () => {
  const requests: Request[] = []
  const client = createSdkForServer({
    server: { url: "http://localhost:4096", username: "用户", password: "密码" },
    headers: [
      ["x-custom", "one"],
      ["x-custom", "two"],
      ["authorization", "Basic stale"],
    ],
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(new Request(input, init))
      return Response.json({ healthy: true, version: "fixture" })
    }) as typeof fetch,
  })
  const result = await client.global.health()
  expect(result.data?.healthy).toBe(true)
  expect(requests[0]?.headers.get("x-custom")).toBe("one, two")
  expect(requests[0]?.headers.get("authorization")).toBe(`Basic ${Buffer.from("用户:密码").toString("base64")}`)
  expect(requests[0]?.headers.has("0")).toBe(false)
  expect(requests[0]?.credentials).toBe("omit")
})

test("an API authentication challenge returns to the caller without browser credential negotiation", async () => {
  const requests: Request[] = []
  const client = createSdkForServer({
    server: { url: "http://localhost:4096", password: "expired" },
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(new Request(input, init))
      return new Response(null, { status: 401, headers: { "www-authenticate": 'Basic realm="Secure Area"' } })
    }) as typeof fetch,
  })
  const result = await client.global.health()
  expect(result.response.status).toBe(401)
  expect(requests).toHaveLength(1)
  expect(requests[0]?.credentials).toBe("omit")
  expect(requests[0]?.headers.get("authorization")).toBe(`Basic ${btoa("stodex:expired")}`)
})
