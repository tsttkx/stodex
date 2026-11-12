import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { session } from "../performance/timeline-stability/fixture"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

const root = session({ id: "ses_group_root", directory: "D:/repo/app", title: "Current conversation" })
const alias = session({ id: "ses_group_alias", directory: "d:\\repo\\APP\\", title: "Same Windows working directory" })
const other = session({
  id: "ses_group_other",
  directory: "D:/another/app",
  title: "Another app directory " + "Long title 中文 ".repeat(15),
})
const nested = session({ id: "ses_group_nested", directory: "D:/repo/app/tools", title: "Separate nested directory" })
const href = (id: string) => `/server/${base64Encode(fixture.serverKey)}/session/${id}`
const panel = '[data-component="web-session-history"]'
const group = (page: Page, directory: string) =>
  page.locator(`${panel} [data-component="web-history-directory"][data-directory=${JSON.stringify(directory)}]`)
const row = (page: Page, id: string) =>
  page.locator(`${panel} .web-history-projects [data-action="history-session-select"][data-session-id="${id}"]`)

test("working-directory groups combine Windows aliases while keeping same names and nested folders separate", async ({
  page,
}) => {
  const state = await setup(page)
  await page.goto(href(root.id))
  await page.locator('[data-action="history-projects"]').click()
  await expect(group(page, "d:/repo/app").locator('[data-action="history-directory-toggle"]')).toHaveAttribute(
    "aria-expanded",
    "false",
  )
  await expect(row(page, root.id)).toBeHidden()
  await expect(page.locator(`${panel} .web-history-recent [data-session-id="${root.id}"]`)).toBeVisible()
  await group(page, "d:/repo/app").locator('[data-action="history-directory-toggle"]').click()
  await expect(group(page, "d:/repo/app").getByRole("button", { name: /^app$/i })).toHaveAttribute(
    "aria-expanded",
    "true",
  )
  await expect(row(page, root.id)).toHaveAttribute("aria-current", "page")
  await expect(row(page, alias.id)).toBeVisible()
  await expect(group(page, "d:/repo/app").locator('[data-action="history-session-select"]')).toHaveCount(2)
  await expect(page.locator(`${panel} [data-action="history-directory-toggle"]`)).toHaveCount(3)
  await expect(group(page, "d:/another/app").getByRole("button", { name: "app", exact: true })).toHaveAttribute(
    "title",
    other.directory,
  )
  await expect(row(page, other.id)).toBeHidden()
  await group(page, "d:/another/app").getByRole("button", { name: "app", exact: true }).click()
  await expect(row(page, other.id)).toBeVisible()
  expect(
    await row(page, other.id)
      .locator("span")
      .evaluate((element) => ({
        ellipsis: getComputedStyle(element).textOverflow,
        overflows: element.scrollWidth > element.clientWidth,
        bodyOverflow: document.documentElement.scrollWidth > innerWidth + 1,
      })),
  ).toEqual({ ellipsis: "ellipsis", overflows: true, bodyOverflow: false })
  await row(page, other.id).click()
  await expect(page).toHaveURL(href(other.id))
  await expect(page.locator('[data-component="session-timeline"]')).toContainText(`Saved ${other.id}`)
  await expect.poll(() => state.lists.some((url) => url.searchParams.get("directory") === alias.directory)).toBe(true)
  expect(state.lists.every((url) => url.searchParams.get("hasConversation") === "true")).toBe(true)
})

