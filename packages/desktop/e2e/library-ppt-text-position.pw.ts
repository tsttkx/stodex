import { _electron, expect, test } from "@playwright/test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { captureLibraryWindow } from "./library-screenshot"
import { expectCriticalText } from "./library-theme"

const require = createRequire(import.meta.url)

test("native PowerPoint clicks and types at the rendered character without moving the slide", async ({ request }, info) => {
  test.setTimeout(180_000)
  const root = info.outputPath("profile")
  const desktop = resolve(root, "desktop")
  await mkdir(desktop, { recursive: true })
  await Promise.all([
    writeFile(resolve(desktop, "stodex.settings"), JSON.stringify({ windowIds: ["library-ppt-text"] })),
    writeFile(resolve(desktop, "stodex.global.dat"), JSON.stringify({ language: JSON.stringify({ locale: "zh" }) })),
  ])
  const { strFromU8, strToU8, unzipSync, zipSync } = createRequire(new URL("../../app/package.json", import.meta.url))("fflate")
  const fixture = new URL("./fixtures/library/交付演示.pptx", import.meta.url)
  const originalFixture = await readFile(fixture)
  const entries = unzipSync(originalFixture)
  const first = "One centered line"
  const second = "Different right line"
  const slidePath = "ppt/slides/slide1.xml"
  const relationshipsPath = "ppt/slides/_rels/slide1.xml.rels"
  const link = "https://example.test/powerpoint-text"
  entries[relationshipsPath] = strToU8(strFromU8(entries[relationshipsPath]).replace("</Relationships>",
    `<Relationship Id="rId700" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${link}" TargetMode="External"/></Relationships>`))
  const dimensions = /<p:sldSz\s+cx="(\d+)"\s+cy="(\d+)"/.exec(strFromU8(entries["ppt/presentation.xml"]))
  if (!dimensions) throw new Error("The fixture needs a slide size")
  const width = Number(dimensions[1])
  const height = Number(dimensions[2])
  const shape = `<p:sp><p:nvSpPr><p:cNvPr id="20" name="Anchored text"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>
    <p:spPr><a:xfrm><a:off x="${Math.round(width * 0.54)}" y="${Math.round(height * 0.35)}"/>
    <a:ext cx="${Math.round(width * 0.4)}" cy="${Math.round(height * 0.4)}"/></a:xfrm>
    <a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
    <p:txBody><a:bodyPr anchor="b"/><a:lstStyle/>
    <a:p><a:pPr algn="ctr"/><a:r><a:rPr sz="2000"><a:latin typeface="Arial"/></a:rPr><a:t>${first}</a:t></a:r></a:p>
    <a:p><a:pPr algn="r"/>
    <a:r><a:rPr sz="2400"><a:latin typeface="Arial"/></a:rPr><a:t>Differ</a:t></a:r>
    <a:r><a:rPr sz="2400" b="1"><a:solidFill><a:srgbClr val="17438A"/></a:solidFill><a:latin typeface="Arial"/><a:hlinkClick r:id="rId700"/></a:rPr><a:t>ent right</a:t></a:r>
    <a:r><a:rPr sz="2400"><a:latin typeface="Arial"/></a:rPr><a:t> line</a:t></a:r></a:p>
    </p:txBody></p:sp>`
  entries[slidePath] = strToU8(strFromU8(entries[slidePath]).replace("</p:spTree>", `${shape}</p:spTree>`))
  const originalPptx = Buffer.from(zipSync(entries))
  const deviceScale = process.env.STODEX_PPT_DEVICE_SCALE ?? "1"
  const app = await _electron.launch({
    executablePath: process.env.STODEX_ELECTRON_EXECUTABLE ?? require("electron"),
    args: [`--force-device-scale-factor=${deviceScale}`, ...(process.env.STODEX_ELECTRON_EXECUTABLE ? [] : [resolve(".")])],
    env: { ...process.env, STODEX_TEST_ONBOARDING: "1", STODEX_TEST_ROOT: root, STODEX_TEST_BACKGROUND: "1" },
    timeout: 60_000,
  })
  try {
    const page = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1460, 940))
    await expect(page.locator('[data-component="web-layout"]')).toBeVisible()
    expect(await page.evaluate(() => window.devicePixelRatio)).toBe(Number(deviceScale))
    const server = await page.evaluate(() => window.api.awaitInitialization())
    const authorization = `Basic ${Buffer.from(`${server.username}:${server.password}`).toString("base64")}`
    const init = await request.post(`${server.url}/web/workbench/library/initialize`, { headers: { authorization }, data: {} })
    expect(init.ok(), await init.text()).toBe(true)
    const { directory } = await init.json() as { directory: string }
    const headers = { authorization, "x-stodex-directory": directory }
    const uploaded = await request.post(`${server.url}/web/workbench/library/files`, {
      headers, data: { filename: "文字位置验收.pptx", base64: originalPptx.toString("base64") },
    })
    expect(uploaded.ok(), await uploaded.text()).toBe(true)
    const original = await uploaded.json() as { id: string; data: { path: string } }
    await page.locator('[data-action="activity-library"]').click()
    const library = page.locator('.wb-page[data-page="library"]')
    await library.locator(".wb-navigation").getByRole("button", { name: "幻灯片", exact: true }).click()
    await library.locator(".wb-main").getByRole("button", { name: /文字位置验收/ }).click()
    const canvas = library.locator(".wb-slide-canvas")
    const image = canvas.locator(":scope > img")
    const object = canvas.locator('[data-slide-object="20"]')
    const input = canvas.locator(".wb-slide-text-input")
    const caret = canvas.locator(".wb-slide-text-guides polyline")
    await expect(object).toBeVisible()
    const originalImage = await image.getAttribute("src")
    const canvasBefore = await canvas.boundingBox()
    const objectBefore = await object.boundingBox()
    if (!canvasBefore || !objectBefore) throw new Error("The slide canvas and text shape must be visible")
    const renderedSecondLine = () => image.evaluate((element: HTMLImageElement) => {
      const source = decodeURIComponent(element.src.slice(element.src.indexOf(",") + 1))
      const svg = new DOMParser().parseFromString(source, "image/svg+xml")
      return svg.querySelector('[data-pptx-shape-id="20"] [data-pptx-paragraph="1"] > text:has(tspan)')?.textContent
    })
    const renderedLink = () => image.evaluate((element: HTMLImageElement) => {
      const source = decodeURIComponent(element.src.slice(element.src.indexOf(",") + 1))
      const svg = new DOMParser().parseFromString(source, "image/svg+xml")
      return svg.querySelector('[data-pptx-shape-id="20"] a')?.getAttribute("href") ?? null
    })

    const glyphPoint = (paragraph: number, offset: number) => canvas.evaluate((element, input) => {
      const image = element.querySelector("img")
      if (!image) throw new Error("Missing rendered slide")
      const source = decodeURIComponent(image.src.slice(image.src.indexOf(",") + 1))
      // Measure the full rendered fixture independently of the editor's hit testing.
      const svg = new DOMParser().parseFromString(source, "image/svg+xml").documentElement as unknown as SVGSVGElement
      svg.style.cssText = "position:absolute;inset:0;width:100%;height:100%;visibility:hidden;pointer-events:none"
      element.append(svg)
      try {
        const glyphs = svg.querySelector<SVGTextElement>(
          `[data-pptx-shape-id="20"] [data-pptx-paragraph="${input.paragraph}"] > text:has(tspan)`,
        )
        const matrix = glyphs?.getScreenCTM()
        if (!glyphs || !matrix) throw new Error("Missing rendered text line")
        const leading = glyphs.getStartPositionOfChar(input.offset)
        const extent = glyphs.getExtentOfChar(input.offset)
        const point = new DOMPoint(leading.x + 0.25, extent.y + extent.height / 2).matrixTransform(matrix)
        const rect = glyphs.getBoundingClientRect()
        return { x: point.x, y: point.y, rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } }
      } finally {
        svg.remove()
      }
    }, { paragraph, offset })

    const centered = await glyphPoint(0, 4)
    const right = await glyphPoint(1, 10)
    const capture = async (name: string) => {
      const viewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight, scale: window.devicePixelRatio }))
      const result = await app.evaluate(async ({ BrowserWindow, nativeImage }, options) => {
        const contents = BrowserWindow.getAllWindows()[0].webContents
        await contents.capturePage()
        const screenshot = await contents.capturePage()
        // Decode the physical pixels as 1x, then map CSS rectangles using the actual bitmap dimensions.
        const bitmap = nativeImage.createFromBuffer(screenshot.toPNG({ scaleFactor: options.viewport.scale }))
        const size = bitmap.getSize()
        const sx = size.width / options.viewport.width
        const sy = size.height / options.viewport.height
        const crop = (area: { x: number; y: number; width: number; height: number }) => {
          const x = Math.floor(area.x * sx)
          const y = Math.floor(area.y * sy)
          return { x, y, width: Math.ceil((area.x + area.width) * sx) - x, height: Math.ceil((area.y + area.height) * sy) - y }
        }
        return {
          slide: bitmap.crop(crop(options.slide)).toPNG().toString("base64"),
          secondLine: bitmap.crop(crop(options.text)).toPNG().toString("base64"),
        }
      }, { slide: canvasBefore, text: right.rect, viewport })
      await writeFile(info.outputPath(name), Buffer.from(result.slide, "base64"))
      return result.secondLine
    }
    const pixelsBefore = await capture("PPT-before-text-click.png")
    await page.mouse.click(centered.x, centered.y)
    await expect(input).toBeFocused()
    await expect.poll(() => input.evaluate((element: HTMLTextAreaElement) => element.selectionStart)).toBe(4)
    await expect(caret).toHaveCount(1)
    expect(await image.getAttribute("src")).toBe(originalImage)
    expect(await canvas.boundingBox()).toEqual(canvasBefore)
    expect(await object.boundingBox()).toEqual(objectBefore)
    const format = canvas.locator("[data-slide-format]")
    const comment = format.getByRole("button", { name: "评论", exact: true })
    await expect(comment).toBeVisible()
    const toolBounds = await format.boundingBox()
    if (!toolBounds) throw new Error("Missing the text formatting tools")
    expect(toolBounds.x).toBeGreaterThanOrEqual(canvasBefore.x)
    expect(toolBounds.x + toolBounds.width).toBeLessThanOrEqual(canvasBefore.x + canvasBefore.width)
    const toolLines = await format.locator(".wb-slide-format-row").evaluate((element) =>
      Array.from(element.querySelectorAll("button, select, input"), (control) => {
        const rect = control.getBoundingClientRect()
        return rect.y + rect.height / 2
      }))
    expect(toolLines).toHaveLength(8)
    expect(Math.max(...toolLines) - Math.min(...toolLines)).toBeLessThanOrEqual(1)
    expect(await capture("PPT-after-text-click.png")).toBe(pixelsBefore)
    await input.press("Control+End")
    await input.press("Enter")
    await expect(input).toHaveValue(`${first}\n${second}\n`)
    await expect.poll(() => input.evaluate((element: HTMLTextAreaElement) => element.selectionStart))
      .toBe(first.length + second.length + 2)
    await expect(caret).toHaveCount(0)
    await input.press("Control+Z")
    await expect(input).toHaveValue(`${first}\n${second}`)
    await page.mouse.click(right.x, right.y)
    const offset = first.length + 1 + 10
    await expect.poll(() => input.evaluate((element: HTMLTextAreaElement) => element.selectionStart)).toBe(offset)
    const points = await caret.getAttribute("points")
    expect(Number(points?.split(",")[0]) + canvasBefore.x).toBeCloseTo(right.x, 0)
    await input.evaluate((element: HTMLTextAreaElement, start) => element.setSelectionRange(start, start + "ent right".length), first.length + 1 + 6)
    await page.keyboard.press("Backspace")
    await expect.poll(renderedSecondLine).toBe("Differ line")
    await expect.poll(renderedLink).toBe(null)
    await page.keyboard.press("Control+Z")
    await expect(input).toHaveValue(`${first}\n${second}`)
    await expect.poll(renderedSecondLine).toBe(second)
    await expect.poll(renderedLink).toBe(link)
    expect(await image.getAttribute("src")).toBe(originalImage)
    await page.mouse.click(right.x, right.y)
    await page.keyboard.insertText("!")
    const revised = `${second.slice(0, 10)}!${second.slice(10)}`
    await expect(input).toHaveValue(`${first}\n${revised}`)
    await expect.poll(renderedSecondLine).toBe(revised)
    expect(await canvas.boundingBox()).toEqual(canvasBefore)
    expect(await object.boundingBox()).toEqual(objectBefore)
    await library.getByRole("button", { name: "幻灯片 2", exact: true }).click()
    await expect(input).toHaveCount(0)
    await library.getByRole("button", { name: "幻灯片 1", exact: true }).click()
    await expect.poll(renderedSecondLine).toBe(revised)
    await object.click()
    const handle = canvas.locator(".wb-slide-move-handle")
    const move = await handle.boundingBox()
    if (!move) throw new Error("Missing the text shape's move handle")
    await page.mouse.move(move.x + move.width / 2, move.y + move.height / 2)
    await page.mouse.down()
    await page.mouse.move(move.x + move.width / 2 - 21, move.y + move.height / 2 - 12, { steps: 5 })
    await page.mouse.up()
    await expect.poll(async () => (await object.boundingBox())?.x).toBeCloseTo(objectBefore.x - 21, 0)
    await expect.poll(async () => (await object.boundingBox())?.y).toBeCloseTo(objectBefore.y - 12, 0)
    expect(await canvas.boundingBox()).toEqual(canvasBefore)
    const save = library.locator(".wb-slide-save")
    await expect(save.getByRole("status")).toHaveText("已保存")
    const saved = await request.get(`${server.url}/web/workbench/item?id=${original.id}`, { headers })
    expect(saved.ok(), await saved.text()).toBe(true)
    const item = await saved.json() as { data: { path: string } }
    expect(item.data.path).not.toBe(original.data.path)
    expect((await readFile(resolve(directory, original.data.path))).equals(originalPptx)).toBe(true)
    expect((await readFile(fixture)).equals(originalFixture)).toBe(true)
    const revisedEntries = unzipSync(await readFile(resolve(directory, item.data.path)))
    const xml = strFromU8(revisedEntries[slidePath])
    expect(Buffer.from(revisedEntries["ppt/slides/slide2.xml"]).equals(entries["ppt/slides/slide2.xml"])).toBe(true)
    expect([...xml.matchAll(/<a:t[^>]*>([^<]*)<\/a:t>/g)].map((match) => match[1]).join("")).toContain(revised)
    expect(xml).toContain('anchor="b"')
    expect(xml).toContain('algn="ctr"')
    expect(xml).toContain('algn="r"')
    expect(xml).toContain('val="17438A"')
    expect(strFromU8(revisedEntries[relationshipsPath])).toContain(link)
    await test.step("deletes the text frame from the canvas, thumbnail and saved PowerPoint", async () => {
      await object.click()
      await expect(input).toBeFocused()
      await input.press("Escape")
      await expect(object).toBeFocused()
      await page.keyboard.press("Delete")
      await expect(object).toHaveCount(0)
      await expect(canvas.locator(".wb-slide-object-outline, .wb-slide-format")).toHaveCount(0)
      const thumbnail = library.getByRole("button", { name: "幻灯片 1", exact: true }).locator("img")
      for (const preview of [image, thumbnail]) {
        await expect.poll(async () => decodeURIComponent(await preview.getAttribute("src") ?? "")).not.toContain(first)
      }
      const addBox = library.getByRole("button", { name: "插入文本框", exact: true })
      for (const action of ["border", "handle", "menu"]) {
        await addBox.click()
        await expect(input).toBeFocused()
        if (action === "border") await input.fill("仅删除这个框体")
        const frame = canvas.locator(".wb-slide-object-outline")
        const id = await frame.getAttribute("data-slide-object-selection")
        expect(id).toBeTruthy()
        if (action === "border") {
          const rect = (await frame.boundingBox())!
          await page.mouse.click(rect.x + rect.width / 2, rect.y + rect.height)
          await page.keyboard.press("Backspace")
        }
        if (action === "handle") {
          await frame.getByRole("button", { name: "移动对象", exact: true }).click()
          await page.keyboard.press("Delete")
        }
        if (action === "menu") {
          await canvas.getByRole("button", { name: "更多文字格式", exact: true }).click()
          const remove = canvas.getByRole("button", { name: "删除文本框", exact: true })
          await expectCriticalText(remove)
          await remove.click()
        }
        await expect(canvas.locator(`[data-slide-object="${id}"]`)).toHaveCount(0)
        await expect(frame).toHaveCount(0)
      }
      await expect(save.getByRole("status")).toHaveText("已保存")
      const latest = await request.get(`${server.url}/web/workbench/item?id=${original.id}`, { headers })
      expect(latest.ok()).toBe(true)
      const file = await latest.json() as { data: { path: string } }
      const parts = unzipSync(await readFile(resolve(directory, file.data.path)))
      const output = strFromU8(parts[slidePath])
      expect(output).not.toContain('name="Anchored text"')
      expect(output).not.toContain("仅删除这个框体")
      // Compare the actual number of DrawingML shape records to the unmodified imported slide.
      expect(output.match(/<p:sp>/g)?.length ?? 0).toBe((strFromU8(entries[slidePath]).match(/<p:sp>/g)?.length ?? 0) - 1)
      expect(Buffer.from(parts["ppt/slides/slide2.xml"]).equals(entries["ppt/slides/slide2.xml"])).toBe(true)
      await library.locator(".wb-navigation").getByRole("button", { name: "幻灯片", exact: true }).click()
      await library.locator(".wb-main").getByRole("button", { name: /文字位置验收/ }).click()
      await expect(image).toBeVisible()
      await expect(object).toHaveCount(0)
      await captureLibraryWindow(app, info.outputPath("PPT-text-frame-deleted.png"))
    })
  } finally {
    await app.close()
  }
})
