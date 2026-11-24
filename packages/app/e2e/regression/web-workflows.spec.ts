import { expect, test, type Page } from "@playwright/test"
import type { CoordinatorRunSnapshot, DynamicWorkflowRunProgress } from "@stodex-ai/sdk/v2"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { dragColumn } from "../utils/resize"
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
    completedCount?: number
    failedTeam?: boolean
    pendingHistory?: Promise<void>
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
        if (input.pendingHistory) await input.pendingHistory
        reads.push({ path: url.pathname, query: url.searchParams, server: url.origin, directory })
        if (url.pathname.endsWith("coordinator/state"))
          return route.fulfill({ json: { ...coordinator, executions: [coordinator] } })
        if (url.pathname.endsWith("dynamic-workflow/state"))
          return route.fulfill({
            json: {
              runs: [
                dynamic,
                ...Array.from({ length: input.completedCount ?? 1 }, (_, index) => ({
                  ...completed,
                  runId: index ? `completed-audit-${index}` : completed.runId,
                  workflowName: index ? `completed-audit-${index}` : completed.workflowName,
                  updatedAt: Number(completed.updatedAt) - index,
                })),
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
      localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem(
        "stodex.window.browser.dat:tabs",
        JSON.stringify([{ type: "draft", draftID: "draft_workflow_audit", server, directory }]),
      )
    },
    { server: fixture.serverKey, directory: session().directory },
  )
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
  await page.route(
    (url) => url.pathname === "/teams",
    (route) =>
      route.fulfill(input.failedTeam ? { status: 503, json: { message: "Team service unavailable" } } : { json: [] }),
  )
  await page.goto(input.draft ? "/new-session?draftId=draft_workflow_audit" : href)
  if (input.permission) await expect(page.getByRole("button", { name: "Allow once", exact: true })).toBeVisible()
  if (!input.permission) await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  return { reads, writes, history, pages, coordinator }
}

async function open(page: Page, action: "Send" | "Enter" = "Enter") {
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill("/workflow")
  if (action === "Send") await page.locator('[data-action="prompt-submit"]').click()
  if (action === "Enter") await editor.press("Enter")
  const panel = page
    .locator('[data-component="web-subagents"]')
    .or(page.getByRole("dialog", { name: "Workflow", exact: true }))
  await expect(panel).toBeVisible()
  return panel
}

test("pending Workflow history stays visible as loading instead of reporting an empty history", async ({ page }) => {
  const gate = Promise.withResolvers<void>()
  try {
    await setup(page, { pendingHistory: gate.promise })
    await page.locator('[data-action="subagents-menu"]').click()
    const toggle = page.locator('[data-action="workflows-toggle"]')
    await expect(toggle.locator(".web-loading-ring")).toBeVisible()
    await toggle.click()
    const panel = page.locator('[data-component="web-subagents"]')
    await expect(panel.locator(".web-subagents-empty .web-loading-ring").first()).toBeVisible()
    await expect(panel).not.toContainText("No completed background tasks")
    gate.resolve()
    await expect(panel.locator('[data-run-id="static-audit"]')).toBeVisible()
    await expect(panel.locator(".web-subagents-empty .web-loading-ring")).toHaveCount(0)
  } finally {
    gate.resolve()
  }
})

for (const action of ["Send", "Enter"] as const) {
  test(`Workflow ${action} keeps active/history scoped and opens the real child transcript without changing the host`, async ({
    page,
  }) => {
    const state = await setup(page)
    const dialog = await open(page, action)
    await expect(dialog.locator('[data-run-id="static-audit"]')).toBeVisible()
    await expect(dialog.locator('[data-run-id="dynamic-audit"]')).toBeVisible()
    await expect(dialog).not.toContainText("foreign-audit")
    await expect(dialog.locator('[data-workflows-group="done"] [data-run-id="completed-audit"]')).toBeVisible()
    expect(state.history.filter((id) => id !== sessionID)).toEqual([])
    await dialog.locator('[data-run-id="dynamic-audit"]').focus()
    await page.keyboard.press("h")
    await expect(dialog.locator('[data-run-id="completed-audit"]')).toBeVisible()
    await expect(dialog).not.toContainText("foreign-audit")
    await page.keyboard.press("h")
    await dialog.locator('[data-run-id="static-audit"]').focus()
    await page.keyboard.press("ArrowRight")
    await expect(dialog.getByRole("navigation", { name: "Phases" })).toContainText("implementation")
    await dialog.locator('[data-phase-id="1"]').click()
    await dialog.locator(`[data-agent-id="${staticChild}"]`).press("Enter")
    const transcript = dialog.locator(`[data-session-id="${staticChild}"]`)
    await expect(transcript).toContainText(`Actual saved result from ${staticChild}`)
    expect(state.history).toContain(staticChild)
    await expect(page).toHaveURL(new RegExp(`${href}$`))
    await page.keyboard.press("ArrowLeft")
    await expect(dialog.locator('[data-component="web-workflows"]')).toHaveAttribute("data-page", "members")
    await page.keyboard.press("Escape")
    await expect(dialog.locator('[data-component="web-workflows"]')).toHaveAttribute("data-page", "phases")
    await page.keyboard.press("Escape")
    await expect(dialog.locator('[data-run-id="static-audit"]')).toBeVisible()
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

test("compact card folds Workflow details without duplicating workflow agents and fetches compact metadata", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1920, height: 1000 })
  const childQueries: string[] = []
  page.on("request", (request) => {
    const url = new URL(request.url())
    if (request.method() === "GET" && url.pathname === `/session/${sessionID}/children`) childQueries.push(url.search)
  })
  const state = await setup(page)
  await page.locator('[data-action="subagents-menu"]').click()
  const card = page.locator('[data-component="web-session-card"]')
  const toggle = card.locator('[data-card-section="workflows"] .web-session-card-disclosure')
  await expect(toggle).toHaveAttribute("aria-expanded", "true")
  await expect.poll(() => childQueries.length).toBeGreaterThan(0)
  expect(childQueries.every((query) => new URLSearchParams(query).get("includeForkTranscript") === "false")).toBe(true)
  await toggle.click()
  await expect(card.locator('[data-action="workflows-toggle"]')).toBeHidden()
  await expect(card.locator('[data-action="subagents-toggle"]')).toHaveCount(0)
  await toggle.press("Enter")
  await expect(card.locator('[data-action="workflows-toggle"]')).toBeVisible()
  const workflowIcon = card.locator('[data-action="workflows-toggle"] .web-subagents-avatar').first()
  await expect(workflowIcon).toBeVisible()
  await expect(workflowIcon).toHaveCSS("width", "17px")
  await expect(workflowIcon).toHaveCSS("height", "17px")
  await expect(card.locator('[data-action="workflows-toggle"] .web-subagents-avatar')).toHaveCount(3)
  await card.locator('[data-action="workflows-toggle"]').click()
  await expect(page.getByRole("tab", { name: "Workflow", exact: true })).toBeVisible()
  await expect(page.locator('[data-component="web-subagents"]')).toHaveAttribute("aria-label", "Workflow")
  await expect(page.locator('[data-component="web-subagents"] [data-run-id="dynamic-audit"]')).toBeVisible()
  expect(state.writes).toEqual([])
})

test("Static Workflow controls retain execution/task identities and confirmation", async ({ page }) => {
  const state = await setup(page)
  const dialog = await open(page)
  await dialog.locator('[data-run-id="static-audit"]').click()
  await dialog.getByRole("button", { name: "Pause", exact: true }).click()
  await expect(dialog.getByRole("button", { name: "Resume", exact: true })).toBeVisible()
  await dialog.getByRole("button", { name: "Resume", exact: true }).click()
  await dialog.locator('[data-phase-id="1"]').click()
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
  await dialog.locator('[data-phase-id="analysis"]').click()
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

for (const decision of ["once", "always", "reject"] as const) {
  test(`Workflow relaunch permission remains reachable inside the pending side panel: ${decision}`, async ({
    page,
  }) => {
    await setup(page)
    const state = { pending: false, replies: [] as unknown[] }
    let release = () => {}
    const replied = new Promise<void>((resolve) => (release = resolve))
    await page.route(/\/experimental\/dynamic-workflow\/relaunch(?:\?.*)?$/, async (route) => {
      state.pending = true
      await replied
      await route.fulfill({
        json:
          decision === "reject"
            ? { ok: false, reason: "Workflow launch denied" }
            : { ok: true, runId: "dynamic-audit" },
      })
    })
    await page.route(
      (url) => url.pathname === "/permission",
      (route) =>
        route.fulfill({
          json: state.pending
            ? [
                {
                  id: "per_other_run",
                  sessionID: staticChild,
                  permission: "edit",
                  patterns: ["unrelated-file.ts"],
                  metadata: {},
                  always: [],
                },
                {
                  id: "per_workflow_resume",
                  sessionID,
                  permission: "workflow.start",
                  patterns: [],
                  always: [],
                  metadata: {
                    description: "Resume the saved project review",
                    approvalScope: "dynamic-workflow-session",
                    approvalSessionID: sessionID,
                  },
                },
              ]
            : [],
        }),
    )
    await page.route(new RegExp(`/session/${sessionID}/permissions/per_workflow_resume(?:\\?.*)?$`), async (route) => {
      state.replies.push(route.request().postDataJSON())
      state.pending = false
      await route.fulfill({ json: true })
      release()
    })
    const dialog = await open(page)
    await dialog.locator('[data-run-id="completed-audit"]').click()
    await dialog.getByRole("button", { name: "Resume", exact: true }).click()
    const dock = dialog.locator('[data-workflow-permission="per_workflow_resume"]')
    await expect(dock).toContainText("Resume the saved project review")
    await expect(dialog).not.toContainText("unrelated-file.ts")
    expect(state.replies).toEqual([])
    await dock
      .getByRole("button", {
        name: decision === "once" ? "Allow once" : decision === "always" ? "Allow always" : "Deny",
        exact: true,
      })
      .click()
    await expect.poll(() => state.replies).toEqual([{ response: decision }])
    await expect(dock).toHaveCount(0)
    if (decision === "reject") await expect(dialog.getByRole("alert")).toContainText("Workflow launch denied")
    if (decision !== "reject") await expect(dialog.getByRole("button", { name: "Pause", exact: true })).toBeVisible()
    await expect(page).toHaveURL(new RegExp(`${href}$`))
  })
}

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
  await dialog.locator('[data-phase-id="analysis"]').click()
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
  await last.locator(".web-subagent-work-toggle").click()
  await last.locator(".web-tool-row").click()
  await expect(last.locator('[data-component="tool-output"]')).toContainText("Persisted tool result 3384")
  await transcript.evaluate((element) => element.scrollTo({ top: 0 }))
  await expect(transcript).toContainText("Historical prompt 0")
  await expect(last).toHaveCount(0)
  await transcript.evaluate((element) => element.scrollTo({ top: element.scrollHeight }))
  await expect(last.locator('[data-component="tool-output"]')).toContainText("Persisted tool result 3384")
  expect(await transcript.locator("article[data-message-id]").count()).toBeLessThan(100)
  await expect(page).toHaveURL(new RegExp(`${href}$`))
})

test("completed Workflow usage loads on entry without loading child transcripts", async ({ page }) => {
  const state = await setup(page, { completedUsage: true })
  await page.reload()
  const usage: unknown[] = []
  await page.route(/\/session\/usage(?:\?.*)?$/, (route) => {
    usage.push(route.request().postDataJSON())
    return route.fulfill({
      json: { [staticChild]: { tokenCount: 100, toolCount: 2 }, [dynamicChild]: { tokenCount: 21601, toolCount: 2 } },
    })
  })
  const panel = await open(page)
  const completed = panel.locator('[data-run-id="completed-audit"]')
  await expect(completed).not.toContainText("tokens")
  expect(usage).toEqual([])
  await completed.click()
  await expect.poll(() => usage.length).toBeGreaterThan(0)
  expect(usage[0]).toEqual({ sessionIDs: [staticChild, dynamicChild], mode: "context" })
  await panel.locator('[data-phase-id="analysis"]').click()
  const member = panel.locator('[data-agent-id="0"]')
  await expect(member).not.toContainText("tokens")
  expect(state.history.filter((id) => id !== sessionID)).toEqual([])
  await member.click()
  await expect(panel.locator(".web-workflow-metrics")).toContainText("21.6k tokens")
  expect(state.writes).toEqual([])
})

test("Workflow keeps the list compact and measured tokens in agent rows and child detail", async ({ page }) => {
  const state = await setup(page)
  await page.route(/\/session\/usage(?:\?.*)?$/, (route) =>
    route.fulfill({
      json: { [staticChild]: { tokenCount: 1000, toolCount: 2 }, [dynamicChild]: { tokenCount: 26363, toolCount: 3 } },
    }),
  )
  const dialog = await open(page)
  await expect(dialog.locator('[data-run-id="static-audit"]')).not.toContainText("tokens")
  const run = dialog.locator('[data-run-id="dynamic-audit"]')
  await expect(run).not.toContainText("tokens")
  await run.click()
  await dialog.locator('[data-phase-id="analysis"]').click()
  const agent = dialog.locator('[data-agent-id="0"]')
  await expect(agent).not.toContainText("tokens")
  await agent.click()
  await expect(dialog.locator(`[data-session-id="${dynamicChild}"]`)).toContainText(
    `Actual saved result from ${dynamicChild}`,
  )
  await expect(dialog.locator("p").filter({ hasText: "26.4k tokens · 3 tools" })).toBeVisible()
  await expect(page).toHaveURL(new RegExp(`${href}$`))
  expect(state.writes).toEqual([])
})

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
  await expect(dialog.locator(".web-workflow-header")).toContainText("completed-audit")
  await page.keyboard.press("Escape")
  await expect(completed).toBeFocused()
  await page.keyboard.press("h")
  await expect(dialog.locator('[data-run-id="completed-audit"]')).toBeVisible()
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
  await dialog.locator('[data-phase-id="analysis"]').click()
  await dialog.locator('[data-agent-id="0"]').click()
  const transcript = dialog.locator(`[data-session-id="${dynamicChild}"]`)
  await expect(dialog.getByRole("button", { name: "Load older messages", exact: true })).toHaveCount(0)
  await expect(transcript).toContainText("Historical prompt 50")
  await transcript.evaluate((element) => element.scrollTo({ top: 0 }))
  const viewport = () =>
    transcript.evaluate((element) => {
      const bounds = element.getBoundingClientRect()
      const first = [...element.querySelectorAll<HTMLElement>("article[data-message-id]")].find((article) => {
        const rect = article.getBoundingClientRect()
        // Ignore the preceding overscan row when only its subpixel edge crosses the viewport.
        return rect.bottom > bounds.top + 2 && rect.top < bounds.bottom
      })
      return {
        id: first?.dataset.messageId,
        offset: first ? first.getBoundingClientRect().top - bounds.top : undefined,
        height: element.scrollHeight,
        top: element.scrollTop,
      }
    })
  await expect.poll(async () => (await viewport()).top).toBe(0)
  await expect.poll(async () => (await viewport()).id).toBeTruthy()
  const before = await viewport()
  await transcript.hover()
  await page.mouse.wheel(0, -100)
  await expect
    .poll(() =>
      state.pages.some((entry) => entry.sessionID === dynamicChild && entry.before === "older-workflow-messages"),
    )
    .toBe(true)
  await expect(dialog.locator(".web-subagent-history-loading")).toHaveCount(0)
  await expect.poll(async () => (await viewport()).height).toBeGreaterThan(before.height)
  await expect.poll(async () => (await viewport()).id).toBe(before.id)
  await expect
    .poll(async () => Math.abs(((await viewport()).offset ?? Infinity) - (before.offset ?? 0)))
    .toBeLessThanOrEqual(2)
  await transcript.evaluate((element) => element.scrollTo({ top: 0 }))
  await expect(transcript).toContainText("Historical prompt 0")
  await page.keyboard.press("Escape")
  await expect(dialog.locator('[data-component="web-workflows"]')).toHaveAttribute("data-page", "members")
  expect(state.writes).toEqual([])
  await expect(page).toHaveURL(new RegExp(`${href}$`))
})