test("a manually collapsed active directory stays collapsed through metadata updates", async ({ page }) => {
  const state = await setup(page)
  const transport = await installSseTransport<unknown>(page, { server: fixture.serverKey })
  await page.goto(href(root.id))
  await page.locator('[data-action="history-projects"]').click()
  await group(page, "d:/repo/app").locator('[data-action="history-directory-toggle"]').click()
  const toggle = group(page, "d:/repo/app").locator('[data-action="history-directory-toggle"]')
  await expect(toggle).toHaveAttribute("aria-expanded", "true")
  await toggle.click()
  await expect(row(page, root.id)).toBeHidden()
  await transport.waitForConnection()
  state.records[0] = {
    ...root,
    title: "Renamed current conversation",
    metadata: { manualTitle: "Renamed current conversation" },
    time: { ...root.time, updated: root.time.updated + 1 },
  }
  await transport.send({
    directory: root.directory,
    payload: { type: "session.updated", properties: { info: state.records[0] } },
  })
  await expect(page.locator(`${panel} .web-history-recent [data-session-id="${root.id}"]`)).toHaveText(
    "Renamed current conversation",
  )
  await expect(row(page, root.id)).toHaveCount(0)
  await expect(toggle).toHaveAttribute("aria-expanded", "false")
  await page.reload()
  await page.locator('[data-action="history-projects"]').click()
  await expect(toggle).toHaveAttribute("aria-expanded", "false")
  await expect(row(page, root.id)).toBeHidden()
  await toggle.click()
  await expect(row(page, root.id)).toBeVisible()
  await expect(row(page, root.id)).toHaveText("Renamed current conversation")
})

test("directory pagination and global directory discovery retain older conversations without duplicate rows", async ({
  page,
}) => {
  const state = await setup(page)
  const older = session({
    ...root,
    id: "ses_group_older",
    title: "Older root conversation",
    time: { created: 1, updated: 1 },
  })
  state.records.splice(0, state.records.length, root, other, older, nested)
  await page.route(
    (url) => url.pathname === "/experimental/session",
    (route) => {
      const url = new URL(route.request().url())
      const directory = url.searchParams.get("directory")
      const cursor = url.searchParams.get("cursor")
      if (directory === root.directory && !cursor)
        return route.fulfill({
          json: [root],
          headers: {
            "access-control-expose-headers": "x-next-cursor, x-next-cursor-id",
            "x-next-cursor": String(root.time.updated),
            "x-next-cursor-id": root.id,
          },
        })
      if (directory === root.directory) {
        expect(url.searchParams.get("cursorID")).toBe(root.id)
        return route.fulfill({ json: [root, older] })
      }
      if (directory) return route.fulfill({ json: state.records.filter((item) => item.directory === directory) })
      if (!cursor)
        return route.fulfill({
          json: [root, other],
          headers: {
            "access-control-expose-headers": "x-next-cursor, x-next-cursor-id",
            "x-next-cursor": String(other.time.updated),
            "x-next-cursor-id": other.id,
          },
        })
      expect(url.searchParams.get("cursorID")).toBe(other.id)
      return route.fulfill({ json: [root, nested] })
    },
  )
  await page.goto(href(root.id))
  await page.locator('[data-action="history-projects"]').click()
  await group(page, "d:/repo/app").locator('[data-action="history-directory-toggle"]').click()
  await group(page, "d:/repo/app").locator('[data-action="history-directory-more"]').click()
  await expect(row(page, older.id)).toBeVisible()
  await page.locator('[data-action="history-session-more"]').click()
  await expect(group(page, "d:/repo/app/tools")).toBeVisible()
  await expect(row(page, older.id)).toBeVisible()
  await expect(row(page, root.id)).toHaveCount(1)
  await expect(group(page, "d:/repo/app").locator('[data-action="history-session-select"]')).toHaveCount(2)
  await group(page, "d:/repo/app").locator('[data-action="history-directory-toggle"]').click()
  await group(page, "d:/repo/app").locator('[data-action="history-directory-toggle"]').click()
  await expect(row(page, older.id)).toBeVisible()
})

