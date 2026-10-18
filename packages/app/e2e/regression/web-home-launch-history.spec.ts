import { expect, test, type Page } from "@playwright/test"
import type { SessionMessage } from "@stodex-ai/sdk/v2/client"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { session } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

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
    await expect.poll(() => new URL(page.url()).pathname).toBe("/")
    await expect(page.locator('[data-component="home-session-row"]')).toContainText(current.title)
    await expect
      .poll(() =>
        state.requests.some(
          (request) =>
            request.origin === fixture.serverKey &&
            request.path === "/experimental/session" &&
            request.directory === directory,
        ),
      )
      .toBe(true)
    expect(state.writes).toEqual([])
  })
}

test("directory-only CLI launch preserves the exact path and creates only a local draft", async ({ page }) => {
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

test("fresh Home restores backend root history, pages and searches beyond its first 64 sessions", async ({ page }) => {
  const state = await setup(page)
  const older = session({
    id: "ses_home_aaa",
    projectID: "global",
    directory: "D:\\older nongit project",
    title: "Older exact backend result",
    time: { created: 1600000000000, updated: current.time.updated },
  })
  const first = [
    current,
    ...Array.from({ length: 63 }, (_, index) =>
      session({
        ...current,
        id: `ses_home_first_${String(63 - index).padStart(3, "0")}`,
        title: `Backend history ${index}`,
        time: { created: 1700000000000 - index, updated: current.time.updated },
      }),
    ),
  ]
  state.records.push(...first.slice(1), older)
  const queries: {
    directory: string | null
    search: string | null
    cursor: string | null
    cursorID: string | null
    roots: string | null
    limit: string | null
  }[] = []
  await page.route(
    (url) => url.pathname === "/experimental/session",
    (route) => {
      const url = new URL(route.request().url())
      const query = {
        directory: url.searchParams.get("directory"),
        search: url.searchParams.get("search"),
        cursor: url.searchParams.get("cursor"),
        cursorID: url.searchParams.get("cursorID"),
        roots: url.searchParams.get("roots"),
        limit: url.searchParams.get("limit"),
      }
      queries.push(query)
      // All 65 records share updated time. An old numeric-only request must
      // not accidentally receive the tied record and conceal a skipped page.
      if (query.cursor && query.cursorID !== first.at(-1)!.id)
        return route.fulfill({ status: 400, json: { message: "Expected paired history cursor" } })
      return route.fulfill({
        json: query.search === "older nongit project" ? [] : query.cursor || query.search ? [older] : first,
        headers:
          query.cursor || query.search
            ? {}
            : {
                "x-next-cursor": String(current.time.updated),
                "x-next-cursor-id": first.at(-1)!.id,
                "access-control-expose-headers": "x-next-cursor,x-next-cursor-id",
              },
      })
    },
  )
  await page.goto("/")
  const rows = page.locator('[data-component="home-session-row"]')
  await expect(rows).toHaveCount(64)
  expect(queries[0]).toEqual({
    directory: null,
    search: null,
    cursor: null,
    cursorID: null,
    roots: "true",
    limit: "64",
  })
  await page.locator(".web-home-projects summary").click()
  await expect(page.locator('[data-component="home-project-row"]').filter({ hasText: "ts4&?#" })).toBeVisible()
  await page.locator(".web-home-projects summary").click()
  await page.locator('[data-action="home-history-more"]').click()
  await expect(rows).toHaveCount(65)
  await expect(rows.filter({ hasText: older.title })).toBeVisible()
  expect(
    queries.some((query) => query.cursor === String(current.time.updated) && query.cursorID === first.at(-1)!.id),
  ).toBe(true)
  await page.locator(".web-home-projects summary").click()
  await expect(
    page.locator('[data-component="home-project-row"]').filter({ hasText: "older nongit project" }),
  ).toBeVisible()
  await page.locator(".web-home-projects summary").click()
  const search = page.locator('[data-component="home-session-search"] input')
  await search.fill("Older exact")
  await expect
    .poll(() => queries.some((query) => query.search === "Older exact" && !query.cursor && !query.cursorID))
    .toBe(true)
  await expect(page.locator('[data-component="home-session-search-row"]')).toContainText(older.title)
  const projectSearch = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/experimental/session" &&
      new URL(response.url()).searchParams.get("search") === "older nongit project",
  )
  await search.fill("older nongit project")
  expect((await projectSearch).status()).toBe(200)
  await expect(page.locator('[data-component="home-session-search-row"]')).toContainText(older.title)
  await search.fill("")
  await page.keyboard.press("Escape")
  await rows.filter({ hasText: current.title }).click()
  await expect(page.locator('[data-component="session-timeline"]')).toContainText("Existing CLI reply preserved.")
  await page.reload()
  await expect(page.locator('[data-component="session-timeline"]')).toContainText("Existing CLI reply preserved.")
  expect(state.writes).toEqual([])
})

test("Home history errors remain explicit and Retry restores existing sessions without creation", async ({ page }) => {
  const state = await setup(page)
  const server = { fail: true, calls: 0 }
  await page.route(
    (url) => url.pathname === "/experimental/session",
    (route) => {
      server.calls++
      return route.fulfill(
        server.fail ? { status: 503, json: { message: "Saved history unavailable" } } : { json: [current] },
      )
    },
  )
  await page.goto("/")
  const error = page.locator('[data-component="home-history-error"]')
  await expect(error).toBeVisible()
  await expect(page.getByText("Nothing here yet", { exact: true })).toBeHidden()
  // Home and the global sidebar independently load saved history.
  await expect.poll(() => server.calls).toBe(2)
  server.fail = false
  await page.locator('[data-action="home-history-retry"]').click()
  await expect(page.locator('[data-component="home-session-row"]')).toContainText(current.title)
  await expect(error).toBeHidden()
  expect(server.calls).toBe(3)
  expect(state.writes).toEqual([])
})

test("a selected project loads all worktree streams, advances only pending cursors and sees new sessions live", async ({
  page,
}) => {
  const transport = await installSseTransport<unknown>(page, { server: fixture.serverKey })
  const state = await setup(page)
  const worktree = "D:\\history-worktree"
  const root = { ...current, projectID: "project_history" }
  const branch = session({
    id: "ses_workspace_b",
    directory: worktree,
    projectID: root.projectID,
    title: "Worktree first history",
  })
  const older = session({ ...branch, id: "ses_workspace_a", title: "Worktree second history" })
  const unrelated = session({
    id: "ses_unrelated",
    directory: "D:\\unrelated",
    projectID: "global",
    title: "Unrelated project history",
  })
  const created = session({ ...branch, id: "ses_workspace_new", title: "New CLI session received live" })
  state.records.splice(0, 1, root, branch, older, unrelated)
  const project = {
    id: root.projectID,
    worktree: directory,
    sandboxes: [worktree],
    name: "History repository",
    icon: { color: "purple" },
    vcs: "git",
    time: { created: 1 },
  }
  // Root and sandbox can share the same display name. Restore an exact saved
  // root selection rather than choosing an arbitrary identically named row.
  await page.addInitScript(
    ({ server, directory }) => {
      for (const key of ["stodex.global.dat:layout", `stodex.global.dat:${server}\u0000layout`])
        localStorage.setItem(key, JSON.stringify({ home: { selection: { server, directory } } }))
    },
    { server: fixture.serverKey, directory },
  )
  await page.route(
    (url) => ["/project", "/project/current"].includes(url.pathname),
    (route) => route.fulfill({ json: new URL(route.request().url()).pathname === "/project" ? [project] : project }),
  )
  const queries: { directory: string | null; cursor: string | null; cursorID: string | null }[] = []
  const backend = { created: false }
  await page.route(
    (url) => url.pathname === "/experimental/session",
    (route) => {
      const url = new URL(route.request().url())
      const query = {
        directory: url.searchParams.get("directory"),
        cursor: url.searchParams.get("cursor"),
        cursorID: url.searchParams.get("cursorID"),
      }
      queries.push(query)
      if (!query.directory) return route.fulfill({ json: [root, branch, unrelated] })
      if (query.directory === directory) return route.fulfill({ json: [root] })
      if (query.directory !== worktree)
        return route.fulfill({ status: 400, json: { message: "Unexpected worktree scope" } })
      if (query.cursor) {
        if (query.cursor !== String(branch.time.updated) || query.cursorID !== branch.id)
          return route.fulfill({ status: 400, json: { message: "Incorrect worktree cursor" } })
        return route.fulfill({ json: [older] })
      }
      return route.fulfill({
        json: backend.created ? [created, branch] : [branch],
        headers: {
          "x-next-cursor": String(branch.time.updated),
          "x-next-cursor-id": branch.id,
          "access-control-expose-headers": "x-next-cursor,x-next-cursor-id",
        },
      })
    },
  )
  await page.goto("/")
  await transport.waitForConnection()
  await expect(page.locator('[data-component="home-project-row"][aria-current="page"]')).toContainText(
    "History repository",
  )
  const rows = page.locator('[data-component="home-session-row"]')
  await expect(rows).toHaveCount(2)
  await expect(rows.filter({ hasText: root.title })).toBeVisible()
  await expect(rows.filter({ hasText: branch.title })).toBeVisible()
  await expect(rows.filter({ hasText: unrelated.title })).toHaveCount(0)
  // Before the catalog arrives, the restored root has its own stream. Once its
  // sandboxes are known, the query correctly changes to both worktrees.
  const rootReads = queries.filter((query) => query.directory === directory).length
  const branchReads = queries.filter((query) => query.directory === worktree).length
  expect(rootReads).toBeGreaterThan(0)
  expect(branchReads).toBeGreaterThan(0)
  await page.locator('[data-action="home-history-more"]').click()
  await expect(rows).toHaveCount(3)
  await expect(rows.filter({ hasText: older.title })).toBeVisible()
  expect(queries.filter((query) => query.directory === directory)).toHaveLength(rootReads)
  expect(queries.filter((query) => query.directory === worktree)).toHaveLength(branchReads + 1)
  expect(queries.filter((query) => query.directory === worktree).at(-1)).toEqual({
    directory: worktree,
    cursor: String(branch.time.updated),
    cursorID: branch.id,
  })
  backend.created = true
  state.records.push(created)
  await transport.send({
    directory: worktree,
    payload: { id: "evt_new_home_session", type: "session.created", properties: { info: created } },
  })
  await expect(rows.filter({ hasText: created.title })).toBeVisible()
  await expect(rows.filter({ hasText: unrelated.title })).toHaveCount(0)
  const settledLists = queries.filter((query) => query.directory === directory || query.directory === worktree).length
  await transport.send({
    directory: worktree,
    payload: { id: "evt_known_home_update", type: "session.updated", properties: { info: { ...created, cost: 0.01 } } },
  })
  await transport.send({
    directory: worktree,
    payload: {
      id: "evt_home_text_delta",
      type: "session.next.text.delta",
      properties: {
        sessionID: created.id,
        assistantMessageID: "msg_home_streaming",
        textID: "txt-0",
        delta: "Progress",
        offset: 0,
        timestamp: 1700000010000,
      },
    },
  })
  // The Home metadata refresh coalesces for 150ms. A token delta and an already
  // listed session update must not schedule another Home worktree request.
  // The independent all-directory sidebar refreshes its own metadata on updates.
  await page.waitForTimeout(250)
  expect(queries.filter((query) => query.directory === directory || query.directory === worktree)).toHaveLength(
    settledLists,
  )
  expect(state.writes).toEqual([])
})

test("closing a discovered project does not reopen it after backend history refresh", async ({ page }) => {
  const state = await setup(page)
  await page.goto("/")
  const project = page.locator('[data-component="home-project-row"]').filter({ hasText: "ts4&?#" })
  await page.locator(".web-home-projects summary").click()
  await expect(project).toBeVisible()
  await project.locator("..").locator('[data-action="home-project-menu"]').click()
  await page.getByRole("menuitem", { name: "Close", exact: true }).click()
  await expect(project).toHaveCount(0)
  const search = page.locator('[data-component="home-session-search"] input')
  const fetched = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/experimental/session" &&
      new URL(response.url()).searchParams.get("search") === "CLI",
  )
  await search.fill("CLI")
  expect((await fetched).status()).toBe(200)
  await expect(project).toHaveCount(0)
  expect(state.writes).toEqual([])
})

