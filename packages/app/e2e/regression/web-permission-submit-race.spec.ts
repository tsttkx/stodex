import { expect, test, type Page } from "@playwright/test"
import { base64Encode, checksum } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"

const href = (id: string) => `/server/${base64Encode(fixture.serverKey)}/session/${id}`
const editor = (page: Page) => page.locator('[data-component="prompt-input"]')
const original = "Keep this prompt in the original session while its permission save is pending."

async function setup(page: Page, fail = false, queued = false, planAgent = false) {
  const gate = Promise.withResolvers<void>()
  const saving = Promise.withResolvers<void>()
  const requests: { sessionID: string; operation: string; body: unknown }[] = []
  const creates: unknown[] = []
  const saved = { ...fixture.sessions[0]!, metadata: { permissionMode: "default" }, permission: [] }
  await mockStodexServer(page, {
    directory: fixture.directory,
    project: fixture.project,
    provider: fixture.provider,
    sessions: [saved, fixture.sessions[1]!],
    pageMessages: () => ({ items: [] }),
    sessionStatus: queued ? { [fixture.sourceID]: { type: "busy" } } : {},
  })
  if (planAgent) await page.route((url) => url.pathname === "/agent", route => route.fulfill({ json: [
    { name: "general", mode: "primary" }, { name: "plan", mode: "primary" },
  ] }))
  await page.route(
    (url) => url.pathname === `/session/${fixture.sourceID}`,
    async (route) => {
      if (route.request().method() === "GET") return route.fulfill({ json: saved })
      if (route.request().method() !== "PATCH") return route.fallback()
      saving.resolve()
      await gate.promise
      if (fail) return route.fulfill({ status: 503, json: { message: "Permission save failed for this regression" } })
      Object.assign(saved, route.request().postDataJSON())
      return route.fulfill({ json: saved })
    },
  )
  await page.route(
    (url) => /^\/api\/session\/[^/]+\/(model|agent|prompt)$/.test(url.pathname),
    async (route) => {
      const [, sessionID, operation] = new URL(route.request().url()).pathname.match(
        /^\/api\/session\/([^/]+)\/(model|agent|prompt)$/,
      )!
      requests.push({ sessionID, operation, body: route.request().postDataJSON() })
      if (planAgent && operation === "agent") Object.assign(saved, { agent: route.request().postDataJSON().agent })
      await route.fulfill({ json: { data: true } })
    },
  )
  await page.route(
    (url) => url.pathname === "/session",
    async (route) => {
      if (route.request().method() !== "POST") return route.fallback()
      creates.push(route.request().postDataJSON())
      await route.fulfill({ json: { ...fixture.sessions[0], id: "ses_unexpected_create" } })
    },
  )
  await page.addInitScript(
    ({ server, ids, queued, storage, directory, original }) => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem(
        "stodex.window.browser.dat:tabs",
        JSON.stringify(ids.map((sessionId) => ({ type: "session", server, sessionId }))),
      )
      if (queued) {
        for (const key of storage)
          localStorage.setItem(
            key,
            JSON.stringify({
              items: {
                [ids[0]]: [
                  {
                    id: "msg_saved_queue",
                    sessionID: ids[0],
                    sessionDirectory: directory,
                    prompt: [{ type: "text", content: original, start: 0, end: original.length }],
                    context: [],
                    agent: "build",
                    model: { providerID: "stodex", modelID: "claude-opus-4-6" },
                  },
                ],
              },
              paused: { [ids[0]]: true },
              failed: {},
              edit: {},
            }),
          )
      }
    },
    {
      server: fixture.serverKey,
      ids: [fixture.sourceID, fixture.targetID],
      queued,
      directory: fixture.directory,
      original,
      storage: [`${fixture.serverKey}\u0000${fixture.directory}`, fixture.directory].map(
        (key) =>
          `stodex.workspace.${key.slice(0, 12).replace(/[^a-zA-Z0-9._-]/g, "-")}.${checksum(key)}.dat:workspace:followup`,
      ),
    },
  )
  await page.goto(href(fixture.sourceID))
  if (!queued) await editor(page).fill(original)
  if (queued) {
    await expect(page.locator('[data-component="session-followup-dock"]')).toContainText(original)
    await expect(editor(page)).toHaveText("")
  }
  await page.locator('[data-action="prompt-permission"]').click()
  await page.getByRole("menuitemradio", { name: "plan mode on", exact: true }).click()
  await saving.promise
  await expect(page.locator('[data-action="prompt-permission"]')).toHaveAttribute("aria-busy", "true")
  if (queued) await page.getByRole("button", { name: "Send now", exact: true }).click()
  if (!queued) await page.locator('[data-action="prompt-submit"]').click()
  expect(requests).toEqual([])
  expect(creates).toEqual([])
  return {
    requests,
    creates,
    async release() {
      const response = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === `/session/${fixture.sourceID}` &&
          response.request().method() === "PATCH",
      )
      gate.resolve()
      await response
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    },
  }
}

