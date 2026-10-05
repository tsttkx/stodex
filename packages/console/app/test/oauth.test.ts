import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test"
import { AsyncLocalStorage } from "node:async_hooks"
import { createClient } from "@openauthjs/openauth/client"

type Session = {
  data: Record<string, unknown>
  update: (
    value: Record<string, unknown> | ((value: Record<string, unknown>) => Record<string, unknown>),
  ) => Promise<void>
  clear: () => Promise<void>
}
const sessions = new Map<string, Map<string, Session>>()
const requests = new AsyncLocalStorage<{ browser: string; request: Request; locals: Record<string, unknown> }>()
const sessionOptions: { name: string; maxAge: number; cookie: { secure: boolean; httpOnly: boolean } }[] = []
const exchanges: URLSearchParams[] = []
const codes = new Map<string, { challenge: string | null; redirect: string }>()
const token = `${Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url")}.${Buffer.from(JSON.stringify({ type: "account", sub: "acc_fixture", properties: { accountID: "acc_fixture", email: "fixture@example.test" } })).toString("base64url")}.fixture`
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    if (new URL(request.url).pathname !== "/token") return new Response(null, { status: 404 })
    const body = new URLSearchParams(await request.text())
    exchanges.push(body)
    const code = codes.get(body.get("code") ?? "")
    if (!code || code.redirect !== body.get("redirect_uri"))
      return Response.json({ error: "invalid_grant" }, { status: 400 })
    if (code.challenge) {
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body.get("code_verifier") ?? ""))
      if (Buffer.from(digest).toString("base64url") !== code.challenge)
        return Response.json({ error: "invalid_grant" }, { status: 400 })
    }
    codes.delete(body.get("code")!)
    return Response.json({ access_token: token, refresh_token: "fixture-refresh", expires_in: 3600 })
  },
})
const client = createClient({ clientID: "app", issuer: `http://127.0.0.1:${server.port}` })
let authorize: typeof import("../src/routes/auth/authorize").GET
let callback: typeof import("../src/routes/auth/[...callback]").GET
let status: typeof import("../src/routes/auth/status").GET

beforeAll(async () => {
  await mock.module("@openauthjs/openauth/client", () => ({ createClient: () => client }))
  await mock.module("@opencode-ai/console-resource", () => ({
    Resource: { ZEN_SESSION_SECRET: { value: "local-session-secret" } },
  }))
  await mock.module("solid-js/web", () => ({ getRequestEvent: () => requests.getStore() }))
  await mock.module("@solidjs/router", () => ({
    redirect: (location: string) => new Response(null, { status: 302, headers: { location } }),
  }))
  await mock.module("@solidjs/start/http", () => ({
    useSession: async (options: (typeof sessionOptions)[number]) => {
      sessionOptions.push(options)
      const browser = requests.getStore()!.browser
      if (!sessions.has(browser)) sessions.set(browser, new Map())
      const records = sessions.get(browser)!
      if (!records.has(options.name)) {
        const session: Session = {
          data: {},
          async update(value) {
            session.data = { ...session.data, ...(typeof value === "function" ? value(session.data) : value) }
          },
          async clear() {
            session.data = {}
          },
        }
        records.set(options.name, session)
      }
      return records.get(options.name)!
    },
  }))
  authorize = (await import("../src/routes/auth/authorize")).GET
  callback = (await import("../src/routes/auth/[...callback]")).GET
  status = (await import("../src/routes/auth/status")).GET
})
beforeEach(() => {
  sessions.clear()
  exchanges.length = 0
  sessionOptions.length = 0
  codes.clear()
})
afterAll(async () => {
  await server.stop(true)
  mock.restore()
})

function invoke(fn: typeof authorize | typeof status, path: string, browser = "one") {
  const event = { browser, request: new Request(`https://console.example.test${path}`), locals: {} }
  return requests.run(event, () =>
    fn(event as unknown as Parameters<typeof authorize>[0] & Parameters<typeof status>[0]),
  )
}

