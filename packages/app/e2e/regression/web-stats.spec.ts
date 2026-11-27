import { openBackgroundSessions } from "../utils/background-tasks"
import { expect, test, type Page } from "@playwright/test"
import type { SessionMessage, SessionV2Info } from "@stodex-ai/sdk/v2/client"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import {
  assistantMessage,
  session,
  sessionID,
  textPart,
  userMessage,
  userText,
} from "../performance/timeline-stability/fixture"

test.beforeEach(async ({ page }) => {
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
  }, fixture.serverKey)
})

async function setup(page: Page) {
  const now = Date.now()
  const recent = now - 60_000
  const previous = now - 10 * 86_400_000
  const old = now - 40 * 86_400_000
  const current = session()
  const archived = session({
    id: "ses_stats_archived",
    directory: "D:/Stats archived/项目",
    time: { created: old, updated: 99, archived: now },
  })
  const gate = Promise.withResolvers<void>()
  const state = {
    fail: false,
    failHistory: false,
    legacyDuplicateOlder: false,
    hold: false,
    lists: [] as { order: string | null; cursor: string | null; directory: string | null }[],
    history: [] as { id: string; before: string | null; native: boolean; directory: string }[],
    writes: [] as string[],
    failures: [] as string[],
    gate,
  }
  const native: SessionMessage[] = [
    { id: "msg_stats_native_user", type: "user", text: "Native current prompt", time: { created: recent } },
    {
      id: "msg_stats_native_answer",
      type: "assistant",
      agent: "general",
      model: { providerID: "tiaohe", id: "luna" },
      time: { created: recent + 1, completed: recent + 2 },
      content: [{ id: "prt_stats_native", type: "text", text: "Native current reply" }],
      cost: 0.4,
      tokens: { input: 40, output: 10, reasoning: 0, cache: { read: 3, write: 2 } },
      usageKnown: true,
      costKnown: true,
    },
  ]
  const prior: SessionMessage[] = [
    { id: "msg_stats_prior_user", type: "user", text: "Native earlier prompt", time: { created: previous } },
    {
      id: "msg_stats_prior_answer",
      type: "assistant",
      agent: "general",
      model: { providerID: "tiaohe", id: "luna" },
      time: { created: previous + 1, completed: previous + 2 },
      content: [],
      cost: 999,
      tokens: { input: 999, output: 999, reasoning: 0, cache: { read: 999, write: 999 } },
      usageKnown: false,
      costKnown: false,
    },
  ]
  await mockStodexServer(page, {
    directory: current.directory,
    project: fixture.project,
    provider: fixture.provider,
    sessions: [current, archived],
    pageMessages: () => ({ items: [] }),
  })
  // Exercise older servers that offer neither the usage projection nor a compact,
  // tie-safe history index. The current-server path has its own test below.
  await page.route("**/web/activity/usage", (route) => route.fulfill({ status: 404, json: {} }))
  await page.route(
    (url) => url.pathname === "/experimental/session" && url.searchParams.get("archived") === "true",
    (route) => route.fulfill({ status: 404, json: {} }),
  )
  await page.route(
    (url) => url.pathname === "/api/session",
    async (route) => {
      const url = new URL(route.request().url())
      state.lists.push({
        order: url.searchParams.get("order"),
        cursor: url.searchParams.get("cursor"),
        directory: url.searchParams.get("directory"),
      })
      if (state.hold) await gate.promise
      if (state.fail) return route.fulfill({ status: 503, json: { message: "Statistics listing unavailable" } })
      const data: SessionV2Info[] = (url.searchParams.has("cursor") ? [archived] : [current]).map((session) => ({
        id: session.id,
        title: session.title,
        projectID: session.projectID,
        time: session.time,
        location: { directory: session.directory },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      }))
      return route.fulfill({
        json: { data, cursor: url.searchParams.has("cursor") ? {} : { next: "tuple-created-id-next" } },
      })
    },
  )
  await page.route(
    (url) => /^\/(?:api\/)?session\/[^/]+\/message$/.test(url.pathname),
    async (route) => {
      const url = new URL(route.request().url())
      const isNative = url.pathname.startsWith("/api/")
      const id = url.pathname.split("/").at(-2)!
      const before = url.searchParams.get(isNative ? "cursor" : "before")
      const directory =
        url.searchParams.get("directory") ?? decodeURIComponent(route.request().headers()["x-stodex-directory"] ?? "")
      state.history.push({ id, before, native: isNative, directory })
      if (state.failHistory && id === archived.id)
        return route.fulfill({ status: 503, json: { message: "Archived history unavailable" } })
      if (isNative)
        return route.fulfill({
          json:
            id === current.id
              ? { data: [...(before ? prior : native)].reverse(), cursor: before ? {} : { next: "native-older" } }
              : { data: [], cursor: {} },
        })
      if (id === archived.id)
        return route.fulfill({
          json: [
            userMessage([userText("Archived prompt")], { id: "msg_stats_archived_user", created: recent }),
            assistantMessage([textPart("prt_stats_archived", "Archived reply")], {
              id: "msg_stats_archived_answer",
              parentID: "msg_stats_archived_user",
              created: recent + 1,
            }),
          ].map((message) => ({
            info: { ...message.info, sessionID: archived.id },
            parts: message.parts.map((part) => ({ ...part, sessionID: archived.id })),
          })),
        })
      if (before)
        return route.fulfill({
          json: [
            userMessage([userText("Old legacy prompt")], { id: "msg_stats_legacy_old", created: old }),
            ...(state.legacyDuplicateOlder
              ? [
                  assistantMessage([textPart("prt_stats_stale", "Old legacy projection")], {
                    id: "msg_stats_native_answer",
                    parentID: "msg_stats_native_user",
                    created: recent + 1,
                  }),
                ]
              : []),
          ],
        })
      return route.fulfill({
        json: [
          userMessage([userText("Legacy duplicate prompt")], { id: "msg_stats_native_user", created: recent }),
          assistantMessage([textPart("prt_stats_duplicate", "Legacy duplicate reply")], {
            id: "msg_stats_native_answer",
            parentID: "msg_stats_native_user",
            created: recent + 1,
          }),
        ],
        headers: { "x-next-cursor": "legacy-older", "access-control-expose-headers": "x-next-cursor" },
      })
    },
  )
  page.on("request", (request) => {
    if (["POST", "PATCH", "PUT", "DELETE"].includes(request.method()))
      state.writes.push(new URL(request.url()).pathname)
  })
  page.on("requestfailed", (request) => state.failures.push(new URL(request.url()).pathname))
  await page.addInitScript(() =>
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } })),
  )
  await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === `/api/session/${sessionID}/runtime/open`),
    page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`),
  ])
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  state.writes.length = 0
  return state
}

async function open(page: Page) {
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill("/stats")
  await editor.press("Enter")
  const dialog = page.locator('[data-component="web-stats"]')
  await expect(dialog).toBeVisible()
  return dialog
}

test("the usage rail opens the recorded calendar and its mobile and keyboard views", async ({ page }, testInfo) => {
  const state = await setup(page)
  const created = Date.now() - 60_000
  const fact = {
    sessionID,
    created,
    role: "assistant",
    model: "calendar-model",
    input: 100,
    output: 20,
    cacheRead: 3,
    cacheWrite: 1,
    cost: 0.1,
    tools: 2,
  }
  await page.route("**/web/activity/usage", (route) => route.fulfill({ json: [fact] }))
  await page.locator('[data-action="activity-usage"]').click()
  const stats = page.locator('[data-component="web-stats"]')
  const active = stats.locator('.calendar-cell[data-level="4"]').first()
  await expect(stats.locator(".activity-kpis dd").first()).toHaveText("120")
  await page.setViewportSize({ width: 1920, height: 1080 })
  expect(await page.locator(".usage-dashboard").evaluate((el) => el.clientWidth)).toBeLessThanOrEqual(1000)
  expect(await active.evaluate((el) => el.getBoundingClientRect().width)).toBeLessThan(17)
  await expect(page.locator(".activity-page h1")).toHaveText("Usage")
  await expect(page.getByRole("button", { name: "Runtime status" })).toHaveCount(0)
  const tip = page.locator('.calendar-tooltip[role="tooltip"]')
  await active.hover()
  expect(await tip.locator(":scope > div").allTextContents()).toEqual([
    new Intl.DateTimeFormat("en-US", { dateStyle: "long" }).format(created),
    expect.stringContaining("120 tokens · 1"),
  ])
  await expect(active).not.toHaveAttribute("title")
  const cellBox = (await active.boundingBox())!
  const tipBox = (await tip.boundingBox())!
  expect(tipBox.y + tipBox.height).toBeLessThanOrEqual(cellBox.y)
  await page.screenshot({ path: testInfo.outputPath("token-activity-tooltip.png") })
  const empty = stats.locator('.calendar-cell[data-level="0"]:enabled').last()
  await empty.hover()
  expect(await tip.allTextContents()).toEqual([expect.stringContaining("0 tokens · 0")])
  await stats.locator("h2").first().hover()
  expect(await tip.count()).toBe(0)
  await active.click()
  await expect(stats.locator(".calendar-detail")).toContainText("calendar-model")
  await active.press("ArrowLeft")
  await expect(active).not.toBeFocused()
  await expect(tip).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(tip).toHaveCount(0)
  await expect(stats).toBeVisible()
  await stats.getByRole("button", { name: "Weekly", exact: true }).click()
  expect(await stats.locator(".calendar-cell").count()).toBeLessThan(55)
  await stats.locator(".calendar-cell").first().hover()
  await expect(tip).toBeVisible()
  await stats.getByRole("button", { name: "Cumulative", exact: true }).click()
  expect(await stats.locator(".calendar-cell").count()).toBeGreaterThan(360)
  await page.setViewportSize({ width: 390, height: 844 })
  const strip = stats.locator(".calendar-strip")
  expect(await strip.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true)
  await active.hover()
  const mobileTip = (await tip.boundingBox())!
  expect(mobileTip.x).toBeGreaterThanOrEqual(0)
  expect(mobileTip.x + mobileTip.width).toBeLessThanOrEqual(390)
  await stats.locator("h2").first().hover()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await page.keyboard.press("Escape")
  await expect(stats).toHaveCount(0)
  expect(state.lists).toEqual([])
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}?activity=status`)
  await expect(stats.locator(".activity-kpis")).toBeVisible()
  await expect(page.locator('[data-component="web-status"]')).toHaveCount(0)
})