for (const destination of ["session", "draft"] as const) {
  test(`a delayed permission save does not submit across navigation to another ${destination}`, async ({ page }) => {
    const state = await setup(page)
    if (destination === "session") {
      await page
        .locator(
          `[data-component="web-session-history"] a[data-action="history-session-select"][href="${href(fixture.targetID)}"]`,
        )
        .click()
      await expect(page).toHaveURL(href(fixture.targetID))
    }
    if (destination === "draft") {
      await page.locator(".web-sidebar-actions").getByRole("button", { name: "New session", exact: true }).click()
      await expect(page).toHaveURL(/\/new-session\?draftId=/)
    }
    const url = page.url()
    await editor(page).fill("Keep the newer destination draft intact.")
    await state.release()
    await expect(page).toHaveURL(url)
    await expect(editor(page)).toHaveText("Keep the newer destination draft intact.")
    expect(state.requests).toEqual([])
    expect(state.creates).toEqual([])
    await page
      .locator(
        `[data-component="web-session-history"] a[data-action="history-session-select"][href="${href(fixture.sourceID)}"]`,
      )
      .click()
    await expect(editor(page)).toHaveText(original)
    await expect(page.locator('[data-action="prompt-permission"]')).toContainText("plan mode on")
    expect(state.requests).toEqual([])
    expect(state.creates).toEqual([])
  })
}

test("a successful permission save sends the waiting prompt to its original session", async ({ page }) => {
  const state = await setup(page)
  await state.release()
  await expect.poll(() => state.requests.filter((request) => request.operation === "prompt")).toHaveLength(1)
  expect(state.requests.every((request) => request.sessionID === fixture.sourceID)).toBe(true)
  expect(state.requests.find((request) => request.operation === "prompt")?.body).toMatchObject({
    prompt: { text: original },
  })
  expect(state.creates).toEqual([])
  await expect(editor(page)).toHaveText("")
})

test("Web plan permission enters the CLI plan agent and the first send keeps it", async ({ page }) => {
  const state = await setup(page, false, false, true)
  await state.release()
  await expect.poll(() => state.requests.filter(request => request.operation === "prompt")).toHaveLength(1)
  expect(state.requests.filter(request => request.operation === "agent").map(request => request.body)).toEqual([
    { agent: "plan" }, { agent: "plan" },
  ])
  const trigger = page.locator('[data-action="prompt-permission"]')
  await trigger.click()
  await page.getByRole("menuitemradio", { name: "manual mode on", exact: true }).click()
  await expect(trigger).toContainText("manual mode on")
  await expect(trigger).not.toHaveAttribute("aria-busy", "true")
  expect(state.requests.filter(request => request.operation === "agent").at(-1)?.body).toEqual({ agent: "general" })
})

test("a failed permission save preserves the waiting prompt and sends nothing", async ({ page }) => {
  const state = await setup(page, true)
  await state.release()
  await expect(page.getByText("Could not save permission mode", { exact: true }).first()).toBeVisible()
  await expect(page.locator('[data-action="prompt-permission"]')).toBeEnabled()
  await expect(editor(page)).toHaveText(original)
  expect(state.requests).toEqual([])
  expect(state.creates).toEqual([])
})

test("a queued manual send waiting for permission save stays queued after switching sessions", async ({ page }) => {
  const state = await setup(page, false, true)
  await page
    .locator(
      `[data-component="web-session-history"] a[data-action="history-session-select"][href="${href(fixture.targetID)}"]`,
    )
    .click()
  await expect(page).toHaveURL(href(fixture.targetID))
  await editor(page).fill("Keep the second session draft while the first queue waits.")
  await state.release()
  await expect(editor(page)).toHaveText("Keep the second session draft while the first queue waits.")
  expect(state.requests).toEqual([])
  expect(state.creates).toEqual([])
  await page
    .locator(
      `[data-component="web-session-history"] a[data-action="history-session-select"][href="${href(fixture.sourceID)}"]`,
    )
    .click()
  const dock = page.locator('[data-component="session-followup-dock"]')
  await expect(dock).toContainText(original)
  await expect(dock.getByRole("button", { name: "Send now", exact: true })).toBeEnabled()
  await expect(editor(page)).toHaveText("")
  expect(state.requests).toEqual([])
  expect(state.creates).toEqual([])
})
