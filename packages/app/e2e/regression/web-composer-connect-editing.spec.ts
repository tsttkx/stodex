import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { session, sessionID } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"

test("a connecting session accepts a draft and Chinese composition while sending waits for its host", async ({
  page,
}) => {
  const connected = Promise.withResolvers<void>()
  const writes: string[] = []
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
  }, fixture.serverKey)
  await mockStodexServer(page, {
    sessions: [session()],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({ items: [] }),
  })
  await page.route(/\/web\/session\/[^/]+\/connect(?:\?.*)?$/, async (route) => {
    await connected.promise
    await route.fulfill({ json: { connection: null } })
  })
  page.on("request", (request) => {
    if (/\/(?:submit|prompt|prompt_async)$/.test(new URL(request.url()).pathname)) writes.push(request.url())
  })
  try {
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
    const editor = page.locator('[data-component="prompt-input"]')
    await expect(editor).toBeEditable()
    await editor.click()
    await editor.pressSequentially("Draft ")
    await editor.dispatchEvent("compositionstart", { data: "" })
    await page.keyboard.insertText("中文输入")
    await editor.dispatchEvent("compositionend", { data: "中文输入" })
    await expect(editor).toHaveText("Draft 中文输入")
    await expect(page.locator('[data-action="prompt-submit"]')).toBeDisabled()
    await editor.press("Enter")
    await expect(editor).toHaveText("Draft 中文输入")
    expect(writes).toEqual([])
    connected.resolve()
    await expect(page.locator('[data-action="prompt-submit"]')).toBeEnabled()
    await expect(editor).toHaveText("Draft 中文输入")
    await editor.fill("/")
    await expect(page.locator(".prompt-command-name").filter({ hasText: /^Search sessions$/ })).toHaveCount(1)
    await editor.press("Escape")
    await editor.fill("Can still type after closing commands")
    await expect(editor).toHaveText("Can still type after closing commands")
  } finally {
    connected.resolve()
  }
})
