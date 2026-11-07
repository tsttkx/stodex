import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { session, project, userMessage, historyMessages } from "../performance/timeline-stability/fixture"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

test.beforeEach(async ({ page }) => {
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
  }, fixture.serverKey)
  await mockStodexServer(page, {
    provider: fixture.provider,
    directory: session().directory,
    project: project(),
    sessions: [session()],
    pageMessages: () => ({ items: [userMessage()] }),
  })
})

for (const endpoint of ["session info", "projected history"] as const) {
  test(`a dropped ${endpoint} read recovers in the session without reloading the app`, async ({ page }) => {
    const id = session().id
    const path = endpoint === "session info" ? `/session/${id}` : `/api/session/${id}/message`
    let offline = true
    let failures = 0
    await page.route((url) => url.pathname === path, (route) => {
      if (!offline) return route.fallback()
      failures++
      return route.abort("connectionreset")
    })
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${id}`)
    const recovery = page.getByTestId("session-read-recovery")
    await expect(recovery).toBeVisible({ timeout: 12_000 })
    expect(failures).toBeGreaterThan(1)
    await expect(page.getByText(/TypeError:|Failed to fetch/)).toHaveCount(0)
    const navigation = await page.locator(".web-navigation").elementHandle()
    offline = false
    await recovery.getByRole("button").click()
    await expect(page.getByText("Build the timeline stability matrix.", { exact: true })).toBeVisible()
    await expect(recovery).toHaveCount(0)
    expect(await navigation!.evaluate((element) => element.isConnected)).toBe(true)
  })
}

test("a transient session info failure retries the read automatically", async ({ page }) => {
  const id = session().id
  let reads = 0
  await page.route((url) => url.pathname === `/session/${id}`, (route) =>
    ++reads === 1 ? route.abort("connectionreset") : route.fallback(),
  )
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${id}`)
  await expect(page.getByText("Build the timeline stability matrix.", { exact: true })).toBeVisible()
  expect(reads).toBeGreaterThan(1)
  await expect(page.getByRole("button", { name: "Restart" })).toHaveCount(0)
})

test("a legacy link to a closed local port can reopen the same session on the Web service", async ({ page }) => {
  const id = session().id
  const old = `http://localhost:${new URL(fixture.serverKey).port}`
  await page.addInitScript((servers) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: servers }))
  }, [fixture.serverKey, old])
  await page.route((url) => url.origin === old, (route) => route.abort("connectionrefused"))
  await page.goto(`/server/${base64Encode(old)}/session/${id}`)
  const link = page.getByRole("link", { name: "Open on the current Web server" })
  await expect(link).toHaveAttribute("href", `/server/${base64Encode(fixture.serverKey)}/session/${id}`)
  await link.click()
  await expect(page.getByText("Build the timeline stability matrix.", { exact: true })).toBeVisible()
})