async function begin(next = "", browser = "one") {
  const response = await invoke(authorize, `/auth/authorize?continue=${encodeURIComponent(next)}`, browser)
  expect(response.status).toBe(302)
  const url = new URL(response.headers.get("location")!)
  const redirect = new URL(url.searchParams.get("redirect_uri")!)
  const code = `code-${crypto.randomUUID()}`
  codes.set(code, { challenge: url.searchParams.get("code_challenge"), redirect: redirect.toString() })
  redirect.searchParams.set("code", code)
  redirect.searchParams.set("state", url.searchParams.get("state")!)
  return { url, redirect, code }
}

test("authorization binds PKCE to a short-lived HTTP-only secure challenge session", async () => {
  const flow = await begin()
  expect(flow.url.searchParams.get("code_challenge_method")).toBe("S256")
  expect(flow.url.searchParams.get("code_challenge")).toBeTruthy()
  const challenge = sessionOptions.find((options) => options.name === "auth-challenge")
  expect(challenge?.maxAge).toBe(600)
  expect(challenge?.cookie).toMatchObject({ secure: true, httpOnly: true })
  const response = await invoke(status, "/auth/status")
  expect(await response.text()).not.toContain("verifier")
})

test.each(["missing", "wrong", "other-browser"])("rejects %s state before exchanging a code", async (kind) => {
  const flow = await begin()
  if (kind === "missing") flow.redirect.searchParams.delete("state")
  if (kind === "wrong") flow.redirect.searchParams.set("state", "wrong-state")
  const response = await invoke(
    callback,
    flow.redirect.pathname + flow.redirect.search,
    kind === "other-browser" ? "two" : "one",
  )
  expect(response.status).toBe(400)
  expect(exchanges).toEqual([])
  expect(sessions.get(kind === "other-browser" ? "two" : "one")?.get("auth")?.data.current).toBeUndefined()
})

test("valid state completes login, sends the verifier and retains the requested local destination", async () => {
  const flow = await begin("/black/subscribe/20")
  const response = await invoke(callback, flow.redirect.pathname + flow.redirect.search)
  expect(response.status).toBe(302)
  expect(response.headers.get("location")).toBe("/black/subscribe/20")
  expect(exchanges).toHaveLength(1)
  expect(exchanges[0].get("code_verifier")).toBeTruthy()
  expect(sessions.get("one")?.get("auth")?.data.current).toBe("acc_fixture")
  expect(sessionOptions.find((options) => options.name === "auth")?.cookie.secure).toBe(true)
})

test("a consumed callback cannot be replayed", async () => {
  const flow = await begin()
  expect((await invoke(callback, flow.redirect.pathname + flow.redirect.search)).status).toBe(302)
  const response = await invoke(callback, flow.redirect.pathname + flow.redirect.search)
  expect(response.status).toBe(400)
  expect(exchanges).toHaveLength(1)
})

test("a callback cannot change the redirect URI bound to its challenge", async () => {
  const flow = await begin("/black/subscribe/20")
  const response = await invoke(callback, "/auth/callback/black/subscribe/100" + flow.redirect.search)
  expect(response.status).toBe(400)
  expect(exchanges).toEqual([])
})

test.each([
  "//outside.example",
  "/\\outside.example",
  "/../../outside",
  "https://outside.example",
  "/\t/outside.example",
  "/\r\n/outside.example",
])("rejects unsafe continuation %s", async (next) => {
  const response = await invoke(authorize, `/auth/authorize?continue=${encodeURIComponent(next)}`)
  expect(response.status).toBe(400)
  expect(response.headers.get("location")).toBeNull()
})

test("failed exchanges do not reflect authorization codes or state", async () => {
  const flow = await begin()
  codes.clear()
  const response = await invoke(callback, flow.redirect.pathname + flow.redirect.search)
  expect(response.status).toBe(500)
  const body = await response.text()
  expect(body).not.toContain(flow.code)
  expect(body).not.toContain(flow.redirect.searchParams.get("state")!)
})
