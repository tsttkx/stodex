import { expect, test, type Page, type Route } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { assistantMessage, session, textPart, userMessage, userText } from "../performance/timeline-stability/fixture"

const serverA = process.env.PLAYWRIGHT_CANONICAL_SERVER ?? fixture.serverKey
const serverB = `http://127.0.0.1:${Number(new URL(serverA).port) + 1}`
const sessionID = "ses_unknown_server_shared"
const draftID = "draft_unknown_server"
const directoryA = "C:/Stodex/ServerA"
const directoryB = "C:/Stodex/ServerB"
const href = (key: string) => `/server/${base64Encode(key)}/session/${sessionID}`
const recovery = (page: Page) => page.locator('[data-component="missing-server-route"]')

test("an unregistered server link stays isolated, registers through the existing form and reloads the same history", async ({
  page,
}) => {
  const state = await setup(page)
  await page.goto(href(serverB))
  await expect(recovery(page)).toBeVisible()
  await expect(recovery(page).getByLabel("Server address")).toHaveValue(serverB)
  await expect(recovery(page).getByLabel("Server address")).toHaveAttribute("readonly", "")
  expect(
    await page.evaluate(() => JSON.parse(localStorage.getItem("stodex.window.browser.dat:tabs") ?? "[]")),
  ).toContainEqual({
    type: "session",
    server: serverB,
    sessionId: sessionID,
  })
  expect(state.targetReads(serverA)).toEqual([])
  expect(state.targetReads(serverB)).toEqual([])
  await recovery(page).getByRole("button", { name: "Add server", exact: true }).click()
  await expect(page.getByText("B recovered transcript", { exact: true })).toBeVisible()
  await expect(page).toHaveURL(new RegExp(`${href(serverB)}$`))
  await expect(recovery(page)).toHaveCount(0)
  expect(state.targetReads(serverA)).toEqual([])
  expect(state.targetReads(serverB).length).toBeGreaterThan(0)
  await page.reload()
  await expect(page.getByText("B recovered transcript", { exact: true })).toBeVisible()
  await expect(page).toHaveURL(new RegExp(`${href(serverB)}$`))
  expect(state.targetReads(serverA)).toEqual([])
  expect(state.errors).toEqual([])
})

test("a failed target health check keeps the original link and never adopts default-server history", async ({
  page,
}) => {
  const state = await setup(page, { health: "failed" })
  await page.goto(href(serverB))
  await recovery(page).getByRole("button", { name: "Add server", exact: true }).click()
  await expect(recovery(page).getByText("Could not connect to server", { exact: true })).toBeVisible()
  await expect(page).toHaveURL(new RegExp(`${href(serverB)}$`))
  await expect(recovery(page).getByLabel("Server address")).toHaveValue(serverB)
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("stodex.global.dat:server") ?? "{}").list)).toEqual([
    serverA,
  ])
  expect(state.targetReads(serverA)).toEqual([])
  expect(state.targetReads(serverB)).toEqual([])
  await recovery(page).getByLabel("Username (optional)", { exact: true }).press("Escape")
  await expect(page).toHaveURL(/(?:\/$|\/new-session(?:\?|$))/)
  await page.goto(href(serverB))
  await expect(recovery(page).getByRole("button", { name: "Add server", exact: true })).toBeVisible()
  expect(state.errors).toEqual([])
})

test("an authenticated target uses credentials entered into its recovery form only", async ({ page }) => {
  const state = await setup(page, { health: "auth" })
  await page.goto(href(serverB))
  await recovery(page).getByRole("button", { name: "Add server", exact: true }).click()
  await expect(recovery(page).getByText("Could not connect to server", { exact: true })).toBeVisible()
  expect(state.targetReads(serverA)).toEqual([])
  expect(state.targetReads(serverB)).toEqual([])
  await recovery(page).getByLabel("Username (optional)", { exact: true }).fill("route-test")
  await recovery(page).getByLabel("Password (optional)", { exact: true }).fill("fixture-password")
  await recovery(page).getByRole("button", { name: "Add server", exact: true }).click()
  await expect(page.getByText("B recovered transcript", { exact: true })).toBeVisible()
  expect(state.targetReads(serverB).every((request) => request.authorization === state.authorization)).toBe(true)
  expect(
    state.requests.filter((request) => request.origin === serverA).every((request) => !request.authorization),
  ).toBe(true)
  expect(state.targetReads(serverA)).toEqual([])
  expect(state.errors).toEqual([])
})