test("slow connection shows history immediately but never opens or submits to the old host", async ({ page }) => {
  const gate = Promise.withResolvers<void>()
  const mutations: string[] = []
  page.on("request", (request) => {
    if (request.method() === "POST" && /\/api\/session\//.test(request.url()))
      mutations.push(new URL(request.url()).pathname)
  })
  await page.route("**/web/session/*/connect", async (route) => {
    await gate.promise
    await route.fulfill({ json: { connection: null } })
  })
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${session().id}`)
  try {
    await expect(page.getByText("Build the timeline stability matrix.", { exact: true })).toBeVisible()
    await expect(page.locator('[data-component="session-composer-availability"]')).toHaveAttribute("inert", "")
    await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
    await expect(page.locator('[data-component="session-composer-availability"]')).toHaveAttribute("inert", "")
    expect(mutations).toEqual([])
  } finally {
    gate.resolve()
  }
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  await expect.poll(() => mutations.some((path) => path.endsWith("/runtime/open"))).toBe(true)
})

test("leaving a slow session prevents its late connection from changing the selected session", async ({ page }) => {
  const second = session({ id: "ses_web_second", title: "Second conversation" })
  await mockStodexServer(page, {
    provider: fixture.provider,
    directory: session().directory,
    project: project(),
    sessions: [session(), second],
    pageMessages: () => ({ items: [] }),
  })
  const gate = Promise.withResolvers<void>()
  const handled = Promise.withResolvers<void>()
  await page.route("**/web/session/*/connect", async (route) => {
    if (route.request().url().includes(second.id)) return route.fulfill({ json: { connection: null } })
    await gate.promise
    await route
      .fulfill({
        json: {
          connection: {
            url: `http://localhost:${new URL(fixture.serverKey).port}`,
            authorization: `Basic ${Buffer.from("stodex:test-only-handoff").toString("base64")}`,
          },
        },
      })
      .catch(() => undefined)
    handled.resolve()
  })
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${session().id}`)
  await expect(page.locator('[data-component="session-composer-availability"]')).toHaveAttribute("inert", "")
  await page.locator(`a[href$="/session/${second.id}"]`).first().click()
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  gate.resolve()
  await handled.promise
  await expect(page).toHaveURL(new RegExp(`/server/${base64Encode(fixture.serverKey)}/session/${second.id}`))
})

test("historical Web session keeps its service URL while submitting to its authenticated CLI host", async ({ page }) => {
  await page.route(/\/api\/session\/[^/]+\/(?:model|agent|prompt)$/, (route) => route.fulfill({ json: { data: true } }))
  const target = `http://localhost:${new URL(fixture.serverKey).port}`
  const authorization = `Basic ${Buffer.from("stodex:test-only-handoff").toString("base64")}`
  const sent: { origin: string; authorization?: string }[] = []
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === `/api/session/${session().id}/prompt`)
      sent.push({ origin: new URL(request.url()).origin, authorization: request.headers().authorization })
  })
  await page.route(`**/web/session/${session().id}/connect`, (route) =>
    route.fulfill({
      json: { connection: new URL(route.request().url()).origin === target ? null : { url: target, authorization } },
    }),
  )
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${session().id}`)
  await expect(page).toHaveURL(new RegExp(`/server/${base64Encode(fixture.serverKey)}/session/${session().id}$`))
  await expect(page.locator('[data-component="session-composer-availability"]')).not.toHaveAttribute("inert")
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill("Continue this historical conversation")
  await expect(page.locator('[data-action="prompt-submit"]:visible')).toBeEnabled()
  await editor.press("Enter")
  await expect.poll(() => sent.length).toBe(1)
  expect(sent).toEqual([{ origin: target, authorization }])
  await expect(page.locator('[data-component="session-composer-availability"]')).not.toHaveAttribute("inert")
  await expect(page.getByText("Connection failed", { exact: true })).toHaveCount(0)
})

test("binding an execution host preserves the history already visible above the last reply", async ({ page }) => {
  const turns = historyMessages(6)
  const id = session().id
  const owner = `http://localhost:${new URL(fixture.serverKey).port}`
  const connect = Promise.withResolvers<void>()
  const older = Promise.withResolvers<void>()
  await mockStodexServer(page, {
    provider: fixture.provider, directory: session().directory, project: project(), sessions: [session()],
    pageMessages: (_id, limit, before) => {
      const end = before ? turns.findIndex(message => message.info.id === before) : turns.length
      const start = Math.max(0, end - (limit ?? 2))
      return { items: turns.slice(start, end), cursor: start ? turns[start].info.id : undefined }
    },
  })
  await page.route(`**/web/session/${id}/connect`, async route => {
    await connect.promise
    await route.fulfill({ json: { connection: { url: owner, authorization: "Basic " + btoa("stodex:test-owner") } } })
  })
  await page.route(url => url.origin === owner && url.searchParams.has("before"), async route => {
    await older.promise
    await route.fallback()
  })
  try {
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${id}`)
    const priorReply = page.locator(`[data-timeline-part-id="${turns.at(-3)!.parts[0]!.id}"]`)
    await expect(priorReply).toBeInViewport()
    const top = await priorReply.evaluate(el => el.getBoundingClientRect().top)
    connect.resolve()
    await expect(page.locator('[data-component="session-composer-availability"]')).not.toHaveAttribute("inert")
    await expect(priorReply).toBeInViewport()
    expect(Math.abs(await priorReply.evaluate(el => el.getBoundingClientRect().top) - top)).toBeLessThan(2)
  } finally {
    connect.resolve()
    older.resolve()
  }
})

test("losing the execution host keeps the bookmark and draft and re-resolves through the Web service", async ({ page }) => {
  const id = session().id
  const url = `/server/${base64Encode(fixture.serverKey)}/session/${id}`
  const old = `http://localhost:${new URL(fixture.serverKey).port}`
  const stream = await installSseTransport(page, { server: old })
  const requests: string[] = []
  let closed = false
  let verified = 0
  await page.route(`**/web/session/${id}/connect`, (route) => {
    if (new URL(route.request().url()).origin === fixture.serverKey) verified++
    return route.fulfill({ json: { connection: closed ? null : {
      url: old, authorization: `Basic ${Buffer.from("stodex:owner").toString("base64")}`,
    } } })
  })
  page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname.endsWith("/prompt")) requests.push(new URL(r.url()).origin)
  })
  await page.goto(url)
  await stream.waitForConnection()
  await stream.send({ directory: "global", payload: { type: "server.connected", properties: {} } })
  const editor = page.locator('[data-component="prompt-input"]')
  await expect(page.locator('[data-component="session-composer-availability"]')).not.toHaveAttribute("inert")
  await editor.fill("Keep my unsent draft when the CLI closes")
  closed = true
  await stream.disconnect()
  await expect.poll(() => verified).toBeGreaterThan(1)
  await expect(page).toHaveURL(new RegExp(url + "$"))
  await expect(editor).toHaveText("Keep my unsent draft when the CLI closes")
  await page.reload()
  await expect(page.getByText("Build the timeline stability matrix.", { exact: true })).toBeVisible()
  await expect(editor).toHaveText("Keep my unsent draft when the CLI closes")
  expect(requests).toEqual([])
})

