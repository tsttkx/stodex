import { expect, test, type Page } from "@playwright/test"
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

const childA = "ses_workflow_nested_a"
const childB = "ses_workflow_nested_b"
const nested = "ses_workflow_nested_real_child"
const href = `/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`

async function setup(page: Page, input: { longHistory?: boolean } = {}) {
  const gate = Promise.withResolvers<void>()
  const state = { gated: false, success: false, requests: [] as string[], writes: [] as string[] }
  const children = [childA, childB].map((id, index) => ({
    ...session(),
    id,
    parentID: sessionID,
    title: `Run agent ${index}`,
    metadata: { dynamicWorkflow: { workflowID: "nested-audit", agentID: index, hostSessionID: sessionID } },
  }))
  await mockStodexServer(page, {
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    sessions: [
      session(),
      ...children,
      { ...session(), id: nested, parentID: childA, title: "Actual nested child title" },
    ],
    sessionStatus: {
      [sessionID]: { type: "idle" },
      [childA]: { type: "busy" },
      [childB]: { type: "busy" },
      [nested]: { type: "idle" },
    },
    pageMessages: (id) => ({
      items:
        id === sessionID
          ? []
          : [
              ...(input.longHistory
                ? Array.from({ length: 100 }, (_, index) => [
                    userMessage(
                      [userText(`Long prompt ${index} for ${id}`, { id: `prt_long_prompt_${id}_${index}` })],
                      {
                        id: `msg_long_prompt_${id}_${index.toString().padStart(3, "0")}`,
                        created: 1690000000000 + index * 2000,
                      },
                    ),
                    assistantMessage([textPart(`prt_long_reply_${id}_${index}`, `Long answer ${index} for ${id}`)], {
                      id: `msg_long_reply_${id}_${index.toString().padStart(3, "0")}`,
                      parentID: `msg_long_prompt_${id}_${index.toString().padStart(3, "0")}`,
                      created: 1690000001000 + index * 2000,
                    }),
                  ]).flat()
                : []),
              userMessage([userText(`Prompt for ${id}`, { id: `prt_prompt_${id}` })], { id: `msg_prompt_${id}` }),
              assistantMessage(
                [
                  textPart(`prt_answer_${id}`, `Durable answer for ${id}`),
                  ...(id === childA
                    ? [
                        toolPart(
                          "prt_known_agent",
                          "task",
                          "completed",
                          { subagent_type: "explore", description: "Open known run agent" },
                          { metadata: { sessionId: childB } },
                        ),
                        toolPart(
                          "prt_nested_agent",
                          "task",
                          "completed",
                          { subagent_type: "explore", description: "Open nested real child" },
                          { metadata: { sessionId: nested } },
                        ),
                      ]
                    : []),
                ],
                { id: `msg_reply_${id}`, parentID: `msg_prompt_${id}` },
              ),
            ].map((message) => ({
              info: { ...message.info, sessionID: id },
              parts: message.parts.map((part) => ({ ...part, sessionID: id })),
            })),
      ...(id === childA ? { cursor: "older-child-A" } : {}),
    }),
  })
  page.on("request", (request) => {
    if (request.method() !== "POST") return
    const pathname = new URL(request.url()).pathname
    // Attaching the host and reading usage do not mutate Workflow execution.
    if (/^\/api\/session\/[^/]+\/runtime\/(?:open|close)$/.test(pathname)) return
    if (pathname === "/session/usage" || /^\/web\/session\/[^/]+\/connect$/.test(pathname)) return
    state.writes.push(pathname)
  })
  await page.route(/\/session\/[^/]+\/children(?:\?.*)?$/, (route) => route.fulfill({ json: children }))
  await page.route(
    (url) => url.pathname === "/experimental/coordinator/state",
    (route) => route.fulfill({ json: { tasks: [], jobs: [], executions: [] } }),
  )
  await page.route(
    (url) => url.pathname === "/experimental/dynamic-workflow/state",
    (route) =>
      route.fulfill({
        json: {
          runs: [
            {
              runId: "nested-audit",
              hostSessionID: sessionID,
              workflowName: "nested-audit",
              description: "Read real nested child transcripts",
              status: "running",
              phases: [{ title: "analysis", status: "running" }],
              declaredPhases: ["analysis"],
              agentCount: 2,
              startedAt: 1700000000000,
              updatedAt: 1700000000000,
              agents: [childA, childB].map((id, index) => ({
                id: index,
                sessionId: id,
                label: `Run agent ${index}`,
                agentType: "explore",
                phase: "analysis",
                status: "running",
              })),
            },
          ],
          named: [],
        },
      }),
  )
  await page.route(
    (url) => url.pathname === "/session/usage",
    (route) => route.fulfill({ json: {} }),
  )
  await page.route(
    (url) => url.pathname === `/session/${childA}/message` && url.searchParams.has("before"),
    async (route) => {
      state.requests.push(route.request().url())
      if (state.gated) await gate.promise
      if (state.success) {
        const message = userMessage([userText("Recovered older prompt", { id: "prt_recovered_older" })], {
          id: "msg_recovered_older",
          created: 1680000000000,
        })
        return route.fulfill({
          json: [
            {
              info: { ...message.info, sessionID: childA },
              parts: message.parts.map((part) => ({ ...part, sessionID: childA })),
            },
          ],
        })
      }
      await route.fulfill({ status: 400, json: { message: "Earlier history for A is unavailable" } })
    },
  )
  await page.route(
    (url) => url.pathname === "/teams",
    (route) => route.fulfill({ json: [] }),
  )
  await page.route(
    (url) => /^\/api\/session\/[^/]+\/agent-tasks$/.test(url.pathname),
    (route) => route.fulfill({ json: { data: [] } }),
  )
  await page.setViewportSize({ width: 1500, height: 1000 })
  await page.goto(href)
  const composer = page.locator('[data-component="prompt-input"]')
  await composer.fill("/workflow")
  await composer.press("Enter")
  const panel = page.locator('[data-component="web-subagents"]')
  await panel.locator('[data-run-id="nested-audit"]').click()
  await panel.locator("[data-phase-id]").click()
  await panel.locator('[data-agent-id="0"]').click()
  await expect(panel.locator(`[data-session-id="${childA}"]`)).toContainText(
    input.longHistory ? `Long prompt 0 for ${childA}` : `Durable answer for ${childA}`,
  )
  return { panel, state, gate }
}

