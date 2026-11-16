import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { session, sessionID, userMessage, assistantMessage, textPart } from "../performance/timeline-stability/fixture"

const modelName = "DeepSeek-V4.1-Flash"
const image = {
  name: "reference.png",
  mimeType: "image/png",
  buffer: Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2iV8AAAAASUVORK5CYII=",
    "base64",
  ),
}

async function setup(page: Page, name = modelName, alternate = false) {
  const user = userMessage()
  user.info.model = { ...user.info.model, variant: "high" }
  const assistant = assistantMessage([textPart("prt_answer", "输入栏布局验收")])
  assistant.info.variant = "high"
  assistant.info.tokens.input = 51_800
  const provider = structuredClone(fixture.provider)
  Object.assign(provider.all[0].models["claude-opus-4-6"], {
    name,
    limit: { context: 1_000_000 },
    capabilities: { reasoning: true },
    options: { reasoningEffort: "high" },
    cost: { input: 1, output: 1 },
    variants: {
      low: { reasoningEffort: "low" },
      medium: { reasoningEffort: "medium" },
      high: { reasoningEffort: "high" },
      xhigh: { reasoningEffort: "xhigh" },
    },
  })
  if (alternate) {
    Object.assign(provider.all[0].models, {
      "second-model": { ...provider.all[0].models["claude-opus-4-6"], id: "second-model", name: "Second model" },
    })
  }
  await mockStodexServer(page.context(), {
    provider,
    project: fixture.project,
    directory: session().directory,
    sessions: [session()],
    pageMessages: () => ({ items: [user, assistant] }),
  })
  await page.route(/\/web\/session\/context(?:\?.*)?$/, (route) =>
    route.fulfill({
      json: {
        categories: [{ name: "Messages", tokens: 51800, color: "inactive" }],
        totalTokens: 51800,
        maxTokens: 1_000_000,
        rawMaxTokens: 1_000_000,
        percentage: 5.18,
        model: modelName,
        gridRows: [],
        agents: [],
        memoryFiles: [],
        mcpTools: [],
        isAutoCompactEnabled: true,
        apiUsage: { input_tokens: 51800, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      },
    }),
  )
  await page.route(/\/api\/session\/[^/]+\/(?:runtime\/open|model|agent)(?:\?.*)?$/, (route) =>
    route.fulfill({ status: 204 }),
  )
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "zh" }))
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
  }, fixture.serverKey)
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  await expect(page.locator('[data-component="session-composer"]')).toBeVisible()
}

for (const size of [
  { width: 1440, height: 900 },
  { width: 942, height: 502 },
  { width: 650, height: 400 },
  { width: 390, height: 600 },
  { width: 320, height: 360 },
]) {
  test(`composer keeps attachments, accessible model and effort, and send inside ${size.width}x${size.height}`, async ({
    page,
  }, info) => {
    await page.setViewportSize(size)
    await setup(page, "DeepSeek-V4.1-Flash Extended Reasoning Model")
    const composer = page.locator('[data-component="session-composer"]')
    await composer.locator('input[type="file"]').setInputFiles(image)
    await composer.locator('[data-component="prompt-input"]').fill("多行草稿需要保留\n".repeat(25))
    await expect(composer.locator('[data-component="prompt-attachment"]')).toBeVisible()
    const bounds = (await composer.boundingBox())!
    expect(bounds.y).toBeGreaterThanOrEqual(0)
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(size.height - 10)
    for (const selector of [
      '[data-action="prompt-model"]',
      '[data-action="prompt-model-variant"]',
      '[data-action="prompt-submit"]',
      ".prompt-attachment-remove",
    ]) {
      const box = (await composer.locator(selector).boundingBox())!
      expect(box.x).toBeGreaterThanOrEqual(bounds.x)
      expect(box.x + box.width).toBeLessThanOrEqual(bounds.x + bounds.width)
      expect(box.y + box.height).toBeLessThanOrEqual(bounds.y + bounds.height)
    }
    const name = composer.locator('[data-action="prompt-model"] .web-model-name')
    await expect(name).toHaveText("DeepSeek-V4.1-Flash Extended Reasoning Model")
    await expect(name).toHaveCSS("white-space", "nowrap")
    await expect(name).toHaveCSS("text-overflow", "ellipsis")
    await expect(composer.locator('[data-action="prompt-model"]')).toHaveAccessibleName(
      "DeepSeek-V4.1-Flash Extended Reasoning Model",
    )
    const label = (await name.boundingBox())!
    expect(label.height).toBeLessThanOrEqual(20)
    await expect(composer.locator('[data-action="prompt-model-variant"]')).toHaveText("high")
    await page.screenshot({ path: info.outputPath("composer.png"), animations: "disabled" })
    await composer.locator(".prompt-attachment-remove").click()
    await expect(composer.locator('[data-component="prompt-attachment"]')).toHaveCount(0)
    await expect(composer.locator('[data-component="prompt-input"]')).toContainText("多行草稿需要保留")
  })
}