test("trend and model breakdown have independent full-width layouts", async ({ page }, testInfo) => {
  await setup(page)
  const names = ["gpt-6-astra", "deepseek-flash", "gpt-6.1-sol", "gpt-5.6-luna", "deepseek-v4.1-flash",
    "gpt-5.6-terra", "archive/model-with-a-long-unbroken-deployment-identifier", "research"]
  await page.route("**/web/activity/usage", route => route.fulfill({
    json: Array.from({ length: 90 }, (_, day) => ({
      sessionID, role: "assistant", model: names[day % names.length], tools: 0,
      created: new Date(2025, 7, 14 + day, 12).getTime(),
      input: 4000 * (day % 12 + 1), output: 2000, cacheRead: 11500 * (day % 17), cacheWrite: 100, cost: day / 100,
    })),
  }))
  await page.locator('[data-action="activity-usage"]').click()
  const chart = page.locator(".usage-plot")
  const trend = page.locator(".usage-chart").filter({ has: chart })
  const models = page.locator(".usage-models")
  const table = models.locator(".usage-model-table")
  await expect(table.locator("tbody button")).toHaveCount(names.length)
  for (const width of [1920, 980, 390]) {
    await page.setViewportSize({ width, height: 900 })
    await chart.scrollIntoViewIfNeeded()
    const panel = (await trend.boundingBox())!
    const next = (await models.boundingBox())!
    expect(next.y).toBeGreaterThan(panel.y + panel.height)
    expect(next.width).toBeCloseTo(panel.width, 0)
    if (width === 1920) {
      expect((await chart.boundingBox())!.width).toBeGreaterThan(700)
      expect(await trend.locator(".usage-legend > span").evaluateAll(items =>
        new Set(items.map(el => Math.round(el.getBoundingClientRect().top))).size)).toBe(1)
      await trend.screenshot({ path: testInfo.outputPath("trend.png") })
      await models.screenshot({ path: testInfo.outputPath("models.png") })
    }
    await table.scrollIntoViewIfNeeded()
    expect(await table.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)).toBe(true)
    expect(await table.locator("th").last().evaluate(el => el.getBoundingClientRect().right <=
      el.closest(".usage-chart")!.getBoundingClientRect().right)).toBe(true)
  }
  const model = table.getByRole("button", { name: names[6], exact: true })
  await model.click()
  await expect(model).toHaveAttribute("aria-expanded", "true")
})

