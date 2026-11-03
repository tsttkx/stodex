import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "./session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"
import { session, sessionID } from "../performance/timeline-stability/fixture"

const summary = "Keep exact constraints and source references. Pending: finish the requested verification."
const compact = {
  id: "msg_003",
  type: "compaction",
  reason: "manual",
  summary,
  recent: "",
  tokenEstimate: { before: 160000, after: 10000 },
  time: { created: 4 },
}

async function setup(page: Page, compacted = false) {
  const messages: unknown[] = [
    { id: "msg_001", type: "user", text: "Remember source findings", time: { created: 1 } },
    {
      id: "msg_002",
      type: "assistant",
      agent: "general",
      model: { providerID: "stodex", id: "claude-opus-4-6" },
      time: { created: 2, completed: 3 },
      content: [{ id: "text_002", type: "text", text: "Source findings remembered." }],
      finish: "stop",
      usageKnown: true,
      tokens: { input: 160000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    ...(compacted ? [compact] : []),
  ]
  const transport = await installSseTransport<unknown>(page, { server: fixture.serverKey })
  await mockStodexServer(page, {
    sessions: [session()],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({ items: [] }),
    sessionStatus: {},
  })
  await page.route(`**/api/session/${sessionID}/message?*`, (route) =>
    route.fulfill({ json: { data: messages.toReversed(), cursor: {} } }),
  )
  await page.route(`**/api/session/${sessionID}/model`, (route) => route.fulfill({ status: 204 }))
  await page.addInitScript(() => {
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
  })
  await page.goto(`/${base64Encode(session().directory)}/session/${sessionID}`)
  await expect(page.locator('[data-component="session-timeline"]')).toContainText("Source findings remembered.")
  await transport.waitForConnection()
  return {
    messages,
    transport,
    event(type: string, properties: Record<string, unknown> = {}) {
      return {
        directory: session().directory,
        payload: {
          type: `session.next.compaction.${type}`,
          properties: { sessionID, messageID: compact.id, timestamp: new Date().toISOString(), reason: "manual", ...properties },
        },
      }
    },
  }
}

test("completed compact shows the new estimate and a durable expandable summary after reload", async ({ page }) => {
  await setup(page, true)
  for (let index = 0; index < 2; index++) {
    const boundary = page.locator(".web-compaction-notice")
    await boundary.getByRole("button", { name: "View summary" }).click()
    await expect(page.locator('[data-component="compact-summary"]')).toContainText(summary)
    if (index === 0) await page.screenshot({ path: test.info().outputPath("compact-summary.png") })
    await page.keyboard.press("Escape")
    await page.getByRole("button", { name: "View context usage", exact: true }).hover()
    const tooltip = page.locator('[data-component="tooltip-v2"]').filter({ hasText: "Total Tokens" })
    await expect(tooltip.getByText("Usage", { exact: true }).locator("..")).toHaveText(/Usage≈ 5%/)
    await page.mouse.move(0, 0)
    if (index === 0) await page.reload()
  }
})

test("insufficient messages and upstream failures produce visible feedback without unhandled rejection", async ({
  page,
}) => {
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await setup(page, true)
  for (const message of ["Not enough messages to compact.", "Provider disconnected during compact"]) {
    await page.route(`**/api/session/${sessionID}/compact?*`, (route) =>
      route.fulfill({ status: 503, json: { _tag: "ServiceUnavailableError", service: "session.compact", message } }),
    )
    const response = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith("/compact"))
    const editor = page.locator('[data-component="prompt-input"]')
    await editor.fill("/compact")
    await editor.press("Enter")
    expect((await response).status()).toBe(503)
    await expect(page.getByText(message, { exact: false }).first()).toBeVisible()
    await expect(editor).toBeEmpty()
  }
  expect(errors).toEqual([])
})

test("focus reaches compact and duplicate commands do not dispatch prompts or a second request", async ({ page }) => {
  const state = await setup(page)
  const requests: string[] = []
  page.on("request", (request) => {
    if (request.method() === "POST") requests.push(request.url())
  })
  const gate = Promise.withResolvers<void>()
  await page.route(`**/api/session/${sessionID}/compact?*`, async (route) => {
    await state.transport.send(state.event("started"))
    await gate.promise
    await route.fulfill({ status: 204 })
  })
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill("/compact 保留所有约束 & source references")
  await editor.press("Enter")
  await expect(page.locator('[data-component="compact-progress"]')).toBeVisible()
  await state.transport.send(state.event("delta", { text: "Summary token stream" }))
  await expect(page.locator(".web-compact-count")).toContainText("5 tokens")
  await expect(page.locator(".web-compact-count")).not.toContainText("NaN")
  await editor.fill("/compact")
  await editor.press("Enter")
  await expect(editor).toBeEmpty()
  const calls = requests.filter((url) => new URL(url).pathname.endsWith("/compact"))
  expect(calls).toHaveLength(1)
  expect(new URL(calls[0]).searchParams.get("customInstructions")).toBe("保留所有约束 & source references")
  expect(requests.some((url) => /\/(submit|prompt)$/.test(new URL(url).pathname))).toBe(false)
  state.messages.push(compact)
  await state.transport.send(state.event("ended", { text: summary, recent: "", tokenEstimate: compact.tokenEstimate }))
  gate.resolve()
  await expect(page.locator('[data-component="compact-progress"]')).toHaveCount(0)
  await expect(page.locator(".web-compaction-notice")).toBeVisible()
})

test("instant completion survives a blocked main thread and paints full progress before dismissing", async ({
  page,
}) => {
  const state = await setup(page)
  await page.emulateMedia({ reducedMotion: "reduce" })
  // Observe real DOM frames, rather than inferring visibility from network timing.
  await page.evaluate(() => {
    const samples: Array<{ at: number; percent: string | null }> = []
    Object.assign(window, { compactFrames: samples })
    const frame = () => {
      const bar = document.querySelector('[data-component="compact-progress"] [role="progressbar"]')
      if (bar) samples.push({ at: performance.now(), percent: bar.getAttribute("aria-valuenow") })
      requestAnimationFrame(frame)
    }
    requestAnimationFrame(frame)
  })
  state.messages.push(compact)
  await state.transport.burst([
    state.event("started"),
    state.event("ended", { text: summary, recent: "", tokenEstimate: compact.tokenEstimate }),
  ])
  await expect(page.locator('[data-component="compact-progress"]')).toBeVisible()
  await page.evaluate(() => {
    const end = performance.now() + 1200
    while (performance.now() < end) {
      /* simulate terminal/browser stall */
    }
  })
  await expect(page.locator('[data-component="compact-progress"]')).toBeVisible()
  await expect(page.locator('[data-component="compact-progress"]')).toHaveCount(0)
  const samples = await page.evaluate(
    () => (window as unknown as { compactFrames: Array<{ at: number; percent: string | null }> }).compactFrames,
  )
  expect(samples.some((sample) => sample.percent === "0")).toBe(true)
  const full = samples.filter((sample) => sample.percent === "100")
  expect(full.length).toBeGreaterThan(2)
  expect(full.at(-1)!.at - full[0].at).toBeGreaterThanOrEqual(210)
  expect(samples.at(-1)!.at - samples[0].at).toBeGreaterThanOrEqual(1900)
})

test("HTTP completion recovers a lost end event from durable history", async ({ page }) => {
  const state = await setup(page)
  await page.route(`**/api/session/${sessionID}/compact?*`, async (route) => {
    await state.transport.send(
      state.event("started", { requestID: new URL(route.request().url()).searchParams.get("requestID") }),
    )
    await expect(page.locator('[data-component="compact-progress"]')).toBeVisible()
    state.messages.push(compact)
    await route.fulfill({ status: 204 })
  })
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill("/compact")
  await editor.press("Enter")
  await expect(page.locator(".web-compaction-notice")).toBeVisible()
  await expect(page.locator('[data-component="compact-progress"]')).toHaveCount(0)
})

test("failed live compaction leaves the previous context intact and exposes a dismissible error", async ({ page }) => {
  const state = await setup(page)
  await state.transport.send(state.event("started"))
  await state.transport.send(state.event("failed", { error: "Upstream stream interrupted", committed: false }))
  const progress = page.locator('[data-component="compact-progress"]')
  await expect(progress).toHaveAttribute("data-status", "failed")
  await expect(progress).toContainText("Upstream stream interrupted")
  await expect(page.locator(".web-compaction-notice")).toHaveCount(0)
  await progress.getByRole("button", { name: "Close" }).click()
  await expect(progress).toHaveCount(0)
  await expect(page.locator('[data-component="session-timeline"]')).toContainText("Source findings remembered.")
})
