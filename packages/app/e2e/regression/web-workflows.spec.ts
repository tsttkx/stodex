import { expect, test, type Page } from "@playwright/test"
import type { CoordinatorRunSnapshot, DynamicWorkflowRunProgress } from "@stodex-ai/sdk/v2"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import {
  assistantMessage,
  session,
  sessionID,
  textPart,
  toolPart,
  userMessage,
  userText,
} from "../performance/timeline-stability/fixture"

const href = `/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`
const staticChild = "ses_workflow_static_child"
const dynamicChild = "ses_workflow_dynamic_child"

async function setup(
  page: Page,
  input: {
    failControl?: boolean
    draft?: boolean
    longHistory?: boolean
    pagedHistory?: boolean
    permission?: boolean
    completedUsage?: boolean
  } = {},
) {
  const reads: { path: string; server: string; query: URLSearchParams; directory: string }[] = []
  const writes: { path: string; body: Record<string, unknown>; server: string; directory: string }[] = []
  const history: string[] = []
  const pages: { sessionID: string; before?: string }[] = []
  const children = [
    {
      ...session(),
      id: staticChild,
      parentID: sessionID,
      title: "Static implementation",
      metadata: { staticWorkflow: { executionID: "static-audit", role: "worker", status: "running" } },
    },
    {
      ...session(),
      id: dynamicChild,
      parentID: sessionID,
      title: "Dynamic analysis",
      metadata: { dynamicWorkflow: { workflowID: "dynamic-audit", agentID: 0, hostSessionID: sessionID } },
    },
  ]
  const coordinator: CoordinatorRunSnapshot = {
    execution: {
      id: "static-audit",
      label: "static-audit",
      description: "Validate the current project",
      status: "active",
      graphRevision: 1,
      createdAt: 1700000000000,
    },
    tasks: [
      {
        id: "task-a",
        title: "Implement parser",
        status: "running",
        stateKind: "running",
        retryCount: 0,
        reviewEscalated: false,
        phase: 1,
        phaseName: "implementation",
        dependencies: [],
      },
    ],
    jobs: [{ id: staticChild, taskID: "task-a", role: "worker", status: "running", createdAt: 1700000000000 }],
  }
  const dynamic: DynamicWorkflowRunProgress = {
    runId: "dynamic-audit",
    hostSessionID: sessionID,
    workflowName: "dynamic-audit",
    description: "Inspect the repository",
    status: "running",
    phases: [{ title: "analysis", status: "running" }],
    declaredPhases: ["analysis"],
    currentPhase: "analysis",
    agents: [
      {
        id: 0,
        label: "Inspect parser",
        agentType: "explore",
        status: "running",
        phase: "analysis",
        sessionId: dynamicChild,
        model: "luna",
      },
    ],
    agentCount: 1,
    startedAt: 1700000000001,
    updatedAt: 1700000000001,
  }
  const completed: DynamicWorkflowRunProgress = {
    ...dynamic,
    runId: "completed-audit",
    workflowName: "completed-audit",
    status: "completed",
    agents: input.completedUsage
      ? [{ ...dynamic.agents[0], status: "done", resultKind: "ok", tokenCount: 40984, toolCount: 2 }]
      : [],
    agentCount: input.completedUsage ? 1 : 0,
  }
  await mockStodexServer(page, {
    sessions: [session(), ...children],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    permissions: [],
    pageMessages: (id, _limit, before) => {
      history.push(id)
      pages.push({ sessionID: id, before })
      if ((input.longHistory || input.pagedHistory) && id !== sessionID) {
        return {
          cursor: input.pagedHistory && !before ? "older-workflow-messages" : undefined,
          items: Array.from(
            { length: input.longHistory ? 500 : 50 },
            (_, index) => index + (input.pagedHistory && !before ? 50 : 0),
          )
            .map((index) => [
              userMessage([userText(`Historical prompt ${index}`, { id: `prt_long_user_${index}` })], {
                id: `msg_long_${index.toString().padStart(4, "0")}_user`,
                created: 1700000000000 + index * 2000,
              }),
              assistantMessage(
                [
                  textPart(`prt_long_answer_${index}`, `Historical answer ${index}`),
                  ...(index === 499
                    ? [
                        toolPart(
                          "prt_long_tool",
                          "codeforces_get_user_info",
                          "completed",
                          { handles: "tourist" },
                          { output: "Persisted tool result 3384" },
                        ),
                      ]
                    : []),
                ],
                {
                  id: `msg_long_${index.toString().padStart(4, "0")}_reply`,
                  parentID: `msg_long_${index.toString().padStart(4, "0")}_user`,
                  created: 1700000001000 + index * 2000,
                },
              ),
            ])
            .flat()
            .map((message) => ({
              info: { ...message.info, sessionID: id },
              parts: message.parts.map((part) => ({ ...part, sessionID: id })),
            })),
        }
      }
      return {
        items:
          id === sessionID
            ? []
            : [
                userMessage([userText(`Original request for ${id}`, { id: `prt_prompt_${id}` })], {
                  id: `msg_prompt_${id}`,
                }),
                assistantMessage([textPart(`prt_${id}`, `Actual saved result from ${id}`)], {
                  id: `msg_reply_${id}`,
                  parentID: `msg_prompt_${id}`,
                }),
              ].map((message) => ({
                info: { ...message.info, sessionID: id },
                parts: message.parts.map((part) => ({ ...part, sessionID: id })),
              })),
      }
    },
    sessionStatus: { [sessionID]: { type: "idle" }, [staticChild]: { type: "busy" }, [dynamicChild]: { type: "busy" } },
  })
  await page.route(/\/session\/[^/]+\/children(?:\?.*)?$/, (route) => route.fulfill({ json: children }))
  await page.route(
    /\/(experimental\/(coordinator|dynamic-workflow)\/(state|control|save|relaunch)|session\/usage)(?:\?.*)?$/,
    async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      const directory = decodeURIComponent(
        request.headers()["x-stodex-directory"] ?? url.searchParams.get("directory") ?? "",
      )
      if (url.pathname.endsWith("/session/usage")) {
        reads.push({ path: url.pathname, query: url.searchParams, server: url.origin, directory })
        return route.fulfill({
          json: { [staticChild]: { tokenCount: 100, toolCount: 2 }, [dynamicChild]: { tokenCount: 200, toolCount: 3 } },
        })
      }
      if (request.method() === "GET") {
        reads.push({ path: url.pathname, query: url.searchParams, server: url.origin, directory })
        if (url.pathname.endsWith("coordinator/state"))
          return route.fulfill({ json: { ...coordinator, executions: [coordinator] } })
        if (url.pathname.endsWith("dynamic-workflow/state"))
          return route.fulfill({
            json: {
              runs: [
                dynamic,
                completed,
                { ...dynamic, runId: "foreign-audit", workflowName: "foreign-audit", hostSessionID: "ses_foreign" },
              ],
              named: [],
            },
          })
        return route.fallback()
      }
      const body = request.postDataJSON() as Record<string, unknown>
      writes.push({ path: url.pathname, body, server: url.origin, directory })
      if (input.failControl)
        return route.fulfill({ json: { ok: false, reason: "The selected run no longer accepts controls" } })
      if (url.pathname.endsWith("/save"))
        return route.fulfill({ json: { ok: true, path: `.stodex/workflows/${body.name}.js` } })
      if (url.pathname.endsWith("/relaunch")) return route.fulfill({ json: { ok: true, runId: "dynamic-audit" } })
      if (url.pathname.includes("coordinator"))
        coordinator.execution.status =
          body.action === "pause"
            ? "paused"
            : body.action === "resume"
              ? "active"
              : body.action === "cancel_execution"
                ? "cancelled"
                : coordinator.execution.status
      if (url.pathname.includes("dynamic-workflow")) {
        if (body.action === "pause" || body.action === "resume") dynamic.paused = body.action === "pause"
        if (body.action === "kill") dynamic.status = "killed"
      }
      await route.fulfill({ json: { ok: true } })
    },
  )
  await page.addInitScript(
    ({ server, directory }) => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem(
        "stodex.window.browser.dat:tabs",
        JSON.stringify([{ type: "draft", draftID: "draft_workflow_audit", server, directory }]),
      )
    },
    { server: fixture.serverKey, directory: session().directory },
  )
  await page.goto(input.draft ? "/new-session?draftId=draft_workflow_audit" : href)
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  // Arrive after the host composer has mounted; an initial child permission
  // correctly replaces that composer with the real permission controls.
  if (input.permission)
    await page.route(
      (url) => url.pathname === "/permission",
      (route) =>
        route.fulfill({
          json: [
            {
              id: "per_static_child",
              sessionID: staticChild,
              permission: "edit",
              patterns: ["src/parser.ts"],
              metadata: {},
              always: [],
            },
          ],
        }),
    )
  return { reads, writes, history, pages, coordinator }
}