test("a directory can discover older Windows aliases beyond the global first page without merging other folders", async ({
  page,
}) => {
  const state = await setup(page)
  await page.route(
    (url) => url.pathname === "/experimental/session",
    (route) => {
      const url = new URL(route.request().url())
      state.lists.push(url)
      const directory = url.searchParams.get("directory")
      if (directory) return route.fulfill({ json: state.records.filter((item) => item.directory === directory) })
      if (!url.searchParams.has("cursor"))
        return route.fulfill({
          json: [root, other],
          headers: {
            "access-control-expose-headers": "x-next-cursor, x-next-cursor-id",
            "x-next-cursor": String(other.time.updated),
            "x-next-cursor-id": other.id,
          },
        })
      expect(url.searchParams.get("cursorID")).toBe(other.id)
      return route.fulfill({ json: [alias, nested] })
    },
  )
  await page.goto(href(root.id))
  await page.locator('[data-action="history-projects"]').click()
  await group(page, "d:/repo/app").locator('[data-action="history-directory-toggle"]').click()
  await expect(row(page, root.id)).toBeVisible()
  await expect(row(page, alias.id)).toHaveCount(0)
  await expect.poll(() => state.lists.some((url) => url.searchParams.get("directory") === root.directory)).toBe(true)
  await expect(group(page, "d:/repo/app").locator('[data-action="history-directory-more"]')).toHaveCount(0)
  await page.locator('[data-action="history-session-more"]').click()
  await expect(row(page, alias.id)).toBeVisible()
  await expect(group(page, "d:/repo/app").locator('[data-action="history-session-select"]')).toHaveCount(2)
  await expect(row(page, root.id)).toHaveCount(1)
  await expect(group(page, "d:/repo/app/tools")).toBeVisible()
  await expect(group(page, "d:/another/app")).toBeVisible()
  await expect(row(page, nested.id)).toBeHidden()
  await expect(row(page, other.id)).toBeHidden()
  await expect(group(page, "d:/repo/app").locator('[data-action="history-directory-more"]')).toHaveCount(0)
})

test("an old current session outside the global first page still opens its own complete directory history", async ({
  page,
}) => {
  const state = await setup(page)
  await page.route(
    (url) => url.pathname === "/experimental/session",
    (route) => {
      const directory = new URL(route.request().url()).searchParams.get("directory")
      return route.fulfill({ json: directory ? state.records.filter((item) => item.directory === directory) : [other] })
    },
  )
  await page.goto(href(root.id))
  await page.locator('[data-action="history-projects"]').click()
  await group(page, "d:/repo/app").locator('[data-action="history-directory-toggle"]').click()
  await expect(row(page, root.id)).toBeVisible()
  await expect(group(page, "d:/repo/app").locator('[data-action="history-directory-toggle"]')).toHaveAttribute(
    "aria-expanded",
    "true",
  )
  await group(page, "d:/another/app").locator('[data-action="history-directory-toggle"]').click()
  await row(page, other.id).click()
  await expect(row(page, root.id)).toBeVisible()
  await expect(row(page, other.id)).toHaveAttribute("aria-current", "page")
})

test("deleted history disappears from both global seeds and a loaded directory cache", async ({ page }) => {
  const state = await setup(page)
  const transport = await installSseTransport<unknown>(page, { server: fixture.serverKey })
  await page.goto(href(root.id))
  await page.locator('[data-action="history-projects"]').click()
  await group(page, "d:/repo/app").locator('[data-action="history-directory-toggle"]').click()
  await expect(row(page, alias.id)).toBeVisible()
  await transport.waitForConnection()
  state.records.splice(
    state.records.findIndex((item) => item.id === alias.id),
    1,
  )
  await transport.send({
    directory: alias.directory,
    payload: { type: "session.deleted", properties: { info: alias } },
  })
  await expect(row(page, alias.id)).toHaveCount(0)
  await group(page, "d:/repo/app").locator('[data-action="history-directory-toggle"]').click()
  await group(page, "d:/repo/app").locator('[data-action="history-directory-toggle"]').click()
  await expect(row(page, alias.id)).toHaveCount(0)
  await expect(row(page, root.id)).toBeVisible()
})

