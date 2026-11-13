import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { session, sessionID, userMessage, assistantMessage, textPart } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"

async function setup(page: Page) {
  const state = { restored: false, reads: [] as string[], lists: [] as string[] }
  const paths = ["one/report.md", "two/report.md", "exports/data.csv", "docs/report.pdf", "docs/demo.html"]
  await mockStodexServer(page, {
    sessions: [session()],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({
      items: [
        userMessage(),
        assistantMessage([
          textPart(
            "prt_outputs",
            [
              "See [README](./README.md) for background.",
              "[Implementation](./src/app.tsx)",
              ...paths.map((path) => `[Delivery](./${path})`),
              "[Deleted delivery](./deleted/deep/README.md)",
            ].join("\n\n"),
          ),
        ]),
      ],
    }),
    fileList: (parent) => {
      state.lists.push(parent)
      if (parent.startsWith("deleted") && !state.restored) throw new Error("Deleted parent must not be requested")
      const files = [...paths, "README.md", ...(state.restored ? ["deleted/deep/README.md"] : [])]
      const root = parent === "." ? "" : parent + "/"
      return [
        ...new Set(files.filter((path) => path.startsWith(root)).map((path) => path.slice(root.length).split("/")[0]!)),
      ].map((name) => ({
        name,
        path: root + name,
        absolute: `${session().directory}/${root}${name}`,
        type: files.includes(root + name) ? "file" : "directory",
        ignored: false,
      }))
    },
    fileContent: (path) => {
      state.reads.push(path)
      return { type: "text", content: `# Opened ${path}` }
    },
  })
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
  }, fixture.serverKey)
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  return state
}

test("output list shows recent existing deliveries, disambiguates filenames and expands without clutter", async ({
  page,
}, info) => {
  const state = await setup(page)
  await page.locator('[data-action="subagents-menu"]').click()
  const card = page.locator('[data-component="web-session-card"]')
  const files = card.locator('[data-action="session-card-output-file"]')
  await expect(files).toHaveCount(3)
  await expect(files.first()).toContainText("demo.html")
  await expect(card).not.toContainText("README.md")
  await expect(card).not.toContainText("app.tsx")
  await card.locator('[data-action="session-card-output-more"]').click()
  await expect(files).toHaveCount(5)
  await expect(card.getByRole("button", { name: "one/report.md", exact: true })).toContainText("one")
  await expect(card.getByRole("button", { name: "two/report.md", exact: true })).toContainText("two")
  expect(state.lists).not.toContain("deleted")
  expect(state.reads).toEqual([])
  await card.screenshot({ path: info.outputPath("output-files.png") })
  await card.getByRole("button", { name: "one/report.md", exact: true }).click()
  await expect(page.locator('[data-component="web-file-preview"]')).toContainText("Opened one/report.md")
  await page.locator('[data-action="subagents-menu"]').click()
  if (await card.getByRole("button", { name: "one/report.md", exact: true }).count() === 0)
    await card.locator('[data-action="session-card-output-more"]').click()
  await card.getByRole("button", { name: "one/report.md", exact: true }).click()
  await expect(page.getByRole("tab", { name: "report.md", exact: true })).toHaveCount(1)
  expect(state.reads).toEqual(["one/report.md"])
})

test("a deleted historical link fails once, never reads missing paths, and an explicit retry can recover", async ({
  page,
}) => {
  const state = await setup(page)
  const missing = page.locator('[data-component="web-file-card"]').filter({ hasText: "Deleted delivery" })
  await missing.getByRole("button").first().click()
  const preview = page.locator('[data-component="web-file-preview"]')
  await expect(preview.getByRole("alert")).toBeVisible()
  await expect(preview).not.toContainText("Unexpected server error")
  const before = state.lists.length
  await page.getByRole("tab", { name: "README.md", exact: true }).click()
  await page.locator('[data-component="prompt-input"]').fill("Keep my draft")
  await expect(preview.getByRole("alert")).toBeVisible()
  expect(state.lists).toHaveLength(before)
  expect(state.reads).toEqual([])
  expect(state.lists).not.toContain("deleted")
  await expect(page.locator('[data-component="toast-v2"]')).toHaveCount(1)
  state.restored = true
  await preview.getByRole("button", { name: "Retry", exact: true }).click()
  await expect(preview).toContainText("Opened deleted/deep/README.md")
  expect(state.reads).toEqual(["deleted/deep/README.md"])
  await expect(page.locator('[data-component="prompt-input"]')).toHaveText("Keep my draft")
})
