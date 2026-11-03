import { expect, test, type Page } from "@playwright/test"
import type { SessionMessage } from "@stodex-ai/sdk/v2/client"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { session } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"

const directory = "D:\\项目 空间\\ts4&?#"
const current = session({
  id: "ses_launch_current",
  projectID: "global",
  directory,
  title: "CLI current native session",
  time: { created: 1700000000000, updated: 1700000000001 },
})

async function setup(page: Page) {
  await page.setViewportSize({ width: 1280, height: 900 })
  const records = [current]
  const writes: string[] = []
  const requests: { origin: string; path: string; directory: string | null }[] = []
  await mockStodexServer(page, {
    sessions: records,
    directory,
    project: { id: "global", worktree: "/", sandboxes: [], time: { created: 1 } },
    provider: fixture.provider,
    pageMessages: () => ({ items: [] }),
    sessionStatus: {},
  })
  await page.route(
    (url) => url.pathname === "/project",
    (route) => route.fulfill({ json: [] }),
  )
  await page.route(
    (url) => url.pathname === "/experimental/session",
    (route) => route.fulfill({ json: [current] }),
  )
  const history: SessionMessage[] = [
    { id: "msg_1000_launch_user", type: "user", text: "Existing CLI request", time: { created: 1 } },
    {
      id: "msg_1001_launch_assistant",
      type: "assistant",
      agent: "general",
      model: { providerID: "stodex", id: "claude-opus-4-6" },
      time: { created: 2, completed: 3 },
      finish: "stop",
      content: [{ id: "txt-0", type: "text", text: "Existing CLI reply preserved." }],
    },
  ]
  await page.route(
    (url) => url.pathname === `/api/session/${current.id}/message`,
    (route) => route.fulfill({ json: { data: [...history].reverse(), cursor: {} } }),
  )
  page.on("request", (request) => {
    const url = new URL(request.url())
    if (!["fetch", "xhr", "eventsource"].includes(request.resourceType())) return
    requests.push({ origin: url.origin, path: url.pathname, directory: url.searchParams.get("directory") })
    if (!["POST", "PUT", "PATCH", "DELETE"].includes(request.method())) return
    if (url.pathname === `/api/session/${current.id}/runtime/open`) return
    if (url.pathname === `/web/session/${current.id}/connect`) return
    writes.push(`${request.method()} ${url.pathname}`)
  })
  await page.addInitScript(() =>
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } })),
  )
  return { writes, requests, records }
}

for (const staleDefault of [false, true]) {
  test(`CLI launch restores its native session on a fresh origin with stale default=${staleDefault}`, async ({
    page,
  }) => {
    const state = await setup(page)
    const stale = "http://127.0.0.1:59999"
    const misdirected: string[] = []
    await page.route(
      (url) => url.origin === stale,
      (route) => {
        misdirected.push(new URL(route.request().url()).pathname)
        return route.fulfill({ status: 503, json: { message: "Old server intentionally unavailable" } })
      },
    )
    if (staleDefault)
      await page.addInitScript(
        ({ server, origin }) => {
          localStorage.setItem("stodex.settings.dat:defaultServerUrl", server)
          localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
          for (const key of ["stodex.global.dat:layout", `stodex.global.dat:${origin}\u0000layout`])
            localStorage.setItem(
              key,
              JSON.stringify({ home: { selection: { server, directory: "D:\\stale remote" } } }),
            )
        },
        { server: stale, origin: fixture.serverKey },
      )
    const query = new URLSearchParams({ directory, session: current.id, auth_token: "fixture-token-not-a-secret" })
    await page.goto(`/?${query}`)
    const href = `/server/${base64Encode(fixture.serverKey)}/session/${current.id}`
    await expect.poll(() => new URL(page.url()).pathname).toBe(href)
    expect(new URL(page.url()).search).toBe("")
    await expect(page.locator('[data-component="session-timeline"]')).toContainText("Existing CLI reply preserved.")
    await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
    await page.reload()
    await expect.poll(() => new URL(page.url()).pathname).toBe(href)
    await expect(page.locator('[data-component="session-timeline"]')).toContainText("Existing CLI reply preserved.")
    expect(state.requests.some((request) => request.path === `/api/session/${current.id}/message`)).toBe(true)
    expect(
      misdirected.filter(
        (path) => path.startsWith(`/session/${current.id}`) || path.startsWith(`/api/session/${current.id}`),
      ),
    ).toEqual([])
    await page.locator(".web-brand").click()
    await expect(page).toHaveURL(/\/new-session\?draftId=/)
    await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
    await expect(page.locator('[data-component="web-session-history"]')).toContainText(current.title)
    const drafts = await page.evaluate(() => JSON.parse(localStorage.getItem("stodex.window.browser.dat:tabs") ?? "[]"))
    expect(drafts).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "draft", server: fixture.serverKey, directory })]),
    )
    expect(state.writes).toEqual([])
  })
}

test("directory-only CLI launch preserves the exact path and creates only a local draft", async ({ page }) => {
  await page.addInitScript(() => {
    new MutationObserver(() => {
      if (document.querySelector('.web-main main header[data-tauri-drag-region]'))
        document.documentElement.dataset.nestedTitlebar = "seen"
    }).observe(document, { childList: true, subtree: true })
  })
  const state = await setup(page)
  const picker: string[] = []
  await page.route(
    (url) => url.pathname === "/native/directory-picker",
    (route) => {
      picker.push(route.request().method())
      return route.fulfill({ json: { available: true, paths: ["D:\\wrong"] } })
    },
  )
  await page.goto(`/?${new URLSearchParams({ directory })}`)
  await expect(page).toHaveURL(/\/new-session\?draftId=/)
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  const draft = new URL(page.url()).searchParams.get("draftId")
  await expect(page.locator("html")).not.toHaveAttribute("data-nested-titlebar", "seen")
  const tabs = () => page.evaluate(() => JSON.parse(localStorage.getItem("stodex.window.browser.dat:tabs") ?? "[]"))
  await expect.poll(tabs).toEqual([{ type: "draft", draftID: draft, server: fixture.serverKey, directory }])
  await page.reload()
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  await expect.poll(tabs).toEqual([{ type: "draft", draftID: draft, server: fixture.serverKey, directory }])
  expect(picker).toEqual([])
  expect(state.writes).toEqual([])
})

