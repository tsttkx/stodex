import { expect, test, type Page } from "@playwright/test"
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

const href = `/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`
const users = [
  { id: "msg_z_first", text: "First saved request", created: 1700000000000 },
  { id: "msg_a_middle", text: "Middle saved request", created: 1700000010000 },
  { id: "msg_b_last", text: "Last saved request", created: 1700000020000 },
]
const messages = users.flatMap((user, index) => [
  userMessage([userText(user.text, { id: `prt_${user.id}` })], { id: user.id, created: user.created }),
  assistantMessage([textPart(`prt_answer_${index}`, `Saved answer ${index + 1}`)], {
    id: `msg_answer_${index}`,
    parentID: user.id,
    created: user.created + 1000,
  }),
])

async function setup(page: Page, input: { hold?: Promise<void>; reject?: boolean } = {}) {
  const current = session()
  const requests: { path: string; body: unknown; directory: string }[] = []
  await mockStodexServer(page, {
    sessions: [current],
    directory: current.directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({ items: messages }),
    sessionStatus: { [sessionID]: { type: "idle" } },
  })
  await page.route(/\/api\/session\/[^/]+\/interrupt(?:\?.*)?$/, (route) => route.fulfill({ json: { cancelled: [] } }))
  await page.route(/\/api\/session\/[^/]+\/revert\/(stage|clear)(?:\?.*)?$/, async (route) => {
    const path = new URL(route.request().url()).pathname
    const body = route.request().postDataJSON()
    requests.push({ path, body, directory: decodeURIComponent(route.request().headers()["x-stodex-directory"] ?? "") })
    if (input.hold) await input.hold
    if (input.reject)
      return route.fulfill({
        status: 409,
        json: { name: "RevertConflict", message: "The history changed before the rewind completed" },
      })
    if (path.endsWith("/clear")) {
      current.revert = undefined
      return route.fulfill({ status: 204 })
    }
    const index = messages.findIndex((message) => message.info.id === body.messageID)
    expect(index).toBeGreaterThanOrEqual(0)
    current.revert = {
      messageID: body.messageID,
      boundary: body.boundary,
      revision: crypto.randomUUID(),
      messageIDs: messages.slice(index).map((message) => message.info.id),
      restoreFiles: body.files,
      files: [],
    }
    await route.fulfill({ json: { data: current.revert } })
  })
  await page.route(/\/api\/session\/[^/]+\/(model|agent|prompt)(?:\?.*)?$/, async (route) => {
    requests.push({
      path: new URL(route.request().url()).pathname,
      body: route.request().postDataJSON(),
      directory: decodeURIComponent(route.request().headers()["x-stodex-directory"] ?? ""),
    })
    await route.fulfill({ status: 204 })
  })
  await page.addInitScript(() =>
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } })),
  )
  await page.goto(href)
  await expect(page.locator('[data-component="session-timeline"]')).toContainText("Saved answer 3")
  return { requests, current }
}

async function submit(page: Page, command: string, action: "Send" | "Enter") {
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill(command)
  await expect(editor).toHaveText(command)
  if (action === "Send") await page.locator('[data-action="prompt-submit"]').click()
  if (action === "Enter") await editor.press("Enter")
}

