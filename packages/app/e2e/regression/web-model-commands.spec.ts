import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { session, sessionID } from "../performance/timeline-stability/fixture"

const alternateID = "ses_model_other"
const href = (id: string) => `/server/${base64Encode(fixture.serverKey)}/session/${id}`
const model = { id: "luna", name: "Local Luna", limit: { context: 200_000 }, variants: { low: {}, high: {} } }

async function setup(page: Page, hold?: Promise<void>, busy = true) {
  const choices: { sessionID: string; model: { providerID: string; id: string; variant?: string }; directory: string }[] = []
  const writes: string[] = []
  const prompts: { sessionID: string; body: unknown }[] = []
  const original = session()
  const other = session({ id: alternateID, title: "Other model conversation" })
  await mockStodexServer(page, {
    sessions: [original, other], directory: original.directory, project: fixture.project,
    provider: {
      all: [...fixture.provider.all, { id: "local", name: "Local", models: { luna: model } }],
      connected: ["stodex", "local"], default: { stodex: "claude-opus-4-6", local: "luna" },
    },
    pageMessages: () => ({ items: [] }),
    sessionStatus: { [sessionID]: { type: busy ? "busy" : "idle" }, [alternateID]: { type: "idle" } },
  })
  await page.route(/\/config(?:\?.*)?$/, (route) => route.fulfill({ json: { model: "stodex/claude-opus-4-6" } }))
  await page.route(/\/api\/session\/[^/]+\/agent(?:\?.*)?$/, (route) => route.fulfill({ status: 204 }))
  await page.route(/\/api\/session\/[^/]+\/prompt(?:\?.*)?$/, async (route) => {
    prompts.push({ sessionID: new URL(route.request().url()).pathname.split("/")[3]!, body: route.request().postDataJSON() })
    await route.fulfill({ status: 204 })
  })
  await page.route(/\/api\/session\/[^/]+\/model(?:\?.*)?$/, async (route) => {
    const path = new URL(route.request().url()).pathname
    const entry = {
      sessionID: path.split("/")[3]!, model: route.request().postDataJSON().model,
      directory: decodeURIComponent(route.request().headers()["x-stodex-directory"] ?? ""),
    }
    choices.push(entry)
    if (hold && choices.length === 1) await hold
    if (entry.sessionID === sessionID) original.model = entry.model
    if (entry.sessionID === alternateID) other.model = entry.model
    await route.fulfill({ status: 204 })
  })
  page.on("request", (request) => {
    if (["POST", "PUT", "PATCH", "DELETE"].includes(request.method())) writes.push(new URL(request.url()).pathname)
  })
  await page.addInitScript(() => localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } })))
  await page.goto(href(sessionID))
  await expect(page.getByRole("button", { name: "Claude Opus 4.6", exact: true })).toBeVisible()
  return { choices, writes, prompts }
}

async function submit(page: Page, value: string, action: "Send" | "Enter") {
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill(value)
  await expect(editor).toHaveText(value)
  if (action === "Send") await page.locator('[data-action="prompt-submit"]').click()
  if (action === "Enter") await editor.press("Enter")
}

for (const action of ["Send", "Enter"] as const) {
  test(`model arguments through ${action} use the real selection boundary, aliases and configured default`, async ({ page }) => {
    const state = await setup(page)
    for (const [index, value] of ["/model local/luna", "/models luna", "/model LOCAL LUNA", "/models default"].entries()) {
      await submit(page, value, action)
      await expect.poll(() => state.choices.length).toBe(index + 1)
      await expect(page.getByRole("button", { name: index === 3 ? "Claude Opus 4.6" : "Local Luna", exact: true })).toBeVisible()
    }
    expect(state.choices.map((entry) => [entry.sessionID, entry.model.providerID, entry.model.id, entry.directory])).toEqual([
      ...Array.from({ length: 3 }, () => [sessionID, "local", "luna", session().directory]),
      [sessionID, "stodex", "claude-opus-4-6", session().directory],
    ])
    expect(state.writes.some((path) => /\/(prompt|prompt_async|interrupt|command|config)$/.test(path))).toBe(false)
  })

  test(`/models through ${action} opens the existing picker and unknown arguments never become prompts`, async ({ page }) => {
    const state = await setup(page)
    await submit(page, "/models", action)
    await expect(page.getByRole("dialog")).toBeVisible()
    await expect(page.getByRole("dialog")).toContainText("Local Luna")
    await page.keyboard.press("Escape")
    await submit(page, "/models not-a-real-model", action)
    await expect(page.getByText("Model 'not-a-real-model' is not available", { exact: true })).toBeVisible()
    await expect(page.locator('[data-component="prompt-input"]')).toHaveText("/models not-a-real-model")
    expect(state.choices).toEqual([])
    expect(state.writes.some((path) => /\/(prompt|prompt_async|interrupt|command|config)$/.test(path))).toBe(false)
  })
}

