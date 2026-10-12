import { expect, test, type Locator, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import type { SessionMessage } from "@stodex-ai/sdk/v2/client"
import { historyMessages, project, session, sessionID, directory } from "../performance/timeline-stability/fixture"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"

for (const restore of ["zero viewport", "clear native metrics"] as const) {
  test(`saved conversation remains painted after ${restore}, resizing and history navigation`, async ({
    page,
  }, info) => {
    const messages = historyMessages(7)
    const other = session({ id: "ses_viewport_other", title: "Another saved conversation" })
    await mockStodexServer(page, {
      directory,
      project: project(),
      provider: fixture.provider,
      sessions: [session(), other],
      sessionStatus: {},
      pageMessages: (id) => ({
        items: messages.map((message) => ({
          info: { ...message.info, sessionID: id },
          parts: message.parts.map((part) => ({ ...part, sessionID: id })),
        })),
      }),
    })
    await page.addInitScript(() => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
    })
    await page.setViewportSize({ width: 1280, height: 900 })
    const href = (id: string) => `/server/${base64Encode(fixture.serverKey)}/session/${id}`
    await page.goto(href(sessionID))
    const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport').first()
    await expect(viewport).toBeVisible()
    await expect.poll(async () => (await sample(viewport)).visible.length).toBeGreaterThan(0)
    await expect.poll(async () => (await sample(viewport)).bottomGap).toBeLessThanOrEqual(2)
    const evidence = [{ phase: "initial", frames: await frames(viewport) }]
    const cdp = await page.context().newCDPSession(page)
    try {
      if (restore === "zero viewport") await page.setViewportSize({ width: 0, height: 0 })
      if (restore === "clear native metrics") await cdp.send("Emulation.clearDeviceMetricsOverride")
      evidence.push({ phase: restore, frames: await frames(viewport) })
      for (const size of [
        { width: 1280, height: 593 },
        { width: 1280, height: 900 },
        { width: 1036, height: 566 },
      ]) {
        await page.setViewportSize(size)
        const observed = await frames(viewport)
        evidence.push({ phase: `restore-${size.width}x${size.height}`, frames: observed })
        expect(observed.every((frame) => frame.height > 0 && frame.visible.length > 0)).toBe(true)
      }
      // A real wheel gesture leaves follow mode. Height-only changes must keep
      // the same visible message anchored without a second gesture to heal it.
      await page.setViewportSize({ width: 1280, height: 900 })
      await viewport.hover()
      await page.mouse.wheel(0, -320)
      await expect.poll(async () => (await sample(viewport)).bottomGap).toBeGreaterThan(100)
      const before = await sample(viewport)
      const anchor = before.visible.find((row) => row.top >= 0)
      expect(anchor).toBeDefined()
      await page.setViewportSize({ width: 1280, height: 593 })
      const manual = await frames(viewport)
      evidence.push({ phase: "manual-anchor-height-resize", frames: manual })
      expect(manual.every((frame) => frame.visible.length > 0)).toBe(true)
      const after = manual.at(-1)!.visible.find((row) => row.key === anchor!.key)
      expect(after).toBeDefined()
      expect(Math.abs(after!.top - anchor!.top)).toBeLessThanOrEqual(1)
      await select(page, href(other.id))
      await expect(page).toHaveURL(href(other.id))
      await expect.poll(async () => (await sample(viewport)).visible.length).toBeGreaterThan(0)
      await select(page, href(sessionID))
      await expect(page).toHaveURL(href(sessionID))
      const returned = await frames(viewport)
      evidence.push({ phase: "return-to-saved-conversation", frames: returned })
      expect(returned.every((frame) => frame.visible.length > 0)).toBe(true)
    } finally {
      await info.attach("viewport-range-frames", { body: JSON.stringify(evidence), contentType: "application/json" })
      await cdp.detach()
    }
  })
}

