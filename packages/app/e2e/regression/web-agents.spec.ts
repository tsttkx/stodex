import { expect, test, type Page } from "@playwright/test"
import type { AgentViewInfo } from "@stodex-ai/sdk/v2"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture, pageMessages } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"

const href = (id: string) => `/server/${base64Encode(fixture.serverKey)}/session/${id}`

async function setup(
  page: Page,
  options: { failStop?: boolean; failList?: boolean; backgroundCopy?: boolean; secondMain?: boolean } = {},
) {
  const item: AgentViewInfo = {
    sessionID: fixture.targetID,
    title: "Inventory integration reviewer",
    directory: fixture.directory,
    sourceDirectory: fixture.directory,
    status: "working",
    pinned: false,
    connected: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    preview: "Checking reservation invariants",
  }
  const requests: { method: string; path: string }[] = []
  await page.setViewportSize({ width: 1600, height: 1000 })
  await mockStodexServer(page, {
    sessions: [
      ...fixture.sessions.map((item) =>
        options.backgroundCopy !== false && item.id === fixture.targetID
          ? {
              ...item,
              metadata: {
                agentView: { background: true },
                copiedSession: { source: fixture.sourceID, complete: true },
              },
            }
          : item,
      ),
      ...(options.secondMain
        ? [{ ...fixture.sessions[0], id: "ses_agent_other_main", title: "Another independent main conversation" }]
        : []),
    ],
    directory: fixture.directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages,
  })
  await page.route(/\/api\/agent-view(?:\/[^?]*)?(?:\?.*)?$/, async (route) => {
    const path = new URL(route.request().url()).pathname
    requests.push({ method: route.request().method(), path })
    if (path === "/api/agent-view")
      return route.fulfill(
        options.failList ? { status: 503, json: { message: "Host unavailable" } } : { json: { data: [item] } },
      )
    if (path.endsWith("/stop")) {
      if (options.failStop) return route.fulfill({ status: 503, json: { message: "Owner unreachable" } })
      item.status = "stopped"
      return route.fulfill({ status: 204 })
    }
    if (path.endsWith("/peek"))
      return route.fulfill({ json: { data: { info: item, text: "Latest durable agent output" } } })
    return route.fulfill({ json: { data: item } })
  })
  await page.addInitScript(
    ({ server, id, secondMain }) =>
      localStorage.setItem(
        "stodex.window.browser.dat:tabs",
        JSON.stringify([
          { type: "session", server, sessionId: id },
          ...(secondMain ? [{ type: "session", server, sessionId: "ses_agent_other_main" }] : []),
        ]),
      ),
    { server: fixture.serverKey, id: fixture.sourceID, secondMain: options.secondMain },
  )
  await page.goto(href(fixture.sourceID))
  await page.locator(".web-rail").getByRole("button", { name: "Agents", exact: true }).click()
  return { item, requests }
}

test("Agent list opens the durable transcript and returns to the original main conversation", async ({ page }) => {
  const data = await setup(page)
  const row = page.locator(`[data-agent-job-id="${fixture.targetID}"]`)
  await expect(row).toContainText(data.item.title)
  await row.click()
  await expect(page).toHaveURL(new RegExp(`${fixture.targetID}$`))
  await expect.poll(() => data.requests.some((r) => r.path.endsWith("/status"))).toBe(true)
  await expect.poll(() => data.requests.some((r) => r.path.endsWith("/peek"))).toBe(true)
  await expect(row.locator(".web-agent-preview")).toHaveAttribute("title", "Latest durable agent output")
  await page.getByRole("button", { name: "Main conversation", exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`${fixture.sourceID}$`))
  expect(data.requests.filter((r) => r.method !== "GET")).toEqual([])
})