test("fresh CLI link credentials replace a stale saved password and survive credential-free reload", async ({
  page,
}) => {
  const state = await setup(page)
  // These credentials exist only in this controlled browser fixture.
  const token = Buffer.from("fixture-user:fresh-test-password", "utf8").toString("base64")
  const old = Buffer.from("fixture-user:old-test-password", "utf8").toString("base64")
  await page.addInitScript((server) => {
    localStorage.setItem(
      "stodex.global.dat:server",
      JSON.stringify({
        list: [{ url: server, username: "fixture-user", password: "old-test-password" }],
      }),
    )
  }, fixture.serverKey)
  const stage = { value: "old" }
  const calls: { phase: string; authorization: string | undefined; path: string; accepted: boolean }[] = []
  await page.route(
    (url) => url.pathname === `/session/${current.id}` || url.pathname === `/api/session/${current.id}/message`,
    (route) => {
      const authorization = route.request().headers().authorization
      const accepted = authorization === `Basic ${token}`
      calls.push({ phase: stage.value, authorization, path: new URL(route.request().url()).pathname, accepted })
      if (!accepted) return route.fulfill({ status: 401, json: { message: "Fixture credentials rejected" } })
      return route.fallback()
    },
  )
  const href = `/server/${base64Encode(fixture.serverKey)}/session/${current.id}`
  const rejected = page.waitForResponse(
    (response) =>
      [`/session/${current.id}`, `/api/session/${current.id}/message`].includes(new URL(response.url()).pathname) &&
      response.status() === 401,
  )
  await page.goto(href)
  expect((await rejected).request().headers().authorization).toBe(`Basic ${old}`)
  stage.value = "fresh link"
  await page.goto(`/?${new URLSearchParams({ directory, session: current.id, auth_token: token })}`)
  await expect(page.locator('[data-component="session-timeline"]')).toContainText("Existing CLI reply preserved.")
  expect(new URL(page.url()).search).toBe("")
  expect(await page.evaluate((key) => sessionStorage.getItem(key), `stodex.web-auth:${fixture.serverKey}`)).toBe(token)
  await expect
    .poll(() => calls.some((call) => call.phase === "fresh link" && call.path.startsWith("/api/") && call.accepted))
    .toBe(true)
  stage.value = "reload"
  await page.reload()
  await expect(page.locator('[data-component="session-timeline"]')).toContainText("Existing CLI reply preserved.")
  expect(new URL(page.url()).search).toBe("")
  await expect
    .poll(() => calls.some((call) => call.phase === "reload" && call.path.startsWith("/api/") && call.accepted))
    .toBe(true)
  expect(calls.filter((call) => call.phase !== "old" && !call.accepted)).toEqual([])
  expect(state.writes).toEqual([])
})

for (const legacy of [false, true]) {
  test(`root opens the composer without a Home page, legacy=${legacy}`, async ({ page }) => {
    const state = await setup(page)
    if (legacy)
      await page.addInitScript((origin) => {
        localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: false } }))
        const remote = origin.replace("127.0.0.1", "127.0.0.2")
        localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [remote] }))
        for (const key of ["stodex.global.dat:layout", `stodex.global.dat:${origin}\u0000layout`])
          localStorage.setItem(
            key,
            JSON.stringify({ home: { selection: { server: remote, directory: "D:/other-server-only" } } }),
          )
      }, fixture.serverKey)
    await page.goto("/")
    await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
    await expect(page.locator('[data-component="home-session-row"]')).toHaveCount(0)
    if (legacy) {
      await expect(page).toHaveURL(`/${base64Encode(directory.replaceAll("\\", "/"))}/session`)
    } else {
      await expect(page).toHaveURL(/\/new-session\?draftId=/)
      const url = page.url()
      await page.reload()
      await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
      await expect(page).toHaveURL(url)
      await page.goto("/")
      await expect(page).toHaveURL(url)
      const tabs = await page.evaluate(() => JSON.parse(localStorage.getItem("stodex.window.browser.dat:tabs") ?? "[]"))
      expect(tabs).toHaveLength(1)
      expect(tabs[0]).toMatchObject({ type: "draft", server: fixture.serverKey, directory })
      await page
        .locator('[data-component="web-session-history"]')
        .getByRole("link", { name: current.title, exact: true })
        .click()
      await expect(page.locator('[data-component="session-timeline"]')).toContainText("Existing CLI reply preserved.")
      await page.goBack()
      await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
      await expect(page).toHaveURL(url)
    }
    expect(state.writes).toEqual([])
  })
}

test("an invalid draft link recovers to one valid local draft", async ({ page }) => {
  const state = await setup(page)
  await page.goto("/new-session?draftId=missing")
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  expect(new URL(page.url()).searchParams.get("draftId")).not.toBe("missing")
  const tabs = await page.evaluate(() => JSON.parse(localStorage.getItem("stodex.window.browser.dat:tabs") ?? "[]"))
  expect(tabs).toHaveLength(1)
  expect(state.writes).toEqual([])
})