test("Static child permission is visible while running and cannot override terminal job status", async ({ page }) => {
  const state = await setup(page, { permission: true })
  // The permission dock replaces the composer; Workflow stays reachable from the palette.
  await expect(page.getByRole("button", { name: "Allow once", exact: true })).toBeVisible()
  await page.keyboard.press("Control+Shift+P")
  await page.getByRole("dialog").locator("input").first().fill("Workflow")
  await page.getByRole("option").filter({ hasText: "Workflow" }).click()
  const dialog = page.locator('[data-component="web-subagents"]')
  await expect(dialog).toBeVisible()
  await dialog.locator('[data-run-id="static-audit"]').click()
  await dialog.locator('[data-phase-id="1"]').click()
  const child = dialog.locator(`[data-agent-id="${staticChild}"]`)
  await expect(child).toContainText("Waiting for permission")
  for (const status of ["completed", "failed"] as const) {
    state.coordinator.jobs[0].status = status
    await page.keyboard.press("Escape")
    await page.keyboard.press("Escape")
    const refreshed = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname.endsWith("/coordinator/state") && response.request().method() === "GET",
    )
    await dialog.locator("[data-workflow-row]").first().press("h")
    await refreshed
    await dialog.locator('[data-run-id="static-audit"]').click()
    await dialog.locator('[data-phase-id="1"]').click()
    await expect(child).toHaveAttribute("data-status", status)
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
    await dialog.locator('[data-phase-id="analysis"]').click()
    await dialog.locator('[data-agent-id="0"]').click()
    const transcript = dialog.locator(`[data-session-id="${dynamicChild}"]`)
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
    await transcript.evaluate((element) => element.scrollTo({ top: 0 }))
    await expect.poll(async () => (await viewport()).top).toBe(0)
    await expect.poll(async () => (await viewport()).id).toBeTruthy()
    const clicked = await viewport()
    await transcript.hover()
    await page.mouse.wheel(0, -100)
    await expect.poll(() => pending.requested).toBe(true)
    await expect(dialog.locator(".web-subagent-history-loading > span")).toBeVisible()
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
    await expect(dialog.locator(".web-subagent-history-loading")).toHaveCount(0)
    await expect.poll(async () => (await viewport()).height).toBeGreaterThan(reading.height)
    await expect.poll(async () => (await viewport()).id).toBe(reading.id)
    await expect
      .poll(async () => Math.abs(((await viewport()).offset ?? Infinity) - (reading.offset ?? 0)))
      .toBeLessThanOrEqual(2)
    expect(await transcript.locator("article[data-message-id]").count()).toBeLessThan(100)
    await transcript.evaluate((element) => element.scrollTo({ top: 0 }))
    await expect(transcript).toContainText("Historical prompt 0")
    await page.keyboard.press("Escape")
    await expect(dialog.locator('[data-component="web-workflows"]')).toHaveAttribute("data-page", "members")
    expect(state.writes).toEqual([])
    await expect(page).toHaveURL(new RegExp(`${href}$`))
  } finally {
    gate.resolve()
    await page.unrouteAll({ behavior: "wait" })
  }
})