test("a deleted session cannot return from an inactive Home search after switching projects", async ({ page }) => {
  const transport = await installSseTransport<unknown>(page, { server: fixture.serverKey })
  const state = await setup(page)
  const other = session({ id: "ses_delete_other", directory: "D:\\other-history", title: "Other saved history" })
  state.records.push(other)
  const backend = { deleted: false }
  await page.route(
    (url) => url.pathname === "/experimental/session",
    (route) => {
      const url = new URL(route.request().url())
      const items = backend.deleted ? [other] : [current, other]
      return route.fulfill({
        json: items.filter(
          (item) =>
            (!url.searchParams.get("directory") || item.directory === url.searchParams.get("directory")) &&
            (!url.searchParams.get("search") || item.title.includes(url.searchParams.get("search")!)),
        ),
      })
    },
  )
  await page.goto("/")
  await transport.waitForConnection()
  await expect(page.locator('[data-component="home-session-row"]')).toHaveCount(2)
  const search = page.locator('[data-component="home-session-search"] input')
  await search.fill("CLI")
  await expect(page.locator('[data-component="home-session-search-row"]')).toContainText(current.title)
  await search.fill("")
  await page.keyboard.press("Escape")
  await page.locator(".web-home-projects summary").click()
  await page.locator('[data-component="home-project-row"]').filter({ hasText: "other-history" }).click()
  await expect(page.locator('[data-component="home-session-row"]')).toContainText(other.title)
  backend.deleted = true
  await transport.send({
    directory,
    payload: { id: "evt_delete_inactive_search", type: "session.deleted", properties: { info: current } },
  })
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  )
  await page.locator(".web-home-projects summary").click()
  await page.locator('[data-component="home-project-row"]').filter({ hasText: "ts4&?#" }).click()
  const searched = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/experimental/session" &&
      new URL(response.url()).searchParams.get("search") === "CLI",
  )
  await search.fill("CLI")
  expect((await searched).status()).toBe(200)
  await expect(
    page.locator('[data-component="home-session-search-row"]').filter({ hasText: current.title }),
  ).toHaveCount(0)
  await expect(page.locator('[data-component="home-session-row"]').filter({ hasText: current.title })).toHaveCount(0)
  expect(state.writes).toEqual([])
})

