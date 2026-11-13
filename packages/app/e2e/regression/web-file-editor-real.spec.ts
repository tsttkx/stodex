import { realServerHeaders } from "../utils/real-server-auth"
import { expect, test } from "@playwright/test"
import { createStodexClient } from "@stodex-ai/sdk/v2/client"
import { base64Encode } from "@stodex-ai/core/util/encode"
import fs from "node:fs/promises"
import path from "node:path"

const directory = process.env.STODEX_EDITOR_DIRECTORY ?? ""
const server = process.env.STODEX_EDITOR_SERVER ?? "http://127.0.0.1:4096"
const client = createStodexClient({ headers: realServerHeaders(), baseUrl: server, directory })

test.describe("Real workspace text editor", () => {
  test.skip(process.env.STODEX_EDITOR_E2E !== "1", "Requires a selected production host and isolated test workspace")
  test.setTimeout(120_000)

  test("retains drafts across file switches, saves exact bytes, and keeps edits after a disk conflict", async ({
    page,
  }) => {
    expect(directory).not.toBe("")
    const name = `editor-audit-${Date.now()}.txt`
    const other = `editor-other-${Date.now()}.txt`
    await fs.writeFile(path.join(directory, name), "before\r\n")
    await fs.writeFile(path.join(directory, other), "other\r\n")
    const session = (await client.session.create({ title: "Web editor audit" }, { throwOnError: true })).data!
    await page.goto(`/server/${base64Encode(server)}/session/${session.id}`)
    await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
    const open = async (name: string) => {
      await page.keyboard.press("Control+p")
      const dialog = page.getByRole("dialog")
      await expect(dialog).toBeVisible()
      await dialog.locator("input").first().fill(name)
      await dialog.getByText(name, { exact: true }).first().click()
      await expect(page.locator('[data-component="web-file-editor"]')).toBeVisible()
      await expect(page.locator('[data-component="web-file-editor"] .monaco-editor')).toBeVisible()
    }
    const workbench = page.locator('[data-component="web-file-workbench"]:visible')
    const editor = workbench.locator('[data-component="web-file-editor"]')
    const focusEditor = async () => {
      // Monaco's native EditContext uses a hidden readonly IME textarea.
      // Click its visible editing surface, as a user would, instead of focusing that helper.
      await editor.locator(".view-lines").click()
      await expect
        .poll(() =>
          editor
            .locator(".monaco-editor")
            .evaluate(
              (element) =>
                element.contains(document.activeElement) &&
                !(document.activeElement instanceof HTMLTextAreaElement && document.activeElement.readOnly),
            ),
        )
        .toBe(true)
    }
    await open(name)
    await focusEditor()
    await page.keyboard.press("Control+a")
    await page.keyboard.insertText("saved text\r\n")
    await expect(editor.locator(".view-lines")).toContainText("saved text")
    await expect(workbench.locator('[data-slot="editor-save-state"]')).toContainText(/Unsaved|未保存/)
    await open(other)
    await open(name)
    await expect(editor.locator(".view-lines")).toContainText("saved text")
    const received = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const writes: string[] = []
    await page.route("**/file/content**", async (route) => {
      if (route.request().method() !== "PUT") return route.continue()
      writes.push(route.request().postDataJSON().content)
      if (writes.length !== 1) return route.continue()
      const response = await route.fetch({
        headers: { ...route.request().headers(), ...realServerHeaders() },
      })
      received.resolve()
      await release.promise
      await route.fulfill({ response })
    })
    await focusEditor()
    await page.keyboard.press("Control+s")
    await received.promise
    await page.keyboard.press("Control+a")
    await page.keyboard.insertText("edited during save\r\n")
    release.resolve()
    await expect.poll(() => fs.readFile(path.join(directory, name), "utf8")).toBe("edited during save\r\n")
    await expect(workbench.locator('[data-slot="editor-save-state"]')).toHaveCount(0)
    expect(writes).toEqual(["saved text\r\n", "edited during save\r\n"])
    await page.unroute("**/file/content**")

    await focusEditor()
    await page.keyboard.press("Control+a")
    await page.keyboard.insertText("retained draft\r\n")
    await fs.writeFile(path.join(directory, name), "external edit\r\n")
    const conflict = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/file/content" && response.request().method() === "PUT",
    )
    await page.keyboard.press("Control+s")
    expect((await conflict).status()).toBe(409)
    await expect(editor.getByRole("alert")).toContainText("File changed on disk")
    await expect(editor.locator(".view-lines")).toContainText("retained draft")
    expect(await fs.readFile(path.join(directory, name), "utf8")).toBe("external edit\r\n")
    await open(other)
    await open(name)
    await expect(editor.locator(".view-lines")).toContainText("retained draft")
    page.once("dialog", (dialog) => void dialog.dismiss())
    await workbench.getByRole("button", { name: /Discard changes|放弃修改/ }).click()
    await expect(editor.locator(".view-lines")).toContainText("retained draft")
    page.once("dialog", (dialog) => void dialog.accept())
    await workbench.getByRole("button", { name: /Discard changes|放弃修改/ }).click()
    await expect(editor.locator(".view-lines")).toContainText("external edit")
    await expect(editor.getByRole("alert")).toHaveCount(0)
    expect(await fs.readFile(path.join(directory, name), "utf8")).toBe("external edit\r\n")
    await test.info().attach("editor-audit", {
      body: JSON.stringify({ directory, sessionID: session.id, files: [name, other] }),
      contentType: "application/json",
    })
  })
})
