import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { session, project, userMessage } from "../performance/timeline-stability/fixture"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

test.beforeEach(async ({ page }) => {
  await mockStodexServer(page, {
    provider: fixture.provider,
    directory: session().directory,
    project: project(),
    sessions: [session()],
    pageMessages: () => ({ items: [userMessage()] }),
  })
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

test("historical Web session changes to its CLI transport before submitting", async ({ page }) => {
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
  await expect(page).toHaveURL(new RegExp(`/server/${base64Encode(target)}/session/${session().id}`))
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill("Continue this historical conversation")
  await expect(page.locator('[data-action="prompt-submit"]:visible')).toBeEnabled()
  await editor.press("Enter")
  await expect.poll(() => sent.length).toBe(1)
  expect(sent).toEqual([{ origin: target, authorization }])
  await expect(page.locator(".web-connection-status")).toHaveAttribute("title", new RegExp("localhost"))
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
    const owner = current.id === second.id ? target : fixture.serverKey
    await expect(page).toHaveURL(new RegExp(`/server/${base64Encode(owner)}/session/${current.id}$`))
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

test("Web connection label follows stream loss and recovery", async ({ page }) => {
  const stream = await installSseTransport(page, { server: fixture.serverKey })
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${session().id}`)
  await stream.waitForConnection()
  await stream.send({ directory: "global", payload: { type: "server.connected", properties: {} } })
  const label = page.locator(".web-connection-status")
  await expect(label).toHaveAttribute("data-state", "connected")
  await stream.disconnect()
  await expect(label).toHaveAttribute("data-state", "disconnected")
  await stream.waitForConnection({ after: 1 })
  await stream.send({ directory: "global", payload: { type: "server.connected", properties: {} } })
  await expect(label).toHaveAttribute("data-state", "connected")
  await page.screenshot({ path: ".tmp/web-luna-acceptance/web-connected-status.png" })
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