test("cached native history with a long final answer stays painted through rapid native window restoration", async ({
  page,
}, info) => {
  const current = session()
  const other = session({
    id: "ses_viewport_native_other",
    title: "Other directory history",
    directory: "C:/Stodex/ViewportOther",
  })
  const longAnswer = `## 可复制的交付说明\n\n\`\`\`text\n${Array.from({ length: 52 }, (_, index) => `步骤 ${index + 1}：保留正文与历史会话归属。`).join("\n")}\n\`\`\`\n\nVIEWPORT_FINAL_COMPLETE`
  const history: SessionMessage[] = [
    ...Array.from({ length: 6 }, (_, index): SessionMessage[] => [
      { type: "user", id: `msg_${index}_a_user`, text: `继续任务 ${index + 1}`, time: { created: index * 10 + 1 } },
      {
        type: "assistant",
        id: `msg_${index}_b_assistant`,
        agent: "general",
        model: { providerID: "stodex", id: "claude-opus-4-6" },
        time: { created: index * 10 + 2, completed: index * 10 + 3 },
        finish: "stop",
        ...(index === 5 ? { error: { type: "unknown" as const, message: "Previous provider attempt failed" } } : {}),
        content: index === 5 ? [] : [{ type: "text", id: "txt-0", text: `已检查 ${index + 1}。` }],
      },
    ]).flat(),
    {
      type: "assistant",
      id: "msg_9_final",
      agent: "general",
      model: { providerID: "stodex", id: "claude-opus-4-6" },
      time: { created: 70, completed: 80 },
      finish: "stop",
      content: [
        { type: "reasoning", id: "reasoning-0", text: "Organize the completed response." },
        { type: "text", id: "txt-0", text: longAnswer },
      ],
    },
  ]
  await mockStodexServer(page, {
    directory,
    project: project(),
    provider: fixture.provider,
    sessions: [current, other],
    sessionStatus: {},
    pageMessages: () => ({ items: [] }),
  })
  await page.route(
    (url) => /^\/api\/session\/[^/]+\/message$/.test(url.pathname),
    (route) =>
      route.fulfill({
        json: {
          data: new URL(route.request().url()).pathname.includes(other.id)
            ? [{ type: "user", id: "msg_peer", text: "Other saved history", time: { created: 1 } }]
            : [...history].reverse(),
          cursor: {},
        },
      }),
  )
  await page.addInitScript(() => {
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
  })
  await page.setViewportSize({ width: 1280, height: 900 })
  const href = (id: string) => `/server/${base64Encode(fixture.serverKey)}/session/${id}`
  await page.goto(href(current.id))
  const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport').first()
  await expect(page.getByText("VIEWPORT_FINAL_COMPLETE", { exact: true })).toBeVisible()
  const longBody = page
    .locator('[data-component="text-part"] [data-slot="text-part-body"]')
    .filter({ hasText: "VIEWPORT_FINAL_COMPLETE" })
  expect((await longBody.boundingBox())!.height).toBeGreaterThan(1000)
  const cdp = await page.context().newCDPSession(page)
  const window = await cdp.send("Browser.getWindowForTarget")
  const evidence = [{ phase: "native-initial-long-answer", frames: await frames(viewport) }]
  try {
    await select(page, href(other.id))
    await expect(viewport).toContainText("Other saved history")
    await cdp.send("Browser.setWindowBounds", {
      windowId: window.windowId,
      bounds: { width: 1280, height: 680, windowState: "normal" },
    })
    await select(page, href(current.id))
    await cdp.send("Emulation.clearDeviceMetricsOverride")
    await page.setViewportSize({ width: 1280, height: 900 })
    await page.setViewportSize({ width: 0, height: 0 })
    evidence.push({ phase: "rapid-native-restore", frames: await frames(viewport) })
    await page.setViewportSize({ width: 1280, height: 593 })
    const restored = await frames(viewport)
    evidence.push({ phase: "cached-long-answer-593", frames: restored })
    expect(restored.every((frame) => frame.height > 0 && frame.visible.length > 0)).toBe(true)
    await expect(longBody).toContainText("VIEWPORT_FINAL_COMPLETE")
    // Keep checking without wheel input: the reported failure only healed after
    // scrolling, so a test must not accidentally repair it before inspection.
    const settled = await frames(viewport)
    evidence.push({ phase: "without-healing-scroll", frames: settled })
    expect(settled.every((frame) => frame.visible.length > 0)).toBe(true)
  } finally {
    await info.attach("viewport-range-frames", { body: JSON.stringify(evidence), contentType: "application/json" })
    await cdp.send("Browser.setWindowBounds", { windowId: window.windowId, bounds: window.bounds })
    await cdp.detach()
  }
})

async function select(page: Page, href: string) {
  const history = page.locator(`[data-component="web-session-history"] a[href="${href}"]`)
  if (!(await history.isVisible())) await page.getByRole("button", { name: "Toggle menu", exact: true }).click()
  await history.click()
}

function sample(viewport: Locator) {
  return viewport.evaluate((element) => {
    const view = element.getBoundingClientRect()
    const rows = [
      ...element.querySelectorAll<HTMLElement>("[data-timeline-key] [data-message-id][data-timeline-row]"),
    ].map((row) => {
      const rect = row.getBoundingClientRect()
      return {
        key: row.closest<HTMLElement>("[data-timeline-key]")!.dataset.timelineKey!,
        top: rect.top - view.top,
        bottom: rect.bottom - view.top,
        height: rect.height,
      }
    })
    return {
      inner: { width: innerWidth, height: innerHeight },
      outer: { width: outerWidth, height: outerHeight },
      height: view.height,
      scrollTop: element.scrollTop,
      scrollHeight: element.scrollHeight,
      bottomGap: element.scrollHeight - element.clientHeight - element.scrollTop,
      rows,
      visible: rows.filter((row) => row.height > 0 && row.bottom > 0 && row.top < view.height),
    }
  })
}

async function frames(viewport: Locator) {
  const result: Awaited<ReturnType<typeof sample>>[] = []
  for (let index = 0; index < 12; index++) {
    await viewport.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))
    result.push(await sample(viewport))
  }
  return result
}