test("a Home response captured before deletion cannot restore the deleted session", async ({ page }) => {
  const transport = await installSseTransport<unknown>(page, { server: fixture.serverKey })
  const state = await setup(page)
  const gate = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const finished = Promise.withResolvers<void>()
  const backend = { calls: 0, searches: 0, deleted: false }
  await page.route(
    (url) => url.pathname === "/experimental/session",
    async (route) => {
      backend.calls++
      const searching = new URL(route.request().url()).searchParams.get("search") === "CLI"
      if (searching) backend.searches++
      const snapshot = backend.deleted ? [] : [current]
      if (searching && backend.searches === 1) {
        started.resolve()
        await gate.promise
        await route.fulfill({ json: snapshot }).catch(() => {})
        finished.resolve()
        return
      }
      await route.fulfill({ json: snapshot })
    },
  )
  try {
    await page.goto("/")
    await transport.waitForConnection()
    await expect(page.locator('[data-component="home-session-row"]')).toContainText(current.title)
    const search = page.locator('[data-component="home-session-search"] input')
    await search.fill("CLI")
    await started.promise
    backend.deleted = true
    const refreshed = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/experimental/session" &&
        new URL(response.url()).searchParams.get("search") === "CLI" &&
        backend.deleted &&
        backend.searches >= 2,
    )
    await transport.send({
      directory,
      payload: { id: "evt_delete_pending_snapshot", type: "session.deleted", properties: { info: current } },
    })
    expect((await refreshed).status()).toBe(200)
    gate.resolve()
    await finished.promise
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    )
    await expect(page.locator('[data-component="home-session-search-row"]')).toHaveCount(0)
    await expect(page.locator('[data-component="home-session-row"]')).toHaveCount(0)
    expect(state.writes).toEqual([])
  } finally {
    gate.resolve()
  }
})