async function open(page: Page, action: "Send" | "Enter" = "Enter") {
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill("/workflow")
  if (action === "Send") await page.locator('[data-action="prompt-submit"]').click()
  if (action === "Enter") await editor.press("Enter")
  await expect(page.locator('[data-component="web-workflows"]')).toBeVisible()
  return page.getByRole("dialog")
}

for (const action of ["Send", "Enter"] as const) {
  test(`Workflow ${action} keeps active/history scoped and opens the real child transcript without changing the host`, async ({
    page,
  }) => {
    const state = await setup(page)
    const dialog = await open(page, action)
    await expect(dialog.locator('[data-run-id="static-audit"]')).toBeVisible()
    await expect(dialog.locator('[data-run-id="dynamic-audit"]')).toBeVisible()
    await expect(dialog).not.toContainText("foreign-audit")
    await expect(dialog).not.toContainText("completed-audit")
    expect(state.history.filter((id) => id !== sessionID)).toEqual([])
    await dialog.locator('[data-run-id="dynamic-audit"]').focus()
    await page.keyboard.press("h")
    await expect(dialog.locator('[data-run-id="completed-audit"]')).toBeVisible()
    await expect(dialog).not.toContainText("foreign-audit")
    await dialog.getByRole("button", { name: "Active", exact: true }).click()
    await dialog.locator('[data-run-id="static-audit"]').focus()
    await page.keyboard.press("ArrowRight")
    await expect(dialog.getByRole("navigation", { name: "Phases" })).toContainText("implementation")
    await dialog.locator(`[data-agent-id="${staticChild}"]`).press("Enter")
    const transcript = dialog.locator(`[data-session-id="${staticChild}"]`)
    await expect(transcript).toContainText(`Actual saved result from ${staticChild}`)
    expect(state.history).toContain(staticChild)
    await expect(page).toHaveURL(new RegExp(`${href}$`))
    await page.keyboard.press("ArrowLeft")
    await expect(dialog.locator('[data-component="web-workflows"]')).toHaveAttribute("data-page", "phases")
    await page.keyboard.press("Escape")
    await expect(dialog.locator('[data-component="web-workflows"]')).toHaveAttribute("data-page", "list")
    await page.keyboard.press("Escape")
    await expect(dialog).toHaveCount(0)
    expect(state.writes).toEqual([])
    expect(
      state.reads.every(
        (read) => read.server === new URL(fixture.serverKey).origin && read.directory === session().directory,
      ),
    ).toBe(true)
    expect(
      state.reads
        .filter((read) => read.path.endsWith("coordinator/state"))
        .every((read) => read.query.get("sessionID") === sessionID && read.query.get("history") === "include"),
    ).toBe(true)
  })
}

