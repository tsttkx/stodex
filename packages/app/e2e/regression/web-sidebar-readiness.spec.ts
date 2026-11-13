import { expect, test, type Page, type WebSocketRoute } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { project, session, sessionID } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"

test("cold mention icons and folder names appear together while the shared sprite is delayed", async ({ page }) => {
  const pending = Promise.withResolvers<void>()
  const painted = { first: undefined as Promise<boolean> | undefined }
  let requested = false
  await page.route(/(?:sprite[^/]*\.svg|file-icons\/sprite\.svg)(?:\?.*)?$/, async (route) => {
    const response = await route.fetch()
    const body = await response.text()
    if (body.includes('id="Folder"')) {
      requested = true
      await pending.promise
    }
    await route.fulfill({ response, body })
  })
  try {
    await setup(page)
    await expect.poll(() => requested).toBe(true)
    await page.locator('[data-component="prompt-input"]').fill("@")
    const results = page.locator(".prompt-mention-results")
    await expect(results).toHaveAttribute("aria-busy", "true")
    await expect(results.getByRole("status")).toBeVisible()
    await expect(results.locator(".prompt-mention-option")).toHaveCount(0)
    painted.first = page.evaluate(
      () =>
        new Promise<boolean>((resolve) => {
          const sample = () => {
            const rows = [...document.querySelectorAll(".prompt-mention-option")]
            if (!rows.length) return requestAnimationFrame(sample)
            resolve(
              rows.every((row) => {
                const icon = row.querySelector<SVGUseElement>("svg use")
                return !!icon && icon.getBBox().width > 0 && icon.getBBox().height > 0
              }),
            )
          }
          requestAnimationFrame(sample)
        }),
    )
  } finally {
    pending.resolve()
  }
  const rows = page.locator(".prompt-mention-option")
  expect(await painted.first).toBe(true)
  await expect(rows).toHaveCount(3)
  await expect(page.locator(".prompt-mention-results")).toHaveAttribute("aria-busy", "false")
  await expect
    .poll(() =>
      rows.evaluateAll((elements) =>
        elements.every((element) => {
          const icon = element.querySelector<SVGUseElement>("svg use")
          return !!icon && icon.getBBox().width > 0 && icon.getBBox().height > 0
        }),
      ),
    )
    .toBe(true)
  await page.screenshot({ path: test.info().outputPath("mention-icons-ready.png") })
  await page.unrouteAll({ behavior: "wait" })
})

test("an unavailable icon sprite does not trap file selection in a loading state", async ({ page }) => {
  await page.route(/(?:sprite[^/]*\.svg|file-icons\/sprite\.svg)(?:\?.*)?$/, async (route) => {
    const response = await route.fetch()
    const body = await response.text()
    if (body.includes('id="Folder"')) return route.abort()
    await route.fulfill({ response, body })
  })
  await setup(page)
  await page.locator('[data-component="prompt-input"]').fill("@")
  await expect(page.locator(".prompt-mention-option")).toHaveCount(3)
  await expect(page.locator(".prompt-mention-results")).toHaveAttribute("aria-busy", "false")
  await page.unrouteAll({ behavior: "wait" })
})

for (const count of [0, 1, 3]) {
  test(`a project with ${count} conversations never reserves a full loading panel`, async ({ page }) => {
    const pending = Promise.withResolvers<void>()
    const current = session()
    const entries = Array.from({ length: count }, (_, index) =>
      session({ id: `ses_compact_${index}`, title: `Conversation ${index}` }),
    )
    let requested = false
    await setup(page, async () => {
      await page.route(
        (url) => url.pathname === "/experimental/session",
        async (route) => {
          if (route.request().method() !== "GET") return route.fallback()
          if (new URL(route.request().url()).searchParams.has("directory")) {
            requested = true
            await pending.promise
          }
          await route.fulfill({ json: entries })
        },
      )
    })
    const projects = page.locator('[data-action="history-projects"]')
    if ((await projects.getAttribute("aria-expanded")) !== "true") await projects.click()
    const group = page.locator(
      `[data-component="web-history-directory"][data-directory="${current.directory.toLowerCase()}"]`,
    )
    const toggle = group.locator('[data-action="history-directory-toggle"]')
    try {
      await toggle.click()
      await expect.poll(() => requested).toBe(true)
      await expect(group.locator('[data-component="web-loading"][data-fill]')).toHaveCount(0)
      const body = group.locator(".web-history-directory-sessions")
      expect(await body.evaluate((element) => element.clientHeight)).toBeLessThanOrEqual(Math.max(52, count * 32 + 10))
      if (count) await expect(group.locator(".web-history-row")).toHaveCount(count)
    } finally {
      pending.resolve()
    }
    await expect(group.locator('[data-component="web-loading"]')).toHaveCount(0)
    await expect(group.locator(".web-history-row")).toHaveCount(count)
  })
}

test("sidebar browsing uses its own origin login and can reconnect after a closed socket", async ({ page }) => {
  const sockets: WebSocketRoute[] = []
  const destinations: string[] = []
  const token = btoa("stodex:sidebar-local-login")
  await page.routeWebSocket(
    (url) => url.pathname === "/native/browser",
    (socket) => {
      sockets.push(socket)
      socket.send(JSON.stringify({ type: "location", url: "about:blank", title: "", back: false, forward: false }))
      socket.onMessage((raw) => {
        const action = JSON.parse(String(raw))
        if (action.type !== "navigate") return
        destinations.push(action.url)
        socket.send(
          JSON.stringify({ type: "location", url: action.url, title: "Local browser", back: false, forward: false }),
        )
      })
    },
  )
  await setup(page, async () => {
    await page.addInitScript((value) => sessionStorage.setItem(`stodex.web-auth:${location.origin}`, value), token)
  })
  await page.getByRole("button", { name: "New tab", exact: true }).click()
  const address = page.getByRole("textbox", { name: "Address", exact: true })
  await address.fill("https://example.com/report")
  await address.press("Enter")
  await expect.poll(() => destinations.length).toBe(1)
  expect(new URL(sockets[0]!.url()).origin.replace(/^ws/, "http")).toBe(new URL(page.url()).origin)
  expect(new URL(sockets[0]!.url()).searchParams.get("auth_token")).toBe(token)
  expect(destinations[0]).toBe("https://example.com/report")
  await sockets[0]!.close({ code: 1001, reason: "test disconnect" })
  const error = page.locator(".sidebar-browser-error")
  await expect(error).toContainText("connection was closed")
  await error.getByRole("button", { name: "Retry", exact: true }).click()
  await expect.poll(() => sockets.length).toBe(2)
  await expect.poll(() => destinations.length).toBe(2)
  expect(destinations[1]).toBe("https://example.com/report")
  await expect(error).toHaveCount(0)
})

async function setup(page: Page, prepare?: () => Promise<void>) {
  const current = session()
  await mockStodexServer(page, {
    sessions: [current],
    directory: current.directory,
    project: project(),
    provider: fixture.provider,
    pageMessages: () => ({ items: [] }),
    fileList: () =>
      ["plain", ".git", "src"].map((name) => ({
        name,
        path: name,
        absolute: `${current.directory}/${name}`,
        type: "directory",
        ignored: false,
      })),
    findFiles: () => ["plain/", ".git/", "src/"],
  })
  await page.addInitScript((server) => {
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
  }, fixture.serverKey)
  await prepare?.()
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`, { waitUntil: "domcontentloaded" })
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
}