test("deleting every conversation clears known directory groups and keeps the empty state after reload", async ({
  page,
}) => {
  const state = await setup(page)
  const transport = await installSseTransport<unknown>(page, { server: fixture.serverKey })
  await page.goto(href(root.id))
  await page.locator('[data-action="history-projects"]').click()
  await group(page, "d:/repo/app").locator('[data-action="history-directory-toggle"]').click()
  await expect(row(page, root.id)).toBeVisible()
  await expect(row(page, alias.id)).toBeVisible()
  const toggle = group(page, "d:/another/app").locator('[data-action="history-directory-toggle"]')
  await toggle.click()
  await expect.poll(() => state.lists.some((url) => url.searchParams.get("directory") === other.directory)).toBe(true)
  await expect(row(page, other.id)).toBeVisible()
  await toggle.click()
  await expect(row(page, other.id)).toBeHidden()
  await page.locator(".web-brand").click()
  await transport.waitForConnection()
  await transport.burst(
    state.records.splice(0).map((info) => ({
      directory: info.directory,
      payload: { type: "session.deleted", properties: { info } },
    })),
  )
  await expect(page.locator(`${panel} [data-action="history-directory-more"]`)).toHaveCount(0)
  await expect(page.locator(`${panel} [data-action="history-session-select"]`)).toHaveCount(0)
  await expect(page.locator(panel).getByText("Nothing here yet", { exact: true })).toBeVisible()
  await page.reload()
  await page.locator('[data-action="history-projects"]').click()
  await expect(page.locator(panel).getByText("Nothing here yet", { exact: true })).toBeVisible()
  await expect(page.locator(`${panel} [data-action="history-directory-more"]`)).toHaveCount(0)
  await expect(page.locator(`${panel} [data-action="history-session-select"]`)).toHaveCount(0)
})

test("a failed directory request retries independently while other conversation groups remain usable", async ({
  page,
}) => {
  await setup(page)
  const older = session({
    ...other,
    id: "ses_group_retry_older",
    title: "Recovered directory history",
    time: { created: 1, updated: 1 },
  })
  const response = { failed: true, requests: 0 }
  await page.route(
    (url) => url.pathname === "/experimental/session" && url.searchParams.get("directory") === other.directory,
    (route) => {
      response.requests += 1
      if (response.failed)
        return route.fulfill({
          status: 500,
          json: { name: "UnknownError", data: { message: "Directory history unavailable" } },
        })
      return route.fulfill({ json: [other, older] })
    },
  )
  await page.goto(href(root.id))
  await page.locator('[data-action="history-projects"]').click()
  await group(page, "d:/repo/app").locator('[data-action="history-directory-toggle"]').click()
  await expect(row(page, root.id)).toBeVisible()
  await group(page, "d:/another/app").locator('[data-action="history-directory-toggle"]').click()
  const retry = group(page, "d:/another/app").locator('[data-action="history-directory-retry"]')
  await expect(retry).toBeVisible()
  await expect(group(page, "d:/another/app").getByRole("alert")).toBeVisible()
  await expect(page.locator('[data-action="history-session-retry"]')).toHaveCount(0)
  await expect(row(page, older.id)).toHaveCount(0)
  await row(page, alias.id).click()
  await expect(row(page, alias.id)).toHaveAttribute("aria-current", "page")
  await expect(page.locator('[data-component="session-timeline"]')).toContainText(`Saved ${alias.id}`)
  await expect(retry).toBeVisible()
  response.failed = false
  const requests = response.requests
  await retry.click()
  await expect(row(page, older.id)).toBeVisible()
  expect(response.requests).toBeGreaterThan(requests)
  await expect(retry).toHaveCount(0)
  await expect(group(page, "d:/another/app").getByRole("alert")).toHaveCount(0)
  await expect(row(page, other.id)).toBeVisible()
  await expect(row(page, alias.id)).toHaveAttribute("aria-current", "page")
  await expect(row(page, root.id)).toBeVisible()
})

