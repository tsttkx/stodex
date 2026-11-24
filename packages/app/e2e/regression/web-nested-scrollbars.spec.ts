import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import {
  assistantMessage,
  session,
  sessionID,
  textPart,
  toolPart,
  userMessage,
} from "../performance/timeline-stability/fixture"

test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } })

for (const tool of ["bash", "task_output"] as const) {
  test(`${tool} nested output uses a light scrollbar until it is hovered`, async ({ page }, info) => {
    await page.setViewportSize({ width: 1280, height: 900 })
    await mockStodexServer(page, {
      sessions: [session()],
      directory: session().directory,
      project: fixture.project,
      provider: fixture.provider,
      pageMessages: () => ({
        items: [
          userMessage(),
          assistantMessage([
            toolPart(
              "prt_01_scroll",
              tool,
              "completed",
              tool === "bash" ? { command: "print test log" } : { task_id: "job_test" },
              {
                output: Array.from(
                  { length: 100 },
                  (_, i) => `Output line ${i + 1}: retain all output and scroll normally.`,
                ).join("\n"),
              },
            ),
            textPart("prt_02_result", "The complete output remains available."),
          ]),
        ],
      }),
    })
    await page.addInitScript((server) => {
      localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
    }, fixture.serverKey)
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
    await page.locator(".assistant-process-header").click()
    const row = page.locator('[data-tool-part-id="prt_01_scroll"]')
    await row.locator(".web-tool-row").click()
    const output = row.locator(tool === "bash" ? '[data-slot="bash-scroll"]' : ".web-output-box > pre")
    await expect(output).toBeVisible()
    await row.evaluate(async (element) => {
      await Promise.all(
        element.getAnimations({ subtree: true }).map((animation) => animation.finished.catch(() => undefined)),
      )
    })
    await output.scrollIntoViewIfNeeded()
    await page.mouse.move(0, 0)
    expect(await output.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true)
    expect(await output.evaluate((element) => getComputedStyle(element, "::-webkit-scrollbar").width)).toBe("8px")
    const box = (await output.boundingBox())!
    const clip = { x: box.x + box.width - 8, y: box.y + 4, width: 8, height: 20 }
    const normal = await page.screenshot({ clip })
    await page.mouse.move(box.x + 24, box.y + 24)
    expect((await page.screenshot({ clip })).equals(normal)).toBe(true)
    await info.attach("scrollbar-body-hover", { body: await output.screenshot(), contentType: "image/png" })
    await page.mouse.move(box.x + box.width - 4, box.y + 12)
    expect((await page.screenshot({ clip })).equals(normal)).toBe(false)
    await info.attach("scrollbar-thumb-hover", { body: await output.screenshot(), contentType: "image/png" })
    await page.mouse.move(box.x + 24, box.y + 24)
    expect((await page.screenshot({ clip })).equals(normal)).toBe(true)
    await page.mouse.wheel(0, 300)
    await expect.poll(() => output.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
  })
}