test("failed session handoff blocks sending and can be retried", async ({ page }) => {
  let failed = true
  await page.route(`**/web/session/${session().id}/connect`, (route) =>
    route.fulfill({ status: failed ? 503 : 200, json: failed ? { message: "Unavailable" } : { connection: null } }),
  )
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${session().id}`)
  await expect(page.getByRole("alert")).toContainText("Connection failed")
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  await expect(page.locator('[data-component="session-composer-availability"]')).toHaveAttribute("inert", "")
  failed = false
  await page.getByRole("button", { name: "Retry", exact: true }).click()
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
})

test("a transient handoff failure recovers without manual Retry or duplicate submission", async ({ page }) => {
  let attempts = 0
  const prompts: string[] = []
  await page.route(`**/web/session/${session().id}/connect`, (route) => {
    attempts++
    if (attempts === 1) return route.abort("connectionreset")
    return route.fulfill({
      status: attempts < 3 ? 503 : 200,
      json: attempts < 3 ? { message: "Starting" } : { connection: null },
    })
  })
  await page.route(/\/api\/session\/[^/]+\/(?:model|agent|prompt)$/, (route) => {
    if (route.request().url().endsWith("/prompt")) prompts.push(route.request().postData() ?? "")
    return route.fulfill({ json: { data: true } })
  })
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${session().id}`)
  await expect(page.locator('[data-component="session-composer-availability"]')).not.toHaveAttribute("inert")
  expect(attempts).toBe(3)
  await expect(page.getByText("Connection failed", { exact: true })).toHaveCount(0)
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill("Continue after connection recovery")
  await editor.press("Enter")
  await expect.poll(() => prompts.length).toBe(1)
})

test("a recovered event stream clears an exhausted transient connection failure", async ({ page }) => {
  const stream = await installSseTransport(page, { server: fixture.serverKey })
  let unavailable = true
  await page.route(`**/web/session/${session().id}/connect`, (route) =>
    route.fulfill({
      status: unavailable ? 503 : 200,
      json: unavailable ? { message: "Unavailable" } : { connection: null },
    }),
  )
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${session().id}`)
  await stream.waitForConnection()
  await stream.send({ directory: "global", payload: { type: "server.connected", properties: {} } })
  await expect(page.getByRole("alert")).toContainText("Connection failed")
  unavailable = false
  await stream.disconnect()
  await stream.waitForConnection({ after: 1 })
  await stream.send({ directory: "global", payload: { type: "server.connected", properties: {} } })
  await expect(page.locator('[data-component="session-composer-availability"]')).not.toHaveAttribute("inert")
  await expect(page.getByText("Connection failed", { exact: true })).toHaveCount(0)
})

test("an expired credential returns an inline connection error instead of blocking the browser", async ({ page }) => {
  const requests: string[] = []
  await page.route(`**/web/session/${session().id}/connect`, (route) => {
    requests.push(route.request().url())
    return route.fulfill({
      status: 401,
      headers: { "www-authenticate": 'Basic realm="Secure Area"' },
      json: { message: "Authentication required" },
    })
  })
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${session().id}`)
  await expect(page.getByRole("alert")).toContainText("Connection failed")
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  expect(requests).toHaveLength(1)
  await page.getByRole("button", { name: "Retry", exact: true }).click()
  await expect.poll(() => requests.length).toBe(2)
  await expect(page.getByRole("alert")).toContainText("Connection failed")
})