test("directory discovery reports a failed global next page in the global history and retries it", async ({ page }) => {
  const state = await setup(page)
  const response = { failed: true, nextRequests: 0 }
  await page.route(
    (url) => url.pathname === "/experimental/session",
    (route) => {
      const url = new URL(route.request().url())
      const directory = url.searchParams.get("directory")
      if (directory) return route.fulfill({ json: state.records.filter((item) => item.directory === directory) })
      if (!url.searchParams.has("cursor"))
        return route.fulfill({
          json: [root, other],
          headers: {
            "access-control-expose-headers": "x-next-cursor, x-next-cursor-id",
            "x-next-cursor": String(other.time.updated),
            "x-next-cursor-id": other.id,
          },
        })
      expect(url.searchParams.get("cursorID")).toBe(other.id)
      response.nextRequests += 1
      if (response.failed)
        return route.fulfill({
          status: 500,
          json: { name: "UnknownError", data: { message: "Discovery unavailable" } },
        })
      return route.fulfill({ json: [alias, nested] })
    },
  )
  await page.goto(href(root.id))
  await page.locator('[data-action="history-projects"]').click()
  await group(page, "d:/repo/app").locator('[data-action="history-directory-toggle"]').click()
  await expect(row(page, root.id)).toBeVisible()
  const directory = group(page, "d:/repo/app")
  await expect(directory.locator('[data-action="history-directory-more"]')).toHaveCount(0)
  await page.locator('[data-action="history-session-more"]').click()
  await expect(page.locator(panel).getByRole("alert")).toBeVisible()
  await expect(row(page, alias.id)).toHaveCount(0)
  await expect(row(page, root.id)).toHaveAttribute("aria-current", "page")
  await expect(group(page, "d:/another/app")).toBeVisible()
  await expect(group(page, "d:/another/app").getByRole("alert")).toHaveCount(0)
  await expect(page.locator(panel).getByText("Nothing here yet", { exact: true })).toHaveCount(0)
  response.failed = false
  const requests = response.nextRequests
  await page.locator('[data-action="history-session-retry"]').click()
  await expect(row(page, alias.id)).toBeVisible()
  expect(response.nextRequests).toBeGreaterThan(requests)
  await expect(page.locator(panel).getByRole("alert")).toHaveCount(0)
  await expect(directory.locator('[data-action="history-directory-more"]')).toHaveCount(0)
  await expect(row(page, root.id)).toHaveAttribute("aria-current", "page")
  await expect(directory.locator('[data-action="history-session-select"]')).toHaveCount(2)
  await expect(group(page, "d:/repo/app/tools")).toBeVisible()
})

test("project rows show five conversations then reveal more, and create a draft in the selected project", async ({
  page,
}, info) => {
  const state = await setup(page)
  state.records.splice(
    0,
    state.records.length,
    ...Array.from({ length: 7 }, (_, i) =>
      session({
        ...root,
        id: `ses_project_${i}`,
        title: `Project conversation ${i + 1}`,
        time: { created: 100 - i, updated: 100 - i },
      }),
    ),
    other,
  )
  await page.goto(href("ses_project_0"))
  await page.locator('[data-action="history-projects"]').click()
  const project = group(page, "d:/repo/app")
  await project.locator('[data-action="history-directory-toggle"]').click()
  await expect(project.locator('[data-action="history-session-select"]')).toHaveCount(5)
  const more = project.locator('[data-action="history-directory-more"]')
  await expect(more).toBeVisible()
  const textLeft = (element: Element) => {
    const range = document.createRange()
    range.selectNodeContents(element)
    return range.getBoundingClientRect().left
  }
  const title = project.locator('.web-history-session > span').first()
  expect(await more.evaluate(textLeft)).toBeCloseTo(await title.evaluate(textLeft), 1)
  await expect(more).toHaveCSS("color", "rgb(141, 142, 143)")
  await more.hover()
  await more.click()
  await expect(project.locator('[data-action="history-session-select"]')).toHaveCount(7)
  await expect(more).toHaveCount(0)
  await group(page, "d:/another/app").locator('[data-action="history-directory-toggle"]').click()
  await expect(group(page, "d:/another/app").locator('[data-action="history-directory-more"]')).toHaveCount(0)
  await project.locator(".web-history-directory-heading").hover()
  await page.screenshot({ path: info.outputPath("project-history.png") })
  await project.locator('[data-action="history-directory-new"]').click()
  await expect(page).toHaveURL(/\/new-session\?draftId=/)
  await expect(page.locator(".web-welcome h1")).toContainText("app")
  await expect(page.locator('[data-action="prompt-project"]')).toContainText("app")
  await expect(page.locator(".web-new-session-computer")).toHaveText("This computer")
  await expect(page.locator(".web-welcome-mark path")).toHaveCSS("fill", "rgb(188, 188, 188)")
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  const tip = page.locator('[data-component="provider-tip"]')
  await expect(tip).toBeVisible()
  const tipBox = await tip.boundingBox()
  const composerBox = await page.locator('[data-component="session-new-composer"]').boundingBox()
  expect(tipBox!.y).toBeGreaterThanOrEqual(composerBox!.y + composerBox!.height)
  await expect(page.locator('[data-component="session-timeline"]')).toHaveCount(0)
  const draft = await page.evaluate(() => {
    const id = new URL(location.href).searchParams.get("draftId")
    return JSON.parse(localStorage.getItem("stodex.window.browser.dat:tabs") ?? "[]").find(
      (tab: { draftID: string }) => tab.draftID === id,
    )
  })
  expect(draft.directory).toBe(root.directory)
  expect(draft.server).toBe(fixture.serverKey)
  await page.screenshot({ path: info.outputPath("project-new-session.png") })
})