test("reopening a cached background conversation reads its new durable reply without an SSE event", async ({
  page,
}) => {
  await setup(page)
  const original = pageMessages(fixture.targetID, Number.MAX_SAFE_INTEGER).items
  const lastUser = original.findLast((item) => item.info.role === "user")!
  const lastAssistant = original.findLast((item) => item.info.role === "assistant")!
  const marker = "FORK_ONLY_completed_while_background"
  const added = [
    {
      info: { ...lastUser.info, id: "msg_background_new_user", time: { created: Date.now() } },
      parts: [
        {
          id: "prt_background_new_user",
          type: "text",
          text: "Inspect the completed background result",
          sessionID: fixture.targetID,
          messageID: "msg_background_new_user",
        },
      ],
    },
    {
      info: {
        ...lastAssistant.info,
        id: "msg_background_new_assistant",
        parentID: "msg_background_new_user",
        time: { created: Date.now() + 1, completed: Date.now() + 2 },
      },
      parts: [
        {
          id: "prt_background_new_assistant",
          type: "text",
          text: marker,
          sessionID: fixture.targetID,
          messageID: "msg_background_new_assistant",
        },
      ],
    },
  ]
  const backend = { completed: false }
  const heads: string[] = []
  await page.route(`**/session/${fixture.targetID}/message?*`, async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname.startsWith("/api/")) return route.fallback()
    const messages = backend.completed ? [...original, ...added] : original
    const before = url.searchParams.get("before")
    if (!before) heads.push(url.href)
    const end = before
      ? Math.max(
          0,
          messages.findIndex((item) => item.info.id === before),
        )
      : messages.length
    const start = Math.max(0, end - Number(url.searchParams.get("limit") ?? 2))
    await route.fulfill({
      json: messages.slice(start, end),
      headers: start ? { "x-next-cursor": messages[start].info.id } : {},
    })
  })
  const row = page.locator(`[data-agent-job-id="${fixture.targetID}"]`)
  await row.click()
  await expect(page).toHaveURL(new RegExp(`${fixture.targetID}$`))
  await expect.poll(() => heads.length).toBeGreaterThan(0)
  await expect(page.locator('[data-component="session-timeline"]')).toContainText(
    lastUser.parts.find((part) => part.type === "text")!.text!.slice(0, 40),
  )
  await expect(page.locator('[data-component="session-timeline"]')).not.toContainText(marker)
  await page.getByRole("button", { name: "Main conversation", exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`${fixture.sourceID}$`))
  backend.completed = true
  const previous = heads.length
  await row.click()
  await expect(page).toHaveURL(new RegExp(`${fixture.targetID}$`))
  await expect.poll(() => heads.length).toBeGreaterThan(previous)
  await expect(page.locator('[data-component="session-timeline"]')).toContainText(marker)
})

test("Refreshing a background fork restores Main conversation from persisted provenance", async ({ page }) => {
  await setup(page, { backgroundCopy: true })
  await page.locator(`[data-agent-job-id="${fixture.targetID}"]`).click()
  await expect(page).toHaveURL(new RegExp(`${fixture.targetID}$`))
  await page.reload()
  await page.locator(".web-rail").getByRole("button", { name: "Agents", exact: true }).click()
  await page.getByRole("button", { name: "Main conversation", exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`${fixture.sourceID}$`))
})

test("Switching main conversations on the same server updates the Agent return destination", async ({ page }) => {
  await setup(page, { secondMain: true })
  await expect(page.getByRole("button", { name: "Main conversation", exact: true })).toBeVisible()
  await page.locator(".web-rail").getByRole("button", { name: "Agents", exact: true }).click()
  await page.locator(`.web-session-list a[href="${href("ses_agent_other_main")}"]`).click()
  await expect(page).toHaveURL(new RegExp("ses_agent_other_main$"))
  await page.locator(".web-rail").getByRole("button", { name: "Agents", exact: true }).click()
  await page.getByRole("button", { name: "Main conversation", exact: true }).click()
  await expect(page).toHaveURL(new RegExp("ses_agent_other_main$"))
})

test("Agent search and Stop target only the chosen background session and confirm actual state", async ({ page }) => {
  const data = await setup(page)
  await page.getByRole("button", { name: "Search agents", exact: true }).click()
  const search = page.getByRole("textbox", { name: "Search agents" })
  await search.fill("missing agent")
  await expect(page.getByText("No matching agents", { exact: true })).toBeVisible()
  await search.fill("Inventory")
  const row = page.locator(`[data-agent-job-id="${fixture.targetID}"]`)
  await row.click({ button: "right" })
  await page.getByRole("menuitem", { name: "Stop", exact: true }).click()
  await expect(row).toHaveAttribute("data-agent-status", "stopped")
  expect(data.requests.filter((r) => r.method === "POST")).toEqual([
    { method: "POST", path: `/api/agent-view/${fixture.targetID}/stop` },
  ])
  await expect(page).toHaveURL(new RegExp(`${fixture.sourceID}$`))
})

test("Failed stop leaves the real running status intact and reports the error", async ({ page }) => {
  const data = await setup(page, { failStop: true })
  const row = page.locator(`[data-agent-job-id="${fixture.targetID}"]`)
  await row.getByRole("button", { name: "More actions" }).click()
  await page.getByRole("menuitem", { name: "Stop", exact: true }).click()
  await expect(page.locator(".web-agents [role=alert]")).toBeVisible()
  await expect(row).toHaveAttribute("data-agent-status", "working")
  expect(data.item.status).toBe("working")
})

test("Agent host failure is not displayed as an empty successful list", async ({ page }) => {
  await setup(page, { failList: true })
  await expect(page.locator(".web-agents [role=alert]")).toContainText("Could not load agents")
  await expect(page.getByText("No agents yet", { exact: true })).toHaveCount(0)
})