test("Static Workflow controls retain execution/task identities and confirmation", async ({ page }) => {
  const state = await setup(page)
  const dialog = await open(page)
  await dialog.locator('[data-run-id="static-audit"]').click()
  await dialog.getByRole("button", { name: "Pause", exact: true }).click()
  await expect(dialog.getByRole("button", { name: "Resume", exact: true })).toBeVisible()
  await dialog.getByRole("button", { name: "Resume", exact: true }).click()
  await dialog.locator(`[data-agent-id="${staticChild}"]`).click()
  await dialog.getByRole("button", { name: "Stop Agent", exact: true }).click()
  expect(state.writes).toHaveLength(2)
  await dialog
    .getByRole("group", { name: "Confirm this operation on" })
    .getByRole("button", { name: "Stop Agent", exact: true })
    .click()
  await expect.poll(() => state.writes.length).toBe(3)
  expect(state.writes.map((request) => request.body.action)).toEqual(["pause", "resume", "cancel_task"])
  expect(state.writes[2].body).toMatchObject({
    sessionID,
    executionID: "static-audit",
    taskID: "task-a",
    expectedJobID: staticChild,
    allowUnchanged: true,
  })
  expect(
    state.writes.every(
      (request) => request.path === "/experimental/coordinator/control" && request.directory === session().directory,
    ),
  ).toBe(true)
})

