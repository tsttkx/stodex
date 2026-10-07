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
const preview = '[data-component="session-tab-popover"]'
const link = (page: Page, index: number) =>
  page.locator(`.web-session-sidebar a[data-titlebar-tab-link][href="${href(sessions[index].id)}"]`)

test.use({ viewport: { width: 1440, height: 960 } })

test("a sidebar preview does not intercept the adjacent project session click", async ({ page }) => {
  await setup(page)
  await link(page, 0).hover()
  await expect(page.locator(preview)).toBeVisible()
  // The noninteractive preview really covers the adjacent row at this viewport;
  // keep a normal pointer click so a blocking overlay cannot be bypassed.
  const card = await page.locator(preview).boundingBox()
  const adjacent = await link(page, 1).boundingBox()
  expect(card).not.toBeNull()
  expect(adjacent).not.toBeNull()
  if (!card || !adjacent) throw new Error("Expected visible preview and adjacent session")
  expect(card.y).toBeLessThan(adjacent.y + adjacent.height / 2)
  expect(card.y + card.height).toBeGreaterThan(adjacent.y + adjacent.height / 2)
  await test.info().attach("preview-pointer-boundary", {
    body: JSON.stringify(
      await page.locator(preview).evaluate(
        (element, point) => {
          const hit = document.elementFromPoint(point.x, point.y)
          return {
            contentPointerEvents: getComputedStyle(element).pointerEvents,
            positionerPointerEvents: element.parentElement
              ? getComputedStyle(element.parentElement).pointerEvents
              : undefined,
            hitTag: hit?.tagName,
            hitSlot: hit?.getAttribute("data-slot"),
            hitPreview: !!hit?.closest('[data-component="session-tab-popover"]'),
          }
        },
        { x: adjacent.x + adjacent.width / 2, y: adjacent.y + adjacent.height / 2 },
      ),
    ),
    contentType: "application/json",
  })
  await link(page, 1).click()
  await expect(page).toHaveURL(href(sessions[1].id))
  await expect(page.locator('[data-component="session-timeline"]')).toContainText("Transcript stock-reducer")
  await link(page, 1).hover()
  await expect(page.locator(preview)).toBeVisible()
  await link(page, 2).click()
  await expect(page).toHaveURL(href(sessions[2].id))
})

test("sidebar previews keep each directory's metadata when projects share the global ID", async ({ page }) => {
  await setup(page)
  for (const index of [0, 1, 2, 0]) {
    await page.mouse.move(900, 450)
    await expect(page.locator(preview)).toBeHidden()
    await link(page, index).hover()
    await expect(page.locator(preview)).toBeVisible()
    await expect(page.locator(`${preview} [data-slot="project"]`)).toHaveText(projects[index].name)
    await expect(page.locator(`${preview} [data-slot="detail"]`)).toHaveText(projects[index].worktree)
    await expect(page.locator(`${preview} [data-slot="title"]`)).toHaveText(sessions[index].title)
  }
})

async function setup(page: Page) {
  await mockStodexServer(page, {
    directory: projects[2].worktree,
    project: projects[2],
    provider: fixture.provider,
    sessions,
    pageMessages: () => ({ items: [] }),
  })
  await page.route(/\/(?:project(?:\/current)?|path)(?:\?.*)?$/, async (route) => {
    const url = new URL(route.request().url())
    const directory = (
      route.request().headers()["x-stodex-directory"] ?? url.searchParams.get("directory")
    )?.replaceAll("\\", "/")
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
  await page.goto(href(sessions[2].id))
  await expect(page.locator('[data-component="session-timeline"]')).toContainText("Transcript csv-records")
  for (const index of [0, 1, 2]) await expect(link(page, index)).toBeVisible()
}
