import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { session, sessionID, userMessage, assistantMessage, textPart } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"

test("Markdown resolves document images and links, retains code copy, and survives reopening under the real CSP", async ({
  page,
}) => {
  const reads: string[] = []
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII="
  const markdown =
    "# Preview title\n\n![Sibling](picture.png)\n\n![Parent](../assets/picture.png)\n\n![Missing](missing.png)\n\n![Outside](../../private.png)\n\n[Sibling text](notes.txt)\n\n```js\nconsole.log('copy-original')\n```\n\n**Bold text**"
  await mockStodexServer(page, {
    sessions: [session()],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({
      items: [
        userMessage(),
        assistantMessage([
          textPart(
            "prt_md_preview",
            "[Guide](docs/guide.md)\n\n[Picture](docs/picture.png)\n\n[Other](other/guide.md)",
          ),
        ]),
      ],
    }),
    fileList: (parent) =>
      (parent === "." ? ["docs", "assets", "other"] : [
        "docs/guide.md",
        "docs/picture.png",
        "docs/notes.txt",
        "assets/picture.png",
        "other/guide.md",
        "other/picture.png",
      ]).map((path) => ({
        name: path.split("/").at(-1),
        path,
        absolute: `${session().directory}/${path}`,
        type: path.includes("/") ? "file" : "directory",
        ignored: false,
      })),
    fileContent: (path) => {
      reads.push(path)
      if (path.endsWith("missing.png")) return { type: "text", content: "" }
      if (path.endsWith(".png")) return { type: "binary", encoding: "base64", mimeType: "image/png", content: png }
      return { type: "text", content: path.endsWith(".md") ? markdown : "SIBLING-TEXT-OK" }
    },
  })
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
  }, fixture.serverKey)
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  const preview = page.locator('[data-component="web-file-preview"]')
  const guide = page.getByRole("button", { name: "Guide Markdown", exact: true })
  await guide.click()
  await expect(preview.getByRole("heading", { name: "Preview title" })).toBeVisible()
  for (const name of ["Sibling", "Parent"]) {
    await expect
      .poll(() =>
        preview
          .getByRole("img", { name, exact: true })
          .evaluate((node) => node instanceof HTMLImageElement && node.naturalWidth),
      )
      .toBe(1)
  }
  await expect(preview.getByRole("img", { name: "Missing", exact: true })).toContainText(/Unable to open|无法打开/)
  expect(reads).toContain("docs/picture.png")
  expect(reads).toContain("assets/picture.png")
  expect(reads).not.toContain("private.png")
  await expect(preview.locator('[data-slot="markdown-copy-button"]')).toHaveCount(1)
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
  await preview.locator('[data-slot="markdown-copy-button"] button').click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("console.log('copy-original')")
  await preview.getByRole("button", { name: /^Sibling text/ }).click()
  await expect(preview).toContainText("SIBLING-TEXT-OK")
  await page.getByRole("button", { name: /^Picture PNG/ }).click()
  await expect
    .poll(() => preview.locator("img").evaluate((node) => node instanceof HTMLImageElement && node.naturalWidth))
    .toBe(1)
  await page.getByRole("button", { name: "Other Markdown", exact: true }).click()
  await expect(preview.getByRole("heading", { name: "Preview title" })).toBeVisible()
  expect(reads).toContain("other/picture.png")
  await guide.click()
  await page.reload()
  await expect(preview.getByRole("heading", { name: "Preview title" })).toBeVisible()
  await expect
    .poll(() =>
      preview
        .getByRole("img", { name: "Sibling", exact: true })
        .evaluate((node) => node instanceof HTMLImageElement && node.naturalWidth),
    )
    .toBe(1)
  const modes = page.locator('[data-component="web-markdown-file"]')
  await page.getByRole("button", { name: "More file actions", exact: true }).click()
  await page.getByRole("menuitem", { name: "Source", exact: true }).click()
  const editor = modes.locator('[data-component="web-file-editor"]')
  await expect(editor.locator(".view-lines")).toContainText("Preview title")
  await editor.locator(".view-lines").click()
  await page.keyboard.press("Control+End")
  await page.keyboard.insertText("\n\n## Unsaved preview proof")
  await expect(editor.locator(".view-lines")).toContainText("Unsaved preview proof")
  await page.getByRole("button", { name: "More file actions", exact: true }).click()
  await page.getByRole("menuitem", { name: "Preview", exact: true }).click()
  await expect(preview.getByRole("heading", { name: "Unsaved preview proof" })).toBeVisible()
  await page.getByRole("button", { name: "More file actions", exact: true }).click()
  await page.getByRole("menuitem", { name: "Source", exact: true }).click()
  await expect(editor.locator(".view-lines")).toContainText("Unsaved preview proof")
})