test("a delayed Home history response cannot populate another selected server", async ({ page }) => {
  const transport = await installSseTransport<unknown>(page, { server: fixture.serverKey })
  const state = await setup(page)
  const peer = fixture.serverKey.replace("127.0.0.1", "localhost")
  expect(peer).not.toBe(fixture.serverKey)
  await page.addInitScript(
    (server) => localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] })),
    peer,
  )
  const gate = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const finished = Promise.withResolvers<void>()
  const backend = { hold: false }
  const other = { ...current, id: "ses_home_peer", title: "Peer server saved history", directory: "D:\\peer only" }
  await page.route(
    (url) => url.pathname === "/experimental/session",
    async (route) => {
      if (new URL(route.request().url()).origin === peer) return route.fulfill({ json: [other] })
      if (!backend.hold) return route.fulfill({ json: [current] })
      started.resolve()
      await gate.promise
      await route.fulfill({ json: [current] }).catch(() => {})
      finished.resolve()
    },
  )
  try {
    await page.goto("/")
    await transport.waitForConnection()
    await expect(page.locator('[data-component="home-session-row"]')).toContainText(current.title)
    backend.hold = true
    await transport.send({
      directory,
      payload: {
        id: "evt_start_home_refetch",
        type: "session.created",
        properties: { info: { ...current, id: "ses_trigger_home_refresh" } },
      },
    })
    await started.promise
    await page.locator(".web-home-projects > summary").click()
    const server = page
      .getByRole("button")
      .filter({ has: page.locator('[data-action="home-server-collapse"]') })
      .filter({ hasText: new URL(peer).host })
    await server.click()
    const rows = page.locator('[data-component="home-session-row"]')
    await expect(rows).toContainText(other.title)
    gate.resolve()
    await finished.promise
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    )
    await expect(rows).toHaveCount(1)
    await expect(rows).toContainText(other.title)
    await expect(rows.filter({ hasText: current.title })).toHaveCount(0)
    expect(state.writes).toEqual([])
  } finally {
    gate.resolve()
  }
})

test("web home has one permanent sidebar and retains project selection in a collapsible panel", async ({ page }) => {
  await setup(page)
  await page.goto("/")
  const home = page.locator("[data-web-home]")
  await expect(home).toBeVisible()
  const projects = home.locator(".web-home-projects")
  await expect(projects.locator("aside")).toBeHidden()
  await projects.locator("summary").click()
  await expect(projects.locator("aside")).toBeVisible()
  await projects.locator("summary").press("Escape")
  await expect(projects.locator("aside")).toBeHidden()
  await expect(projects.locator("summary")).toBeFocused()
  await expect(page.locator(".web-session-sidebar")).toBeVisible()
})