test("Dynamic Workflow controls and saved definitions use the existing scoped endpoints", async ({ page }) => {
  const state = await setup(page)
  const dialog = await open(page)
  await dialog.locator('[data-run-id="dynamic-audit"]').click()
  await dialog.getByRole("button", { name: "Pause", exact: true }).click()
  await expect(dialog.getByRole("button", { name: "Resume", exact: true })).toBeVisible()
  await dialog.getByRole("button", { name: "Resume", exact: true }).click()
  await dialog.getByRole("button", { name: "Save Workflow", exact: true }).click()
  await dialog.getByLabel("Workflow name", { exact: true }).fill("saved-audit")
  await dialog.getByRole("button", { name: "Save Workflow", exact: true }).click()
  await expect(dialog).toContainText(".stodex/workflows/saved-audit.js")
  await dialog.locator('[data-agent-id="0"]').click()
  await expect(dialog.locator(`[data-session-id="${dynamicChild}"]`)).toContainText(
    `Actual saved result from ${dynamicChild}`,
  )
  await dialog.getByRole("button", { name: "Restart Agent", exact: true }).click()
  await dialog
    .getByRole("group", { name: "Confirm this operation on" })
    .getByRole("button", { name: "Restart Agent", exact: true })
    .click()
  await expect.poll(() => state.writes.length).toBe(4)
  expect(state.writes.map((request) => request.body)).toEqual([
    { sessionID, runId: "dynamic-audit", action: "pause" },
    { sessionID, runId: "dynamic-audit", action: "resume" },
    { sessionID, runId: "dynamic-audit", name: "saved-audit", scope: "project" },
    { sessionID, runId: "dynamic-audit", action: "restart_agent", agentId: 0 },
  ])
  expect(
    state.writes.every(
      (request) =>
        request.path.startsWith("/experimental/dynamic-workflow/") && request.directory === session().directory,
    ),
  ).toBe(true)
})

test("Workflow rejected control remains an explicit error instead of a false success", async ({ page }) => {
  const state = await setup(page, { failControl: true })
  const dialog = await open(page)
  await dialog.locator('[data-run-id="dynamic-audit"]').click()
  await dialog.getByRole("button", { name: "Stop Workflow", exact: true }).click()
  expect(state.writes).toEqual([])
  await dialog
    .getByRole("group", { name: "Confirm this operation on" })
    .getByRole("button", { name: "Stop Workflow", exact: true })
    .click()
  await expect(dialog.getByRole("alert")).toContainText("no longer accepts controls")
  expect(state.writes).toHaveLength(1)
  await expect(dialog.getByRole("group", { name: "Confirm this operation on" })).toBeVisible()
})

test("a fresh draft has no inherited Workflow history and creates no session", async ({ page }) => {
  const state = await setup(page, { draft: true })
  const mutations: string[] = []
  page.on("request", (request) => {
    if (["POST", "PUT", "PATCH", "DELETE"].includes(request.method())) mutations.push(request.url())
  })
  const dialog = await open(page, "Send")
  await expect(dialog).toContainText("No active Workflows in this session.")
  await dialog.getByRole("button", { name: /History/ }).click()
  await expect(dialog).toContainText("No completed Workflows in this session.")
  expect(state.reads).toEqual([])
  expect(mutations).toEqual([])
  await expect(page).toHaveURL(/\/new-session\?draftId=draft_workflow_audit$/)
})

