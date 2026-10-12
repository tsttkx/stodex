import { expect, test, type Page } from "@playwright/test"
import type { SessionMessage } from "@stodex-ai/sdk/v2"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { historyMessages, session, sessionID } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"

const childID = "ses_workflow_bounded_child"
const runID = "bounded-review"
const href = `/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`

for (const width of [1036, 390]) {
  test(`Workflow child transcript owns scrolling while its title and Back stay visible at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 566 })
    const { panel, hostTop, host } = await open(page, true)
    const transcript = panel.locator(`.web-workflow-transcript[data-session-id="${childID}"]`)
    const heading = panel.getByRole("heading", { name: "Inspect evidence", exact: true })
    const back = panel.getByRole("button", { name: "Navigate back", exact: true })
    await expect(heading).toBeVisible()
    await expect(back).toBeVisible()
    await expect(panel.getByRole("button", { name: "Load older messages", exact: true })).toBeVisible()
    await expect.poll(() => transcript.evaluate((element) => element.clientHeight)).toBeGreaterThan(60)
    await expect
      .poll(() => panel.evaluate((element) => element.scrollHeight - element.clientHeight))
      .toBeLessThanOrEqual(1)
    await expect
      .poll(() => panel.evaluate((element) => element.scrollWidth - element.clientWidth))
      .toBeLessThanOrEqual(1)
    const initial = await heading.boundingBox()
    expect(initial).not.toBeNull()
    const box = await transcript.boundingBox()
    if (!box || !initial) throw new Error("Workflow transcript bounds are missing")
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.wheel(0, 500)
    await expect.poll(() => transcript.evaluate((element) => element.scrollTop)).toBeGreaterThan(100)
    await expect.poll(() => panel.evaluate((element) => element.scrollTop)).toBe(0)
    await expect.poll(async () => Math.abs((await heading.boundingBox())!.y - initial.y)).toBeLessThanOrEqual(1)
    await expect(back).toBeInViewport({ ratio: 1 })
    await expect(heading).toBeInViewport({ ratio: 1 })
    await expect(transcript.locator("article").first()).toContainText(/Prompt|Agent/)
    await back.click()
    await expect(panel).toHaveAttribute("data-page", "phases")
    await expect(panel.locator('[data-agent-id="0"]')).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(panel).toHaveAttribute("data-page", "list")
    await page.keyboard.press("Escape")
    await expect(panel).toHaveCount(0)
    await expect(page).toHaveURL(href)
    await expect
      .poll(async () => Math.abs((await host.evaluate((element) => element.scrollTop)) - hostTop))
      .toBeLessThanOrEqual(1)
  })
}

test("Workflow native repeated tool IDs expand independently and copy their own assistant message", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  const { panel } = await open(page, false)
  const transcript = panel.locator(`.web-workflow-transcript[data-session-id="${childID}"]`)
  const messages = ["A", "B"].map((label) => transcript.locator(`[data-message-id="msg_0001_child_${label}"]`))
  const buttons = messages.map((message) => message.locator('[data-slot="collapsible-trigger"]').first())
  for (const reopened of [false, true]) {
    if (reopened) {
      await panel.getByRole("button", { name: "Navigate back", exact: true }).click()
      await page.keyboard.press("Escape")
      await page.keyboard.press("Escape")
      await expect(panel).toHaveCount(0)
      const composer = page.locator('[data-component="prompt-input"]')
      await composer.fill("/workflow")
      await composer.press("Enter")
      await panel.locator(`[data-run-id="${runID}"]`).click()
      await panel.locator('[data-agent-id="0"]').click()
    }
    await expect(buttons[0]!).toHaveAttribute("aria-expanded", "false")
    await expect(buttons[1]!).toHaveAttribute("aria-expanded", "false")
    await buttons[0]!.click()
    await expect(buttons[0]!).toHaveAttribute("aria-expanded", "true")
    await expect(buttons[1]!).toHaveAttribute("aria-expanded", "false")
    await expect(messages[0]!.locator('[data-component="tool-output"] pre')).toHaveText("File content A")
    await buttons[0]!.click()
    await buttons[1]!.click()
    await expect(buttons[0]!).toHaveAttribute("aria-expanded", "false")
    await expect(buttons[1]!).toHaveAttribute("aria-expanded", "true")
    await expect(messages[1]!.locator('[data-component="tool-output"] pre')).toHaveText("File content B")
    for (const [index, message] of messages.entries()) {
      const answer = message.locator('[data-component="text-part"]')
      await answer.hover()
      await answer.getByRole("button", { name: "Copy response", exact: true }).click()
      await expect
        .poll(() => page.evaluate(() => navigator.clipboard.readText()))
        .toBe(`Child answer ${index ? "B" : "A"}`)
    }
  }
  await expect(page).toHaveURL(href)
})

async function open(page: Page, long: boolean) {
  const child = { ...session(), id: childID, parentID: sessionID, title: "Inspect evidence" }
  const history: SessionMessage[] = [
    { id: "msg_0000_child_user", type: "user", text: "Read the evidence and report the result.", time: { created: 1 } },
    ...(long ? Array.from({ length: 40 }, (_, index) => String(index).padStart(2, "0")) : ["A", "B"]).map(
      (label, index): SessionMessage => ({
        id: `msg_0001_child_${label}`,
        type: "assistant",
        agent: "explore",
        model: { providerID: "stodex", id: "claude-opus-4-6" },
        time: { created: 2 + index * 2, completed: 3 + index * 2 },
        finish: "stop",
        content: [
          ...(!long
            ? [
                {
                  id: "call-0",
                  type: "tool" as const,
                  name: "read",
                  time: { created: 2 + index * 2, completed: 3 + index * 2 },
                  state: {
                    status: "completed" as const,
                    input: { path: `src/${label}.ts` },
                    structured: {},
                    content: [{ type: "text" as const, text: `File content ${label}` }],
                  },
                },
              ]
            : []),
          {
            id: "txt-0",
            type: "text",
            text: long
              ? `Evidence section ${label}.\n\n${"Read-only evidence remains available in the real child transcript. ".repeat(15)}`
              : `Child answer ${label}`,
          },
        ],
      }),
    ),
  ]
  await mockStodexServer(page, {
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    sessions: [session(), child],
    sessionStatus: {},
    pageMessages: (id) =>
      id === sessionID ? { items: historyMessages(12) } : { items: [], ...(long ? { cursor: "older-child" } : {}) },
  })
  await page.route(
    (url) => url.pathname === `/api/session/${childID}/message`,
    (route) => route.fulfill({ json: { data: history.toReversed(), cursor: {} } }),
  )
  await page.route(
    (url) => url.pathname.endsWith("/children"),
    (route) => route.fulfill({ json: [child] }),
  )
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
              runId: runID,
              hostSessionID: sessionID,
              workflowName: runID,
              description: "Inspect the current evidence without modifying project files.",
              status: "running",
              phases: [{ title: "review", status: "running" }],
              declaredPhases: ["review"],
              agentCount: 1,
              startedAt: 1700000000000,
              updatedAt: 1700000000000,
              agents: [
                {
                  id: 0,
                  sessionId: childID,
                  label: "Inspect evidence",
                  agentType: "explore",
                  phase: "review",
                  status: "running",
                },
              ],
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
  await page.addInitScript(() => {
    localStorage.setItem(
      "settings.v3",
      JSON.stringify({
        general: { newLayoutDesigns: true, shellToolPartsExpanded: false, editToolPartsExpanded: false },
      }),
    )
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
  })
  await page.goto(href)
  const host = page.locator(".scroll-view__viewport", { has: page.locator("[data-timeline-row]") })
  await expect(host).toBeVisible()
  const composer = page.locator('[data-component="prompt-input"]')
  await composer.fill("/workflow")
  const hostTop = await host.evaluate((element) => element.scrollTop)
  await composer.press("Enter")
  const panel = page.locator('[data-component="web-workflows"]')
  await panel.locator(`[data-run-id="${runID}"]`).click()
  await panel.locator('[data-agent-id="0"]').click()
  await expect(panel.locator(`[data-session-id="${childID}"] article`).first()).toBeVisible()
  return { panel, hostTop, host }
}