for (const action of ["Send", "Enter"] as const) {
  test(`undo and redo through ${action} use native history boundaries and restore the original prompt`, async ({
    page,
  }) => {
    const state = await setup(page)
    const timeline = page.locator('[data-component="session-timeline"]')
    await submit(page, "/undo", action)
    await expect(page.locator('[data-component="prompt-input"]')).toHaveText("Last saved request")
    await expect(timeline).not.toContainText("Last saved request")
    await expect(timeline).toContainText("Middle saved request")
    await submit(page, "/undo", action)
    await expect(page.locator('[data-component="prompt-input"]')).toHaveText("Middle saved request")
    await expect(timeline).not.toContainText("Middle saved request")
    await expect(timeline).toContainText("First saved request")
    await submit(page, "/redo", action)
    await expect(timeline).toContainText("Middle saved request")
    await expect(timeline).not.toContainText("Last saved request")
    await submit(page, "/redo", action)
    await expect(timeline).toContainText("Last saved request")
    await expect(page.locator('[data-component="prompt-input"]')).toHaveText("")
    expect(
      state.requests.map((request) => ({ path: request.path, body: request.body, directory: request.directory })),
    ).toEqual([
      ...["msg_b_last", "msg_a_middle", "msg_b_last"].map((messageID) => ({
        path: `/api/session/${sessionID}/revert/stage`,
        body: { messageID, boundary: "before", files: true },
        directory: session().directory,
      })),
      { path: `/api/session/${sessionID}/revert/clear`, body: null, directory: session().directory },
    ])
    await expect(page).toHaveURL(new RegExp(`${href}$`))
  })

  test(`rewind through ${action} confirms a user point, keeps code unchanged and supports the first prompt`, async ({
    page,
  }) => {
    const state = await setup(page)
    await submit(page, "/rewind", action)
    const dialog = page.getByRole("dialog")
    await expect(dialog.getByText("Restore the conversation to the point before…", { exact: true })).toBeVisible()
    await dialog.getByRole("button", { name: /First saved request/ }).click()
    await expect(
      dialog.getByText("The code will be unchanged. The selected prompt will return to the input.", { exact: true }),
    ).toBeVisible()
    expect(state.requests).toEqual([])
    await page.keyboard.press("Escape")
    await expect(dialog.getByRole("button", { name: /First saved request/ })).toBeVisible()
    await dialog.getByRole("button", { name: /First saved request/ }).click()
    const restore = dialog.getByRole("button", { name: "Restore conversation", exact: true })
    await expect(restore).toBeFocused()
    if (action === "Send") await restore.click()
    if (action === "Enter") await restore.press("Enter")
    await expect(dialog).toHaveCount(0)
    await expect(page.locator('[data-component="prompt-input"]')).toHaveText("First saved request")
    await expect(page.locator('[data-component="session-timeline"]')).not.toContainText("Saved answer")
    expect(state.requests).toEqual([
      {
        path: `/api/session/${sessionID}/revert/stage`,
        body: { messageID: "msg_z_first", boundary: "before", files: false },
        directory: session().directory,
      },
    ])
    await submit(page, "/redo", action)
    await expect(page.locator('[data-component="session-timeline"]')).toContainText("First saved request")
    expect(state.requests.at(-1)?.body).toEqual({ messageID: "msg_a_middle", boundary: "before", files: false })
    await expect(page).toHaveURL(new RegExp(`${href}$`))
  })
}

test("redo after undo and reload replaces the restored prompt through keyboard editing without model admission", async ({
  page,
}) => {
  const state = await setup(page)
  const editor = page.locator('[data-component="prompt-input"]')
  const timeline = page.locator('[data-component="session-timeline"]')
  await submit(page, "/undo", "Enter")
  await expect(editor).toHaveText("Last saved request")
  await expect(timeline).not.toContainText("Saved answer 3")
  await page.reload()
  await expect(editor).toHaveText("Last saved request")
  await expect(timeline).toContainText("Saved answer 2")
  await expect(timeline).not.toContainText("Saved answer 3")

  await editor.click()
  await editor.press("Control+a")
  await editor.press("Backspace")
  await expect(editor).toBeEmpty()
  await editor.pressSequentially("/redo")
  await expect(editor).toHaveText("/redo")
  await editor.press("Enter")

  await expect(timeline).toContainText("Last saved request")
  await expect(timeline).toContainText("Saved answer 3")
  await expect(editor).toBeEmpty()
  expect(state.requests).toEqual([
    {
      path: `/api/session/${sessionID}/revert/stage`,
      body: { messageID: "msg_b_last", boundary: "before", files: true },
      directory: session().directory,
    },
    { path: `/api/session/${sessionID}/revert/clear`, body: null, directory: session().directory },
  ])
  await expect(page).toHaveURL(new RegExp(`${href}$`))
})

