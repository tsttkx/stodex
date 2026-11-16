import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { session, sessionID } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"

async function setup(page: Page, held: "agent" | "provider" | "both", busy = false) {
  const catalog = Promise.withResolvers<void>()
  const requests: { path: string; body: unknown }[] = []
  await mockStodexServer(page, {
    sessions: [session()],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({ items: [] }),
    sessionStatus: { [sessionID]: { type: busy ? "busy" : "idle" } },
  })
  await page.route(/\/(?:agent|provider)(?:\?.*)?$/, async (route) => {
    const kind = new URL(route.request().url()).pathname.slice(1)
    if (held === "both" || kind === held) await catalog.promise
    await route.fallback()
  })
  await page.route(/\/api\/session\/[^/]+\/(?:agent|model|prompt|interrupt)(?:\?.*)?$/, async (route) => {
    requests.push({ path: new URL(route.request().url()).pathname, body: route.request().postDataJSON() })
    await route.fulfill({ status: 204 })
  })
  await page.route(/\/session\/[^/]+\/command(?:\?.*)?$/, async (route) => {
    requests.push({ path: new URL(route.request().url()).pathname, body: route.request().postDataJSON() })
    await route.fulfill({ json: {} })
  })
  await page.addInitScript((server) => {
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
  }, fixture.serverKey)
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  return { catalog, requests }
}

for (const held of ["agent", "provider"] as const) {
  for (const action of ["Send", "Enter"] as const) {
    test(`${action} preserves a draft until the initial ${held} catalog is available`, async ({ page }) => {
      const data = await setup(page, held)
      try {
        const editor = page.locator('[data-component="prompt-input"]')
        const send = page.locator('[data-action="prompt-submit"]')
        const text = `Keep this draft while ${held} initializes`
        await editor.fill(text)
        await expect(send).toBeDisabled()
        if (action === "Enter") {
          await editor.press("Enter")
          await expect(page.locator('.web-loading .web-loading-ring').first()).toBeVisible()
          await expect(page.getByText("Loading", { exact: true })).toHaveCount(0)
        }
        await expect(editor).toHaveText(text)
        await expect(page.getByText("Select an agent and model", { exact: true })).toHaveCount(0)
        expect(data.requests).toEqual([])
        data.catalog.resolve()
        await expect(send).toBeEnabled()
        await expect(editor).toHaveText(text)
        if (action === "Send") await send.click()
        if (action === "Enter") await editor.press("Enter")
        await expect.poll(() => data.requests.filter((request) => request.path.endsWith("/prompt")).length).toBe(1)
        expect(data.requests.find((request) => request.path.endsWith("/prompt"))?.body).toMatchObject({
          prompt: { text },
        })
        await expect(editor).toBeEmpty()
      } finally {
        data.catalog.resolve()
      }
    })
  }
}

for (const command of ["skill", "doctor", "reload-plugins"] as const) {
  test(`/${command} remains available while both initial catalogs are pending`, async ({ page }) => {
    const data = await setup(page, "both")
    try {
      const editor = page.locator('[data-component="prompt-input"]')
      await editor.fill(`/${command}`)
      await expect(page.locator('[data-action="prompt-submit"]')).toBeEnabled()
      if (command === "doctor") await editor.press("Enter")
      if (command !== "doctor") await page.locator('[data-action="prompt-submit"]').click()
      await expect.poll(() => data.requests.filter((request) => request.path.endsWith("/command")).length).toBe(1)
      expect(data.requests[0]?.body).toMatchObject({ command, runtime: "v2" })
      expect(data.requests.some((request) => /\/(prompt|model|agent)$/.test(request.path))).toBe(false)
      await expect(editor).toBeEmpty()
    } finally {
      data.catalog.resolve()
    }
  })
}

test("initial catalogs do not disable Stop for an already running session", async ({ page }) => {
  const data = await setup(page, "both", true)
  try {
    const stop = page.locator('[data-action="prompt-submit"]')
    await expect(stop).toHaveAttribute("aria-label", "Stop")
    await expect(stop).toBeEnabled()
    await stop.click()
    await expect.poll(() => data.requests.filter((request) => request.path.endsWith("/interrupt")).length).toBe(1)
    expect(data.requests.some((request) => request.path.endsWith("/prompt"))).toBe(false)
  } finally {
    data.catalog.resolve()
  }
})