test("effort slider uses real levels, persists selection, resets to model default and supports keyboard", async ({
  page,
}, info) => {
  await setup(page)
  const trigger = page.locator('[data-action="prompt-model-variant"]')
  await expect(trigger).toHaveText("high")
  await trigger.click()
  const slider = page.getByRole("slider", { name: "选择推理强度" })
  await expect(slider).toHaveAttribute("max", "3")
  await expect(slider).toHaveAttribute("aria-valuetext", "high")
  await slider.press("End")
  await expect(trigger).toHaveText("xhigh")
  await page.screenshot({ path: info.outputPath("effort.png"), animations: "disabled" })
  await slider.press("Escape")
  await page.reload()
  await expect(trigger).toHaveText("xhigh")
  await trigger.click()
  await page.getByRole("button", { name: "恢复模型默认强度" }).click()
  await expect(slider).toHaveAttribute("aria-valuetext", "high")
  await page.locator(".web-effort-heading h2").click()
  await page.screenshot({ path: info.outputPath("effort-default.png"), animations: "disabled" })
  await page.locator(".web-effort-model").click()
  await expect(page.locator(".web-composer-model-menu")).toBeVisible()
  await page.screenshot({ path: info.outputPath("effort-model-menu.png"), animations: "disabled" })
  await page.locator('.web-composer-model-menu [data-option-key="stodex:claude-opus-4-6"]').hover()
  await expect(page.locator(".web-composer-model-menu")).toBeVisible()
  await page.locator('.web-composer-model-menu [data-option-key="stodex:claude-opus-4-6"]').click()
  await expect(trigger).toHaveText("high")
})

test.describe("compact composer context popover", () => {
  test.use({ viewport: { width: 776, height: 540 }, deviceScaleFactor: 1.1 })

  test("context opens above the composer without moving the ring or covering input", async ({ page }, info) => {
    await setup(page)
    const ring = page.getByRole("button", { name: "查看上下文用量" })
    const ringBounds = (await ring.boundingBox())!
    const composer = (await page.locator('[data-component="session-composer"]').boundingBox())!
    await ring.click()
    const popup = page.locator(".web-context-popover")
    await expect(popup).toContainText("5.2%")
    await expect(popup).toContainText("51.8k / 1m")
    await expect(popup.getByRole("slider")).toHaveCount(0)
    const bounds = (await popup.boundingBox())!
    expect(bounds.y).toBeGreaterThanOrEqual(0)
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(composer.y)
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(776)
    expect((await ring.boundingBox())!.y).toBeCloseTo(ringBounds.y, 0)
    await page.screenshot({
      path: info.outputPath("composer-usage.png"),
      animations: "disabled",
    })
    await page.keyboard.press("Escape")
    await expect(popup).toBeHidden()
    await page.locator('[data-component="prompt-input"]').fill("测试发送按钮")
    const send = page.locator('[data-action="prompt-submit"]')
    await expect(send).toBeEnabled()
    expect(
      await send.evaluate((button) => {
        const box = button.getBoundingClientRect()
        return button.contains(document.elementFromPoint(box.right - 6, box.bottom - 6))
      }),
    ).toBe(true)
  })
})

test("compact model control stays on one row and opens without shifting the composer", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 600 })
  await setup(page)
  const composer = page.locator('[data-component="session-composer"]')
  const trigger = composer.locator('[data-action="prompt-model"]')
  const send = composer.locator('[data-action="prompt-submit"]')
  const start = (await composer.boundingBox())!
  const button = (await trigger.boundingBox())!
  const last = (await send.boundingBox())!
  expect(Math.abs(button.y + button.height / 2 - last.y - last.height / 2)).toBeLessThan(2)
  await trigger.click()
  await expect(trigger.locator(".web-effort-open-label")).toHaveAttribute("aria-hidden", "false")
  await expect(page.locator(".web-effort-popover")).toHaveCSS("animation-name", "web-composer-menu-in")
  expect((await composer.boundingBox())!.height).toBeCloseTo(start.height, 0)
  await page.keyboard.press("Escape")
  await page.emulateMedia({ reducedMotion: "reduce" })
  await trigger.click()
  await expect(page.locator(".web-effort-popover")).toHaveCSS("animation-name", "none")
  await expect(trigger.locator(".web-effort-open-label")).toHaveCSS("transition-duration", "0s")
  await page.locator(".web-effort-model").click()
  const menu = page.locator(".web-composer-model-menu")
  await expect(menu).toBeVisible()
  const bounds = (await menu.boundingBox())!
  expect(bounds.x).toBeGreaterThanOrEqual(start.x - 1)
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(start.x + start.width + 1)
})

