import { test, expect } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { assistantMessage, historyMessages, session, sessionID, setupTimeline, userMessage } from "../performance/timeline-stability/fixture"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"

test("older prompts appear before any scroll and navigate across multiple unmounted history pages", async ({ page }) => {
  const messages = historyMessages(36)
  for (const [index, entry] of messages.entries()) {
    if (entry.info.role === "user" && entry.parts[0]?.type === "text") entry.parts[0].text = `Question ${index / 2 + 1}`
  }
  const gate = Promise.withResolvers<void>()
  const transcriptPages: string[] = []
  await mockStodexServer(page, {
    sessions: [session()], directory: session().directory, provider: fixture.provider, project: fixture.project,
    beforeMessagesResponse: async ({ before }) => { if (before) await gate.promise },
    pageMessages: (_session, limit, before) => {
      if (before && limit === 200) transcriptPages.push(before)
      if (!before) return { items: messages.slice(44), cursor: "middle" }
      if (before === "middle") return { items: messages.slice(12, 44), cursor: "oldest" }
      return { items: messages.slice(0, 12) }
    },
  })
  await page.setViewportSize({ width: 1700, height: 940 })
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
  const rail = page.locator(".web-prompt-rail")
  const earliest = rail.locator(`[data-prompt-id="${messages[0].info.id}"]`)
  const latest = viewport.getByText("Question 36", { exact: true })
  let position: number
  try {
    await expect(latest).toBeInViewport()
    await expect(rail.getByRole("button")).toHaveCount(14)
    position = (await latest.boundingBox())!.y
  } finally {
    gate.resolve()
  }
  await expect(rail.getByRole("button")).toHaveCount(36)
  await expect(viewport.getByText("Question 1", { exact: true })).toHaveCount(0)
  expect(transcriptPages).toEqual([])
  expect((await latest.boundingBox())!.y).toBeCloseTo(position, 0)
  await earliest.hover()
  await expect(page.locator(".web-prompt-preview strong")).toHaveText("Question 1")
  await expect(page.locator(".web-prompt-excerpt")).toContainText("Historical response 0.")
  await expect(page.locator('[data-slot="session-history-loading"]')).toHaveCount(0)
  await earliest.click()
  await expect(page).toHaveURL(/#message-msg_00000_history_a_user$/)
  await expect.poll(() => transcriptPages).toEqual(["middle", "oldest"])
  await expect(viewport.getByText("Question 1", { exact: true })).toBeInViewport()
  await expect(rail.getByRole("button")).toHaveCount(36)
})

test("native history merges overlapping prompts and omits hidden inputs and reverted turns", async ({ page }) => {
  const messages = historyMessages(12)
  const earliest = messages[0].info
  const reverted = "msg_test_reverted"
  await mockStodexServer(page, {
    sessions: [{ ...session(), revert: { messageID: reverted, messageIDs: [reverted] } }],
    directory: session().directory, provider: fixture.provider, project: fixture.project,
    pageMessages: () => ({ items: messages.slice(2) }),
  })
  await page.route(url => url.pathname === `/api/session/${sessionID}/message`, route => {
    const older = new URL(route.request().url()).searchParams.has("cursor")
    const overlap = [messages[4].info, messages[2].info].map(info => ({
      id: info.id, type: "user", time: info.time, text: "Native prompt",
    }))
    return route.fulfill({ json: older ? { data: [
      { id: reverted, type: "user", text: "Reverted prompt", time: earliest.time },
      { id: "hidden", type: "system", text: "Internal context", time: earliest.time },
      { id: earliest.id, type: "user", text: "Earliest native input", time: earliest.time },
    ], cursor: {} } : { data: overlap, cursor: { next: "older-native" } } })
  })
  await page.setViewportSize({ width: 1700, height: 940 })
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  const rail = page.locator(".web-prompt-rail")
  const first = rail.locator(`[data-prompt-id="${earliest.id}"]`)
  await expect(rail.getByRole("button")).toHaveCount(12)
  await first.hover()
  await expect(page.locator(".web-prompt-preview strong")).toHaveText("Earliest native input")
  await first.click()
  await expect(page.locator('[data-slot="user-message-text"]').filter({ hasText: "Earliest native input" })).toBeInViewport()
  await expect(rail.getByRole("button")).toHaveCount(12)
})

test("switching conversations discards an unfinished historical index", async ({ page }) => {
  const other = session({ id: "ses_next_index", title: "Next conversation" })
  const messages = historyMessages(24)
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const aborted = page.waitForEvent("requestfailed", request =>
    new URL(request.url()).pathname === `/session/${sessionID}/message` && new URL(request.url()).searchParams.has("before"))
  await mockStodexServer(page, {
    sessions: [session(), other], directory: session().directory, provider: fixture.provider, project: fixture.project,
    beforeMessagesResponse: async ({ before }) => {
      if (!before) return
      started.resolve()
      await release.promise
    },
    pageMessages: (id, _limit, before) => {
      if (id === other.id) return { items: [userMessage(), assistantMessage()].map(item => ({
        info: { ...item.info, sessionID: id }, parts: item.parts.map(part => ({ ...part, sessionID: id })),
      })) }
      return before ? { items: messages.slice(0, 12) } : { items: messages.slice(12), cursor: "older" }
    },
  })
  await page.setViewportSize({ width: 1700, height: 940 })
  try {
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
    await started.promise
    await page.locator(`[data-session-id="${other.id}"]`).first().click()
    await expect(page).toHaveURL(/ses_next_index$/)
    release.resolve()
    await aborted
    await expect(page.locator(".web-prompt-rail button")).toHaveCount(1)
  } finally {
    release.resolve()
  }
})

test("prompt ticks expand by proximity, preview the matching turn, persist bookmarks and navigate", async ({
  page,
}) => {
  const messages = historyMessages(8)
  messages.forEach((entry, i) => {
    const part = entry.parts[0]
    if (entry.info.role === "user" && part?.type === "text") part.text = `Question ${i / 2 + 1}`
    if (i === 7 && part?.type === "text") part.text = '**Historical response 3.**\n\n<svg width="300" height="300"><path d="M0 0h300v300Z"/></svg>\n\n`Finished`.'
  })
  await setupTimeline(page, { messages, viewport: { width: 1700, height: 940 }, settings: { newLayoutDesigns: true } })
  const rail = page.getByRole("navigation", { name: "User messages" })
  const ticks = rail.getByRole("button")
  await expect(ticks).toHaveCount(8)
  const widths = () =>
    ticks.evaluateAll((nodes) => nodes.map((el) => Math.round(el.querySelector("i")!.getBoundingClientRect().width)))
  await expect.poll(widths).toEqual(Array(8).fill(6))
  await ticks.nth(3).hover()
  await expect.poll(widths).toEqual([10, 14, 20, 26, 20, 14, 10, 6])
  const preview = page.locator(".web-prompt-preview")
  await expect(preview.locator("strong")).toHaveText("Question 4")
  await expect(preview).toContainText("Historical response 3.")
  await expect(preview.locator(".web-prompt-excerpt")).toHaveText("Historical response 3. Finished.")
  await expect(preview.locator(".web-prompt-excerpt *")).toHaveCount(0)
  expect((await preview.boundingBox())!.width).toBe(320)
  await preview.getByRole("button", { name: "Bookmark turn" }).click()
  await expect(ticks.nth(3)).toHaveAttribute("data-bookmark", /.*/)
  await ticks.nth(1).click()
  await expect(page).toHaveURL(/#message-msg_00001_history_a_user$/)
  await expect(page.getByText("Question 2", { exact: true }).first()).toBeInViewport()
  await page.reload()
  await expect(ticks.nth(3)).toHaveAttribute("data-bookmark", /.*/)
  await page.setViewportSize({ width: 800, height: 760 })
  await expect(rail).toBeHidden()
})

test("long prompt indexes keep a bounded number of ticks while scrolling and scrubbing", async ({ page }) => {
  await setupTimeline(page, {
    messages: historyMessages(400),
    viewport: { width: 1700, height: 940 },
    settings: { newLayoutDesigns: true },
  })
  const rail = page.getByRole("navigation", { name: "User messages" })
  const ticks = rail.getByRole("button")
  const last = rail.getByRole("button", { name: "Jump to user message 400", exact: true })
  await expect(last).toBeInViewport()
  expect(await ticks.count()).toBeLessThanOrEqual(72)
  const box = (await rail.boundingBox())!
  const x = box.x + 8
  const y = box.y + Math.floor(box.height / 2)
  await page.mouse.move(x, y)
  await page.mouse.wheel(0, -1400)
  await expect(last).toHaveCount(0)
  const first = ticks.first()
  await expect(first).toHaveAttribute("data-prompt-id", /msg_00[12]/)
  await page.mouse.move(x, y + 10)
  await page.mouse.down()
  await page.mouse.move(x, y + 40, { steps: 3 })
  await page.mouse.up()
  const selected = rail.locator("[data-preview]")
  await expect(selected).toHaveCount(1)
  const id = await selected.getAttribute("data-prompt-id")
  await expect(page).toHaveURL(new RegExp(`#message-${id}$`))
  expect(await ticks.count()).toBeLessThanOrEqual(72)
})
