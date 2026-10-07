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
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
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
    await dialog.getByRole("button", { name: "Models", exact: true }).click()
    const luna = dialog.getByRole("row").filter({ has: page.getByRole("cell", { name: "luna", exact: true }) })
    await expect(luna.getByRole("cell")).toHaveText(["luna", "40", "10", "3", "2", "$0.4000"])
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
  await expect(dialog.locator("dl")).toBeVisible()
  await expect(dialog.getByRole("alert")).toHaveCount(0)
  expect(state.writes.filter((path) => !path.endsWith("/runtime/open"))).toEqual([])
})

test("stats keeps the native projection when a later legacy page repeats the same message ID", async ({ page }) => {
  const state = await setup(page)
  state.legacyDuplicateOlder = true
  const dialog = await open(page)
  await dialog.getByRole("button", { name: "All time", exact: true }).click()
  await dialog.getByRole("button", { name: "Models", exact: true }).click()
  const luna = dialog.getByRole("row").filter({ has: page.getByRole("cell", { name: "luna", exact: true }) })
  await expect(luna.getByRole("cell")).toHaveText(["luna", "40", "10", "3", "2", "$0.4000"])
  const legacy = dialog
    .getByRole("row")
    .filter({ has: page.getByRole("cell", { name: "claude-opus-4-6", exact: true }) })
  // Only the archived legacy assistant counts; its stale native duplicate does not.
  await expect(legacy.getByRole("cell")).toHaveText(["claude-opus-4-6", "100", "200", "0", "0", "$0.0100"])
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
  await expect(dialog.getByRole("button", { name: "Models", exact: true })).toHaveCount(0)
  state.failHistory = false
  await dialog.getByRole("button", { name: "Retry", exact: true }).click()
  await expect(dialog.locator("dl")).toBeVisible()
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
    await expect(reopened.locator("dl")).toBeVisible()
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