for (const target of ["known", "nested"] as const) {
  test(`Workflow Task card opens ${target} child inside the same third page and preserves the host`, async ({
    page,
  }) => {
    const { panel, state, gate } = await setup(page)
    try {
      await panel.locator(".web-subagent-work-toggle").click()
      await panel
        .locator('[data-action="open-activity-agent"]')
        .filter({ hasText: target === "known" ? "Open known run agent" : "Open nested real child" })
        .click()
      const id = target === "known" ? childB : nested
      await expect(panel.locator('[data-component="web-workflows"]')).toHaveAttribute("data-page", "agent")
      await expect(panel.locator(`[data-session-id="${id}"]`)).toContainText(`Durable answer for ${id}`)
      await expect(page).toHaveURL(new RegExp(`/session/${sessionID}$`))
      if (target === "nested") {
        await expect(panel.getByRole("heading", { name: "Actual nested child title", exact: true })).toBeVisible()
        await expect(panel.getByRole("button", { name: "Stop Agent", exact: true })).toHaveCount(0)
        await expect(panel.getByRole("button", { name: "Restart Agent", exact: true })).toHaveCount(0)
      }
      if (target === "known") await expect(panel.getByRole("button", { name: "Stop Agent", exact: true })).toBeVisible()
      await page.keyboard.press("Escape")
      await expect(panel.locator('[data-component="web-workflows"]')).toHaveAttribute("data-page", "members")
      await expect(panel.locator('[data-agent-id="0"]')).toBeVisible()
      await expect(panel.locator('[data-agent-id="1"]')).toBeVisible()
      expect(state.writes).toEqual([])
    } finally {
      gate.resolve()
    }
  })
}

test("Workflow pagination failure is shown for its own selected child", async ({ page }) => {
  const { panel, state, gate } = await setup(page)
  try {
    await loadOlder(page, panel)
    await expect(panel.getByRole("alert")).toBeVisible()
    expect(state.requests).toHaveLength(1)
    await expect(panel.locator(`[data-session-id="${childA}"]`)).toContainText(`Durable answer for ${childA}`)
    await expect(page).toHaveURL(new RegExp(`/session/${sessionID}$`))
  } finally {
    gate.resolve()
  }
})

test("A delayed pagination failure cannot contaminate the next selected Workflow child", async ({ page }) => {
  const { panel, state, gate } = await setup(page)
  state.gated = true
  try {
    await loadOlder(page, panel)
    await expect.poll(() => state.requests.length).toBe(1)
    await page.keyboard.press("Escape")
    await panel.locator('[data-agent-id="1"]').click()
    await expect(panel.locator(`[data-session-id="${childB}"]`)).toContainText(`Durable answer for ${childB}`)
    const failed = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === `/session/${childA}/message` &&
        new URL(response.url()).searchParams.has("before"),
    )
    gate.resolve()
    const response = await failed
    expect(response.status()).toBe(400)
    await response.finished()
    // Let the rejected client promise and Solid rendering settle after the body,
    // without a timing sleep or a mock of the production session store.
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    )
    await expect(panel.getByRole("alert")).toHaveCount(0)
    await expect(panel.locator(`[data-session-id="${childB}"]`)).toContainText(`Durable answer for ${childB}`)
    await expect(page).toHaveURL(new RegExp(`/session/${sessionID}$`))
    expect(state.requests).toHaveLength(1)
    expect(state.writes).toEqual([])
  } finally {
    gate.resolve()
    await page.unrouteAll({ behavior: "wait" })
  }
})

