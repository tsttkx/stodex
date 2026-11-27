import { expect, test, type Page } from "@playwright/test"
import { openBackgroundSessions } from "../utils/background-tasks"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { session, sessionID, userMessage, assistantMessage, textPart } from "../performance/timeline-stability/fixture"

async function setup(
  page: Page,
  initial?: { hold: boolean; fail: boolean },
  sessionTasks?: { gate: Promise<void>; fail: boolean },
) {
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  const state = {
    fail: initial?.fail ?? false,
    hold: initial?.hold ?? false,
    holdStop: false,
    stops: [] as string[],
    rows: [
      {
        sessionID: "ses_task_attention",
        title: "Confirm release scope",
        directory: "D:/project/app",
        status: "needs_input",
        createdAt: Date.now() - 30000,
        updatedAt: Date.now(),
      },
      {
        sessionID: "ses_task_running",
        title: "Review the release documentation and verify every linked example ".repeat(3),
        directory: "D:/project/app/docs",
        status: "working",
        createdAt: Date.now() - 60000,
        updatedAt: Date.now(),
      },
      {
        sessionID: "ses_task_done",
        title: "Build the release notes",
        directory: "D:/project/app",
        status: "completed",
        createdAt: Date.now() - 180000,
        updatedAt: Date.now() - 60000,
      },
      {
        sessionID: "ses_task_failed",
        title: "Check the old package",
        directory: "D:/project/app",
        status: "failed",
        createdAt: Date.now() - 280000,
        updatedAt: Date.now() - 120000,
      },
    ],
  }
  const list = Promise.withResolvers<void>()
  const stop = Promise.withResolvers<void>()
  await mockStodexServer(page, {
    sessions: [session(), ...state.rows.map((row) => session({ id: row.sessionID, title: row.title }))],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({
      items: [userMessage(), assistantMessage([textPart("prt_tasks", "Keep the original conversation available.")])],
    }),
  })
  await page.route(
    (url) => url.pathname === "/api/agent-view",
    async (route) => {
      if (state.hold) await list.promise
      await route.fulfill(
        state.fail
          ? { status: 503, json: { message: "Task service is temporarily unavailable" } }
          : { json: { data: state.rows } },
      )
    },
  )
  await page.route(
    (url) => /^\/api\/agent-view\/[^/]+\/stop$/.test(url.pathname),
    async (route) => {
      state.stops.push(route.request().url())
      if (state.holdStop) await stop.promise
      const id = new URL(route.request().url()).pathname.split("/").at(-2)
      state.rows = state.rows.map((row) =>
        row.sessionID === id ? { ...row, status: "stopped", updatedAt: Date.now() } : row,
      )
      await route.fulfill({ json: { data: true } })
    },
  )
  if (sessionTasks)
    await page.route(
      (url) =>
        url.pathname === `/api/session/${sessionID}/shell` || url.pathname === `/api/session/${sessionID}/agent-tasks`,
      async (route) => {
        await sessionTasks.gate
        if (sessionTasks.fail) return route.fulfill({ status: 503, json: { message: "Session tasks unavailable" } })
        return route.fulfill({
          json: {
            data: new URL(route.request().url()).pathname.endsWith("/shell")
              ? [
                  {
                    id: "shell_build",
                    command: "bun run build",
                    description: "Build assets",
                    status: "running",
                    startTime: Date.now() - 1000,
                  },
                ]
              : [],
          },
        })
      },
    )
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
  }, fixture.serverKey)
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  return { state, list, stop, errors }
}

test("current-conversation task loading and failure keep the controls mounted and can be retried", async ({ page }) => {
  const gate = Promise.withResolvers<void>()
  const sessionTasks = { gate: gate.promise, fail: true }
  try {
    const data = await setup(page, undefined, sessionTasks)
    await openBackgroundSessions(page)
    const scope = page.getByRole("button", { name: "This conversation", exact: true })
    await scope.click()
    const tasks = page.locator('.activity-page[data-page="tasks"]')
    await expect(scope).toBeVisible()
    await expect(scope).toHaveAttribute("aria-pressed", "true")
    await expect(tasks.getByRole("searchbox")).toBeVisible()
    await expect(tasks.locator(".activity-task-skeleton").first()).toBeVisible()
    await expect(tasks.locator(".activity-task-empty")).toHaveCount(0)
    gate.resolve()
    await expect(tasks.getByRole("alert")).toBeVisible()
    sessionTasks.fail = false
    await tasks.getByRole("button", { name: "Retry", exact: true }).click()
    await expect(tasks.locator(".activity-task-row")).toContainText("Build assets")
    await expect(tasks.getByRole("alert")).toHaveCount(0)
    expect(data.errors).toEqual([])
  } finally {
    gate.resolve()
  }
})