for (const [label, segment] of [
  ["malformed", "not-base64"],
  ["non-HTTP", base64Encode("ssh:unregistered-host")],
  ["unsafe scheme", base64Encode("javascript:alert(1)")],
] as const) {
  test(`${label} server keys show a recoverable local error without contacting the default session`, async ({
    page,
  }) => {
    const state = await setup(page)
    await page.goto(`/server/${segment}/session/${sessionID}`)
    await expect(recovery(page).getByRole("alert")).toBeVisible()
    await expect(recovery(page).getByRole("button", { name: "Add server", exact: true })).toHaveCount(0)
    expect(state.targetReads(serverA)).toEqual([])
    expect(state.targetReads(serverB)).toEqual([])
    await recovery(page).getByRole("link", { name: "Go to home" }).click()
    await expect(page).toHaveURL(/(?:\/$|\/new-session(?:\?|$))/)
    expect(state.errors).toEqual([])
  })
}

test("a draft with an explicit missing server keeps its directory and identity when that server is registered", async ({
  page,
}) => {
  const state = await setup(page, { draftServer: serverB })
  await page.goto(`/new-session?draftId=${draftID}`)
  await expect(recovery(page)).toBeVisible()
  await page.reload()
  await expect(recovery(page)).toBeVisible()
  await expect(page).toHaveURL(new RegExp(`/new-session\\?draftId=${draftID}$`))
  expect(
    await page.evaluate(() => JSON.parse(localStorage.getItem("stodex.window.browser.dat:tabs") ?? "[]")),
  ).toContainEqual({
    type: "draft",
    draftID,
    server: serverB,
    directory: directoryB,
  })
  expect(state.targetReads(serverA)).toEqual([])
  await recovery(page).getByRole("button", { name: "Add server", exact: true }).click()
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  await expect(page).toHaveURL(new RegExp(`/new-session\\?draftId=${draftID}$`))
  await expect
    .poll(() => state.requests.some((request) => request.origin === serverB && request.directory === directoryB))
    .toBe(true)
  expect(state.requests.some((request) => request.origin === serverA && request.directory === directoryB)).toBe(false)
  expect(state.requests.filter((request) => request.method !== "GET" && request.method !== "OPTIONS")).toEqual([])
  expect(
    await page.evaluate(() => JSON.parse(localStorage.getItem("stodex.window.browser.dat:tabs") ?? "[]")),
  ).toContainEqual({
    type: "draft",
    draftID,
    server: serverB,
    directory: directoryB,
  })
  expect(state.errors).toEqual([])
})

test("a draft naming an unavailable non-HTTP server retains its identity and shows a local error", async ({ page }) => {
  const state = await setup(page, { draftServer: "ssh:unregistered-host" })
  await page.goto(`/new-session?draftId=${draftID}`)
  await expect(recovery(page).getByRole("alert")).toBeVisible()
  await expect(page).toHaveURL(new RegExp(`/new-session\\?draftId=${draftID}$`))
  await expect(page.locator('[data-component="prompt-input"]')).toHaveCount(0)
  expect(state.requests.some((request) => request.origin === serverA && request.directory === directoryB)).toBe(false)
  expect(state.requests.filter((request) => request.method !== "GET" && request.method !== "OPTIONS")).toEqual([])
  expect(state.errors).toEqual([])
})

