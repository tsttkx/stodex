import { expect, test } from "@playwright/test"
import { mockStodexServer } from "../utils/mock-server"
import { expectAppVisible } from "../utils/waits"

const draftID = "draft_new_session_panel_corner"
const directory = "C:/Stodex/NewSessionPanelCorner"
const server = `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`

test.use({
  viewport: { width: 935, height: 522 },
  deviceScaleFactor: 1,
})

test("matches the panel corners to the dark new-session background", async ({ page }, testInfo) => {
  await mockStodexServer(page, {
    directory,
    project: {
      id: "proj_new_session_panel_corner",
      worktree: directory,
      vcs: "git",
      name: "new-session-panel-corner",
      time: { created: 1700000000000, updated: 1700000000000 },
      sandboxes: [],
    },
    provider: { all: [], connected: [], default: {} },
    sessions: [],
    pageMessages: () => ({ items: [] }),
  })
  await page.addInitScript(
    ({ directory, draftID, server }) => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem("stodex-theme-id", "oc-2")
      localStorage.setItem("stodex-color-scheme", "dark")
      localStorage.setItem(
        "stodex.global.dat:server",
        JSON.stringify({
          projects: { local: [{ worktree: directory, expanded: true }] },
          lastProject: { local: directory },
        }),
      )
      localStorage.setItem(
        "stodex.window.browser.dat:tabs",
        JSON.stringify([{ type: "draft", draftID, server, directory }]),
      )
    },
    { directory, draftID, server },
  )

  await page.goto(`/new-session?draftId=${draftID}`)
  await expectAppVisible(page.locator('[data-component="prompt-input"]'))
  await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "dark")
  // The development help button casts a shadow over the bottom-right panel corner.
  const help = page.getByRole("button", { name: "Help", exact: true })
  if (await help.count()) {
    await help.click()
    await page.getByRole("button", { name: "Close", exact: true }).click()
    await expect(help).toHaveCount(0)
  }
  const panel = page.locator('main div[class*="rounded-[10px]"][class*="overflow-hidden"]')
  await expect(panel).toHaveCount(1)
  const box = await panel.boundingBox()
  if (!box) throw new Error("New-session panel bounds are unavailable")

  const screenshot = await page.screenshot({ path: testInfo.outputPath("new-session-dark.png") })
  const pixels = await page.evaluate(
    async ({ source, points, background }) => {
      const image = new Image()
      image.src = source
      await image.decode()
      const canvas = document.createElement("canvas")
      canvas.width = image.naturalWidth
      canvas.height = image.naturalHeight
      const context = canvas.getContext("2d")
      if (!context) throw new Error("2D canvas is unavailable")
      context.drawImage(image, 0, 0)
      const corners = points.map((point) => Array.from(context.getImageData(point.x, point.y, 1, 1).data))
      // Compare pixels from the same screenshot to avoid CSS-to-canvas color conversion rounding.
      return { corners, expected: Array.from(context.getImageData(background.x, background.y, 1, 1).data) }
    },
    {
      source: `data:image/png;base64,${screenshot.toString("base64")}`,
      background: { x: Math.floor(box.x) + 12, y: Math.floor(box.y) + 12 },
      points: [
        { x: Math.floor(box.x), y: Math.floor(box.y) },
        { x: Math.ceil(box.x + box.width) - 1, y: Math.floor(box.y) },
        { x: Math.floor(box.x), y: Math.ceil(box.y + box.height) - 1 },
        { x: Math.ceil(box.x + box.width) - 1, y: Math.ceil(box.y + box.height) - 1 },
      ],
    },
  )

  expect(pixels.expected[3]).toBe(255)
  for (const corner of pixels.corners) expect(corner).toEqual(pixels.expected)
})
