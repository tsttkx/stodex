import { realServerHeaders } from "../utils/real-server-auth"
import { expect, test, type Page } from "@playwright/test"
import { createStodexClient, type PromptInput } from "@stodex-ai/sdk/v2/client"
import { execFile } from "node:child_process"
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"

const enabled = process.env.STODEX_WEB_ATTACHMENTS_E2E === "1"
const backend = process.env.STODEX_WEB_ATTACHMENTS_SERVER ?? "http://127.0.0.1:43566"
const root = path.resolve(import.meta.dirname, "../../../..", ".tmp", `web-attachments-${Date.now()}`)
const model = { providerID: "tiaohe", id: "gpt-5.6-luna" }
const client = createStodexClient({ headers: realServerHeaders(), baseUrl: backend, directory: root })
const fullText = "Complete UTF-8 attachment\n中文内容与 Windows 路径核验。\nFILE_CONTENT_ORCHID_6106\n"
const directoryMarker = "DIRECTORY_LIST_ASTER_6106.txt"
const options = () => ({ throwOnError: true as const, signal: AbortSignal.timeout(15_000) })

test.describe("Real Web attachment boundaries", () => {
  test.skip(!enabled, "Opt-in real UI and tiaohe Luna test against an existing production preview")
  test.use({ viewport: { width: 1440, height: 960 }, locale: "en-US" })
  test.describe.configure({ timeout: 180_000 })

  test.beforeAll(async () => {
    await mkdir(path.join(root, "folder-fixture"), { recursive: true })
    await Promise.all([
      writeFile(path.join(root, "complete-note.txt"), fullText),
      writeFile(path.join(root, "folder-fixture", directoryMarker), "Directory attachment fixture\n"),
      writeFile(path.join(root, "SENTINEL.txt"), "Do not modify any fixture files.\n"),
      copyFile(path.resolve(import.meta.dirname, "../..", "public/favicon-96x96-v3.png"), path.join(root, "badge.png")),
    ])
    await promisify(execFile)("git", ["init", "--quiet"], { cwd: root })
    const provider = (await client.provider.list(undefined, options())).data
    expect(provider?.all.find((item) => item.id === model.providerID)?.models[model.id]?.capabilities.input.image).toBe(
      true,
    )
  })

  test.beforeEach(async ({ page, context }) => {
    page.setDefaultTimeout(30_000)
    const baseURL = test.info().project.use.baseURL
    if (!baseURL) throw new Error("An existing production preview is required")
    await context.addInitScript(
      ({ baseURL, directory }) => {
        localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
        localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
        if (localStorage.getItem("stodex.attachments.fixture")) return
        localStorage.setItem("stodex.attachments.fixture", "1")
        localStorage.setItem("stodex.window.browser.dat:tabs", "[]")
        const projects = [{ worktree: directory, expanded: true }]
        localStorage.setItem(
          "stodex.global.dat:server",
          JSON.stringify({
            projects: { local: projects, [baseURL]: projects },
            lastProject: { local: directory, [baseURL]: directory },
          }),
        )
      },
      { baseURL, directory: root },
    )
    await page.goto("/")
    await page.locator(".web-sidebar-actions").getByRole("button", { name: "New session", exact: true }).click()
    await expect(page).toHaveURL(/\/new-session\?draftId=/)
    await expect(page.locator('[data-action="prompt-project"]')).toContainText(path.basename(root))
    await page.locator('[data-action="prompt-model"]').click()
    await page.locator('[data-option-key="tiaohe:gpt-5.6-luna"]').click()
    await page.locator('[data-action="prompt-model"]').click()
    await expect(page.locator('[data-option-key="tiaohe:gpt-5.6-luna"]')).toHaveAttribute("data-selected-model", "true")
    await page.keyboard.press("Escape")
  })

  test("complete file picked with @ preserves bytes and reaches the model", async ({ page }) => {
    const input = page.locator('[data-component="prompt-input"]')
    await input.fill("@complete-note")
    await page.getByRole("button", { name: "/ complete-note.txt", exact: true }).click()
    await expect(input.locator('[data-type="file"]')).toHaveAttribute("data-path", "complete-note.txt")
    await input.press("End")
    await input.pressSequentially(" 请仅回复附件文本的最后一行，不要调用工具，不修改文件。")
    await verifyAttachment(page, "FILE_CONTENT_ORCHID_6106", (prompt) => {
      expect(prompt.files).toHaveLength(1)
      expect(prompt.files![0]).toMatchObject({
        name: "complete-note.txt",
        uri: `data:text/plain;base64,${Buffer.from(fullText).toString("base64")}`,
        source: { text: "@complete-note.txt" },
      })
      expect(prompt.text).not.toContain("FILE_CONTENT_ORCHID_6106")
    })
  })

  test("directory picked with @ sends the actual bounded directory listing", async ({ page }) => {
    const input = page.locator('[data-component="prompt-input"]')
    await input.fill("@folder-fixture")
    await page.getByRole("button", { name: "folder-fixture/", exact: true }).click()
    await expect(input.locator('[data-type="file"]')).toHaveAttribute("data-path", "folder-fixture/")
    await input.press("End")
    await input.pressSequentially(" 请仅回复附件目录列出的文件名，不要调用工具，不修改文件。")
    await verifyAttachment(page, directoryMarker, (prompt) => {
      expect(prompt.files).toHaveLength(1)
      expect(prompt.files![0]).toMatchObject({
        uri: `data:application/x-directory;base64,${Buffer.from(directoryMarker).toString("base64")}`,
        source: { text: "@folder-fixture/" },
      })
      expect(prompt.files![0].name).toBeTruthy()
      expect(prompt.text).not.toContain(directoryMarker)
    })
  })

  test("image uploaded through the picker survives admission and reload", async ({ page }) => {
    await page.locator('[data-action="prompt-attach"]').click()
    const [choosing] = await Promise.all([
      page.waitForEvent("filechooser"),
      page.getByRole("menuitem", { name: /^Images and files\b/ }).click(),
    ])
    await choosing.setFiles(path.join(root, "badge.png"))
    await expect(page.getByRole("img", { name: "badge.png", exact: true })).toBeVisible()
    await page
      .locator('[data-component="prompt-input"]')
      .fill("请只回复图片中央的大写英文字母，不要解释、调用工具或修改文件。")
    const bytes = await readFile(path.join(root, "badge.png"))
    const history = await verifyAttachment(page, "S", (prompt) => {
      expect(prompt.files).toHaveLength(1)
      expect(prompt.files![0]).toMatchObject({
        name: "badge.png",
        uri: `data:image/png;base64,${bytes.toString("base64")}`,
      })
    })
    expect(
      history
        ?.filter((message) => message.type === "assistant")
        .flatMap((message) => message.content.flatMap((part) => (part.type === "text" ? [part.text.trim()] : [])))
        .at(-1),
    ).toBe("S")
    await expect(page.locator('[data-component="session-timeline"]').getByRole("img")).not.toHaveCount(0)
  })
})

