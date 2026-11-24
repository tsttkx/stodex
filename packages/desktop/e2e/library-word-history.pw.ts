import { _electron, expect, test } from "@playwright/test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { resolve } from "node:path"

const require = createRequire(import.meta.url)
const requireApp = createRequire(new URL("../../app/package.json", import.meta.url))

test("native Word history previews and restores the exact archived DOCX after a binary replacement", async ({ request }, info) => {
  test.setTimeout(150_000)
  const root = info.outputPath("profile")
  const desktop = resolve(root, "desktop")
  await mkdir(desktop, { recursive: true })
  await Promise.all([
    writeFile(resolve(desktop, "stodex.settings"), JSON.stringify({ windowIds: ["library-word-history"] })),
    writeFile(resolve(desktop, "stodex.global.dat"), JSON.stringify({ language: JSON.stringify({ locale: "zh" }) })),
  ])
  const fixture = await readFile(new URL("./fixtures/library/Turtle C 题目与答案.docx", import.meta.url))
  const { strFromU8, strToU8, unzipSync, zipSync } = requireApp("fflate") as {
    strFromU8: (bytes: Uint8Array) => string
    strToU8: (text: string) => Uint8Array
    unzipSync: (bytes: Uint8Array) => Record<string, Uint8Array>
    zipSync: (parts: Record<string, Uint8Array>) => Uint8Array
  }
  const parts = unzipSync(fixture)
  const path = "word/document.xml"
  const original = strFromU8(parts[path])
  expect(original.match(/已核对/g)).toHaveLength(1)
  const firstText = "Word 第一版归档"
  const secondText = "Word 第二版内容"
  const makeVersion = (text: string) => Buffer.from(zipSync({ ...parts, [path]: strToU8(original.replace("已核对", text)) }))
  const firstBytes = makeVersion(firstText)
  const secondBytes = makeVersion(secondText)
  expect(firstBytes.equals(secondBytes)).toBe(false)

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
    const filename = "Word-历史回读验收.docx"
    type Revision = { id: string; revision: string; data: { path: string }; versionPath: string }
    const upload = async (bytes: Buffer, previous?: Revision) => {
      const response = await request.post(`${server.url}/web/workbench/library/files`, {
        headers, data: { filename, base64: bytes.toString("base64"), id: previous?.id, expectedRevision: previous?.revision },
      })
      expect(response.ok(), await response.text()).toBe(true)
      return await response.json() as Revision
    }
    const first = await upload(firstBytes)
    const second = await upload(secondBytes, first)
    expect(second.id).toBe(first.id)
    expect(second.revision).not.toBe(first.revision)
    expect(second.data.path).not.toBe(first.data.path)
    expect((await readFile(resolve(directory, first.versionPath))).equals(firstBytes)).toBe(true)
    expect((await readFile(resolve(directory, second.data.path))).equals(secondBytes)).toBe(true)

    await page.locator('[data-action="activity-library"]').click()
    const library = page.locator('.wb-page[data-page="library"]')
    const navigation = library.locator(".wb-navigation")
    const viewer = library.locator(".wb-library-file")
    const showFile = async () => {
      await navigation.getByRole("button", { name: "全部", exact: true }).click()
      await library.locator(`.wb-main .wb-items button[data-item-id="${first.id}"]`).click()
    }
    await showFile()
    const word = viewer.frameLocator(`iframe[title$="${filename}"]`)
    await expect(word.getByText(secondText, { exact: true })).toBeVisible()
    await expect(word.getByText(firstText, { exact: true })).toHaveCount(0)
    await viewer.getByRole("button", { name: "版本历史记录", exact: true }).click()
    const history = library.getByRole("complementary", { name: "版本历史记录", exact: true })
    const archived = history.getByRole("button", { name: /已保存版本|初始版本/ })
    const preview = library.getByRole("region", { name: "历史版本预览", exact: true })
    await expect(archived).toHaveCount(1)
    await archived.click()
    const archivedWord = preview.frameLocator(`iframe[title$="${filename}"]`)
    await expect(archivedWord.getByText(firstText, { exact: true })).toBeVisible()
    await expect(archivedWord.getByText(secondText, { exact: true })).toHaveCount(0)

    await history.getByRole("button", { name: "恢复此版本", exact: true }).click()
    const confirmation = page.getByRole("dialog", { name: "恢复此版本？", exact: true })
    await confirmation.getByRole("button", { name: "恢复此版本", exact: true }).click()
    await expect(confirmation).toBeHidden()
    await expect(archived).toHaveCount(2)
    await expect(preview).toBeHidden()
    const response = await request.get(`${server.url}/web/workbench/library/history`, { headers, params: { id: first.id } })
    expect(response.ok(), await response.text()).toBe(true)
    const [restored, ...older] = await response.json() as Revision[]
    expect(older.map((entry) => entry.revision)).toEqual([second.revision, first.revision])
    expect(older.map((entry) => entry.revision)).not.toContain(restored.revision)
    expect((await readFile(resolve(directory, restored.data.path))).equals(firstBytes)).toBe(true)
    expect((await readFile(resolve(directory, second.versionPath))).equals(secondBytes)).toBe(true)

    await history.getByRole("button", { name: "关闭", exact: true }).click()
    await showFile()
    await expect(word.getByText(firstText, { exact: true })).toBeVisible()
    const destination = info.outputPath("restored.docx")
    await app.evaluate(({ BrowserWindow }, file) => {
      BrowserWindow.getAllWindows()[0].webContents.session.once("will-download", (_event, item) => item.setSavePath(file))
    }, destination)
    await viewer.getByRole("button", { name: "下载文件", exact: true }).click()
    await expect.poll(() => readFile(destination).then((bytes) => bytes.equals(firstBytes), () => false)).toBe(true)
  } finally {
    await app.close()
  }
})