test("returning to cached sessions across owners keeps the composer connected", async ({ page }) => {
  const first = session()
  const second = session({ id: "ses_web_cached_second", title: "Cached second conversation" })
  const target = `http://localhost:${new URL(fixture.serverKey).port}`
  await mockStodexServer(page, {
    provider: fixture.provider,
    directory: first.directory,
    project: project(),
    sessions: [first, second],
    pageMessages: (id) => {
      const message = userMessage()
      return {
        items: [
          {
            info: { ...message.info, id: `msg_${id}`, sessionID: id },
            parts: message.parts.map((part) => ({ ...part, sessionID: id })),
          },
        ],
      }
    },
  })
  await page.route("**/web/session/*/connect", (route) => {
    const url = new URL(route.request().url())
    const owner = url.pathname.includes(second.id) ? target : fixture.serverKey
    return route.fulfill({
      json: {
        connection:
          url.origin === owner
            ? null
            : {
                url: owner,
                authorization: `Basic ${Buffer.from("stodex:test-only-handoff").toString("base64")}`,
              },
      },
    })
  })
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${first.id}`)
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  const navigation = await page.locator(".web-navigation").elementHandle()
  const historyRow = await page.locator(`[data-session-id="${first.id}"]`).elementHandle()
  for (const current of [second, first, second, first, second, first]) {
    await page.locator(`a[href$="/session/${current.id}"]`).first().click()
    await expect(page).toHaveURL(new RegExp(`/server/${base64Encode(fixture.serverKey)}/session/${current.id}$`))
    await expect(page.getByText("Build the timeline stability matrix.", { exact: true })).toBeVisible()
    await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
    await expect(page.getByText("Connecting to session…", { exact: true })).toHaveCount(0)
    expect(await navigation!.evaluate((element) => element.isConnected)).toBe(true)
    expect(await historyRow!.evaluate((element) => element.isConnected)).toBe(true)
  }
})

test("live connections are reused, but a stream reconnect invalidates session verification", async ({ page }) => {
  const first = session()
  const second = session({ id: "ses_web_live_second", title: "Live second conversation" })
  await mockStodexServer(page, {
    provider: fixture.provider,
    directory: first.directory,
    project: project(),
    sessions: [first, second],
    pageMessages: () => ({ items: [] }),
  })
  const stream = await installSseTransport(page, { server: fixture.serverKey })
  const connections: string[] = []
  await page.route("**/web/session/*/connect", (route) => {
    connections.push(route.request().url())
    return route.fulfill({ json: { connection: null } })
  })
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${first.id}`)
  await stream.waitForConnection()
  await stream.send({ directory: "global", payload: { type: "server.connected", properties: {} } })
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  for (const current of [second, first, second, first]) {
    await page.locator(`a[href$="/session/${current.id}"]`).first().click()
    await expect(page).toHaveURL(new RegExp(`/session/${current.id}$`))
    await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  }
  expect(connections).toHaveLength(2)
  await stream.disconnect()
  await stream.waitForConnection({ after: 1 })
  await stream.send({ directory: "global", payload: { type: "server.connected", properties: {} } })
  await page.locator(`a[href$="/session/${second.id}"]`).first().click()
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  expect(connections).toHaveLength(3)
})

