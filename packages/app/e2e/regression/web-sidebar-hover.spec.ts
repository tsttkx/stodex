import { expandHistorySession } from "../utils/history-navigation"
import { expect, test, type Page } from "@playwright/test"
import type { SessionMessage } from "@stodex-ai/sdk/v2/client"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { project, session } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"

const names = ["ledger-summary", "stock-reducer", "csv-records"]
const projects = names.map((name) => ({
  ...project(),
  id: "global",
  name,
  worktree: `D:/Stodex/isolated-web-projects/retained-multi-session-1791360458665/${name}`,
}))
const sessions = projects.map((item, index) =>
  session({
    id: `ses_hover_project_${index}`,
    projectID: "global",
    directory: item.worktree,
    title: `Review ${item.name}`,
  }),
)
const href = (id: string) => `/server/${base64Encode(fixture.serverKey)}/session/${id}`
const preview = '[data-component="web-history-preview"]'
const link = (page: Page, index: number) =>
  page.locator(`.web-session-sidebar a[data-action="history-session-select"][href="${href(sessions[index].id)}"]`)

test.use({ viewport: { width: 1440, height: 960 } })

test("project headings use the compact reference style and reserve selection for conversations", async ({ page }) => {
  await setup(page, true)
  await page.locator('[data-action="history-projects"]').click()
  const current = page.locator('[data-action="history-directory-toggle"][data-active="true"]')
  const recent = page.locator('.web-history-recent .web-history-row[data-active="true"]')
  const appearance = await recent.evaluate((element) => ({
    background: getComputedStyle(element).backgroundColor,
    radius: getComputedStyle(element).borderRadius,
  }))
  await page.mouse.move(600, 40)
  await expect(current).toHaveCSS("background-color", "rgba(0, 0, 0, 0)")
  await expect(current).toHaveCSS("border-radius", appearance.radius)
  await expect(current).toHaveCSS("font-size", "13px")
  await expect(current).toHaveCSS("min-height", "32px")
  await current.click()
  await expect(current.locator(".web-project-folder")).toHaveAttribute("data-open", "true")
  expect(
    await page.locator(`#${await current.getAttribute("aria-controls")}`).evaluate((el) =>
      el.getAnimations().every((animation) => {
        const effect = animation.effect as KeyframeEffect
        const duration = Number(effect.getTiming().duration)
        return duration > 0 && duration <= 200 && effect.getKeyframes().every((frame) => "height" in frame && !("transform" in frame))
      }),
    ),
  ).toBe(true)
  const child = current
    .locator('xpath=ancestor::*[@data-component="web-history-directory"]')
    .locator(".web-history-directory-sessions .web-history-session")
    .first()
  await expect(child).toHaveCSS("font-size", "13px")
  await expect(child).toHaveCSS("line-height", "20px")
  await expect.poll(async () => Math.round((await child.boundingBox())!.height)).toBe(30)
  await current.click()
  await expect(current.locator(".web-project-folder")).toHaveAttribute("data-open", "false")
  await expect(child).toBeHidden()
  const other = page.locator('[data-action="history-directory-toggle"]').filter({ hasText: names[1] })
  await other.hover()
  await expect(other).toHaveCSS("background-color", appearance.background)
  await page.mouse.move(600, 40)
  await expect(other).toHaveCSS("background-color", "rgba(0, 0, 0, 0)")
  await other.click()
  await page.locator(`.web-history-projects a[data-session-id="${sessions[1].id}"]`).click()
  await expect(other).toHaveAttribute("data-active", "true")
  await page.mouse.move(600, 40)
  await expect(other).toHaveCSS("background-color", "rgba(0, 0, 0, 0)")
  await page.screenshot({ path: ".tmp/sidebar-performance/project-selection.png" })
})

test("hovering a history title never intercepts an adjacent session click", async ({ page }) => {
  await setup(page)
  await link(page, 0).hover()
  await expect(page.locator(preview).locator("span[title]")).toHaveAttribute("title", sessions[0].directory)
  await expect(page.locator(preview)).toBeVisible()
  const adjacent = await link(page, 1).boundingBox()
  if (!adjacent) throw new Error("Expected an adjacent history row")
  expect(
    await link(page, 1).evaluate((element) => {
      const box = element.getBoundingClientRect()
      return element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
    }),
  ).toBe(true)
  await link(page, 1).click()
  await expect(page).toHaveURL(href(sessions[1].id))
  await expect(page.locator('[data-component="session-timeline"]')).toContainText("Transcript stock-reducer")
  await page.mouse.move(500, 20)
  await link(page, 1).hover()
  await expect(page.locator(preview).locator("span[title]")).toHaveAttribute("title", sessions[1].directory)
  await link(page, 2).click()
  await expect(page).toHaveURL(href(sessions[2].id))
})