for (const width of [1920, 390]) {
  test(`Workflow card opens the shared side panel and preserves the host draft at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1080 })
    const state = await setup(page)
    const editor = page.locator('[data-component="prompt-input"]')
    await editor.fill("Keep this unsent draft")
    await expect(page.locator(".web-session-card-popup")).toHaveCount(0)
    await page.locator('[data-action="subagents-menu"]').click()
    const entry = page.locator('[data-action="workflows-toggle"]')
    await expect(entry).toContainText("2 active · 1 done")
    await expect(entry.locator(".web-running-ring")).toBeVisible()
    expect(state.history.filter((id) => id !== sessionID)).toEqual([])
    await entry.click()
    const panel = page.locator('[data-component="web-subagents"]')
    await expect(panel).toBeVisible()
    if (width === 1920) {
      await expect(page.getByRole("dialog", { name: "Session details", exact: true })).toBeVisible()
      await page.locator('[data-action="subagents-menu"]').click()
    }
    await expect(page.locator(".web-session-card-popup")).toHaveCount(0)
    const initialWidth = (await panel.boundingBox())!.width
    if (width === 1920) {
      await dragColumn(page, page.getByRole("separator", { name: "Review and files", exact: true }), -120)
      await expect.poll(async () => (await panel.boundingBox())!.width).toBeCloseTo(initialWidth + 120, 0)
    }
    await panel.locator('[data-run-id="dynamic-audit"]').click()
    await panel.locator('[data-phase-id="analysis"]').click()
    await panel.locator('[data-agent-id="0"]').click()
    await expect(panel.locator(".web-subagent-detail")).toContainText(`Actual saved result from ${dynamicChild}`)
    if (width === 1920)
      await expect.poll(async () => (await panel.boundingBox())!.width).toBeCloseTo(initialWidth + 120, 0)
    await expect(page).toHaveURL(new RegExp(`${href}$`))
    const close =
      width === 1920
        ? page
            .getByRole("tab", { name: "Workflow", exact: true })
            .locator("..")
            .getByRole("button", { name: "Close tab" })
        : page.locator('[data-action="subagents-close"]')
    await close.click()
    await expect(panel).toHaveCount(0)
    await expect(editor).toHaveText("Keep this unsent draft")
    expect(state.writes).toEqual([])
    if (width === 1920) {
      await expect(page.locator('[data-component="session-workbench"]')).toBeHidden()
      await page.locator('[data-action="subagents-menu"]').click()
      await expect(page.locator(".web-session-card-popup")).toBeVisible()
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
  })
}

for (const width of [1920, 390]) {
  test(`Workflow uses grouped compact rows with show-more at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 })
    const state = await setup(page, { completedCount: 17, failedTeam: width === 390 })
    const panel = await open(page)
    const active = panel.locator('[data-workflows-group="active"]')
    const done = panel.locator('[data-workflows-group="done"]')
    await expect(active.getByRole("heading")).toContainText("2")
    await expect(done.getByRole("heading")).toContainText("17")
    await expect(active.locator("[data-run-id]")).toHaveCount(2)
    await expect(done.locator("[data-run-id]")).toHaveCount(10)
    await expect(panel.locator(".web-workflow-tabs")).toHaveCount(0)
    await expect(panel.locator(".web-workflow-directory")).toHaveCount(0)
    const row = done.locator("[data-run-id]").first()
    await expect(row.locator(".web-subagents-avatar")).toBeVisible()
    await expect(row.locator("strong")).toHaveText("completed-audit")
    await expect(row.locator("time")).toBeVisible()
    await expect(row).not.toContainText("tokens")
    const more = panel.getByRole("button", { name: "Show 7 more", exact: true })
    await more.click()
    await expect(done.locator("[data-run-id]")).toHaveCount(17)
    await expect(more).toHaveCount(0)
    const last = done.locator('[data-run-id="completed-audit-16"]')
    await last.click()
    await expect(panel.locator(".web-workflow-header")).toContainText("completed-audit-16")
    await page.keyboard.press("Escape")
    await expect(done.locator("[data-run-id]")).toHaveCount(17)
    await expect(last).toBeFocused()
    await expect(last).toBeInViewport({ ratio: 0.99 })
    // An unrelated failing Team poll must not detach the Workflow list.
    await page.waitForResponse((response) => new URL(response.url()).pathname === "/teams")
    await page.waitForResponse((response) => new URL(response.url()).pathname.endsWith("/coordinator/state"))
    await expect(last).toBeInViewport({ ratio: 0.99 })
    await expect(last).toBeFocused()
    await expect(panel).not.toContainText("foreign-audit")
    expect(state.writes).toEqual([])
    expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
    await page.screenshot({ path: `.tmp/web-luna-acceptance/workflow-grouped-${width}.png` })
  })
}