test("event stream reconnect preserves the draft and allows one subsequent submission", async ({ page }) => {
  const stream = await installSseTransport(page, { server: fixture.serverKey })
  const prompts: string[] = []
  await page.route(/\/api\/session\/[^/]+\/(?:model|agent|prompt)$/, (route) => {
    if (new URL(route.request().url()).pathname.endsWith("/prompt")) prompts.push(route.request().postData() ?? "")
    return route.fulfill({ json: { data: true } })
  })
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${session().id}`)
  await stream.waitForConnection()
  await stream.send({ directory: "global", payload: { type: "server.connected", properties: {} } })
  const editor = page.locator('[data-component="prompt-input"]')
  await expect(page.locator('[data-component="session-composer-availability"]')).not.toHaveAttribute("inert")
  await editor.fill("Keep this draft through reconnection")
  await stream.disconnect()
  await expect(editor).toHaveText("Keep this draft through reconnection")
  await stream.waitForConnection({ after: 1 })
  await stream.send({ directory: "global", payload: { type: "server.connected", properties: {} } })
  await expect(editor).toHaveText("Keep this draft through reconnection")
  expect(prompts).toHaveLength(0)
  await expect(page.getByText("Connection failed", { exact: true })).toHaveCount(0)
  await editor.press("Enter")
  await expect.poll(() => prompts.length).toBe(1)
})

test("session navigation retains the composer and shows only a centered loading spinner until history arrives", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.addInitScript(() =>
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } })),
  )
  const first = session()
  const second = session({ id: "ses_loading_second", title: "Loading second conversation" })
  const gate = Promise.withResolvers<void>()
  await mockStodexServer(page, {
    provider: fixture.provider,
    directory: first.directory,
    project: project(),
    sessions: [first, second],
    beforeMessagesResponse: ({ sessionID }) => (sessionID === second.id ? gate.promise : Promise.resolve()),
    pageMessages: (id) => {
      const message = userMessage()
      return {
        items: [
          {
            info: { ...message.info, id: `msg_${id}`, sessionID: id },
            parts: message.parts.map((part) => ({
              ...part,
              id: `part_${id}`,
              messageID: `msg_${id}`,
              sessionID: id,
              text: id === first.id ? "FIRST_SESSION_CONTENT" : "SECOND_SESSION_CONTENT",
            })),
          },
        ],
      }
    },
  })
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${first.id}`)
  await expect(page.getByText("FIRST_SESSION_CONTENT", { exact: true })).toBeVisible()
  const input = page.locator('[data-component="prompt-input"]')
  const retained = await input.elementHandle()
  const dock = page.locator('[data-component="session-prompt-dock"]')
  const before = (await dock.boundingBox())!
  try {
    await page.locator(`a[href$="/session/${second.id}"]`).first().click()
    const loading = page.locator('[data-component="web-session-loading"]')
    await expect(loading).toBeVisible()
    await expect(input).toBeVisible()
    expect(await retained!.evaluate((element) => element.isConnected)).toBe(true)
    await expect(page.getByText("FIRST_SESSION_CONTENT", { exact: true })).toHaveCount(0)
    await expect(page.getByText("Connecting to session…", { exact: true })).toHaveCount(0)
    const current = (await dock.boundingBox())!
    expect(Math.abs(current.y - before.y)).toBeLessThan(2)
    expect(Math.abs(current.height - before.height)).toBeLessThan(2)
    const region = (await loading.boundingBox())!
    const spinner = (await loading.locator("span").boundingBox())!
    expect(Math.abs(spinner.x + spinner.width / 2 - region.x - region.width / 2)).toBeLessThan(2)
    expect(Math.abs(spinner.y + spinner.height / 2 - region.y - region.height / 2)).toBeLessThan(2)
    await page.screenshot({ path: ".tmp/session-switch-loading.png" })
  } finally {
    gate.resolve()
  }
  await expect(page.getByText("SECOND_SESSION_CONTENT", { exact: true })).toBeVisible()
  await expect(page.locator('[data-component="web-session-loading"]')).toHaveCount(0)
  await page.locator(`a[href$="/session/${first.id}"]`).first().click()
  await expect(page.getByText("FIRST_SESSION_CONTENT", { exact: true })).toBeVisible()
  await expect(page.locator('[data-component="web-session-loading"]')).toHaveCount(0)
  expect(await retained!.evaluate((element) => element.isConnected)).toBe(true)
})