test("a thousand-message child transcript keeps a bounded DOM and preserves expanded results across scrolling", async ({
  page,
}) => {
  await setup(page, { longHistory: true })
  const dialog = await open(page)
  await dialog.locator('[data-run-id="dynamic-audit"]').click()
  await dialog.locator('[data-agent-id="0"]').click()
  const transcript = dialog.locator(`[data-session-id="${dynamicChild}"]`)
  await expect(transcript).toBeVisible()
  await expect.poll(() => transcript.locator("article[data-message-id]").count()).toBeGreaterThan(0)
  expect(await transcript.locator("article[data-message-id]").count()).toBeLessThan(100)
  await transcript.evaluate((element) => element.scrollTo({ top: 0 }))
  await expect(transcript).toContainText("Historical prompt 0")
  await transcript.evaluate((element) => element.scrollTo({ top: element.scrollHeight }))
  await expect(transcript).toContainText("Historical answer 499")
  const last = transcript.locator('[data-message-id="msg_long_0499_reply"]')
  await last.locator('[data-component="tool-trigger"]').click()
  await expect(last.locator('[data-component="tool-output"]')).toContainText("Persisted tool result 3384")
  await transcript.evaluate((element) => element.scrollTo({ top: 0 }))
  await expect(transcript).toContainText("Historical prompt 0")
  await expect(last).toHaveCount(0)
  await transcript.evaluate((element) => element.scrollTo({ top: element.scrollHeight }))
  await expect(last.locator('[data-component="tool-output"]')).toContainText("Persisted tool result 3384")
  expect(await transcript.locator("article[data-message-id]").count()).toBeLessThan(100)
  await expect(page).toHaveURL(new RegExp(`${href}$`))
})

for (const action of ["History", "h", "History while refreshing"] as const) {
  test(`Workflow ${action} immediately restores context usage after reload without loading child transcripts`, async ({
    page,
  }) => {
    const state = await setup(page, { completedUsage: true })
    await page.reload()
    const dialog = await open(page)
    await expect(dialog.locator('[data-run-id="dynamic-audit"]')).toContainText("200 tokens")
    // Freeze the poll timer after initial loading so only the user's selection
    // can request the missing history summary.
    await page.clock.install()
    await page.clock.pauseAt(new Date(Date.now() + 1000))
    const release = Promise.withResolvers<void>()
    const bodies: unknown[] = []
    await page.route(/\/session\/usage(?:\?.*)?$/, async (route) => {
      bodies.push(route.request().postDataJSON())
      await release.promise
      await route.fulfill({
        json: { [staticChild]: { tokenCount: 100, toolCount: 2 }, [dynamicChild]: { tokenCount: 21601, toolCount: 2 } },
      })
    })
    try {
      if (action === "History while refreshing") {
        await dialog.getByRole("button", { name: "Refresh", exact: true }).click({ force: true })
        await expect.poll(() => bodies.length).toBe(1)
      }
      if (action !== "h") await dialog.getByRole("button", { name: /History/ }).click({ force: true })
      if (action === "h") {
        await dialog.locator('[data-run-id="dynamic-audit"]').focus()
        await page.keyboard.press("h")
      }
      const completed = dialog.locator('[data-run-id="completed-audit"]')
      await expect(completed).toContainText("— tokens")
      await expect(completed).not.toContainText("40984")
      await expect.poll(() => bodies.length).toBe(1)
      expect(bodies[0]).toEqual({ sessionIDs: [staticChild, dynamicChild], mode: "context" })
      release.resolve()
      await expect(completed).toContainText("21601 tokens")
      expect(bodies).toHaveLength(action === "History while refreshing" ? 2 : 1)
      expect(state.history.filter((id) => id !== sessionID)).toEqual([])
      expect(state.writes).toEqual([])
      await expect(page).toHaveURL(new RegExp(`${href}$`))
    } finally {
      release.resolve()
      await page.clock.resume()
    }
  })
}