test("model checkmark stays with the selection while the pointer moves to another row", async ({ page }) => {
  await setup(page, modelName, true)
  const trigger = page.getByRole("button", { name: modelName, exact: true })
  await trigger.click()
  await page.locator(".web-effort-model").click()
  const current = page.locator('[data-option-key="stodex:claude-opus-4-6"]')
  const next = page.locator('[data-option-key="stodex:second-model"]')
  await next.hover()
  await expect(current).toHaveAttribute("aria-checked", "true")
  await expect(current).toHaveCSS("background-color", "rgba(0, 0, 0, 0)")
  await expect(next).toHaveCSS("background-color", "rgb(242, 242, 243)")
  await next.click()
  await expect(page.getByRole("button", { name: "Second model", exact: true })).toBeVisible()
  await expect(page.locator('[data-component="prompt-input"]')).toBeFocused()
})

test("selected effort reaches the submitted prompt without changing the model", async ({ page }) => {
  await setup(page)
  const prompts: unknown[] = []
  const selections: unknown[] = []
  await page.route(/\/api\/session\/[^/]+\/model(?:\?.*)?$/, (route) => {
    selections.push(route.request().postDataJSON())
    return route.fulfill({ status: 204 })
  })
  await page.route(/\/api\/session\/[^/]+\/prompt(?:\?.*)?$/, (route) => {
    const body = route.request().postDataJSON()
    prompts.push(body)
    return route.fulfill({ json: { data: { id: body.id } } })
  })
  await page.locator('[data-action="prompt-model-variant"]').click()
  await page.getByRole("slider", { name: "选择推理强度" }).press("End")
  await page.keyboard.press("Escape")
  await page.locator('[data-component="prompt-input"]').fill("测试实际推理强度")
  await page.locator('[data-action="prompt-submit"]').click()
  await expect.poll(() => prompts.length).toBe(1)
  expect(selections).toContainEqual({ model: { providerID: "stodex", id: "claude-opus-4-6", variant: "xhigh" } })
  expect(prompts[0]).toMatchObject({ prompt: { text: "测试实际推理强度" } })
})

test("add menu aligns above the whole composer, model picker and context popover match the reference", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 942, height: 700 })
  await setup(page)
  const composer = page.locator('[data-component="session-composer"]')
  await composer.locator('[data-component="prompt-input"]').fill("保留草稿")
  await composer.locator('[data-action="prompt-attach"]').click()
  const menu = page.locator(".web-composer-add-menu")
  await expect(menu).toBeVisible()
  const bounds = (await composer.boundingBox())!
  const box = (await menu.boundingBox())!
  expect(Math.abs(box.x - bounds.x)).toBeLessThan(2)
  expect(Math.abs(box.width - bounds.width)).toBeLessThan(2)
  expect(box.y + box.height).toBeLessThanOrEqual(bounds.y)
  await page.screenshot({ path: info.outputPath("add-menu.png"), animations: "disabled" })
  await menu.press("Escape")
  await composer.locator('[data-action="prompt-model"]').click()
  await page.locator(".web-effort-model").click()
  await expect(page.locator(".web-composer-model-menu")).toBeVisible()
  await page.screenshot({ path: info.outputPath("model-menu.png"), animations: "disabled" })
  await page.locator('.web-composer-model-menu [data-option-key="stodex:claude-opus-4-6"]').click()
  await composer.getByRole("button", { name: "查看上下文用量" }).click()
  const popup = page.locator(".web-context-popover")
  await expect(popup).toBeVisible()
  await expect(popup).toContainText("上下文用量")
  await expect(popup).toContainText("5.2%")
  await expect(popup.locator("dt")).toHaveCount(5)
  await page.screenshot({ path: info.outputPath("context-popover.png"), animations: "disabled" })
  await expect(composer.locator('[data-component="prompt-input"]')).toHaveText("保留草稿")
})