test("Workflow and Subagents entries stay separate without counting workflow members twice", async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 })
  const state = await setup(page)
  await page.route(
    (url) => url.pathname === `/api/session/${sessionID}/agent-tasks`,
    (route) =>
      route.fulfill({
        json: {
          data: ["ses_independent_agent", staticChild].map((childID) => ({
            taskID: childID,
            childID,
            parentID: sessionID,
            name: childID === staticChild ? "Duplicate worker" : "Independent review",
            description: "Review",
            agent: "general",
            state: "running",
            background: true,
            contextMode: "fresh",
            timeCreated: 1700000000000,
            timeUpdated: 1700000000000,
          })),
        },
      }),
  )
  await page.route(
    (url) => url.pathname === "/session/ses_independent_agent",
    (route) =>
      route.fulfill({
        json: { ...session(), id: "ses_independent_agent", parentID: sessionID, title: "Independent review" },
      }),
  )
  await page.reload()
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill("Preserve this draft")
  for (const action of ["workflows-toggle", "subagents-toggle"]) {
    const details = page.locator('[data-action="subagents-menu"]')
    if ((await details.getAttribute("aria-expanded")) !== "true") await details.click()
    await page.locator(`[data-action="${action}"]`).click()
    if ((await details.getAttribute("aria-expanded")) === "true") await details.click()
    const panel = page.locator('[data-component="web-subagents"]:visible')
    await expect(
      page.getByRole("tab", {
        name: action === "workflows-toggle" ? "Workflow" : "Subagents",
        exact: true,
      }),
    ).toHaveAttribute("aria-selected", "true")
    await expect(panel).not.toContainText("Duplicate worker")
    if (action === "workflows-toggle") {
      await expect(panel.locator('[data-subagents-group="active"] h3')).toHaveText("Active · 2")
      await expect(panel.locator('[data-subagents-group="done"] h3')).toHaveText("Done · 1")
      await expect(panel.locator("[data-run-id]")).toHaveCount(3)
      await expect(panel).not.toContainText("Independent review")
    }
    if (action === "subagents-toggle") {
      await expect(panel.locator('[data-subagents-group="active"] h3')).toHaveText("Active · 1")
      await expect(panel.locator("[data-run-id]")).toHaveCount(0)
      await panel.locator('[data-subagent-session-id="ses_independent_agent"]').click()
      await expect(panel.locator(".web-subagent-detail")).toContainText(
        "Actual saved result from ses_independent_agent",
      )
      await page.keyboard.press("Escape")
      await expect(panel.locator('[data-subagent-session-id="ses_independent_agent"]')).toBeFocused()
    }
    await expect(editor).toHaveText("Preserve this draft")
  }
  expect(state.writes).toEqual([])
  await expect(page).toHaveURL(new RegExp(`${href}$`))
})