for (const reduced of [false, true]) {
  test(`project motion finishes cleanly after rapid toggles with reduced motion ${reduced}`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: reduced ? "reduce" : "no-preference" })
    await setup(page, true)
    await page.locator('[data-action="history-projects"]').click()
    const toggle = page.locator('[data-action="history-directory-toggle"][data-active="true"]')
    const group = toggle.locator('xpath=ancestor::*[@data-component="web-history-directory"]')
    for (const open of [true, false, true, false, true, false]) {
      await toggle.click()
      await expect(toggle).toHaveAttribute("aria-expanded", String(open))
    }
    await expect(group.locator(".web-history-directory-sessions .web-history-session")).toHaveCount(0)
    await toggle.click()
    const child = group.locator(".web-history-directory-sessions .web-history-session").first()
    await expect(child).toBeVisible()
    if (reduced)
      expect(await group.locator(".web-history-directory-sessions").evaluate((el) => el.getAnimations().length)).toBe(0)
    await child.click()
    await expect(page.locator('[data-component="prompt-input"]')).toBeEditable()
  })
}

test("history titles and selected working directories stay distinct when projects share the global ID", async ({
  page,
}) => {
  await setup(page)
  for (const index of [0, 1, 2, 0]) {
    await link(page, index).hover()
    await expect(link(page, index)).toHaveText(sessions[index].title)
    await expect(page.locator(preview).locator("span[title]")).toHaveAttribute("title", sessions[index].directory)
    await link(page, index).click()
    await expect(page).toHaveURL(href(sessions[index].id))
    await expect(page.locator('[data-component="session-timeline"]')).toContainText(`Transcript ${names[index]}`)
    await page.mouse.move(500, 20)
    await link(page, index).hover()
    await expect(page.locator(preview).locator("span[title]")).toHaveAttribute("title", projects[index].worktree)
  }
})

async function setup(page: Page, scoped = false) {
  await mockStodexServer(page, {
    directory: projects[2].worktree,
    project: projects[2],
    provider: fixture.provider,
    sessions,
    pageMessages: () => ({ items: [] }),
  })
  await page.route(/\/(?:project(?:\/current)?|path)(?:\?.*)?$/, async (route) => {
    const url = new URL(route.request().url())
    const header = route.request().headers()["x-stodex-directory"]
    const directory = (header ? decodeURIComponent(header) : url.searchParams.get("directory"))?.replaceAll("\\", "/")
    const current = projects.find((item) => item.worktree === directory) ?? projects[2]
    if (url.pathname === "/project") return route.fulfill({ json: projects })
    if (url.pathname === "/project/current") return route.fulfill({ json: current })
    return route.fulfill({
      json: {
        home: "C:/Users/Stodex",
        state: current.worktree,
        config: current.worktree,
        worktree: current.worktree,
        directory: current.worktree,
      },
    })
  })
  await page.route(/\/api\/session\/[^/]+\/message(?:\?.*)?$/, async (route) => {
    const id = new URL(route.request().url()).pathname.split("/")[3]
    const index = sessions.findIndex((item) => item.id === id)
    if (index < 0) return route.fallback()
    const messages: SessionMessage[] = [
      { id: `msg_hover_${index}`, type: "user", text: `Transcript ${names[index]}`, time: { created: 1700000000000 } },
    ]
    return route.fulfill({ json: { data: messages, cursor: {} } })
  })
  await page.addInitScript(
    ({ server, entries, tabs }) => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
      localStorage.setItem(
        "stodex.window.browser.dat:tabs",
        JSON.stringify(tabs.map((item) => ({ type: "session", server, sessionId: item.id }))),
      )
      localStorage.setItem(
        "stodex.global.dat:server",
        JSON.stringify({
          list: [server],
          projects: { local: entries, [server]: entries },
          lastProject: { local: entries[2].worktree, [server]: entries[2].worktree },
        }),
      )
    },
    {
      server: fixture.serverKey,
      entries: projects.map((item) => ({ worktree: item.worktree, expanded: true })),
      tabs: sessions,
    },
  )
  await page.goto(href(sessions[2].id), { waitUntil: "domcontentloaded" })
  await expect(page.locator('[data-component="session-timeline"]')).toContainText("Transcript csv-records")
  if (scoped) return
  for (const index of [0, 1]) await expandHistorySession(link(page, index))
  for (const index of [0, 1, 2]) await expect(link(page, index)).toBeVisible()
}