test("a custom period filters both usage charts and preserves the recorded model breakdown", async ({ page }) => {
  await setup(page)
  const fact = {
    sessionID,
    role: "assistant",
    model: "luna",
    input: 2_000_000,
    output: 500,
    cacheRead: 250,
    cacheWrite: 50,
    cost: 1,
    tools: 0,
  }
  await page.route("**/web/activity/usage", (route) =>
    route.fulfill({
      json: [
        { ...fact, created: new Date(2025, 7, 14, 10).getTime() },
        { ...fact, model: "astra", input: 1000, cost: 4, created: new Date(2025, 10, 12, 11).getTime() },
      ],
    }),
  )
  await page.locator('[data-action="activity-usage"]').click()
  const stats = page.locator('[data-component="web-stats"]')
  const distribution = stats.getByRole("region", { name: "Model distribution" })
  const hitLine = stats.getByRole("slider").locator("path[stroke-dasharray]")
  expect((await hitLine.getAttribute("d"))?.match(/M/g)).toHaveLength(1)
  expect(await hitLine.getAttribute("d")).toContain("L")
  await expect(distribution.locator("tbody button")).toHaveText(["luna", "astra"])
  await distribution.getByRole("button", { name: "By recorded cost" }).click()
  await expect(distribution.locator("tbody button")).toHaveText(["astra", "luna"])
  await stats.getByRole("button", { name: "Custom range" }).click()
  await stats.getByLabel("Start date").fill("2025-11-12")
  await expect(distribution.locator("tbody button")).toHaveText(["astra"])
  const plot = stats.getByRole("slider", { name: "Token usage trend" })
  await plot.focus()
  await plot.press("End")
  await expect(plot).toHaveAttribute("aria-valuenow", "23")
  await stats.getByLabel("End date").fill("2025-11-11")
  await expect(stats.getByRole("status")).toContainText("end date")
  await stats.getByLabel("Start date").fill("2025-11-11")
  await expect(stats.getByText("No usage recorded in this period", { exact: true })).toHaveCount(2)
})