test("Workflow history toggle keeps keyboard focus inside the list and opens the selected run", async ({ page }) => {
  const state = await setup(page)
  const dialog = await open(page)
  await dialog.locator('[data-run-id="dynamic-audit"]').focus()
  await page.keyboard.press("h")
  const completed = dialog.locator('[data-run-id="completed-audit"]')
  await expect(completed).toBeFocused()
  await page.keyboard.press("ArrowDown")
  await expect(completed).toBeFocused()
  await page.keyboard.press("Enter")
  await expect(dialog.locator('[data-component="web-workflows"]')).toHaveAttribute("data-page", "phases")
  await expect(dialog.locator("header")).toContainText("completed-audit")
  await page.keyboard.press("Escape")
  await expect(completed).toBeFocused()
  await page.keyboard.press("h")
  await expect(dialog.locator('[data-run-id="completed-audit"]')).toHaveCount(0)
  await expect.poll(() => dialog.locator("[data-run-id]:focus").count()).toBe(1)
  await page.keyboard.press("Enter")
  await expect(dialog.locator('[data-component="web-workflows"]')).toHaveAttribute("data-page", "phases")
  expect(state.writes).toEqual([])
  await expect(page).toHaveURL(new RegExp(`${href}$`))
})

test("loading older Workflow child messages preserves the visible message and its pixel offset", async ({ page }) => {
  const state = await setup(page, { pagedHistory: true })
  const dialog = await open(page)
  await dialog.locator('[data-run-id="dynamic-audit"]').click()
  await dialog.locator('[data-agent-id="0"]').click()
  const transcript = dialog.locator(`[data-session-id="${dynamicChild}"]`)
  const older = dialog.getByRole("button", { name: "Load older messages", exact: true })
  await expect(older).toBeVisible()
  await expect(transcript).toContainText("Historical prompt 50")
  await transcript.evaluate((element) => element.scrollTo({ top: 400 }))
  const viewport = () =>
    transcript.evaluate((element) => {
      const bounds = element.getBoundingClientRect()
      const first = [...element.querySelectorAll<HTMLElement>("article[data-message-id]")].find((article) => {
        const rect = article.getBoundingClientRect()
        return rect.bottom > bounds.top && rect.top < bounds.bottom
      })
      return {
        id: first?.dataset.messageId,
        offset: first ? first.getBoundingClientRect().top - bounds.top : undefined,
        height: element.scrollHeight,
        top: element.scrollTop,
      }
    })
  await expect.poll(async () => (await viewport()).top).toBe(400)
  await expect.poll(async () => (await viewport()).id).toBeTruthy()
  const before = await viewport()
  await older.click()
  await expect
    .poll(() =>
      state.pages.some((entry) => entry.sessionID === dynamicChild && entry.before === "older-workflow-messages"),
    )
    .toBe(true)
  await expect(older).toHaveCount(0)
  await expect.poll(async () => (await viewport()).height).toBeGreaterThan(before.height)
  await expect.poll(async () => (await viewport()).id).toBe(before.id)
  await expect
    .poll(async () => Math.abs(((await viewport()).offset ?? Infinity) - (before.offset ?? 0)))
    .toBeLessThanOrEqual(2)
  await transcript.evaluate((element) => element.scrollTo({ top: 0 }))
  await expect(transcript).toContainText("Historical prompt 0")
  await page.keyboard.press("Escape")
  await expect(dialog.locator('[data-component="web-workflows"]')).toHaveAttribute("data-page", "phases")
  expect(state.writes).toEqual([])
  await expect(page).toHaveURL(new RegExp(`${href}$`))
})

test("Static child permission is visible while running and cannot override terminal job status", async ({ page }) => {
  const state = await setup(page, { permission: true })
  const dialog = await open(page)
  await dialog.locator('[data-run-id="static-audit"]').click()
  const child = dialog.locator(`[data-agent-id="${staticChild}"]`)
  await expect(child).toContainText("Waiting for permission")
  for (const status of ["completed", "failed"] as const) {
    state.coordinator.jobs[0].status = status
    await page.keyboard.press("Escape")
    const refreshed = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname.endsWith("/coordinator/state") && response.request().method() === "GET",
    )
    await dialog.getByRole("button", { name: "Refresh", exact: true }).click()
    await refreshed
    await dialog.locator('[data-run-id="static-audit"]').click()
    await expect(child).toContainText(status === "completed" ? "Completed" : "Failed")
    await expect(child).not.toContainText("Waiting for permission")
    await child.click()
    await expect(dialog.getByRole("button", { name: "Stop Agent", exact: true })).toHaveCount(0)
    await page.keyboard.press("Escape")
  }
  expect(state.writes).toEqual([])
  await expect(page).toHaveURL(new RegExp(`${href}$`))
})

