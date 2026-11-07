import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { session } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"

test("switching conversations only searches files when the mention picker opens", async ({ page }) => {
  const first = session()
  const second = { ...first, id: "ses_mention_second", title: "Second conversation" }
  const searches: string[] = []
  await mockStodexServer(page, {
    sessions: [first, second],
    directory: first.directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({ items: [] }),
    findFiles: ({ query }) => {
      searches.push(query)
      return ["complete-note.txt"]
    },
  })
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
  }, fixture.serverKey)
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${first.id}`)
  await expect(page.locator('[data-component="session-composer-availability"]')).toHaveAttribute("aria-busy", "false")
  expect(searches).toEqual([])
  await page.locator(`.web-history-session[data-session-id="${second.id}"]`).click()
  await page.waitForURL(`**/session/${second.id}`)
  await expect(page.locator('[data-component="session-composer-availability"]')).toHaveAttribute("aria-busy", "false")
  expect(searches).toEqual([])
  const input = page.locator('[data-component="prompt-input"]')
  await input.fill("@complete-note")
  await page.getByRole("button", { name: "/ complete-note.txt", exact: true }).click()
  await expect(input.locator('[data-type="file"]')).toHaveAttribute("data-path", "complete-note.txt")
  expect(searches).toContain("complete-note")
  const count = searches.length
  await input.fill("")
  await input.fill("@")
  await expect(page.getByRole("button", { name: "/ complete-note.txt", exact: true })).toBeVisible()
  expect(searches.length).toBeGreaterThan(count)
  await input.press("Escape")
  await page.locator(`.web-history-session[data-session-id="${first.id}"]`).click()
  await page.waitForURL(`**/session/${first.id}`)
  await expect(input).toHaveText("")
})