test("a following prompt waits for model confirmation and uses the confirmed model", async ({ page }) => {
  const hold = Promise.withResolvers<void>()
  const state = await setup(page, hold.promise, false)
  try {
    await submit(page, "/model local/luna", "Send")
    await expect.poll(() => state.choices.length).toBe(1)
    await submit(page, "Continue using the selected model", "Send")
    expect(state.writes.some((path) => path.endsWith("/prompt"))).toBe(false)
    hold.resolve()
    await expect.poll(() => state.writes.some((path) => path.endsWith("/prompt"))).toBe(true)
    expect(state.prompts).toEqual([{ sessionID, body: expect.objectContaining({ prompt: expect.objectContaining({ text: "Continue using the selected model" }) }) }])
    expect(state.choices.every((entry) => entry.model.providerID === "local" && entry.model.id === "luna")).toBe(true)
  } finally {
    hold.resolve()
  }
})

test("an old model response cannot change the newly active session", async ({ page }) => {
  const hold = Promise.withResolvers<void>()
  const state = await setup(page, hold.promise, false)
  try {
    await submit(page, "/model local/luna", "Send")
    await expect.poll(() => state.choices.length).toBe(1)
    await submit(page, "/resume", "Enter")
    await page.getByRole("dialog").getByRole("option", { name: /Other model conversation/ }).click()
    await expect(page).toHaveURL(new RegExp(`/session/${alternateID}$`))
    hold.resolve()
    await expect(page.getByRole("button", { name: "Claude Opus 4.6", exact: true })).toBeVisible()
    await submit(page, "/model stodex/claude-opus-4-6", "Send")
    await expect.poll(() => state.choices.length).toBe(2)
    expect(state.choices.map((entry) => entry.sessionID)).toEqual([sessionID, alternateID])
  } finally {
    hold.resolve()
  }
})

test("stop while a prompt waits for model confirmation prevents its admission", async ({ page }) => {
  const hold = Promise.withResolvers<void>()
  const state = await setup(page, hold.promise, false)
  await page.route(/\/api\/session\/[^/]+\/interrupt(?:\?.*)?$/, (route) => route.fulfill({ json: { cancelled: [] } }))
  try {
    await submit(page, "/model local/luna", "Send")
    await expect.poll(() => state.choices.length).toBe(1)
    await submit(page, "Do not admit after stop", "Send")
    await submit(page, "/stop", "Enter")
    await expect.poll(() => state.writes.some((path) => path.endsWith("/interrupt"))).toBe(true)
    hold.resolve()
    await expect(page.getByRole("button", { name: "Local Luna", exact: true })).toBeVisible()
    expect(state.writes.some((path) => path.endsWith("/prompt"))).toBe(false)
  } finally {
    hold.resolve()
  }
})

test("a rejected model write preserves the old selection and reports the backend error", async ({ page }) => {
  const state = await setup(page)
  await page.route(/\/api\/session\/[^/]+\/model(?:\?.*)?$/, (route) => route.fulfill({ status: 409, json: { message: "Requested model is unavailable" } }))
  await submit(page, "/model local/luna", "Send")
  await expect(page.getByText("Requested model is unavailable", { exact: true })).toBeVisible()
  await expect(page.getByRole("button", { name: "Claude Opus 4.6", exact: true })).toBeVisible()
  expect(state.writes.some((path) => /\/(prompt|prompt_async|interrupt|command|config)$/.test(path))).toBe(false)
})

test("model selection in a new draft does not create or mutate a saved conversation", async ({ page }) => {
  const state = await setup(page)
  await submit(page, "/new", "Enter")
  await expect(page).toHaveURL(/\/new-session\?draftId=/)
  await submit(page, "/models local/luna", "Send")
  await expect(page.getByRole("button", { name: "Local Luna", exact: true })).toBeVisible()
  expect(state.choices).toEqual([])
  expect(state.writes.some((path) => path === "/session" || /\/(prompt|prompt_async|command|config)$/.test(path))).toBe(false)
})