test("scrolling while an older Workflow page is pending preserves the latest reading position", async ({ page }) => {
  const state = await setup(page, { pagedHistory: true })
  const gate = Promise.withResolvers<void>()
  const pending = { requested: false }
  await page.route(
    (url) => url.pathname === `/session/${dynamicChild}/message` && url.searchParams.has("before"),
    async (route) => {
      pending.requested = true
      await gate.promise
      await route.fallback()
    },
  )
  try {
    const dialog = await open(page)
    await dialog.locator('[data-run-id="dynamic-audit"]').click()
    await dialog.locator('[data-agent-id="0"]').click()
    const transcript = dialog.locator(`[data-session-id="${dynamicChild}"]`)
    const older = dialog.getByRole("button", { name: "Load older messages", exact: true })
    await expect(transcript).toContainText("Historical prompt 50")
    const viewport = () =>
      transcript.evaluate((element) => {
        const bounds = element.getBoundingClientRect()
        const first = [...element.querySelectorAll<HTMLElement>("article[data-message-id]")].find((article) => {
          const rect = article.getBoundingClientRect()
          return rect.bottom > bounds.top && rect.top < bounds.bottom
        })
        return {
          id: first?.dataset.messageId,
          offset: first ? first.getBoundingClientRect().top - bounds.top : undefined,
          height: element.scrollHeight,
          top: element.scrollTop,
        }
      })
    await transcript.evaluate((element) => element.scrollTo({ top: 400 }))
    await expect.poll(async () => (await viewport()).top).toBe(400)
    await expect.poll(async () => (await viewport()).id).toBeTruthy()
    const clicked = await viewport()
    await older.click()
    await expect.poll(() => pending.requested).toBe(true)
    await expect(older).toBeDisabled()
    await transcript.evaluate((element) => element.scrollTo({ top: 1800 }))
    // Newly visible rows replace size estimates while scrolling. Capture the
    // settled reading position, not the pre-measurement scrollTo coordinate.
    await expect.poll(async () => (await viewport()).top).toBeGreaterThan(1000)
    await expect.poll(async () => (await viewport()).id).toBeTruthy()
    await expect.poll(async () => (await viewport()).id).not.toBe(clicked.id)
    await expect
      .poll(async () => {
        const before = await viewport()
        await page.evaluate(
          () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
        )
        const after = await viewport()
        return after.id === before.id && Math.abs((after.offset ?? Infinity) - (before.offset ?? 0)) < 0.5
      })
      .toBe(true)
    const reading = await viewport()
    gate.resolve()
    await expect(older).toHaveCount(0)
    await expect.poll(async () => (await viewport()).height).toBeGreaterThan(reading.height)
    await expect.poll(async () => (await viewport()).id).toBe(reading.id)
    await expect
      .poll(async () => Math.abs(((await viewport()).offset ?? Infinity) - (reading.offset ?? 0)))
      .toBeLessThanOrEqual(2)
    expect(await transcript.locator("article[data-message-id]").count()).toBeLessThan(100)
    await transcript.evaluate((element) => element.scrollTo({ top: 0 }))
    await expect(transcript).toContainText("Historical prompt 0")
    await page.keyboard.press("Escape")
    await expect(dialog.locator('[data-component="web-workflows"]')).toHaveAttribute("data-page", "phases")
    expect(state.writes).toEqual([])
    await expect(page).toHaveURL(new RegExp(`${href}$`))
  } finally {
    gate.resolve()
    await page.unrouteAll({ behavior: "wait" })
  }
})
