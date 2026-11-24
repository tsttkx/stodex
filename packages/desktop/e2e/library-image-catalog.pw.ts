import { _electron, expect, test } from "@playwright/test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { resolve } from "node:path"

const require = createRequire(import.meta.url)

test("native library uploads photos, keeps reference photos, and preserves unknown image origins", async ({ request }, info) => {
  test.setTimeout(150_000)
  const root = info.outputPath("profile")
  const desktop = resolve(root, "desktop")
  await mkdir(desktop, { recursive: true })
  await Promise.all([
    writeFile(resolve(desktop, "stodex.settings"), JSON.stringify({ windowIds: ["library-image-catalog"] })),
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
    const buffer = await readFile(new URL("./fixtures/library/预览插图.png", import.meta.url))
    const oldFile = "来源未标注.png"
    const sessionFile = "会话选取上传.png"
    const uploadedFile = "本地上传.png"
    const referenceFile = "参考照片验收.png"
    await writeFile(resolve(directory, oldFile), buffer)
    const legacy = await request.put(`${server.url}/web/workbench/item`, {
      headers,
      data: { title: oldFile, description: "", sourceSessionID: "legacy-session", data: { kind: "file", path: oldFile } },
    })
    expect(legacy.ok(), await legacy.text()).toBe(true)
    // This is the request made when the Web conversation attachment picker saves an image to the library.
    const fromChat = await request.post(`${server.url}/web/workbench/library/files`, {
      headers, data: { filename: sessionFile, base64: buffer.toString("base64"), sourceSessionID: "new-session" },
    })
    expect(fromChat.ok(), await fromChat.text()).toBe(true)
    expect(await fromChat.json()).toMatchObject({ sourceSessionID: "new-session", image: { source: "uploaded" } })

    const library = page.locator('.wb-page[data-page="library"]')
    const navigation = library.locator(".wb-navigation")
    const main = library.locator(".wb-main")
    const images = navigation.getByRole("button", { name: "图像", exact: true })
    const works = main.getByRole("tab", { name: "你的作品", exact: true })
    const uploads = main.getByRole("tab", { name: "已上传", exact: true })
    const references = main.getByRole("region", { name: "参考照片", exact: true })
    const uploadedImages = main.getByRole("list", { name: "已上传", exact: true })
    const capture = async (name: string) => {
      const png = await app.evaluate(async ({ BrowserWindow }) => {
        const contents = BrowserWindow.getAllWindows()[0].webContents
        await contents.capturePage()
        return (await contents.capturePage()).toPNG().toString("base64")
      })
      await writeFile(info.outputPath(name), Buffer.from(png, "base64"))
    }
    const uploadPhoto = async (reference: boolean) => {
      const choosing = page.waitForEvent("filechooser")
      await (reference
        ? references.getByRole("button", { name: "添加", exact: true })
        : main.getByRole("button", { name: "添加图像", exact: true })).click()
      await (await choosing).setFiles({ name: reference ? referenceFile : uploadedFile, mimeType: "image/png", buffer })
    }

    await page.locator('[data-action="activity-library"]').click()
    await images.click()
    await expect(works).toHaveAttribute("aria-selected", "true")
    await expect(references).toBeVisible()
    await expect(main.getByRole("button", { name: sessionFile, exact: true })).toHaveCount(0)
    await expect(main.getByRole("button", { name: oldFile, exact: true })).toHaveCount(0)
    await uploadPhoto(false)
    await expect(uploads).toHaveAttribute("aria-selected", "true")
    await expect(uploadedImages.getByRole("button", { name: uploadedFile, exact: true }).locator("img")).toBeVisible()
    await expect(uploadedImages.getByRole("button", { name: sessionFile, exact: true }).locator("img")).toBeVisible()
    await expect(main.getByRole("button", { name: oldFile, exact: true })).toHaveCount(0)
    await works.click()
    await uploadPhoto(true)
    await expect(works).toHaveAttribute("aria-selected", "true")
    await expect(references.getByRole("button", { name: referenceFile, exact: true }).locator("img")).toBeVisible()
    await capture("reference-photos.png")
    await uploads.click()
    await expect(uploads).toHaveAttribute("aria-selected", "true")
    await expect(references.getByRole("button", { name: referenceFile, exact: true }).locator("img")).toBeVisible()
    await expect(uploadedImages.getByRole("button", { name: uploadedFile, exact: true }).locator("img")).toBeVisible()
    await expect(uploadedImages.getByRole("button", { name: sessionFile, exact: true }).locator("img")).toBeVisible()
    await expect(uploadedImages.getByRole("button", { name: referenceFile, exact: true })).toHaveCount(0)
    await capture("uploaded-images.png")
    await references.getByRole("button", { name: referenceFile, exact: true }).click()
    await expect(library.getByRole("region", { name: referenceFile, exact: true }).locator("img")).toBeVisible()

    await page.reload({ waitUntil: "domcontentloaded" })
    await expect(page.locator('[data-component="web-layout"]')).toBeVisible()
    await page.locator('[data-action="activity-library"]').click()
    await images.click()
    await expect(references.getByRole("button", { name: referenceFile, exact: true })).toBeVisible()
    await uploads.click()
    await expect(uploadedImages.getByRole("button", { name: uploadedFile, exact: true })).toBeVisible()
    await navigation.getByRole("button", { name: "你的条目", exact: true }).click()
    await main.getByRole("tab", { name: "图像", exact: true }).click()
    await expect(main.getByRole("button", { name: oldFile, exact: true })).toBeVisible()
  } finally {
    await app.close()
  }
})