test("recent rows keep their DOM and scroll position when session metadata refreshes", async ({ page }) => {
  const state = await setup(page)
  state.records.splice(
    0,
    state.records.length,
    ...Array.from({ length: 60 }, (_, index) =>
      session({
        id: `ses_scroll_${index}`,
        directory: root.directory,
        title: `Scroll conversation ${index}`,
        time: { created: 1000 - index, updated: 1000 - index },
      }),
    ),
  )
  const transport = await installSseTransport<unknown>(page, { server: fixture.serverKey })
  await page.goto(href(state.records[0].id))
  const history = page.locator(panel)
  await expect(history.locator('[data-action="history-session-select"]')).toHaveCount(60)
  await history.evaluate((element) => {
    element.scrollTop = 900
  })
  const target = history.locator('[data-session-id="ses_scroll_30"]')
  await target.evaluate((element) => element.setAttribute("data-retained-row", "true"))
  await transport.waitForConnection()
  state.records.forEach((record, index) => {
    state.records[index] = {
      ...record,
      title: `${record.title} updated`,
      metadata: { manualTitle: `${record.title} updated` },
    }
  })
  await transport.burst(
    state.records.map((info) => ({
      directory: info.directory,
      payload: { type: "session.updated", properties: { info } },
    })),
  )
  await expect(target).toHaveText("Scroll conversation 30 updated")
  await expect(target).toHaveAttribute("data-retained-row", "true")
  await expect.poll(() => history.evaluate((element) => element.scrollTop)).toBe(900)
  await target.click()
  await expect(page).toHaveURL(href("ses_scroll_30"))
  await expect.poll(() => history.evaluate((element) => element.scrollTop)).toBe(900)
})

async function setup(page: Page) {
  await page.setViewportSize({ width: 1280, height: 900 })
  const state = { records: [root, alias, other, nested], lists: [] as URL[] }
  await mockStodexServer(page, {
    directory: root.directory,
    project: { id: "global", worktree: "D:/repo", sandboxes: [], time: { created: 1 } },
    provider: fixture.provider,
    sessions: state.records,
    sessionStatus: {},
    pageMessages: () => ({ items: [] }),
  })
  await page.route(
    (url) => url.pathname === "/experimental/session",
    (route) => {
      const url = new URL(route.request().url())
      state.lists.push(url)
      const directory = url.searchParams.get("directory")
      return route.fulfill({ json: state.records.filter((item) => !directory || item.directory === directory) })
    },
  )
  await page.route(
    (url) => /^\/api\/session\/[^/]+\/message$/.test(url.pathname),
    (route) => {
      const id = new URL(route.request().url()).pathname.split("/")[3]!
      return route.fulfill({
        json: { data: [{ id: `msg_${id}`, type: "user", text: `Saved ${id}`, time: { created: 1 } }], cursor: {} },
      })
    },
  )
  await page.addInitScript((server) => {
    if (!localStorage.getItem("stodex.global.dat:server"))
      localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
  }, fixture.serverKey)
  return state
}