test("phase and member collections preserve their expansion, scroll and focus on each return", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 850 })
  const state = await setup(page)
  const phases = Array.from({ length: 17 }, (_, index) => `phase-${index}`)
  const children = phases.flatMap((phase, phaseIndex) =>
    Array.from({ length: phaseIndex === 16 ? 17 : 1 }, (_, index) => ({
      ...session(),
      id: `ses_nested_${phaseIndex}_${index}`,
      parentID: sessionID,
      title: `Review member ${phaseIndex}-${index}`,
      metadata: {
        dynamicWorkflow: { workflowID: "nested-review", agentID: phaseIndex * 100 + index, hostSessionID: sessionID },
      },
      time: { created: 1700000000000, updated: 1700000001000 },
    })),
  )
  await page.route(
    (url) => url.pathname === `/session/${sessionID}/children`,
    (route) => route.fulfill({ json: children }),
  )
  await page.route(
    (url) => /^\/session\/ses_nested_\d+_\d+$/.test(url.pathname),
    (route) =>
      route.fulfill({
        json: children.find((child) => new URL(route.request().url()).pathname.endsWith("/" + child.id)),
      }),
  )
  await page.route(
    (url) => url.pathname.endsWith("/dynamic-workflow/state"),
    (route) =>
      route.fulfill({
        json: {
          runs: [
            {
              runId: "nested-review",
              hostSessionID: sessionID,
              workflowName: "nested-review",
              status: "completed",
              declaredPhases: phases,
              phases: phases.map((title) => ({ title, status: "done" })),
              agents: phases.flatMap((phase, phaseIndex) =>
                Array.from({ length: phaseIndex === 16 ? 17 : 1 }, (_, index) => ({
                  id: phaseIndex * 100 + index,
                  label: `Review member ${phaseIndex}-${index}`,
                  agentType: "explore",
                  status: "done",
                  resultKind: "ok",
                  phase,
                  sessionId: `ses_nested_${phaseIndex}_${index}`,
                })),
              ),
              agentCount: 33,
              startedAt: 1700000000000,
              updatedAt: 1700000001000,
            },
          ],
          named: [],
        },
      }),
  )
  const panel = await open(page)
  await panel.locator('[data-run-id="nested-review"]').click()
  const collection = panel.locator("[data-collection]")
  await expect(collection.locator('[data-collection-group="done"] h3')).toHaveText("Done · 17")
  await expect(collection.locator("[data-phase-id]")).toHaveCount(10)
  await page.screenshot({ path: testInfo.outputPath("phases-default.png") })
  await collection.getByRole("button", { name: "Show 7 more", exact: true }).click()
  const phase = panel.locator('[data-phase-id="phase-16"]')
  await phase.scrollIntoViewIfNeeded()
  const phaseScroll = await collection.evaluate((element) => element.scrollTop)
  expect(phaseScroll).toBeGreaterThan(0)
  await phase.click()
  await expect(collection).toHaveAttribute("data-collection", "members")
  await page.screenshot({ path: testInfo.outputPath("members-default.png") })
  await expect(collection.locator('[data-collection-group="done"] h3')).toHaveText("Done · 17")
  await collection.getByRole("button", { name: "Show 7 more", exact: true }).click()
  const member = panel.locator('[data-agent-id="1616"]')
  await member.scrollIntoViewIfNeeded()
  await expect(member).toHaveAttribute("data-status", "completed")
  await expect(member.locator("time")).toBeVisible()
  await member.focus()
  const memberScroll = await collection.evaluate((element) => element.scrollTop)
  expect(memberScroll).toBeGreaterThan(0)
  await page.waitForResponse((response) => new URL(response.url()).pathname.endsWith("/dynamic-workflow/state"))
  await expect(member).toBeFocused()
  await expect.poll(() => collection.evaluate((element) => element.scrollTop)).toBe(memberScroll)
  await page.screenshot({ path: testInfo.outputPath("members.png") })
  await member.press("ArrowRight")
  await expect(panel.locator(".web-subagent-detail")).toContainText("Actual saved result from ses_nested_16_16")
  await page.keyboard.press("ArrowLeft")
  await expect(member).toBeFocused()
  await expect.poll(() => collection.evaluate((element) => element.scrollTop)).toBe(memberScroll)
  await panel.locator(".web-workflow-location").getByRole("button").click()
  await expect(phase).toBeFocused()
  await expect(collection.locator("[data-phase-id]")).toHaveCount(17)
  await expect.poll(() => collection.evaluate((element) => element.scrollTop)).toBe(phaseScroll)
  await page.screenshot({ path: testInfo.outputPath("phases.png") })
  await page.keyboard.press("Escape")
  await expect(panel.locator('[data-run-id="nested-review"]')).toBeFocused()
  await page.screenshot({ path: testInfo.outputPath("unified-list.png") })
  expect(state.writes).toEqual([])
  await expect(page).toHaveURL(new RegExp(`${href}$`))
})