test("explicitly deleting a registered server still removes its draft and persisted input", async ({ page }) => {
  const state = await setup(page, { draftServer: serverB, registered: true })
  await page.goto(`/new-session?draftId=${draftID}`)
  await page.locator('[data-component="prompt-input"]').fill("Retained draft removal audit")
  await expect
    .poll(() =>
      page.evaluate(() =>
        Object.entries(localStorage).some(
          ([key, value]) => key.startsWith("stodex.draft.") && value.includes("Retained draft removal audit"),
        ),
      ),
    )
    .toBe(true)
  await page.locator(".web-rail").getByRole("button", { name: "Settings", exact: true }).click()
  await page.getByRole("tab", { name: "Servers", exact: true }).click()
  await page
    .locator(".settings-v2-servers-row")
    .filter({ hasText: new URL(serverB).host })
    .getByRole("button", { name: "More options", exact: true })
    .click()
  await expect(page.getByRole("menuitem", { name: "Edit", exact: true })).toBeVisible()
  await expect(page.getByRole("menuitem", { name: "Delete", exact: true })).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(page.getByRole("menu")).toHaveCount(0)
  await expect(page.getByRole("tabpanel", { name: "Servers", exact: true })).toBeVisible()
  await page
    .locator(".settings-v2-servers-row")
    .filter({ hasText: new URL(serverB).host })
    .getByRole("button", { name: "More options", exact: true })
    .click()
  await page.getByRole("menuitem", { name: "Delete", exact: true }).click()
  await expect(page).toHaveURL(/\/(?:new-session(?:\?.*)?)?$/)
  await expect
    .poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("stodex.window.browser.dat:tabs") ?? "[]")))
    .not.toContainEqual(expect.objectContaining({ server: serverB }))
  await expect
    .poll(() =>
      page.evaluate(() =>
        Object.entries(localStorage).some(
          ([key, value]) => key.startsWith("stodex.draft.") && value.includes("Retained draft removal audit"),
        ),
      ),
    )
    .toBe(false)
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("stodex.global.dat:server") ?? "{}").list)).toEqual([
    serverA,
  ])
  await page.reload()
  await expect(recovery(page)).toHaveCount(0)
  expect(state.errors).toEqual([])
})

for (const draftServer of [serverA, "legacy-default"]) {
  test(`a ${draftServer === serverA ? "normal default-server" : "migrated legacy"} draft works without durable session creation`, async ({
    page,
  }) => {
    const state = await setup(page, { draftServer })
    await page.goto(`/new-session?draftId=${draftID}`)
    await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
    await expect(recovery(page)).toHaveCount(0)
    expect(state.requests.filter((request) => request.method !== "GET" && request.method !== "OPTIONS")).toEqual([])
    expect(state.requests.some((request) => request.origin === serverB)).toBe(false)
    expect(
      await page.evaluate(() => JSON.parse(localStorage.getItem("stodex.window.browser.dat:tabs") ?? "[]")),
    ).toContainEqual({
      type: "draft",
      draftID,
      server: serverA,
      directory: directoryA,
    })
    expect(state.errors).toEqual([])
  })
}

