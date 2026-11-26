import { base64Encode } from "@stodex-ai/core/util/encode"
import { expect, test } from "@playwright/test"
import { mockStodexServer } from "../utils/mock-server"
import { expectSessionTitle } from "../utils/waits"
import { previewPdf } from "../utils/preview-pdf"

const directory = "C:/Stodex/ReviewOpenFile"
const projectID = "proj_review_open_file"
const sessionID = "ses_review_open_file"
const title = "Review open file"
const server = `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`

test.use({ viewport: { width: 1440, height: 900 } })

test("opens and searches project files inline", async ({ page }) => {
  const searches: { query: string; dirs?: string; limit?: number }[] = []
  await mockStodexServer(page, {
    directory,
    project: {
      id: projectID,
      worktree: directory,
      vcs: "git",
      name: "open-file-project",
      time: { created: 1700000000000, updated: 1700000000000 },
      sandboxes: [],
    },
    provider: {
      all: [
        {
          id: "stodex",
          name: "Stodex",
          models: { test: { id: "test", name: "Test", limit: { context: 200_000 } } },
        },
      ],
      connected: ["stodex"],
      default: { providerID: "stodex", modelID: "test" },
    },
    sessions: [
      {
        id: sessionID,
        slug: sessionID,
        projectID,
        directory,
        title,
        version: "dev",
        time: { created: 1700000000000, updated: 1700000000000 },
      },
    ],
    vcsDiff: [fileDiff("src/changed.ts")],
    fileList: (path) => {
      if (path === "src") return [{ ...fileNode("nested.ts"), path: "src/nested.ts", absolute: `${directory}/src/nested.ts` }]
      if (path) return []
      return [
        fileNode("README.md"),
        fileNode("report.pdf"),
        { name: "src", path: "src", absolute: `${directory}/src`, type: "directory", ignored: false },
      ]
    },
    fileContent: (path) =>
      path.endsWith(".pdf")
        ? { type: "binary", content: previewPdf(), encoding: "base64", mimeType: "application/pdf" }
        : { type: "text", content: `contents:${path}` },
    findFiles: (input) => {
      searches.push(input)
      return input.query === "nested" ? ["src/nested.ts"] : []
    },
    pageMessages: () => ({ items: [] }),
  })
  await page.addInitScript(
    ({ directory, server, sessionID }) => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem(
        "stodex.global.dat:server",
        JSON.stringify({
          list: [server],
          projects: { [server]: [{ worktree: directory, name: "open-file-project", expanded: true }] },
          lastProject: { [server]: directory },
        }),
      )
      if (!localStorage.getItem("stodex.global.dat:layout"))
        localStorage.setItem(
          "stodex.global.dat:layout",
          JSON.stringify({ review: { diffStyle: "split", panelOpened: true } }),
        )
      localStorage.setItem(
        "stodex.window.browser.dat:tabs",
        JSON.stringify([{ type: "session", server, sessionId: sessionID }]),
      )
    },
    { directory, server, sessionID },
  )

  await page.goto(`/server/${base64Encode(server)}/session/${sessionID}`)
  await expectSessionTitle(page, title)

  const panel = page.locator("#review-panel")
  const openFiles = async () => {
    const show = panel
      .locator('[data-component="web-file-workbench"]')
      .getByRole("button", { name: "Show files", exact: true })
    if (await show.isVisible()) return show.click()
    if (!(await page.locator(".web-session-card-popup").isVisible()))
      await page.locator('[data-action="subagents-menu"]').click()
    await page
      .locator(".web-session-card-popup")
      .getByRole("button", { name: "Working directory actions", exact: true })
      .click()
    await page.getByRole("menuitem", { name: "All files", exact: true }).click()
  }
  await openFiles()
  const filter = panel.getByRole("combobox", { name: "Filter files" })
  await expect(filter).toBeVisible()
  await expect(page.getByRole("tab", { name: "Open file" })).toHaveAttribute("data-selected", "")
  await expect(panel.getByText("open-file-project", { exact: true })).toBeVisible()

  await panel.getByRole("button", { name: "src", exact: true }).click()
  const nested = panel.getByRole("button", { name: "nested.ts", exact: true })
  const rootFile = panel.getByRole("button", { name: "README.md", exact: true })
  await expect(nested).toBeVisible()
  const indent = (row: typeof nested) => row.locator("span.truncate").evaluate(el => el.getBoundingClientRect().left)
  expect(await indent(nested) - await indent(rootFile)).toBeCloseTo(12)
  await rootFile.click()
  await expect(page.getByRole("tab", { name: "README.md" })).toHaveAttribute("data-selected", "")
  await expect(panel.getByText("contents:README.md", { exact: true })).toBeVisible()
  await expect(panel.locator('[data-component="web-file-workbench"]')).toBeVisible()
  await panel.getByRole("button", { name: "More file actions", exact: true }).click()
  await page.getByRole("menuitem", { name: "Source", exact: true }).click()
  await expect(panel.locator('[data-component="web-file-editor"]')).toBeVisible()
  await panel.getByRole("button", { name: "More file actions", exact: true }).click()
  await page.getByRole("menuitem", { name: "Preview", exact: true }).click()
  await expect(panel.locator('[data-component="web-file-preview"]')).toContainText("contents:README.md")
  await expect(nested).toBeVisible()
  await expect(filter).toBeVisible()

  await filter.fill("nested")
  const result = panel.getByRole("option", { name: /nested\.ts/ })
  await expect(result).toBeVisible()
  const resultID = await result.getAttribute("id")
  expect(resultID).toBeTruthy()
  await expect(filter).toHaveAttribute("aria-activedescendant", resultID!)
  await filter.press("Enter")
  await expect(page.getByRole("tab", { name: "nested.ts" })).toHaveAttribute("data-selected", "")
  await expect(panel.getByText("contents:src/nested.ts", { exact: true })).toBeVisible()
  await expect(filter).toHaveValue("nested")
  expect(searches).toContainEqual({ query: "nested", dirs: "false", limit: 200 })

  await page.reload()
  await expect(panel.getByText("contents:src/nested.ts", { exact: true })).toBeVisible()
  await expect(panel.locator('[data-slot="session-review-v2-sidebar"]')).toHaveCount(0)
  await expect(panel.locator('[data-slot="session-review-v2-toolbar"]')).toHaveCount(0)
  await openFiles()
  await panel.getByRole("button", { name: "report.pdf", exact: true }).click()
  await expect(panel.locator('[data-component="web-pdf-preview"] canvas').first()).toBeVisible()
  await expect(filter).toBeVisible()
})

function fileNode(path: string) {
  return {
    name: path,
    path,
    absolute: `${directory}/${path}`,
    type: "file",
    ignored: false,
  }
}

function fileDiff(file: string) {
  return {
    file,
    before: "before\n",
    after: "after\n",
    additions: 1,
    deletions: 1,
    status: "modified",
  }
}
