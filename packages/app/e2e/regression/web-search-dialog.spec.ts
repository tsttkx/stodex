import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { session, sessionID, userMessage, assistantMessage, textPart } from "../performance/timeline-stability/fixture"

async function setup(page: Page, locale = "en") {
  const current = session({ title: "Build the weather animation" })
  const files: { query: string; directory?: string }[] = []
  const text: { pattern: string; directory?: string }[] = []
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await mockStodexServer(page, {
    sessions: [
      current,
      ...Array.from({ length: 8 }, (_, index) =>
        session({ id: `ses_search_${index}`, title: `Saved conversation ${index}` }),
      ),
    ],
    directory: current.directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({
      items: [
        userMessage(),
        assistantMessage([
          textPart("prt_search", "[Project notes](./docs/notes.md)\n\n[Weather animation](./weather.html)"),
        ]),
      ],
    }),
    fileList: () =>
      ["docs/notes.md", "weather.html"].map((path) => ({
        path,
        name: path.split("/").at(-1),
        type: "file",
        ignored: false,
      })),
    fileContent: () => ({ type: "text", content: "# Search preview\n\nThe original project file." }),
  })
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url())
    const directory =
      url.searchParams.get("directory") ?? decodeURIComponent(route.request().headers()["x-stodex-directory"] ?? "")
    if (url.pathname === "/find/file") {
      const query = url.searchParams.get("query") ?? ""
      files.push({ query, directory })
      return route.fulfill({ json: query.toLowerCase().includes("notes") ? ["docs/notes.md"] : [] })
    }
    if (url.pathname === "/find") {
      text.push({ pattern: url.searchParams.get("pattern") ?? "", directory })
      return route.fulfill({
        json: [
          {
            path: { text: "docs/notes.md" },
            lines: { text: "The [term] is preserved." },
            line_number: 3,
            absolute_offset: 20,
            submatches: [],
          },
        ],
      })
    }
    return route.fallback()
  })
  await page.addInitScript(
    ({ server, locale }) => {
      localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
      localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale }))
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    },
    { server: fixture.serverKey, locale },
  )
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  await expect(page.locator('[data-component="session-timeline"]')).toContainText("Project notes")
  return { files, text, errors }
}

test("reference search layout has compact groups, project labels and six real category filters", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  const data = await setup(page, "zh")
  await page.keyboard.press("Control+Shift+K")
  const dialog = page.getByRole("dialog", { name: "搜索会话", exact: true })
  const input = dialog.getByRole("searchbox")
  await expect(input).toHaveAttribute("placeholder", "搜索 Stodex")
  await expect(input).toBeFocused()
  await expect(dialog).toHaveCSS("background-color", "rgb(243, 243, 243)")
  await expect(dialog).toHaveCSS("border-radius", "20px")
  await expect(input).toHaveCSS("outline-style", "none")
  await expect(dialog.locator('[data-slot="dialog-close-button"]')).toBeHidden()
  await expect(dialog.getByRole("tab")).toHaveText(["全部", "操作", "聊天", "资料空间", "文件", "文本"])
  await expect(dialog.getByRole("tab", { name: "全部", exact: true })).toHaveAttribute("aria-selected", "true")
  await expect(dialog.locator("h3")).toHaveText(["快捷操作", "聊天", "资料空间"])
  await expect(dialog.getByRole("link")).toHaveCount(5)
  await expect(dialog.locator(".web-chat-search-meta").first()).toHaveText("TimelineStability")
  await expect(dialog.getByRole("checkbox")).toHaveCount(0)
  const bounds = (await dialog.boundingBox())!
  expect(bounds.width).toBe(768)
  expect(bounds.height).toBe(504)
  for (const row of await dialog.locator(".web-chat-search-row").all())
    expect((await row.boundingBox())!.height).toBe(35)
  await page.mouse.move(0, 0)
  await page.screenshot({ path: info.outputPath("search-reference-layout.png") })
  expect(data.files).toHaveLength(0)
  expect(data.text).toHaveLength(0)
  await dialog.getByRole("tab", { name: "聊天", exact: true }).click()
  await expect(dialog.getByRole("link")).toHaveCount(9)
  await dialog.getByRole("tab", { name: "资料空间", exact: true }).click()
  await expect(dialog.locator(".web-chat-search-row")).toHaveCount(2)
  await dialog.getByRole("tab", { name: "操作", exact: true }).click()
  await expect(dialog.getByRole("button", { name: /^新聊天/ })).toBeVisible()
  await expect(dialog.getByRole("button", { name: "打开文件夹", exact: true })).toBeVisible()
  expect(data.errors).toEqual([])
})

