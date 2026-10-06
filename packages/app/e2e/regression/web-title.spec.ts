import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture, pageMessages } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"

const href = (id: string) => `/server/${base64Encode(fixture.serverKey)}/session/${id}`
const task = "实现库存预留、订单幂等和取消回滚，并补充并发集成测试与接口文档。".repeat(6)
const expected = Array.from(task).slice(0, 117).join("") + "..."

async function setup(page: Page, delayed = false) {
  const sessions = fixture.sessions.map((session) => ({
    ...session,
    title: `New session - 2026-10-06T05:54:58.981Z`,
  }))
  const reads: string[] = []
  const writes: unknown[] = []
  const release = Promise.withResolvers<void>()
  await mockStodexServer(page, {
    sessions,
    directory: fixture.directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages,
  })
  await page.route(/\/api\/session\/[^/]+\/message\?/, async (route) => {
    const url = new URL(route.request().url())
    if (url.searchParams.get("order") !== "asc") return route.fallback()
    const id = url.pathname.split("/")[3]
    reads.push(id)
    expect(url.searchParams.get("limit")).toBe("20")
    if (delayed && id === fixture.sourceID) await release.promise
    await route.fulfill({
      json: {
        data: [
          {
            id: `msg_task_${id}`,
            type: "user",
            text: id === fixture.sourceID ? task : "修复 CSV 流式导入",
            time: { created: 1 },
          },
        ],
        cursor: {},
      },
    })
  })
  await page.route(/\/session\/[^/?]+$/, async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback()
    const session = sessions.find((item) => item.id === new URL(route.request().url()).pathname.split("/")[2])!
    writes.push(route.request().postDataJSON())
    session.title = route.request().postDataJSON().title
    await route.fulfill({ json: session })
  })
  await page.addInitScript(
    ({ server, ids }) => {
      localStorage.setItem(
        "stodex.window.browser.dat:tabs",
        JSON.stringify(ids.map((sessionId) => ({ type: "session", server, sessionId }))),
      )
    },
    { server: fixture.serverKey, ids: [fixture.sourceID, fixture.targetID] },
  )
  return { reads, writes, release }
}

test("default titles show the first task consistently in the tab, heading and unopened sidebar sessions", async ({
  page,
}) => {
  const data = await setup(page)
  await page.goto(href(fixture.sourceID))
  await expect(page).toHaveTitle(expected)
  await expect(page.locator(".web-conversation-heading > span")).toHaveText(expected)
  const title = page.locator(`.web-session-sidebar a[href="${href(fixture.sourceID)}"] [data-slot="tab-title"]`)
  await expect(title).toHaveText(expected)
  await expect(title).toHaveCSS("text-overflow", "ellipsis")
  await expect(page.locator(`.web-session-sidebar a[href="${href(fixture.targetID)}"]`)).toContainText(
    "修复 CSV 流式导入",
  )
  expect(data.reads.filter((id) => id === fixture.sourceID)).toHaveLength(1)
  expect(data.reads.filter((id) => id === fixture.targetID)).toHaveLength(1)
  expect(data.writes).toEqual([])
  await page.reload()
  await expect(page).toHaveTitle(expected)
  await expect(title).toHaveText(expected)
  expect(data.writes).toEqual([])
})

test("manual titles immediately override task fallbacks and survive reload", async ({ page }) => {
  const data = await setup(page)
  await page.goto(href(fixture.sourceID))
  await expect(page).toHaveTitle(expected)
  const title = page.locator(`.web-session-sidebar a[href="${href(fixture.sourceID)}"] [data-slot="tab-title"]`)
  await title.dblclick()
  await expect(title).toHaveAttribute("contenteditable", "true")
  await title.fill("库存服务验收")
  await title.press("Enter")
  await expect(page).toHaveTitle("库存服务验收")
  await expect(page.locator(".web-conversation-heading > span")).toHaveText("库存服务验收")
  await expect.poll(() => data.writes).toEqual([{ title: "库存服务验收" }])
  await page.reload()
  await expect(page).toHaveTitle("库存服务验收")
  await expect(title).toHaveText("库存服务验收")
})

test("late titles from the previous session cannot replace the current task", async ({ page }) => {
  const data = await setup(page, true)
  await page.goto(href(fixture.sourceID))
  await expect.poll(() => data.reads.includes(fixture.sourceID)).toBe(true)
  await page.locator(`.web-session-sidebar a[href="${href(fixture.targetID)}"]`).click()
  await expect(page).toHaveTitle("修复 CSV 流式导入")
  data.release.resolve()
  await expect(page.locator(`.web-session-sidebar a[href="${href(fixture.sourceID)}"]`)).toContainText(expected)
  await expect(page).toHaveTitle("修复 CSV 流式导入")
  await expect(page.locator(".web-conversation-heading > span")).toHaveText("修复 CSV 流式导入")
})
