import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { session, sessionID } from "../performance/timeline-stability/fixture"

const href = `/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`
const draftID = "draft_disabled_commands"

async function setup(page: Page, draft: boolean) {
  const writes: { path: string; body: unknown }[] = []
  await mockStodexServer(page, {
    sessions: [session()],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({ items: [] }),
    sessionStatus: { [sessionID]: { type: "idle" } },
  })
  // Even a catalog entry with the same name must not turn a disabled UI action into a model command.
  await page.route(/\/command(?:\?.*)?$/, (route) =>
    route.fulfill({
      json: ["compact", "undo", "redo", "rewind"].map((name) => ({
        name,
        description: "Catalog collision",
        template: "Must not be executed",
      })),
    }),
  )
  await page.route(/\/api\/session\/[^/]+\/(agent|model|prompt)(?:\?.*)?$/, (route) => route.fulfill({ status: 204 }))
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname
    if (
      ["POST", "PATCH", "PUT", "DELETE"].includes(request.method()) &&
      !path.endsWith("/runtime/open") &&
      !/^\/web\/session\/[^/]+\/connect$/.test(path)
    ) {
      writes.push({ path, body: request.postDataJSON() })
    }
  })
  await page.addInitScript(
    ({ draftID, server, directory }) => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem(
        "stodex.window.browser.dat:tabs",
        JSON.stringify([{ type: "draft", draftID, server, directory }]),
      )
    },
    { draftID, server: fixture.serverKey, directory: session().directory },
  )
  await page.goto(draft ? `/new-session?draftId=${draftID}` : href)
  await expect(page.getByRole("button", { name: "Claude Opus 4.6", exact: true })).toBeVisible()
  return writes
}

async function submit(page: Page, text: string, action: "Send" | "Enter") {
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill(text)
  await expect(editor).toHaveText(text)
  if (action === "Send") await page.locator('[data-action="prompt-submit"]').click()
  if (action === "Enter") await editor.press("Enter")
}

test("terminal-only commands are hidden and manual submission cannot become a model prompt", async ({ page }) => {
  const writes = await setup(page, false)
  const names = [
    "exit",
    "quit",
    "terminal-setup",
    "statusline",
    "vim",
    "color",
    "heapdump",
    "ide",
    "session",
    "remote",
    "fast",
    "usage",
    "output-style",
  ]
  await page.route(/\/command(?:\?.*)?$/, (route) =>
    route.fulfill({
      json: [...names, "project-command"].map((name) => ({
        name,
        description: "Server command",
        template: "$ARGUMENTS",
        source: "command",
      })),
    }),
  )
  await page.reload()
  const editor = page.locator('[data-component="prompt-input"]')
  await expect(editor).toBeEditable()
  await editor.fill("/")
  await expect(page.locator('[data-slash-id="custom.project-command"]')).toBeVisible()
  for (const name of names) await expect(page.locator(`[data-slash-id="custom.${name}"]`)).toHaveCount(0)
  for (const action of ["Enter", "Send"] as const)
    for (const name of names) {
      await submit(page, `/${name}`, action)
      await expect(
        page.getByText(`/${name} is a CLI-only command and is not available in Web.`, { exact: true }).last(),
      ).toBeVisible()
      await expect(editor).toHaveText(`/${name}`)
    }
  expect(writes).toEqual([])
})

for (const action of ["Send", "Enter"] as const) {
  for (const draft of [false, true]) {
    test(`disabled commands through ${action} retain their identity in ${draft ? "a fresh draft" : "an empty saved session"}`, async ({
      page,
    }) => {
      const writes = await setup(page, draft)
      const original = page.url()
      for (const [name, suffix] of [
        ["compact", ""],
        ["undo", ""],
        ["redo", ""],
        ["rewind", ""],
        ["compact", " 请保留测试结果"],
        ["undo", " xxx"],
        ["redo", " xxx"],
        ["rewind", " xxx"],
      ]) {
        const command = `/${name}${suffix}`
        await submit(page, command, action)
        await expect(
          page.getByText(`/${name} is not available in this conversation yet`, { exact: true }).last(),
        ).toBeVisible()
        await expect(page.locator('[data-component="prompt-input"]')).toHaveText(command)
        await expect(page).toHaveURL(original)
        expect(writes).toEqual([])
      }
      if (draft) {
        expect(
          await page.evaluate(() => JSON.parse(localStorage.getItem("stodex.window.browser.dat:tabs") ?? "[]")),
        ).toContainEqual({
          type: "draft",
          draftID,
          server: fixture.serverKey,
          directory: session().directory,
        })
      }
    })
  }

  test(`ordinary text through ${action} still admits one prompt after a disabled command`, async ({ page }) => {
    const writes = await setup(page, false)
    await submit(page, "/undo", action)
    await expect(page.getByText("/undo is not available in this conversation yet", { exact: true })).toBeVisible()
    expect(writes).toEqual([])
    await submit(page, "Explain the existing test suite", action)
    await expect.poll(() => writes.filter((request) => request.path.endsWith("/prompt")).length).toBe(1)
    const prompt = writes.find((request) => request.path.endsWith("/prompt"))
    expect(prompt?.path).toBe(`/api/session/${sessionID}/prompt`)
    expect(prompt?.body).toMatchObject({ prompt: { text: "Explain the existing test suite" } })
    expect(writes.some((request) => /\/(command|revert|unrevert|stage|clear|compact)$/.test(request.path))).toBe(false)
    await expect(page).toHaveURL(new RegExp(`${href}$`))
  })
}