test("a failed rewind keeps the saved history and exposes the real server error", async ({ page }) => {
  const state = await setup(page, { reject: true })
  await submit(page, "/rewind", "Send")
  const dialog = page.getByRole("dialog")
  await dialog.getByRole("button", { name: /Middle saved request/ }).click()
  await dialog.getByRole("button", { name: "Restore conversation", exact: true }).click()
  await expect(dialog.getByRole("alert")).toContainText("history changed")
  await expect(page.locator('[data-component="session-timeline"]')).toContainText("Saved answer 3")
  expect(state.requests).toHaveLength(1)
  expect(state.current.revert).toBeUndefined()
})

test("a prompt submitted during rewind waits for history confirmation", async ({ page }) => {
  const completion = Promise.withResolvers<void>()
  const state = await setup(page, { hold: completion.promise })
  await submit(page, "/undo", "Send")
  await expect.poll(() => state.requests.length).toBe(1)
  await submit(page, "Continue from the restored point", "Enter")
  expect(state.requests.filter((request) => request.path.endsWith("/prompt"))).toEqual([])
  completion.resolve()
  await expect.poll(() => state.requests.filter((request) => request.path.endsWith("/prompt")).length).toBe(1)
  expect(state.requests.find((request) => request.path.endsWith("/prompt"))?.body).toMatchObject({
    prompt: { text: "Continue from the restored point" },
  })
})

for (const role of ["user", "assistant"] as const) {
  for (const frozen of [false, true]) {
    test(`a ${frozen ? "frozen" : "legacy"} partial ${role} revert hides removed parts and later assistants`, async ({
      page,
    }) => {
      const current = session()
      const targetID = role === "user" ? "msg_first_user" : "msg_first_assistant"
      const cutPartID = role === "user" ? "prt_002_user_cut" : "prt_004_assistant_cut"
      const transcript = [
        userMessage(
          [
            userText("Retained prompt text", { id: "prt_001_user_keep" }),
            ...(role === "user" ? [userText("Removed partial content", { id: cutPartID })] : []),
          ],
          { id: "msg_first_user", created: 1700000000000 },
        ),
        assistantMessage(
          [
            textPart("prt_003_answer_keep", "Retained assistant text"),
            ...(role === "assistant" ? [textPart(cutPartID, "Removed partial content")] : []),
          ],
          { id: "msg_first_assistant", parentID: "msg_first_user", created: 1700000001000 },
        ),
        assistantMessage([textPart("prt_005_later_answer", "Removed later assistant")], {
          id: "msg_later_assistant",
          parentID: "msg_first_user",
          created: 1700000002000,
        }),
        userMessage([userText("Removed later prompt", { id: "prt_006_later_user" })], {
          id: "msg_later_user",
          created: 1700000003000,
        }),
      ]
      current.revert = {
        messageID: targetID,
        partID: cutPartID,
        ...(frozen
          ? {
              boundary: "before" as const,
              messageIDs: transcript.slice(role === "user" ? 1 : 2).map((message) => message.info.id),
              partIDs: [cutPartID],
            }
          : {}),
      }
      await mockStodexServer(page, {
        sessions: [current],
        directory: current.directory,
        project: fixture.project,
        provider: fixture.provider,
        pageMessages: () => ({ items: transcript }),
        sessionStatus: { [sessionID]: { type: "idle" } },
      })
      await page.addInitScript(() =>
        localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } })),
      )
      await page.goto(href)
      const timeline = page.locator('[data-component="session-timeline"]')
      await expect(timeline).toContainText("Retained prompt text")
      if (role === "assistant") await expect(timeline).toContainText("Retained assistant text")
      if (role === "user") await expect(timeline).not.toContainText("Retained assistant text")
      await expect(timeline).not.toContainText("Removed partial content")
      await expect(timeline).not.toContainText("Removed later assistant")
      await expect(timeline).not.toContainText("Removed later prompt")
    })
  }
}
