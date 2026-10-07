import { expect, test, type Page } from "@playwright/test"
import type { SessionMessage, TeamListResponse } from "@stodex-ai/sdk/v2"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { session, sessionID } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"

const childID = "ses_teams_reader"
const otherID = "ses_teams_other_host"
const href = (id: string) => `/server/${base64Encode(fixture.serverKey)}/session/${id}`

async function setup(page: Page) {
  const teams: TeamListResponse = [
    {
      name: "inspect-source",
      description: "Read and inspect source files",
      createdAt: 1700000000000,
      leadAgentId: "lead",
      leadSessionID: sessionID,
      members: [
        {
          agentId: "lead",
          name: "leader",
          agentType: "general",
          sessionID,
          cwd: session().directory,
          joinedAt: 1700000000000,
          status: "active",
        },
        {
          agentId: "reader",
          name: "source-reader",
          agentType: "general",
          sessionID: childID,
          model: "stodex/claude-opus-4-6",
          cwd: session().directory,
          joinedAt: 1700000000001,
          status: "active",
        },
      ],
    },
    { name: "foreign-team", createdAt: 1700000000000, leadAgentId: "foreign", leadSessionID: otherID, members: [] },
  ]
  const state = { stops: [] as string[], prompts: [] as unknown[], lists: 0, failList: false, failStop: false }
  const messages: SessionMessage[] = [
    { id: "msg_teams_01", type: "user", text: "Read the source", time: { created: 1700000000000 } },
    {
      id: "msg_teams_02",
      type: "assistant",
      agent: "general",
      model: { providerID: "stodex", id: "claude-opus-4-6" },
      time: { created: 1700000000001, completed: 1700000000002 },
      finish: "stop",
      content: [
        { id: "prt_teams_01", type: "text", text: "Real child transcript loaded from its native session history." },
      ],
    },
  ]
  await mockStodexServer(page, {
    sessions: [
      session(),
      session({ id: childID, parentID: sessionID, title: "Source reader" }),
      session({ id: otherID, title: "Other host" }),
    ],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({ items: [] }),
  })
  await page.route(/\/teams(?:\?.*)?$/, (route) => {
    state.lists++
    return route.fulfill(
      state.failList ? { status: 503, json: { message: "Team snapshot unavailable" } } : { json: teams },
    )
  })
  await page.route(new RegExp(`/api/session/${childID}/message(?:\\?.*)?$`), (route) =>
    route.fulfill({ json: { data: messages.toReversed(), cursor: {} } }),
  )
  await page.route(/\/api\/session\/[^/]+\/interrupt(?:\?.*)?$/, (route) => {
    state.stops.push(new URL(route.request().url()).pathname.split("/")[3]!)
    if (state.failStop) return route.fulfill({ status: 503, json: { message: "Stop unavailable" } })
    teams[0]!.members[1]!.status = "stopped"
    return route.fulfill({ json: { cancelled: [] } })
  })
  await page.route(/\/api\/session\/[^/]+\/(?:agent|model)(?:\?.*)?$/, (route) => route.fulfill({ status: 204 }))
  await page.route(/\/api\/session\/[^/]+\/prompt(?:\?.*)?$/, (route) => {
    state.prompts.push(route.request().postDataJSON())
    return route.fulfill({ status: 204 })
  })
  await page.addInitScript(() =>
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } })),
  )
  await page.goto(href(sessionID))
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  return state
}

async function command(page: Page, text: string) {
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill(text)
  await editor.press("Enter")
}