test("unified subagents use the real workbench tabs and retain their hierarchy across tabs", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 })
  await setup(page)
  const details = page.locator('[data-action="subagents-menu"]')
  await details.click()
  await page.locator('[data-action="session-card-review"]').click()
  if ((await details.getAttribute("aria-expanded")) === "true") await details.click()
  const panel = await open(page)
  const workbench = page.locator('[data-component="session-workbench"]')
  const header = page.locator(".web-workbench-header")
  await expect(workbench.locator('[data-component="web-subagents"]')).toBeVisible()
  await expect(header.getByRole("tab", { name: "Workflow", exact: true })).toHaveAttribute("aria-selected", "true")
  await expect(panel.locator(".web-subagents-heading")).toHaveCount(0)
  await panel.locator('[data-run-id="static-audit"]').click()
  await expect(panel.locator('[data-component="web-workflows"]')).toHaveAttribute("data-page", "phases")
  await header.getByRole("tab", { name: /Changes/ }).click()
  await expect(panel).toBeHidden()
  await header.getByRole("tab", { name: "Workflow", exact: true }).click()
  await expect(panel.locator('[data-component="web-workflows"]')).toHaveAttribute("data-page", "phases")
  const width = (await workbench.boundingBox())!.width
  await header.getByRole("button", { name: "Enter full screen" }).hover()
  await expect(page.getByRole("tooltip")).toContainText("Enter full screen")
  await header.getByRole("button", { name: "Enter full screen" }).click()
  await expect(page.locator('[data-component="session-conversation"]')).toBeHidden()
  await expect(page.locator(".web-navigation")).toBeHidden()
  await expect.poll(async () => (await workbench.boundingBox())!.width).toBeGreaterThan(width)
  await header.getByRole("button", { name: "Exit full screen" }).click()
  await expect(page.locator('[data-component="session-conversation"]')).toBeVisible()
  await expect(page.locator(".web-navigation")).toBeVisible()
  await expect.poll(async () => (await workbench.boundingBox())!.width).toBeCloseTo(width, 0)
  await header.getByRole("button", { name: "Collapse workbench" }).click()
  await expect(workbench).toBeHidden()
  if ((await details.getAttribute("aria-expanded")) !== "true") await details.click()
  await page.locator('[data-action="workflows-toggle"]').click()
  if ((await details.getAttribute("aria-expanded")) === "true") await details.click()
  await expect(header.getByRole("tab", { name: "Workflow", exact: true })).toBeVisible()
  await header.getByRole("button", { name: "Enter full screen" }).click()
  await expect(page.locator(".web-navigation")).toBeHidden()
  await header.getByRole("button", { name: "Collapse workbench" }).click()
  await expect(page.locator(".web-navigation")).toBeVisible()
  await expect(page.locator('[data-component="session-conversation"]')).toBeVisible()
  if ((await details.getAttribute("aria-expanded")) !== "true") await details.click()
  await page.locator('[data-action="workflows-toggle"]').click()
  if ((await details.getAttribute("aria-expanded")) === "true") await details.click()
  await page.screenshot({ path: ".tmp/subagents-workbench-tabs.png" })
  await expect(page).toHaveURL(href)
})
