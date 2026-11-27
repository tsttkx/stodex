import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { session, sessionID, userMessage, assistantMessage, textPart } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"

const html = "<!doctype html><h1>Interactive file</h1>"

async function setup(page: Page) {
  await mockStodexServer(page, {
    sessions: [session()],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({
      items: [userMessage(), assistantMessage([textPart("prt_editor_toolbar", "[HTML](docs/demo.html)")])],
    }),
    fileList: (parent) => parent === "." ? [
      { name: "docs", path: "docs", absolute: session().directory + "/docs", type: "directory", ignored: false },
    ] : [
      {
        name: "demo.html",
        path: "docs/demo.html",
        absolute: session().directory + "/docs/demo.html",
        type: "file",
        ignored: false,
      },
    ],
    fileContent: () => ({ type: "text", content: html }),
  })
  await page.addInitScript((server) => {
    if (window !== top) return
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
  }, fixture.serverKey)
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
}

for (const width of [1280, 390])
  test(`source editing shares one toolbar and saves and discards the correct draft at ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: 900 })
    await setup(page)
    let stored = html
    const writes: unknown[] = []
    await page.route("**/file/content**", async (route) => {
      if (new URL(route.request().url()).pathname !== "/file/content") return route.fallback()
      if (route.request().method() === "PUT") {
        const body: { content: string } = route.request().postDataJSON()
        writes.push(body)
        stored = body.content
      }
      await route.fulfill({ json: { type: "text", content: stored } })
    })
    await page.getByRole("button", { name: "HTML HTML file", exact: true }).click()
    await page.getByRole("button", { name: "More file actions", exact: true }).click()
    await page.getByRole("menuitem", { name: "Source", exact: true }).click()
    const workbench = page.locator('[data-component="web-file-workbench"]:visible')
    const toolbar = workbench.getByRole("toolbar")
    const editor = workbench.locator('[data-component="web-file-editor"]')
    await expect(editor.locator(".view-lines")).toContainText("Interactive file")
    await expect(editor.locator('[data-slot="editor-toolbar"]')).toHaveCount(0)
    await expect(toolbar.getByRole("button", { name: "Save", exact: true })).toHaveCount(0)
    await expect(toolbar.locator(".web-file-toolbar-group")).toHaveCount(4)
    expect(
      Math.abs(
        (await editor.boundingBox())!.y - ((await toolbar.boundingBox())!.y + (await toolbar.boundingBox())!.height),
      ),
    ).toBeLessThan(2)
    const edit = async (text: string) => {
      await editor.locator(".view-lines").click()
      await page.keyboard.press("Control+a")
      await page.keyboard.insertText(text)
      await expect(toolbar.locator('[data-slot="editor-save-state"]')).toHaveText("Unsaved")
    }
    await edit("Saved with shortcut\n")
    const bounds = (await toolbar.boundingBox())!
    for (const button of await toolbar.getByRole("button").all()) {
      const box = (await button.boundingBox())!
      expect(box.x).toBeGreaterThanOrEqual(bounds.x - 1)
      expect(box.x + box.width).toBeLessThanOrEqual(bounds.x + bounds.width + 1)
      expect(Math.abs(box.y + box.height / 2 - bounds.y - bounds.height / 2)).toBeLessThan(2)
    }
    await expect(toolbar.getByRole("button", { name: "Save", exact: true })).toHaveCount(0)
    await page.keyboard.press("Control+s")
    await expect(toolbar.locator('[data-slot="editor-save-state"]')).toHaveCount(0)
    expect(writes).toEqual([{ path: "docs/demo.html", content: "Saved with shortcut\n", expectedContent: html }])
    await edit("Discard this draft")
    await toolbar.getByRole("button", { name: "Discard changes", exact: true }).click()
    const confirmation = page.getByRole("dialog", { name: "Discard changes" })
    await expect(confirmation.getByRole("button", { name: "Cancel" })).toBeFocused()
    await page.keyboard.press("Escape")
    await expect(confirmation).toBeHidden()
    await expect(editor.locator(".view-lines")).toContainText("Discard this draft")
    await toolbar.getByRole("button", { name: "Discard changes", exact: true }).click()
    await confirmation.getByRole("button", { name: "Discard changes", exact: true }).click()
    await expect(editor.locator(".view-lines")).toContainText("Saved with shortcut")
    await expect(toolbar.getByRole("button", { name: "Discard changes", exact: true })).toHaveCount(0)
    await page.screenshot({ path: info.outputPath(`merged-editor-${width}.png`) })
    await toolbar.screenshot({ path: info.outputPath(`file-toolbar-${width}.png`) })
    await toolbar.getByRole("button", { name: "More file actions", exact: true }).click()
    await page.getByRole("menuitem", { name: "Preview", exact: true }).click()
    await expect(editor).toHaveCount(0)
    await expect(toolbar.getByRole("button", { name: "Save", exact: true })).toHaveCount(0)
    await expect(toolbar.locator(".web-file-toolbar-group")).toHaveCount(4)
  })
