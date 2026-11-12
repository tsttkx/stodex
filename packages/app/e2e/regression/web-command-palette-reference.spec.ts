import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { session, sessionID } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"

for (const width of [1440, 390]) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`command and file menus use the compact reference style at ${width}px in ${colorScheme}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 })
      await page.emulateMedia({ colorScheme })
      await mockStodexServer(page, {
        sessions: [session()],
        directory: session().directory,
        project: fixture.project,
        provider: fixture.provider,
        pageMessages: () => ({ items: [] }),
      })
      await page.route(
        (url) => url.pathname === "/command",
        (route) =>
          route.fulfill({
            json: [
              {
                name: "expert-manager",
                description: "检查实现与交付质量",
                template: "$ARGUMENTS",
                source: "skill",
                hints: [],
              },
              { name: "search-notes", description: "查找项目资料", template: "$ARGUMENTS", source: "mcp", hints: [] },
            ],
          }),
      )
      await page.route(
        (url) => url.pathname === "/file",
        (route) =>
          route.fulfill({
            json: [
              { path: "src", name: "src", type: "directory" },
              { path: "README.md", name: "README.md", type: "file" },
            ],
          }),
      )
      await page.addInitScript(() =>
        localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "zh" })),
      )
      await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
      const editor = page.locator('[data-component="prompt-input"]')
      await expect(editor).toHaveAttribute("contenteditable", "true")
      await editor.fill("/")
      const commands = page.locator(".prompt-command-popover")
      await expect(commands).toBeInViewport()
      await expect(commands.locator(".prompt-menu-group")).toHaveText(["命令", "技能", "MCP"])
      for (const [name, icon] of [
        ["model", "plugin"],
        ["mcp", "mcp"],
        ["loop", "clock"],
        ["keybindings", "keyboard"],
      ]) {
        await expect(commands.locator(`button[aria-label^="/${name} "] [data-command-icon]`)).toHaveAttribute(
          "data-command-icon",
          icon,
        )
      }
      const row = commands.locator(".prompt-command-option").first()
      await expect.poll(async () => Math.round((await row.boundingBox())!.height)).toBe(28)
      await expect(row).toHaveCSS("border-radius", "999px")
      await commands.screenshot({ path: test.info().outputPath(`commands-${width}-${colorScheme}.png`) })
      await editor.press("Escape")
      await editor.fill("@")
      const files = page.locator(".prompt-mention-popover")
      await expect(files.getByRole("button")).toHaveCount(2)
      await expect
        .poll(async () => Math.round((await files.getByRole("button").first().boundingBox())!.height))
        .toBe(28)
      expect(await files.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1)
      await files.screenshot({ path: test.info().outputPath(`files-${width}-${colorScheme}.png`) })
    })
  }
}