for (const width of [1440, 640, 390])
  test(`background tasks have aligned groups and readable actions at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width: 1440, height: 1000 })
    const data = await setup(page)
    await page.locator('[data-component="prompt-input"]').fill("Preserve this task draft")
    await openBackgroundSessions(page)
    await page.setViewportSize({ width, height: 1000 })
    const tasks = page.locator('.activity-page[data-page="tasks"]')
    await expect(tasks.locator(".activity-task-row")).toHaveCount(4)
    await expect(tasks.locator("[data-task-group]")).toHaveCount(3)
    await expect(tasks.locator('[data-task-group="done"] .activity-task-row')).toHaveCount(2)
    await expect(tasks.locator('[data-failed="true"]')).toHaveCSS("color", "rgb(179, 59, 59)")
    const edges = await tasks
      .locator(".activity-task-meta")
      .evaluateAll((items) => items.map((item) => item.getBoundingClientRect().right))
    expect(Math.max(...edges) - Math.min(...edges)).toBeLessThan(1)
    expect(await tasks.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
    await page.screenshot({ path: info.outputPath(`background-tasks-${width}.png`) })
    await tasks.getByRole("searchbox").fill("NoSuchTask")
    await expect(tasks.locator(".activity-task-row")).toHaveCount(0)
    await expect(tasks.locator(".activity-empty")).toContainText("Try a different keyword")
    await tasks.getByRole("button", { name: "Clear", exact: true }).click()
    await expect(tasks.locator(".activity-task-row")).toHaveCount(4)
    await page.locator('[data-action="activity-home"]').click()
    await expect(page.locator('[data-component="prompt-input"]')).toHaveText("Preserve this task draft")
    expect(data.errors).toEqual([])
  })

test("stopping a task shows progress, issues one request and keeps the completed history", async ({ page }) => {
  const data = await setup(page)
  data.state.holdStop = true
  try {
    await openBackgroundSessions(page)
    const row = page.locator('[data-task-id="ses_task_running"]')
    await row.getByRole("button", { name: "Stop", exact: true }).click()
    await expect(row.getByRole("button", { name: "Stopping…", exact: true })).toBeDisabled()
    expect(data.state.stops).toEqual([`${fixture.serverKey}/api/agent-view/ses_task_running/stop`])
    data.stop.resolve()
    await expect(page.locator('[data-task-group="done"] [data-task-id="ses_task_running"]')).toBeVisible()
    await expect(row.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0)
    expect(data.errors).toEqual([])
  } finally {
    data.stop.resolve()
  }
})

test("task loading, service failure and retry have separate clear states", async ({ page }, info) => {
  const data = await setup(page, { hold: true, fail: true })
  try {
    await openBackgroundSessions(page)
    const tasks = page.locator('.activity-page[data-page="tasks"]')
    await expect(tasks.locator(".activity-task-loading")).toBeVisible()
    await expect(tasks.getByRole("searchbox")).toBeEnabled()
    data.list.resolve()
    await expect(tasks.getByRole("alert")).toContainText("Couldn’t load background tasks")
    await expect(tasks.getByText("Task service is temporarily unavailable", { exact: true })).toBeHidden()
    await tasks.getByText("View details", { exact: true }).click()
    await expect(tasks.getByText("Task service is temporarily unavailable", { exact: true })).toBeVisible()
    await page.screenshot({ path: info.outputPath("background-tasks-error.png") })
    data.state.fail = false
    await tasks.getByRole("button", { name: "Retry", exact: true }).click()
    await expect(tasks.locator(".activity-task-row")).toHaveCount(4)
    await expect(tasks.getByRole("alert")).toHaveCount(0)
    expect(data.errors).toEqual([])
  } finally {
    data.list.resolve()
  }
})

test("an empty background list provides a working return to the existing conversation", async ({ page }, info) => {
  const data = await setup(page)
  data.state.rows = []
  await openBackgroundSessions(page)
  const tasks = page.locator('.activity-page[data-page="tasks"]')
  await expect(tasks.locator(".activity-empty")).toContainText("Your background work will appear here")
  await page.screenshot({ path: info.outputPath("background-tasks-empty.png") })
  await tasks.locator(".activity-empty").getByRole("button", { name: "Back to chat", exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`/session/${sessionID}$`))
  await expect(page.locator('[data-component="session-timeline"]')).toBeVisible()
  expect(data.errors).toEqual([])
})