async function setup(
  page: Page,
  options: { health?: "failed" | "auth"; draftServer?: string; registered?: boolean } = {},
) {
  const requests: { origin: string; path: string; method: string; directory: string | null; authorization?: string }[] =
    []
  const errors: string[] = []
  const authorization = `Basic ${Buffer.from("route-test:fixture-password").toString("base64")}`
  page.on("pageerror", (error) => errors.push(error.message))
  await page.route("**/*", async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (![serverA, serverB].includes(url.origin)) return route.fallback()
    if (["document", "script", "stylesheet", "font", "image", "manifest"].includes(request.resourceType()))
      return route.fallback()
    const current = session({
      id: sessionID,
      directory: url.origin === serverB ? directoryB : directoryA,
      title: url.origin === serverB ? "Server B conversation" : "Wrong server A conversation",
    })
    requests.push({
      origin: url.origin,
      path: url.pathname,
      method: request.method(),
      directory:
        url.searchParams.get("directory") ??
        (request.headers()["x-stodex-directory"] ? decodeURIComponent(request.headers()["x-stodex-directory"]!) : null),
      authorization: request.headers().authorization,
    })
    if (request.method() === "OPTIONS") return json(route, {})
    if (url.origin === serverB && options.health === "auth" && request.headers().authorization !== authorization)
      return json(route, { error: "Unauthorized" }, 401)
    if (url.pathname === "/global/health")
      return json(route, { healthy: !(url.origin === serverB && options.health === "failed") })
    if (["/global/event", "/event"].includes(url.pathname))
      return route.fulfill({ contentType: "text/event-stream", body: ": ok\n\n" })
    if (url.pathname === "/session") return json(route, [current])
    if (url.pathname === "/experimental/session") return json(route, [current])
    if (url.pathname === `/session/${sessionID}`) return json(route, current)
    if (url.pathname === `/session/${sessionID}/message`)
      return json(
        route,
        [
          userMessage([userText("Show the saved conversation.")]),
          assistantMessage([
            textPart("prt_route_transcript", url.origin === serverB ? "B recovered transcript" : "A wrong transcript"),
          ]),
        ].map((message) => ({
          info: { ...message.info, sessionID },
          parts: message.parts.map((part) => ({ ...part, sessionID })),
        })),
      )
    if (/^\/api\/session\/[^/]+\/message$/.test(url.pathname)) return json(route, { data: [], cursor: {} })
    if (/^\/api\/session\/[^/]+\/runtime\/open$/.test(url.pathname)) return json(route, { data: true })
    if (/^\/session\/[^/]+\/(children|todo|diff)$/.test(url.pathname)) return json(route, [])
    if (["/api/permission/request", "/api/question/request"].includes(url.pathname)) return json(route, { data: [] })
    if (
      [
        "/skill",
        "/command",
        "/lsp",
        "/formatter",
        "/permission",
        "/question",
        "/vcs/diff",
        "/find/file",
        "/pty/shells",
      ].includes(url.pathname)
    )
      return json(route, [])
    if (["/global/config", "/config", "/provider/auth", "/mcp", "/session/status"].includes(url.pathname))
      return json(route, {})
    if (url.pathname === "/provider") return json(route, fixture.provider)
    if (url.pathname === "/agent") return json(route, [{ name: "build", mode: "primary" }])
    const project = {
      id: current.projectID,
      worktree: current.directory,
      vcs: "git",
      icon: { color: "purple" },
      time: { created: 1, updated: 1 },
      sandboxes: [],
    }
    if (url.pathname === "/project") return json(route, [project])
    if (url.pathname === "/project/current" || url.pathname.startsWith("/project/")) return json(route, project)
    if (url.pathname === "/path")
      return json(route, {
        state: current.directory,
        config: current.directory,
        worktree: current.directory,
        directory: current.directory,
        home: current.directory,
      })
    if (url.pathname === "/vcs") return json(route, { branch: "main", default_branch: "main" })
    if (url.pathname === "/api/reference")
      return json(route, {
        location: { directory: current.directory, project: { id: current.projectID, directory: current.directory } },
        data: [],
      })
    return json(route, {})
  })
  await page.addInitScript(
    ({ serverA, serverB, sessionID, draftID, draftServer, directoryA, directoryB, registered }) => {
      if (sessionStorage.getItem("unknown-server-route-initialized")) return
      sessionStorage.setItem("unknown-server-route-initialized", "true")
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem(
        "stodex.global.dat:server",
        JSON.stringify({ list: registered ? [serverA, serverB] : [serverA] }),
      )
      localStorage.setItem("stodex.settings.dat:defaultServerUrl", serverA)
      localStorage.setItem(
        "stodex.window.browser.dat:tabs",
        JSON.stringify(
          draftServer
            ? [
                {
                  type: "draft",
                  draftID,
                  ...(draftServer === "legacy-default" ? {} : { server: draftServer }),
                  directory: draftServer === "legacy-default" || draftServer === serverA ? directoryA : directoryB,
                },
              ]
            : [{ type: "session", server: serverB, sessionId: sessionID }],
        ),
      )
    },
    {
      serverA,
      serverB,
      sessionID,
      draftID,
      draftServer: options.draftServer,
      directoryA,
      directoryB,
      registered: options.registered,
    },
  )
  return {
    requests,
    errors,
    authorization,
    targetReads: (origin: string) =>
      requests.filter((request) => request.origin === origin && request.path.includes(`/session/${sessionID}`)),
  }
}

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    headers: {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "*",
      "access-control-allow-methods": "*",
    },
    body: JSON.stringify(body),
  })
}
