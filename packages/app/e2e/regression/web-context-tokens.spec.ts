import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { session, sessionID, assistantMessage, textPart } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"

test.beforeEach(async ({ page }) => {
  await mockStodexServer(page, {
    sessions: [session()],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({ items: [] }),
  })
  await page.addInitScript(() => localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "zh" })))
  await page.route(
    (url) => /^\/api\/session\/[^/]+\/(model|agent)$/.test(url.pathname),
    (route) => route.fulfill({ json: true }),
  )
  await page.route(
    (url) => /^\/api\/session\/[^/]+\/runtime\/open$/.test(url.pathname),
    (route) => route.fulfill({ json: true }),
  )
})

for (const source of ["skill", "mcp", "command"]) {
  test(`${source} inserts a removable token and retains the submitted command arguments`, async ({ page }) => {
    await page.route(
      (url) => url.pathname === "/command",
      (route) =>
        route.fulfill({
          json: [{ name: "expert-manager", description: "检查所选项目", template: "$ARGUMENTS", source, hints: [] }],
        }),
    )
    const requests: { command: string; arguments: string }[] = []
    await page.route(
      (url) => /^\/session\/[^/]+\/command$/.test(url.pathname),
      (route) => {
        requests.push(route.request().postDataJSON())
        return route.fulfill({ json: assistantMessage([textPart("prt_token_result", "Done")]) })
      },
    )
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
    const editor = page.locator('[data-component="prompt-input"]')
    await expect(editor).toHaveAttribute("contenteditable", "true")
    await editor.fill("/expert-manager")
    await page.locator('[data-slash-id="custom.expert-manager"]').click()
    const token = editor.locator('[data-type="command"]')
    await expect(token).toHaveText("/expert-manager")
    await expect(token).toHaveAttribute("contenteditable", "false")
    await editor.pressSequentially("中文 参数")
    await expect(editor).toHaveText("/expert-manager 中文 参数")
    await token.hover()
    const remove = token.getByRole("button", { name: "移除引用 /expert-manager", exact: true })
    await expect(remove).toHaveCSS("opacity", "1")
    await page.screenshot({ path: test.info().outputPath(`context-token-${source}.png`) })
    await remove.click()
    await expect(token).toHaveCount(0)
    await expect(editor).toHaveText(" 中文 参数")
    expect(requests).toEqual([])
    await editor.fill("/expert-manager")
    await page.locator('[data-slash-id="custom.expert-manager"]').click()
    await token.getByRole("button").focus()
    await page.keyboard.press("Enter")
    await expect(token).toHaveCount(0)
    expect(requests).toEqual([])
    await editor.fill("/expert-manager")
    await page.locator('[data-slash-id="custom.expert-manager"]').click()
    await editor.pressSequentially("中文 参数")
    await editor.press("Enter")
    await expect.poll(() => requests.length).toBe(1)
    expect(requests[0]).toMatchObject({ command: "expert-manager", arguments: "中文 参数" })
  })
}

test("file tokens keep their real path and remove only the selected reference", async ({ page }) => {
  await page.route(
    (url) => url.pathname === "/file",
    (route) =>
      route.fulfill({
        json: [{ path: "资料/审查报告.md", name: "审查报告.md", type: "file" }],
      }),
  )
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  const editor = page.locator('[data-component="prompt-input"]')
  await expect(editor).toHaveAttribute("contenteditable", "true")
  await editor.fill("@")
  await page.locator('[data-at-path="资料/审查报告.md"]').click()
  const token = editor.locator('[data-type="file"]')
  await expect(token).toHaveAttribute("data-path", "资料/审查报告.md")
  await editor.pressSequentially("请检查")
  await token.hover()
  await token.getByRole("button").click()
  await expect(token).toHaveCount(0)
  await expect(editor).toHaveText(" 请检查")
})