test("a successful Workflow pagination retry clears its earlier error and preserves the transcript", async ({
  page,
}) => {
  const { panel, state, gate } = await setup(page)
  try {
    const transcript = panel.locator(`[data-session-id="${childA}"]`)
    await loadOlder(page, panel)
    await expect(panel.getByRole("alert")).toBeVisible()
    await expect(transcript).toContainText(`Durable answer for ${childA}`)
    state.success = true
    await loadOlder(page, panel)
    await expect.poll(() => state.requests.length).toBe(2)
    await expect(panel.locator(".web-subagent-history-loading")).toHaveCount(0)
    await expect(panel.getByRole("alert")).toHaveCount(0)
    await transcript.evaluate((element) => element.scrollTo({ top: 0 }))
    await expect(transcript).toContainText("Recovered older prompt")
    await expect(transcript).toContainText(`Durable answer for ${childA}`)
    await page.keyboard.press("Escape")
    await expect(panel.locator('[data-component="web-workflows"]')).toHaveAttribute("data-page", "members")
    expect(state.writes).toEqual([])
    await expect(page).toHaveURL(new RegExp(`/session/${sessionID}$`))
  } finally {
    gate.resolve()
    await page.unrouteAll({ behavior: "wait" })
  }
})

test("a long Workflow Task child starts at its own top and ignores the previous child's late page", async ({
  page,
}) => {
  const { panel, state, gate } = await setup(page, { longHistory: true })
  state.gated = true
  state.success = true
  try {
    const first = panel.locator(`[data-session-id="${childA}"]`)
    await loadOlder(page, panel)
    await expect.poll(() => state.requests.length).toBe(1)
    await first.evaluate((element) => element.scrollTo({ top: element.scrollHeight }))
    await expect(first).toContainText(`Durable answer for ${childA}`)
    await expect.poll(() => first.evaluate((element) => element.scrollTop)).toBeGreaterThan(1000)
    expect(await first.locator("article[data-message-id]").count()).toBeLessThan(100)
    await first.locator(".web-subagent-work-toggle:not(:disabled)").click()
    await first.locator('[data-action="open-activity-agent"]').filter({ hasText: "Open known run agent" }).click()
    const second = panel.locator(`[data-session-id="${childB}"]`)
    await expect(second).toContainText(`Long prompt 0 for ${childB}`)
    await expect.poll(() => second.evaluate((element) => element.scrollTop)).toBe(0)
    expect(await second.locator("article[data-message-id]").count()).toBeLessThan(100)
    await second.evaluate((element) => element.scrollTo({ top: 500 }))
    await expect.poll(() => second.evaluate((element) => element.scrollTop)).toBe(500)
    const reading = () =>
      second.evaluate((element) => {
        const bounds = element.getBoundingClientRect()
        const row = [...element.querySelectorAll<HTMLElement>("article[data-message-id]")].find((item) => {
          const rect = item.getBoundingClientRect()
          return rect.bottom > bounds.top && rect.top < bounds.bottom
        })
        return { id: row?.dataset.messageId, offset: row ? row.getBoundingClientRect().top - bounds.top : undefined }
      })
    await expect.poll(async () => (await reading()).id).toBeTruthy()
    const before = await reading()
    const finished = page.waitForResponse((response) => {
      const url = new URL(response.url())
      return url.pathname === `/session/${childA}/message` && url.searchParams.has("before")
    })
    gate.resolve()
    const response = await finished
    expect(response.status()).toBe(200)
    await response.finished()
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    )
    await expect.poll(() => second.evaluate((element) => element.scrollTop)).toBe(500)
    await expect.poll(async () => (await reading()).id).toBe(before.id)
    await expect
      .poll(async () => Math.abs(((await reading()).offset ?? Infinity) - (before.offset ?? 0)))
      .toBeLessThanOrEqual(2)
    await expect(panel.getByRole("alert")).toHaveCount(0)
    await expect(panel.locator('[data-component="web-workflows"]')).toHaveAttribute("data-page", "agent")
    await page.keyboard.press("Escape")
    await expect(panel.locator('[data-component="web-workflows"]')).toHaveAttribute("data-page", "members")
    expect(state.writes).toEqual([])
    await expect(page).toHaveURL(new RegExp(`/session/${sessionID}$`))
  } finally {
    gate.resolve()
    await page.unrouteAll({ behavior: "wait" })
  }
})

async function loadOlder(page: Page, panel: ReturnType<Page["locator"]>) {
  const transcript = panel.locator(".web-workflow-transcript")
  await transcript.evaluate((element) => element.scrollTo({ top: 0 }))
  await transcript.hover()
  await page.mouse.wheel(0, -400)
}