test("the tasks command keeps server background sessions distinct from conversation tasks", async ({ page }) => {
  await setup(page)
  let stopped = false
  const shell = `/api/session/${sessionID}/shell`
  await page.route(
    (url) => url.pathname === shell,
    (route) =>
      route.fulfill({
        json: {
          data: [
            {
              id: "term-check",
              command: "bun test",
              description: "Run checks",
              startTime: Date.now() - 15000,
              status: stopped ? "stopped" : "running",
            },
          ],
        },
      }),
  )
  await page.route(
    (url) => url.pathname === shell + "/term-check/output",
    (route) => route.fulfill({ json: { content: "3 checks passed" } }),
  )
  await page.route(
    (url) => url.pathname === shell + "/term-check/stop",
    (route) => {
      stopped = true
      return route.fulfill({ json: {} })
    },
  )
  await page.route("**/api/agent-view", (route) =>
    route.fulfill({
      json: {
        data: [
          {
            sessionID,
            title: "Index an example",
            directory: "/example",
            status: "working",
            createdAt: Date.now() - 62000,
            updatedAt: Date.now(),
          },
          {
            sessionID: "ses_completed_index",
            title: "Previous index",
            directory: "/example",
            status: "completed",
            createdAt: Date.now() - 180000,
            updatedAt: Date.now() - 60000,
          },
        ],
      },
    }),
  )
  await openBackgroundSessions(page)
  const tasks = page.locator(".activity-page")
  await expect(tasks.getByText("Index an example")).toBeVisible()
  await expect(tasks.locator(".activity-task-meta")).toHaveCount(2)
  const statusEdges = await tasks.locator(".activity-task-meta").evaluateAll(items =>
    items.map(item => item.getBoundingClientRect().right))
  expect(statusEdges[0]).toBeCloseTo(statusEdges[1], 0)
  await tasks.getByRole("searchbox").fill("absent")
  await expect(tasks.getByText("Index an example")).toHaveCount(0)
  await tasks.getByRole("searchbox").fill("")
  await tasks.getByRole("button", { name: "This conversation" }).click()
  await expect(tasks.getByRole("button", { name: "This conversation" })).toHaveAttribute("aria-pressed", "true")
  await expect(tasks.getByText("Index an example")).toHaveCount(0)
  await tasks.getByRole("button", { name: /Run checks/ }).click()
  await expect(tasks.locator("pre")).toHaveText("3 checks passed")
  await tasks.getByRole("button", { name: "Stop", exact: true }).click()
  await expect.poll(() => stopped).toBe(true)
  await page.keyboard.press("Escape")
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
})