test("search retains keyboard navigation, Escape focus restoration and the unsent draft", async ({ page }) => {
  const data = await setup(page)
  const composer = page.locator('[data-component="prompt-input"]')
  await composer.fill("Keep this draft")
  const trigger = page.getByRole("button", { name: "Search sessions", exact: true })
  await trigger.click()
  const dialog = page.getByRole("dialog")
  await dialog.getByRole("searchbox").fill("Saved conversation 3")
  const result = dialog.getByRole("link", { name: /Saved conversation 3/ })
  await expect(result).toBeVisible()
  await dialog.getByRole("searchbox").press("ArrowDown")
  await expect(result).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(dialog).toHaveCount(0)
  await expect(trigger).toBeFocused()
  await expect(composer).toHaveText("Keep this draft")
  await trigger.click()
  await dialog.getByRole("searchbox").fill("Saved conversation 3")
  await expect(result).toBeVisible()
  await dialog.getByRole("searchbox").press("Enter")
  await expect(page).toHaveURL(new RegExp("/session/ses_search_3$"))
  await expect(dialog).toHaveCount(0)
  expect(data.errors).toEqual([])
})

test("file and literal-text searches stay in the active directory and open its actual file panel", async ({ page }) => {
  const data = await setup(page)
  await page.keyboard.press("Control+Shift+K")
  const dialog = page.getByRole("dialog")
  await dialog.getByRole("tab", { name: "Files", exact: true }).click()
  await expect(dialog.getByRole("status")).toContainText("at least two")
  await dialog.getByRole("searchbox").fill("notes")
  await expect(dialog.locator('.web-chat-search-row[data-search-result="file:docs/notes.md"]')).toBeVisible()
  expect(data.files.at(-1)).toEqual({ query: "notes", directory: session().directory })
  expect(data.text).toHaveLength(0)
  await dialog.getByRole("button", { name: /notes.md/ }).click()
  await expect(page.locator('[data-component="web-file-workbench"]')).toBeVisible()
  await expect(page.locator('[data-component="web-file-workbench"]')).toContainText("notes.md")
  await page.keyboard.press("Control+Shift+K")
  await dialog.getByRole("tab", { name: "Text", exact: true }).click()
  await dialog.getByRole("searchbox").fill("[term]")
  await expect(dialog.getByRole("button", { name: /The \[term\] is preserved/ })).toBeVisible()
  expect(data.text.at(-1)).toEqual({ pattern: "\\[term\\]", directory: session().directory })
  await dialog.getByRole("button", { name: /The \[term\] is preserved/ }).click()
  await expect(page.locator('[data-component="web-file-workbench"]')).toBeVisible()
  expect(data.errors).toEqual([])
})

test("quick actions reuse new chat and the directory picker rather than leaving dead rows", async ({ page }) => {
  const data = await setup(page)
  await page.keyboard.press("Control+Shift+K")
  await page.getByRole("dialog").getByRole("button", { name: "Open folder", exact: true }).click()
  await expect(page.getByRole("dialog").getByText("Open folder", { exact: true })).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(page.getByRole("dialog")).toHaveCount(0)
  await page.keyboard.press("Control+Shift+K")
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /^New chat/ })
    .click()
  await expect(page).toHaveURL(/\/new-session/)
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  expect(data.errors).toEqual([])
})

for (const colorScheme of ["light", "dark"] as const)
  test(`search fits a narrow window and category keyboard selection in ${colorScheme} mode`, async ({ page }, info) => {
    await page.setViewportSize({ width: 390, height: 640 })
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" })
    await setup(page)
    await page.keyboard.press("Control+Shift+K")
    const dialog = page.getByRole("dialog")
    await expect(dialog.getByRole("searchbox")).toBeFocused()
    const box = (await dialog.boundingBox())!
    expect(box.x).toBeGreaterThanOrEqual(15)
    expect(box.x + box.width).toBeLessThanOrEqual(375)
    expect(box.y + box.height).toBeLessThanOrEqual(640)
    expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
    const all = dialog.getByRole("tab", { name: "All", exact: true })
    await all.focus()
    await page.keyboard.press("End")
    const text = dialog.getByRole("tab", { name: "Text", exact: true })
    await expect(text).toBeFocused()
    await expect(text).toHaveAttribute("aria-selected", "true")
    await page.keyboard.press("Home")
    await expect(all).toBeFocused()
    await page.screenshot({ path: info.outputPath(`search-narrow-${colorScheme}.png`) })
  })
