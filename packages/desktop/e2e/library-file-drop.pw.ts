import { _electron, expect, test } from "@playwright/test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { resolve } from "node:path"

const require = createRequire(import.meta.url)

test("native library saves the valid files in a mixed drag-and-drop batch to the open container", async ({ request }, info) => {
  test.setTimeout(150_000)
  const root = info.outputPath("profile")
  const desktop = resolve(root, "desktop")
  await mkdir(desktop, { recursive: true })
  await Promise.all([
    writeFile(resolve(desktop, "stodex.settings"), JSON.stringify({ windowIds: ["library-file-drop"] })),
    writeFile(resolve(desktop, "stodex.global.dat"), JSON.stringify({ language: JSON.stringify({ locale: "zh" }) })),
  ])
  const app = await _electron.launch({
    executablePath: process.env.STODEX_ELECTRON_EXECUTABLE ?? require("electron"),
    args: ["--force-device-scale-factor=1", ...(process.env.STODEX_ELECTRON_EXECUTABLE ? [] : [resolve(".")])],
    env: { ...process.env, STODEX_TEST_ONBOARDING: "1", STODEX_TEST_ROOT: root, STODEX_TEST_BACKGROUND: "1" },
    timeout: 60_000,
  })
  try {
    const page = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]
      window.setContentSize(1460, 940)
      window.emit("focus")
    })
    await expect(page.locator('[data-component="web-layout"]')).toBeVisible()
    const server = await page.evaluate(() => window.api.awaitInitialization())
    const authorization = `Basic ${Buffer.from(`${server.username}:${server.password}`).toString("base64")}`
    const init = await request.post(`${server.url}/web/workbench/library/initialize`, { headers: { authorization }, data: {} })
    expect(init.ok(), await init.text()).toBe(true)
    const { directory } = await init.json() as { directory: string }
    const headers = { authorization, "x-stodex-directory": directory }
    const spaceTitle = "拖放验收空间"
    const folderTitle = "拖放验收子文件夹"
    const create = async (title: string, kind: "space" | "folder", parentID?: string) => {
      const response = await request.put(`${server.url}/web/workbench/item`, {
        headers, data: { title, description: "", parentID, data: { kind } },
      })
      expect(response.ok(), await response.text()).toBe(true)
      return (await response.json() as { id: string }).id
    }
    const spaceID = await create(spaceTitle, "space")
    const folderID = await create(folderTitle, "folder", spaceID)
    const library = page.locator('.wb-page[data-page="library"]')
    const main = library.locator(".wb-main")
    await page.locator('[data-action="activity-library"]').click()
    await library.locator(".wb-navigation").getByRole("button", { name: spaceTitle, exact: true }).click()
    await main.getByRole("tab", { name: "内容", exact: true }).click()

    const posts: string[] = []
    page.on("request", (outgoing) => {
      if (outgoing.method() !== "POST" || new URL(outgoing.url()).pathname !== "/web/workbench/library/files") return
      posts.push((outgoing.postDataJSON() as { filename: string }).filename)
    })
    const dropBatch = async (prefix: string, parentID: string) => {
      const first = { name: `${prefix}-第一份.txt`, content: "第一份文件在超限文件之前。" }
      const second = { name: `${prefix}-第二份.md`, content: "# 第二份文件在超限文件之后" }
      const rejected = `${prefix}-超过限制.txt`
      const release = Promise.withResolvers<void>()
      await page.route("**/web/workbench/library/files", async (route) => {
        if (route.request().postDataJSON()?.filename === first.name) await release.promise
        await route.continue()
      })
      const form = await main.evaluate((target, files) => {
        const transfer = new DataTransfer()
        transfer.items.add(new File([files.first.content], files.first.name, { type: "text/plain" }))
        transfer.items.add(new File([new Uint8Array(20 * 1024 * 1024 + 1)], files.rejected, { type: "text/plain" }))
        transfer.items.add(new File([files.second.content], files.second.name, { type: "text/markdown" }))
        const over = new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: transfer })
        const drop = new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer })
        target.dispatchEvent(over)
        target.dispatchEvent(drop)
        return { overAccepted: over.defaultPrevented, dropAccepted: drop.defaultPrevented }
      }, { first, second, rejected })
      expect(form).toEqual({ overAccepted: true, dropAccepted: true })
      try {
        // Size validation must be visible even while the first valid upload is still in flight.
        await expect(main.getByRole("alert")).toContainText(`${rejected} · 文件超过 20 MB 上传上限`)
      } finally {
        release.resolve()
      }
      const uploaded = await page.waitForResponse((response) => response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/web/workbench/library/files" && response.request().postDataJSON()?.filename === second.name)
      expect(uploaded.ok()).toBe(true)
      await page.unroute("**/web/workbench/library/files")
      await expect(main.getByText(first.name, { exact: true })).toBeVisible()
      await expect(main.getByText(second.name, { exact: true })).toBeVisible()
      await expect(main.getByText(rejected, { exact: true })).toHaveCount(0)
      expect(posts.splice(0)).toEqual([first.name, second.name])

      const response = await request.get(`${server.url}/web/workbench`, { headers })
      expect(response.ok(), await response.text()).toBe(true)
      const { items } = await response.json() as { items: { title: string; parentID?: string; path?: string; kind: string }[] }
      expect(items.filter((item) => item.kind === "file" && item.parentID === parentID).map((item) => item.title).sort())
        .toEqual([first.name, second.name].sort())
      expect(items.some((item) => item.title === rejected)).toBe(false)
      for (const file of [first, second]) {
        const matching = items.filter((item) => item.title === file.name)
        expect(matching).toHaveLength(1)
        expect(matching[0].parentID).toBe(parentID)
        expect(matching[0].path).toBeTruthy()
        expect(await readFile(resolve(directory, matching[0].path!), "utf8")).toEqual(file.content)
      }
    }
    await test.step("drop into the open space", async () => {
      await dropBatch("空间", spaceID)
    })
    await test.step("drop into an open subfolder, using that folder as the parent", async () => {
      await main.getByText(folderTitle, { exact: true }).click()
      await expect(main.getByRole("heading", { name: folderTitle, exact: true })).toBeVisible()
      await dropBatch("子文件夹", folderID)
    })
  } finally {
    await app.close()
  }
})