test("stats loads all archived root pages and merges native and legacy history across directories", async ({
  page,
}) => {
  const state = await setup(page)
  state.hold = true
  const dialog = await open(page)
  try {
    await expect.poll(() => state.lists.length).toBe(1)
    await expect(dialog.getByRole("status")).toBeVisible()
    await expect(dialog.locator("dl")).toHaveCount(0)
    await expect(dialog.getByRole("group", { name: "Date range" })).toHaveCount(0)
    state.hold = false
    state.gate.resolve()
    const metric = (label: string) =>
      dialog
        .locator("dl > div")
        .filter({ has: page.locator("dt", { hasText: new RegExp(`^${label}$`) }) })
        .locator("dd")
    await expect(metric("Messages")).toHaveText("4")
    await expect(metric("Sessions")).toHaveText("2")
    await dialog.getByRole("button", { name: "Last 30 days", exact: true }).click()
    await expect(metric("Messages")).toHaveText("6")
    await dialog.getByRole("button", { name: "All time", exact: true }).click()
    await expect(metric("Messages")).toHaveText("7")
    const luna = dialog.getByRole("row").filter({ has: page.getByRole("cell", { name: "luna", exact: true }) })
    await expect(luna.getByRole("cell")).toHaveText(["luna", "2", "50", "$0.4000"])
    await luna.getByRole("button").click()
    await expect(dialog.locator(".usage-model-detail dd")).toHaveText(["40", "10", "2", "3"])
    expect(state.lists).toEqual([
      { order: "desc", cursor: null, directory: null },
      { order: null, cursor: "tuple-created-id-next", directory: null },
    ])
    expect(state.history).toContainEqual({
      id: "ses_stats_archived",
      native: true,
      before: null,
      directory: "D:/Stats archived/项目",
    })
    expect(state.history).toContainEqual({
      id: sessionID,
      native: true,
      before: "native-older",
      directory: session().directory,
    })
    expect(state.history).toContainEqual({
      id: sessionID,
      native: false,
      before: "legacy-older",
      directory: session().directory,
    })
    expect(state.writes.filter((path) => !path.endsWith("/runtime/open"))).toEqual([])
  } finally {
    state.gate.resolve()
  }
})

test("stats fails visibly and can retry instead of rendering incomplete totals", async ({ page }) => {
  const state = await setup(page)
  state.fail = true
  const dialog = await open(page)
  await expect(dialog.getByRole("alert")).toContainText("Statistics listing unavailable")
  await expect(dialog.locator("dl")).toHaveCount(0)
  state.fail = false
  await dialog.getByRole("button", { name: "Retry", exact: true }).click()
  await expect(dialog.locator("dl.activity-summary")).toBeVisible()
  await expect(dialog.getByRole("alert")).toHaveCount(0)
  expect(state.writes.filter((path) => !path.endsWith("/runtime/open"))).toEqual([])
})

test("stats keeps the native projection when a later legacy page repeats the same message ID", async ({ page }) => {
  const state = await setup(page)
  state.legacyDuplicateOlder = true
  const dialog = await open(page)
  await dialog.getByRole("button", { name: "All time", exact: true }).click()
  const luna = dialog.getByRole("row").filter({ has: page.getByRole("cell", { name: "luna", exact: true }) })
  await expect(luna.getByRole("cell")).toHaveText(["luna", "2", "50", "$0.4000"])
  const legacy = dialog
    .getByRole("row")
    .filter({ has: page.getByRole("cell", { name: "claude-opus-4-6", exact: true }) })
  // Only the archived legacy assistant counts; its stale native duplicate does not.
  await expect(legacy.getByRole("cell")).toHaveText(["claude-opus-4-6", "1", "300", "$0.0100"])
  expect(state.history.some((entry) => entry.before === "legacy-older")).toBe(true)
})

test("one archived history failure prevents partial statistics and retries all history successfully", async ({
  page,
}) => {
  const state = await setup(page)
  state.failHistory = true
  const dialog = await open(page)
  await expect(dialog.getByRole("alert")).toContainText("Archived history unavailable")
  await expect(dialog.locator("dl")).toHaveCount(0)
  await expect(dialog.getByRole("region", { name: "Model distribution" })).toHaveCount(0)
  state.failHistory = false
  await dialog.getByRole("button", { name: "Retry", exact: true }).click()
  await expect(dialog.locator("dl.activity-summary")).toBeVisible()
  await expect(dialog.getByRole("alert")).toHaveCount(0)
})

test("closing a pending stats read aborts the request and its late result cannot alter a reopened panel", async ({
  page,
}) => {
  const state = await setup(page)
  state.hold = true
  const dialog = await open(page)
  try {
    await expect.poll(() => state.lists.length).toBe(1)
    await page.keyboard.press("Escape")
    await expect(dialog).not.toBeVisible()
    await expect.poll(() => state.failures.includes("/api/session")).toBe(true)
    state.hold = false
    const reopened = await open(page)
    await expect(reopened.locator("dl.activity-summary")).toBeVisible()
    await reopened.getByRole("button", { name: "All time", exact: true }).click()
    state.gate.resolve()
    await expect(reopened.getByRole("button", { name: "All time", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    )
    await expect(reopened.getByRole("alert")).toHaveCount(0)
    expect(state.writes.filter((path) => !path.endsWith("/runtime/open"))).toEqual([])
  } finally {
    state.gate.resolve()
  }
})