async function verifyAttachment(page: Page, marker: string, check: (prompt: PromptInput) => void) {
  const state = { sessionID: "" }
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  const requests: { path: string; status: number }[] = []
  page.on("response", (response) => {
    const pathname = new URL(response.url()).pathname
    if (response.request().method() === "POST" && /\/session/.test(pathname))
      requests.push({ path: pathname, status: response.status() })
  })
  const created = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/session" && response.request().method() === "POST",
  )
  const admitted = page.waitForResponse(
    (response) =>
      /\/api\/session\/[^/]+\/prompt$/.test(new URL(response.url()).pathname) && response.request().method() === "POST",
  )
  try {
    await page.locator('[data-action="prompt-submit"]').click()
    const creation = await created
    expect(creation.ok()).toBe(true)
    const session = (await creation.json()) as { id: string; directory: string }
    state.sessionID = session.id
    expect(path.normalize(session.directory)).toBe(path.normalize(root))
    const response = await admitted
    const body = response.request().postDataJSON() as { prompt: PromptInput }
    await test.info().attach("attachment-admission", {
      body: JSON.stringify({ session, body, status: response.status(), response: await response.text() }),
      contentType: "application/json",
    })
    check(body.prompt)
    expect(response.ok()).toBe(true)
    await expect
      .poll(
        async () => {
          const messages =
            (await client.v2.session.messages({ sessionID: session.id, limit: 100, order: "asc" }, options())).data
              ?.data ?? []
          const assistants = messages.filter((message) => message.type === "assistant")
          assistants.forEach((message) => expect(message.model).toMatchObject(model))
          const user = messages.find((message) => message.type === "user")
          if (user?.type === "user") {
            // Native @ expansion can append another attachment; preserve and verify the explicit Web input separately.
            for (const attachment of body.prompt.files ?? []) {
              const persisted = user.files?.filter(
                (file) => file.name === attachment.name && file.uri === attachment.uri,
              )
              expect(persisted).toHaveLength(1)
              expect(persisted![0]).toMatchObject(attachment)
            }
          }
          return assistants.some(
            (message) =>
              message.time.completed !== undefined &&
              message.content.some((part) => part.type === "text" && part.text.includes(marker)),
          )
        },
        { timeout: 120_000, intervals: [500, 1_000, 2_000] },
      )
      .toBe(true)
    await expect(page.locator('[data-component="session-timeline"]')).toContainText(marker)
    await page.reload()
    await expect(page.locator('[data-component="session-timeline"]')).toContainText(marker)
    const history = (await client.v2.session.messages({ sessionID: session.id, limit: 100, order: "asc" }, options()))
      .data?.data
    await test.info().attach("durable-attachment-history", {
      body: JSON.stringify({ session, history, requests, errors }),
      contentType: "application/json",
    })
    expect(errors).toEqual([])
    expect(requests.some((request) => request.path.endsWith("/prompt_async"))).toBe(false)
    expect(await readFile(path.join(root, "SENTINEL.txt"), "utf8")).toBe("Do not modify any fixture files.\n")
    await page.screenshot({ path: test.info().outputPath("attachment-reloaded.png"), fullPage: true })
    return history
  } finally {
    if (state.sessionID)
      await client.v2.session.interrupt({ sessionID: state.sessionID }, options()).catch(() => undefined)
  }
}
