import { expandHistorySession } from "../utils/history-navigation"
import { expect, test, type Page } from "@playwright/test"
import type { SessionMessage } from "@stodex-ai/sdk/v2/client"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { session } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

const root = session({ id: "ses_sidebar_root", directory: "D:/history/root", title: "Current root conversation" })
const other = session({
  id: "ses_sidebar_other",
  directory: "D:/history/other project",
  title: "A different directory conversation with a deliberately long readable Chinese title 中文任务历史 ".repeat(4),
})
const href = (id: string, server = fixture.serverKey) => `/server/${base64Encode(server)}/session/${id}`
const panel = '[data-component="web-session-history"]'
const row = (page: Page, id: string) =>
  page.locator(`${panel} [data-action="history-session-select"][data-session-id="${id}"]`)

for (const handoff of [false, true]) {
  test(`running history indicator survives switching to an idle session (${handoff ? "another host" : "same host"})`, async ({
    page,
  }) => {
    const state = await setup(page)
    const target = handoff ? `http://localhost:${new URL(fixture.serverKey).port}` : fixture.serverKey
    const stream = await installSseTransport(page, { server: fixture.serverKey })
    const connections: string[] = []
    let status: "busy" | "retry" | "idle" = "busy"
    await page.route("**/session/status*", (route) =>
      route.fulfill({
        json:
          new URL(route.request().url()).origin === fixture.serverKey && status !== "idle"
            ? {
                [root.id]:
                  status === "retry"
                    ? { type: status, attempt: 1, message: "Retrying", next: Date.now() + 1000 }
                    : { type: status },
              }
            : {},
      }),
    )
    await page.route("**/web/session/*/connect", (route) => {
      const url = new URL(route.request().url())
      const owner = url.pathname.includes(other.id) ? target : fixture.serverKey
      connections.push(owner)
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
    await page.goto(href(root.id))
    await stream.waitForConnection()
    await stream.send({ directory: "global", payload: { type: "server.connected", properties: {} } })
    const ring = () => row(page, root.id).locator(".web-running-ring")
    await expect(ring()).toBeVisible()
    await row(page, other.id).click()
    // Host handoff changes the execution connection, not the stable Web bookmark.
    await expect(page).toHaveURL(href(other.id))
    await expect.poll(() => connections.includes(target)).toBe(true)
    await expect(row(page, other.id)).toHaveAttribute("aria-current", "page")
    await expect(ring()).toBeVisible()
    await expect(row(page, other.id).locator(".web-running-ring")).toHaveCount(0)
    await row(page, root.id).hover()
    await expect(ring()).toBeVisible()
    const spacing = await row(page, root.id).evaluate(link => {
      const title = link.querySelector(".web-history-title")!.getBoundingClientRect()
      const indicator = link.querySelector(".web-running-ring")!.getBoundingClientRect()
      const actions = link.closest(".web-history-row")!.querySelector(".web-history-actions")!.getBoundingClientRect()
      return [indicator.left - title.right, actions.left - indicator.right]
    })
    expect(Math.min(...spacing)).toBeGreaterThanOrEqual(3)
    await row(page, root.id).focus()
    await expect(ring()).toBeVisible()
    const overlap = await ring().evaluate((element) => {
      const ring = element.getBoundingClientRect()
      return [...element.closest(".web-history-row")!.querySelectorAll("button")].some((button) => {
        if (getComputedStyle(button).opacity === "0") return false
        const action = button.getBoundingClientRect()
        return (
          ring.left < action.right && ring.right > action.left && ring.top < action.bottom && ring.bottom > action.top
        )
      })
    })
    expect(overlap).toBe(false)
    status = "retry"
    await stream.send({
      directory: root.directory,
      payload: {
        type: "session.status",
        properties: {
          sessionID: root.id,
          status: { type: "retry", attempt: 1, message: "Retrying", next: Date.now() + 1000 },
        },
      },
    })
    await expect(ring()).toBeVisible()
    await page.screenshot({ path: `.tmp/sidebar-running-${handoff ? "cross-host" : "same-host"}.png` })
    // No idle event: the existing status reconciliation must still clear the badge.
    status = "idle"
    await expect(ring()).toHaveCount(0)
    await expect(row(page, other.id)).toHaveAttribute("aria-current", "page")
    expect(state.writes).toEqual([])
  })
}

async function setup(page: Page) {
  await page.setViewportSize({ width: 1280, height: 900 })
  const records = [root, other]
  const writes: string[] = []
  const histories: { id: string; directory: string | null }[] = []
  const directories: string[] = []
  await mockStodexServer(page, {
    directory: root.directory,
    project: { id: "global", worktree: "/", sandboxes: [], time: { created: 1 } },
    provider: fixture.provider,
    sessions: records,
    pageMessages: () => ({ items: [] }),
    fileList: () => [],
  })
  await page.route(
    (url) => url.pathname === "/path",
    (route) => {
      const directory = new URL(route.request().url()).searchParams.get("directory") ?? root.directory
      directories.push(directory)
      return route.fulfill({
        json: { home: "D:/history", state: directory, config: directory, worktree: directory, directory },
      })
    },
  )
  await page.route(
    (url) => url.pathname === "/experimental/session",
    (route) => route.fulfill({ json: records }),
  )
  await page.route(
    (url) => /^\/api\/session\/[^/]+\/message$/.test(url.pathname),
    (route) => {
      const url = new URL(route.request().url())
      const id = url.pathname.split("/")[3]!
      histories.push({
        id,
        directory: url.searchParams.get("directory") ?? route.request().headers()["x-stodex-directory"] ?? null,
      })
      const message: SessionMessage = {
        id: `msg_${id}`,
        type: "user",
        text: `Stored transcript for ${id}`,
        time: { created: 1 },
      }
      return route.fulfill({ json: { data: [message], cursor: {} } })
    },
  )
  page.on("request", (request) => {
    if (!["fetch", "xhr"].includes(request.resourceType())) return
    const path = new URL(request.url()).pathname
    if (!["POST", "PUT", "PATCH", "DELETE"].includes(request.method())) return
    if (/^\/api\/session\/[^/]+\/runtime\/open$/.test(path)) return
    if (/^\/web\/session\/[^/]+\/connect$/.test(path)) return
    writes.push(`${request.method()} ${path}`)
  })
  await page.addInitScript(
    ({ server, entry }) => {
      if (!localStorage.getItem("stodex.global.dat:server"))
        localStorage.setItem(
          "stodex.global.dat:server",
          JSON.stringify({ list: [{ type: "http", http: { url: server } }] }),
        )
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
      localStorage.setItem(
        "stodex.window.browser.dat:tabs",
        JSON.stringify([{ type: "session", server, sessionId: entry.id }]),
      )
    },
    { server: fixture.serverKey, entry: root },
  )
  return { records, writes, histories, directories }
}

test("sidebar restores conversations beyond open tabs and navigates using each saved directory", async ({ page }) => {
  const state = await setup(page)
  const lists: URL[] = []
  page.on("request", (request) => {
    const url = new URL(request.url())
    if (url.pathname === "/experimental/session") lists.push(url)
  })
  await page.goto(href(root.id))
  await expect(row(page, root.id)).toHaveAttribute("aria-current", "page")
  await expandHistorySession(row(page, other.id))
  await expect(row(page, other.id)).toBeVisible()
  expect(lists.some((url) => url.searchParams.get("roots") === "true" && !url.searchParams.has("directory"))).toBe(true)
  await expect(row(page, other.id)).toHaveAttribute("href", href(other.id))
  const geometry = await row(page, other.id).evaluate((element) => {
    const candidates = [element, ...element.querySelectorAll("*")]
    return {
      ellipsis: candidates.some(
        (item) =>
          getComputedStyle(item).textOverflow === "ellipsis" &&
          getComputedStyle(item).whiteSpace === "nowrap" &&
          item.scrollWidth > item.clientWidth,
      ),
      bodyOverflow: document.documentElement.scrollWidth > innerWidth + 1,
      avatar: !!element.querySelector('[data-component*="avatar"],img'),
    }
  })
  expect(geometry).toEqual({ ellipsis: true, bodyOverflow: false, avatar: false })
  await expandHistorySession(row(page, other.id))
  await row(page, other.id).click()
  await expect(page).toHaveURL(href(other.id))
  await expect(page.locator('[data-component="session-timeline"]')).toContainText(`Stored transcript for ${other.id}`)
  expect(state.histories.some((item) => item.id === other.id)).toBe(true)
  // Native history is server/session scoped; workspace requests carry the path.
  expect(
    state.histories
      .filter((item) => item.id === other.id)
      .every((item) => item.directory === null || item.directory === other.directory),
  ).toBe(true)
  await expect.poll(() => state.directories).toContain(other.directory)
  await page.reload()
  await expect(row(page, other.id)).toHaveAttribute("aria-current", "page")
  await expandHistorySession(row(page, root.id))
  await row(page, root.id).click()
  await expect(page.locator('[data-component="session-timeline"]')).toContainText(`Stored transcript for ${root.id}`)
  expect(state.writes).toEqual([])
})

test("history excludes empty and switch-only sessions while an unsent draft changes models without creating a session", async ({
  page,
}) => {
  const state = await setup(page)
  const withConversation = { ...other, id: "ses_default_title_with_conversation", title: "New session" }
  const empty = { ...root, id: "ses_empty_placeholder", title: "New session" }
  const switchesOnly = { ...root, id: "ses_only_agent_model_switch", title: "New session" }
  state.records.splice(0, state.records.length, root, withConversation)
  const lists: URL[] = []
  await page.route(
    (url) => url.pathname === "/experimental/session",
    (route) => {
      const url = new URL(route.request().url())
      lists.push(url)
      // This is the API's content-filtered response contract. Real SQL eligibility
      // and filtering before the paired cursor are tested in Server HTTP tests.
      const records =
        url.searchParams.get("hasConversation") === "true" ? state.records : [...state.records, empty, switchesOnly]
      return route.fulfill({
        json: records.filter(
          (record) => !url.searchParams.has("directory") || record.directory === url.searchParams.get("directory"),
        ),
      })
    },
  )
  const provider = {
    ...fixture.provider,
    all: fixture.provider.all.map((entry) => ({
      ...entry,
      models: {
        ...entry.models,
        "claude-sonnet-4-6": { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", limit: { context: 200_000 } },
      },
    })),
  }
  await page.route(
    (url) => url.pathname === "/provider",
    (route) => route.fulfill({ json: provider }),
  )
  await page.goto(href(root.id))
  await expandHistorySession(row(page, withConversation.id))
  await expect(row(page, withConversation.id)).toBeVisible()
  await expect(row(page, empty.id)).toHaveCount(0)
  await expect(row(page, switchesOnly.id)).toHaveCount(0)
  await expandHistorySession(row(page, withConversation.id))
  await row(page, withConversation.id).click()
  await expect(page.locator('[data-component="session-timeline"]')).toContainText(
    `Stored transcript for ${withConversation.id}`,
  )
  await page.locator(".web-sidebar-actions").getByRole("button", { name: "New session", exact: true }).click()
  await expect(page).toHaveURL(/\/new-session\?draftId=/)
  await page.locator('[data-action="prompt-model"]').click()
  await page
    .getByRole("dialog", { name: "Select model", exact: true })
    .getByRole("button", { name: "Claude Sonnet 4.6 Free", exact: true })
    .click()
  await expect(page.locator('[data-action="prompt-model"]')).toContainText("Sonnet")
  await page.locator('[data-component="prompt-input"]').fill("Unsent draft text is not a saved conversation")
  await expect(page.locator(`${panel} [data-action="history-session-select"]`)).toHaveCount(2)
  expect(state.writes).toEqual([])
  await page.locator(".web-brand").click()
  await expect(page).toHaveURL(/\/new-session\?draftId=/)
  await expect(page.locator('[data-component="prompt-input"]')).toHaveText(
    "Unsent draft text is not a saved conversation",
  )
  expect(lists.length).toBeGreaterThan(0)
  expect(lists.every((url) => url.searchParams.get("hasConversation") === "true")).toBe(true)
  expect(state.writes).toEqual([])
})

test("sidebar paired cursors retain conversations sharing an update timestamp", async ({ page }) => {
  const state = await setup(page)
  const first = Array.from({ length: 64 }, (_, index) =>
    session({ ...root, id: `ses_sidebar_${String(999 - index).padStart(3, "0")}`, title: `History ${index}` }),
  )
  const last = session({ ...other, id: "ses_sidebar_001", time: first[0]!.time, title: "Old same-time conversation" })
  state.records.push(...first, last)
  const queries: string[] = []
  await page.route(
    (url) => url.pathname === "/experimental/session",
    (route) => {
      const url = new URL(route.request().url())
      queries.push(url.search)
      expect(url.searchParams.get("hasConversation")).toBe("true")
      if (url.searchParams.has("cursor")) {
        if (
          url.searchParams.get("cursor") !== String(first[63]!.time.updated) ||
          url.searchParams.get("cursorID") !== first[63]!.id
        )
          return route.fulfill({ status: 400, json: { message: "Incorrect paired cursor" } })
        return route.fulfill({ json: [last] })
      }
      return route.fulfill({
        json: first,
        headers: {
          "x-next-cursor": String(first[63]!.time.updated),
          "x-next-cursor-id": first[63]!.id,
          "access-control-expose-headers": "x-next-cursor,x-next-cursor-id",
        },
      })
    },
  )
  await page.goto(href(root.id))
  await expect(page.locator(`${panel} [data-action="history-session-select"]`)).toHaveCount(64)
  expect(queries.every(query => !new URLSearchParams(query).has("directory"))).toBe(true)
  await page.locator(panel).hover()
  await page.mouse.wheel(0, 3000)
  await expect(page.locator(`${panel} [data-action="history-session-select"]`)).toHaveCount(65)
  await expandHistorySession(row(page, last.id))
  await expect(row(page, last.id)).toBeVisible()
  expect(queries.filter((query) => new URLSearchParams(query).has("cursor"))).toHaveLength(1)
  expect(state.writes).toEqual([])
})

test("sidebar metadata failure offers Retry without pretending history is empty", async ({ page }) => {
  const state = await setup(page)
  const backend = { fail: true }
  await page.route(
    (url) => url.pathname === "/experimental/session",
    (route) =>
      route.fulfill(backend.fail ? { status: 503, json: { message: "History unavailable" } } : { json: state.records }),
  )
  await page.goto(href(root.id))
  const retry = page.locator('[data-action="history-session-retry"]')
  await expect(retry).toBeVisible()
  await expect(page.locator(panel)).toContainText(/failed|unavailable|error/i)
  backend.fail = false
  await retry.click()
  await expandHistorySession(row(page, other.id))
  await expect(row(page, other.id)).toBeVisible()
  await expect(retry).toBeHidden()
  expect(state.writes).toEqual([])
})

test("sidebar replaces automatic greetings with task summaries and preserves a manual hi title", async ({ page }, testInfo) => {
  const transport = await installSseTransport<unknown>(page, { server: fixture.serverKey })
  const state = await setup(page)
  const automatic = session({ ...other, id: "ses_greeting_automatic", title: "hi" })
  const manual = session({ ...other, id: "ses_greeting_manual", title: "hi", metadata: { manualTitle: "hi" } })
  state.records.splice(0, state.records.length, root, automatic, manual)
  await page.goto(href(root.id))
  await transport.waitForConnection()
  await expandHistorySession(row(page, automatic.id))
  await expect(row(page, automatic.id)).toHaveText(/新建会话|New session/)
  await expect(row(page, manual.id)).toHaveText("hi")
  automatic.title = "修复登录按钮无响应"
  await transport.send({
    directory: automatic.directory,
    payload: { id: "evt_task_title", type: "session.updated", properties: { info: automatic } },
  })
  await expect(row(page, automatic.id)).toHaveText(automatic.title)
  await page.reload()
  await expandHistorySession(row(page, automatic.id))
  await expect(row(page, automatic.id)).toHaveText(automatic.title)
  await expect(row(page, manual.id)).toHaveText("hi")
  expect(state.writes).toEqual([])
  await page.screenshot({ path: testInfo.outputPath("greeting-title.png") })
})

test("sidebar applies created, renamed and deleted conversation events without reload", async ({ page }) => {
  const transport = await installSseTransport<unknown>(page, { server: fixture.serverKey })
  const state = await setup(page)
  await page.goto(href(root.id))
  await transport.waitForConnection()
  await expandHistorySession(row(page, other.id))
  await expect(row(page, other.id)).toBeVisible()
  const created = session({ ...other, id: "ses_sidebar_created", title: "A new CLI conversation" })
  state.records.push(created)
  await transport.send({
    directory: created.directory,
    payload: { id: "evt_sidebar_created", type: "session.created", properties: { info: created } },
  })
  await expect(row(page, created.id)).toHaveText(created.title)
  created.title = "A renamed CLI conversation"
  await transport.send({
    directory: created.directory,
    payload: { id: "evt_sidebar_updated", type: "session.updated", properties: { info: created } },
  })
  await expect(row(page, created.id)).toHaveText(created.title)
  const refreshed = page.waitForResponse((response) => new URL(response.url()).pathname === "/experimental/session")
  await transport.send({
    directory: created.directory,
    payload: {
      id: "evt_sidebar_manual_default_style_title",
      type: "session.updated",
      properties: { info: { ...created, title: "New session", metadata: { manualTitle: "New session" } } },
    },
  })
  await expect(row(page, created.id)).toHaveText("New session")
  // The refreshed metadata response deliberately still has the older effective
  // title. A real manual rename must remain authoritative across that response.
  expect((await refreshed).status()).toBe(200)
  await expect(row(page, created.id)).toHaveText("New session")
  state.records.splice(state.records.indexOf(created), 1)
  await transport.send({
    directory: created.directory,
    payload: { id: "evt_sidebar_deleted", type: "session.deleted", properties: { info: created } },
  })
  await expect(row(page, created.id)).toHaveCount(0)
  await expect(row(page, root.id)).toHaveAttribute("aria-current", "page")
  expect(state.writes).toEqual([])
})

test("sidebar links support a real new tab and New session retains native directory selection", async ({
  page,
  context,
}) => {
  const state = await setup(page)
  const chosen = "D:\\new project 中文"
  const calls: string[] = []
  await page.route(
    (url) => url.pathname === "/native/directory-picker",
    (route) => {
      calls.push(route.request().method())
      return route.fulfill({ json: route.request().method() === "GET" ? { available: true } : { paths: [chosen] } })
    },
  )
  await page.goto(href(root.id))
  await expandHistorySession(row(page, other.id))
  await expect(row(page, other.id)).toBeVisible()
  const opened = context.waitForEvent("page")
  await expandHistorySession(row(page, other.id))
  await row(page, other.id).click({ modifiers: ["ControlOrMeta"] })
  const popup = await opened
  try {
    await expect(popup).toHaveURL(href(other.id))
    await expect(page).toHaveURL(href(root.id))
    await expect(row(page, root.id)).toHaveAttribute("aria-current", "page")
  } finally {
    await popup.close()
  }
  await page.bringToFront()
  await page.locator(".web-sidebar-actions button").click()
  await expect(page).toHaveURL(/\/new-session\?draftId=/)
  await page.locator('[data-action="prompt-project"]').click()
  await page.getByRole("menuitem", { name: "New project", exact: true }).click()
  const dialog = page.locator('[data-component="web-create-project"]')
  await dialog.getByRole("button", { name: "Add", exact: true }).click()
  await expect(dialog.locator('[data-slot="project-directory"]')).toHaveText(chosen)
  await dialog.getByRole("button", { name: "Create project", exact: true }).click()
  await expect
    .poll(() =>
      page.evaluate(() => {
        const id = new URL(location.href).searchParams.get("draftId")
        const tabs: { draftID?: string; directory?: string }[] = JSON.parse(
          localStorage.getItem("stodex.window.browser.dat:tabs") ?? "[]",
        )
        return tabs.find((tab) => tab.draftID === id)?.directory
      }),
    )
    .toBe(chosen)
  expect(calls).toEqual(["GET", "POST"])
  expect(state.writes).toEqual(["POST /native/directory-picker"])
})

test("sidebar ignores a late history response after switching servers from a draft", async ({ page }) => {
  const transport = await installSseTransport<unknown>(page, { server: fixture.serverKey })
  const state = await setup(page)
  const peer = fixture.serverKey.includes("127.0.0.1")
    ? fixture.serverKey.replace("127.0.0.1", "localhost")
    : fixture.serverKey.replace("localhost", "127.0.0.1")
  const peerSession = session({ ...other, id: "ses_sidebar_peer", title: "Peer-only conversation" })
  state.records.push(peerSession)
  await page.addInitScript(
    (list) => localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list })),
    [fixture.serverKey, peer],
  )
  const backend = { hold: false }
  const gate = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const finished = Promise.withResolvers<void>()
  await page.route(
    (url) => url.pathname === "/experimental/session",
    async (route) => {
      if (new URL(route.request().url()).origin === peer) return route.fulfill({ json: [peerSession] })
      if (!backend.hold) return route.fulfill({ json: [root, other] })
      started.resolve()
      await gate.promise
      await route.fulfill({ json: [root, other] }).catch(() => {})
      finished.resolve()
    },
  )
  try {
    await page.goto(href(root.id))
    await transport.waitForConnection()
    await expandHistorySession(row(page, other.id))
    await expect(row(page, other.id)).toBeVisible()
    await page.locator(".web-brand").click()
    await expect(page).toHaveURL(/\/new-session\?draftId=/)
    backend.hold = true
    await transport.send({
      directory: root.directory,
      payload: {
        id: "evt_sidebar_old_refetch",
        type: "session.created",
        properties: { info: { ...root, id: "ses_sidebar_refresh" } },
      },
    })
    await started.promise
    // Switch route within the same document so the old in-flight response still resolves.
    await page.evaluate(
      (href) => {
        window.history.pushState(null, "", href)
        window.dispatchEvent(new PopStateEvent("popstate"))
      },
      href(peerSession.id, peer),
    )
    await expect(page).toHaveURL(href(peerSession.id, peer))
    await expandHistorySession(row(page, peerSession.id))
    await expect(row(page, peerSession.id)).toBeVisible()
    gate.resolve()
    await finished.promise
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    )
    await expect(page.locator(`${panel} [data-action="history-session-select"]`)).toHaveCount(1)
    await expect(row(page, root.id)).toHaveCount(0)
    await expect(row(page, other.id)).toHaveCount(0)
    await expect(row(page, peerSession.id)).toHaveAttribute("aria-current", "page")
    expect(state.writes).toEqual([])
  } finally {
    gate.resolve()
  }
})