test("Teams uses real host membership, nested transcript and Stop without changing the host route", async ({
  page,
}) => {
  const state = await setup(page)
  await command(page, "/teams")
  const dialog = page.locator('[data-component="web-teams"]')
  await expect(dialog.locator('[data-team-name="inspect-source"]')).toBeVisible()
  await expect(dialog.getByText("foreign-team")).toHaveCount(0)
  await dialog.locator('[data-team-name="inspect-source"]').click()
  await expect(dialog.locator('[data-team-member="lead"]')).toHaveCount(0)
  await dialog.getByRole("button", { name: /source-reader/ }).click()
  await expect(dialog.getByText("Real child transcript loaded from its native session history.")).toBeVisible()
  await expect(page).toHaveURL(new RegExp(`${sessionID}$`))
  await dialog.locator('[data-action="teams-back"]').click()
  await dialog.locator('[data-action="team-member-stop"]').click()
  await expect.poll(() => state.stops).toEqual([childID])
  await expect(dialog.getByText(/Stopped/)).toBeVisible()
  await expect(dialog.locator('[data-action="team-member-stop"]')).toHaveCount(0)
  await dialog.locator('[data-action="teams-back"]').click()
  await page.keyboard.press("Escape")
  await expect(dialog).toHaveCount(0)
  expect(state.prompts).toEqual([])
  await page.goto(href(otherID))
  await command(page, "/teams")
  await expect(dialog.locator('[data-team-name="foreign-team"]')).toBeVisible()
  await expect(dialog.locator('[data-team-name="inspect-source"]')).toHaveCount(0)
})

test("Teams keeps failed snapshots and Stop visible and retryable", async ({ page }) => {
  const state = await setup(page)
  state.failList = true
  await command(page, "/teams")
  const dialog = page.locator('[data-component="web-teams"]')
  await expect(dialog.getByRole("alert")).toContainText("Team snapshot unavailable")
  state.failList = false
  await dialog.getByRole("button", { name: "Retry", exact: true }).click()
  await dialog.locator('[data-team-name="inspect-source"]').click()
  state.failStop = true
  await dialog.locator('[data-action="team-member-stop"]').click()
  await expect(dialog.getByRole("alert")).toContainText("Stop unavailable")
  await expect(dialog.locator('[data-action="team-member-stop"]')).toBeEnabled()
  state.failStop = false
  await dialog.locator('[data-action="team-member-stop"]').click()
  await expect(dialog.locator('[data-action="team-member-stop"]')).toHaveCount(0)
  expect(state.stops).toEqual([childID, childID])
})

for (const action of ["Enter", "Send"] as const)
  test(`/subtask ${action} admits the explicit CLI fork payload exactly once`, async ({ page }) => {
    const state = await setup(page)
    const editor = page.locator('[data-component="prompt-input"]')
    await editor.fill("/subtask Inspect two source files without editing")
    if (action === "Enter") await editor.press("Enter")
    if (action === "Send") await page.locator('[data-action="prompt-submit"]').click()
    await expect.poll(() => state.prompts.length).toBe(1)
    expect(state.prompts[0]).toMatchObject({
      id: expect.stringMatching(/^msg_/),
      prompt: {
        text: "/subtask Inspect two source files without editing",
        execution: { interactive: true },
        subtask: {
          agent: "fork",
          description: "Inspect two source files without editing",
          prompt: "Inspect two source files without editing",
          command: "subtask",
        },
      },
    })
  })

test("empty /subtask keeps the draft and admits no model input", async ({ page }) => {
  const state = await setup(page)
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill("/subtask")
  await page.locator('[data-action="prompt-submit"]').click()
  await expect(page.getByText("Usage: /subtask <task>", { exact: true })).toBeVisible()
  await expect(editor).toHaveText("/subtask")
  expect(state.prompts).toEqual([])
})

test("a failed model selection does not silently admit /subtask under the wrong model", async ({ page }) => {
  const state = await setup(page)
  await page.route(/\/api\/session\/[^/]+\/model(?:\?.*)?$/, (route) =>
    route.fulfill({ status: 503, json: { message: "Selected model unavailable" } }),
  )
  await command(page, "/subtask Inspect the selected model boundary")
  await expect(page.getByText("Selected model unavailable", { exact: false })).toBeVisible()
  expect(state.prompts).toEqual([])
})
