import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { session, sessionID } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"

const href = `/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`
async function setup(page: Page, tag?: string) {
  const current = session({
    metadata: {
      permissionMode: "plan",
      forkTranscript: { querySource: "agent:fork", messages: [{ id: "inherited", text: "must survive tag editing" }] },
      ...(tag ? { claudeTag: tag } : {}),
    },
  })
  const state = {
    current,
    writes: [] as Record<string, unknown>[],
    reads: 0,
    fail: false,
    hold: undefined as Promise<void> | undefined,
  }
  await mockStodexServer(page, {
    sessions: [current],
    directory: current.directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({ items: [] }),
  })
  await page.route(
    (url) => url.pathname === `/session/${sessionID}`,
    async (route) => {
      if (route.request().method() === "GET") {
        state.reads++
        if (state.hold) await state.hold
        return route
          .fulfill(
            state.fail ? { status: 503, json: { message: "Tag metadata unavailable" } } : { json: state.current },
          )
          .catch(() => undefined)
      }
      if (route.request().method() !== "PATCH") return route.fallback()
      const body: { metadata: Record<string, unknown> } = route.request().postDataJSON()
      state.writes.push(body.metadata)
      state.current.metadata = body.metadata
      await route.fulfill({ json: state.current })
    },
  )
  await page.addInitScript(() =>
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } })),
  )
  await page.goto(href)
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  return state
}
async function command(page: Page, text: string) {
  const input = page.locator('[data-component="prompt-input"]')
  await input.fill(text)
  await input.press("Enter")
}

test("Tag normalizes like CLI, preserves inherited metadata, persists on reload and is searchable in Resume", async ({
  page,
}) => {
  const state = await setup(page)
  const inherited = structuredClone(state.current.metadata?.forkTranscript)
  await command(page, "/tag Ｒｅｖｉｅｗ\u200b 项目")
  await expect.poll(() => state.writes.length).toBe(1)
  expect(state.writes[0]).toEqual({ permissionMode: "plan", forkTranscript: inherited, claudeTag: "Review 项目" })
  await expect(page.locator('[data-component="web-tag"]')).toHaveCount(0)
  await page.reload()
  await command(page, "/tag")
  await expect(page.locator('[data-component="web-tag"]')).toContainText("#Review 项目")
  await page.keyboard.press("Escape")
  await command(page, "/resume")
  const dialog = page.getByRole("dialog")
  await dialog.getByPlaceholder("Search sessions", { exact: true }).fill("Review 项目")
  await expect(dialog.getByText(/#Review 项目/)).toBeVisible()
  expect(state.writes).toHaveLength(1)
})

test("Repeating a tag requires confirmation and a changed tag cannot be accidentally removed", async ({ page }) => {
  const state = await setup(page, "release")
  await command(page, "/tag release")
  const dialog = page.locator('[data-component="web-tag"]')
  await expect(dialog.getByRole("button", { name: "Yes, remove tag" })).toBeVisible()
  expect(state.writes).toHaveLength(0)
  await dialog.getByRole("button", { name: "No, keep tag" }).click()
  expect(state.current.metadata?.claudeTag).toBe("release")
  await command(page, "/tag release")
  await expect(dialog.getByRole("button", { name: "Yes, remove tag" })).toBeVisible()
  state.current.metadata = { ...state.current.metadata, claudeTag: "other-window" }
  await dialog.getByRole("button", { name: "Yes, remove tag" }).click()
  await expect(dialog.getByRole("alert")).toContainText("The session tag changed")
  expect(state.writes).toHaveLength(0)
  await page.keyboard.press("Escape")
  await command(page, "/tag other-window")
  await dialog.getByRole("button", { name: "Yes, remove tag" }).click()
  await expect.poll(() => state.writes.length).toBe(1)
  expect(Object.hasOwn(state.writes[0]!, "claudeTag")).toBe(false)
  expect(state.writes[0]!.forkTranscript).toEqual({
    querySource: "agent:fork",
    messages: [{ id: "inherited", text: "must survive tag editing" }],
  })
})

test("Tag metadata read failure retains input and retries without clobbering the session", async ({ page }) => {
  const state = await setup(page)
  state.fail = true
  await command(page, "/tag retry-tag")
  const dialog = page.locator('[data-component="web-tag"]')
  await expect(dialog.getByRole("alert")).toContainText("Tag metadata unavailable")
  await expect(dialog.getByRole("textbox", { name: "Tag", exact: true })).toHaveValue("retry-tag")
  expect(state.writes).toHaveLength(0)
  state.fail = false
  await dialog.getByRole("button", { name: "Set tag" }).click()
  await expect.poll(() => state.writes.length).toBe(1)
  expect(state.current.metadata?.claudeTag).toBe("retry-tag")
})

test("Closing Tag while the authoritative metadata request is pending admits no delayed update", async ({ page }) => {
  const state = await setup(page)
  const gate = Promise.withResolvers<void>()
  state.hold = gate.promise
  const before = state.reads
  await command(page, "/tag cancelled-before-read")
  await expect.poll(() => state.reads).toBeGreaterThan(before)
  await expect(page.locator('[data-component="web-tag"]')).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(page.locator('[data-component="web-tag"]')).toHaveCount(0)
  state.hold = undefined
  gate.resolve()
  await command(page, "/tag")
  await expect(page.locator('[data-component="web-tag"]')).toContainText("No tag")
  expect(state.writes).toHaveLength(0)
})
