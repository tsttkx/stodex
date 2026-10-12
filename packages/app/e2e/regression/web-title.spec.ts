import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture, pageMessages } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

const href = (id: string) => `/server/${base64Encode(fixture.serverKey)}/session/${id}`
const task = "实现库存预留、订单幂等和取消回滚，并补充并发集成测试与接口文档。".repeat(6)
const expected = Array.from(task).slice(0, 117).join("") + "..."

async function setup(page: Page, delayed = false) {
  const sessions = fixture.sessions.map((session) => ({
    ...session,
    title: `New session - 2026-10-06T05:54:58.981Z`,
  }))
  const metadata = { ready: true, titles: { [fixture.sourceID]: expected, [fixture.targetID]: "修复 CSV 流式导入" } }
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
  await page.route(
    (url) => url.pathname === "/experimental/session",
    (route) =>
      route.fulfill({
        json: sessions.map((session) => ({
          ...session,
          title:
            metadata.ready && session.title.startsWith("New session - ") ? metadata.titles[session.id] : session.title,
        })),
      }),
  )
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
  return { reads, writes, release, sessions, metadata }
}

test("default titles show the first task consistently in the tab, heading and unopened sidebar sessions", async ({
  page,
}) => {
  const data = await setup(page)
  await page.goto(href(fixture.sourceID))
  await expect(page).toHaveTitle(expected)
  await expect(page.locator(".web-conversation-heading > span")).toHaveText(expected)
  const title = page.locator(
    `.web-session-sidebar a[data-action="history-session-select"][href="${href(fixture.sourceID)}"] span`,
  )
  await expect(title).toHaveText(expected)
  await expect(title).toHaveCSS("text-overflow", "ellipsis")
  await expect(
    page.locator(`.web-session-sidebar a[data-action="history-session-select"][href="${href(fixture.targetID)}"]`),
  ).toContainText("修复 CSV 流式导入")
  expect(data.reads.filter((id) => id === fixture.sourceID)).toHaveLength(1)
  // Unopened history titles come from metadata, without a transcript request.
  expect(data.reads.filter((id) => id === fixture.targetID)).toHaveLength(0)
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
  const title = page.locator(
    `.web-session-sidebar a[data-action="history-session-select"][href="${href(fixture.sourceID)}"] span`,
  )
  await page.locator("#stodex-titlebar-right").getByRole("button", { name: "More options", exact: true }).click()
  await page.getByRole("menuitem", { name: "Rename", exact: true }).click()
  const dialog = page.getByRole("dialog")
  await dialog.getByRole("textbox", { name: "Rename", exact: true }).fill("库存服务验收")
  await dialog.getByRole("button", { name: "Save", exact: true }).click()
  await expect(dialog).toHaveCount(0)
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
  await page
    .locator(`.web-session-sidebar a[data-action="history-session-select"][href="${href(fixture.targetID)}"]`)
    .click()
  await expect(page).toHaveTitle("修复 CSV 流式导入")
  data.release.resolve()
  await expect(
    page.locator(`.web-session-sidebar a[data-action="history-session-select"][href="${href(fixture.sourceID)}"]`),
  ).toContainText(expected)
  await expect(page).toHaveTitle("修复 CSV 流式导入")
  await expect(page.locator(".web-conversation-heading > span")).toHaveText("修复 CSV 流式导入")
})

for (const boundary of ["session", "assistant"] as const) {
  test(`an empty native task title recovers at the ${boundary} boundary without reloading or using a later history page`, async ({
    page,
  }) => {
    const transport = await installSseTransport<unknown>(page, { server: fixture.serverKey })
    const data = await setup(page)
    const current = data.sessions.find((session) => session.id === fixture.targetID)!
    const state = { durable: false, reads: 0 }
    data.metadata.ready = false
    await page.route(/\/api\/session\/[^/]+\/message\?/, async (route) => {
      const url = new URL(route.request().url())
      if (url.pathname !== `/api/session/${current.id}/message` || url.searchParams.get("order") !== "asc")
        return route.fallback()
      state.reads++
      await route.fulfill({
        json: {
          data: [
            {
              id: "msg_native_model",
              type: "model-switched",
              time: { created: 1 },
              model: { providerID: "stodex", id: "claude-opus-4-6" },
            },
            { id: "msg_native_agent", type: "agent-switched", time: { created: 2 }, agent: "general" },
            ...(state.durable
              ? [{ id: "msg_native_first_prompt", type: "user", time: { created: 3 }, text: task }]
              : []),
          ],
          cursor: {},
        },
      })
    })
    // This session has more than one loaded history page. Its recent user
    // message must never become the task title while the earliest read is empty.
    await page.goto(href(current.id))
    await transport.waitForConnection()
    await expect(page.locator('[data-component="user-message"]').first()).toBeVisible()
    await expect.poll(() => state.reads).toBeGreaterThanOrEqual(2)
    await expect(page).not.toHaveTitle(expected)
    state.durable = true
    data.metadata.ready = true
    data.metadata.titles[current.id] = expected
    if (boundary === "session") {
      current.time.updated++
      await transport.send({
        directory: fixture.directory,
        payload: { type: "session.updated", properties: { info: current } },
      })
    } else {
      await transport.send({
        directory: fixture.directory,
        payload: {
          id: "evt_title_assistant_started",
          type: "session.next.text.started",
          properties: {
            sessionID: current.id,
            assistantMessageID: "msg_zz_title_assistant",
            textID: "prt_title_response",
            timestamp: current.time.updated + 1,
          },
        },
      })
    }
    await expect(page).toHaveTitle(expected)
    if (boundary === "assistant")
      await transport.send({
        directory: fixture.directory,
        payload: {
          type: "session.updated",
          properties: { info: { ...current, time: { ...current.time, updated: current.time.updated + 2 } } },
        },
      })
    await expect(page.locator(".web-conversation-heading > span")).toHaveText(expected)
    await expect(
      page.locator(`.web-session-sidebar a[data-action="history-session-select"][href="${href(current.id)}"] span`),
    ).toHaveText(expected)
    expect(data.writes).toEqual([])
    await page.reload()
    await expect(page).toHaveTitle(expected)
    expect(data.writes).toEqual([])
  })
}
