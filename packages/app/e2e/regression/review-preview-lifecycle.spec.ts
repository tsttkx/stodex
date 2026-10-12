import { base64Encode } from "@stodex-ai/core/util/encode"
import { expect, test, type Page } from "@playwright/test"
import { mockStodexServer } from "../utils/mock-server"
import { expectSessionTitle } from "../utils/waits"

const directory = "C:/Stodex/ReviewPreviewLifecycle"
const sessionID = "ses_review_preview_lifecycle"
const title = "Review preview lifecycle"
const server = `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`

test.use({ viewport: { width: 1440, height: 900 } })

test("review removes the old file during an uncached mode load and keeps the empty mode usable", async ({ page }) => {
  await setup(page)
  const received = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  await page.route("**/vcs/diff**", async (route) => {
    if (new URL(route.request().url()).searchParams.get("mode") !== "branch") return route.fallback()
    received.resolve()
    await release.promise
    await route.fulfill({ status: 200, contentType: "application/json", body: "[]" })
  })
  await openReview(page)
  const filename = page.locator('[data-slot="session-review-v2-file-name"]')
  await expect(filename).toHaveText("alpha.ts")
  try {
    await selectMode(page, "Git changes", "Branch changes")
    await received.promise
    await expect(filename).toHaveCount(0)
    await expect(page.getByRole("heading", { name: "Something went wrong" })).toHaveCount(0)
    await expect(page.getByRole("button", { name: "Branch changes", exact: true })).toBeVisible()
  } finally {
    release.resolve()
  }
  await expect(page.locator('[data-slot="session-review-v2-empty-changes"]')).toBeVisible()
  await expect(filename).toHaveCount(0)
  await selectMode(page, "Branch changes", "Git changes")
  await expect(filename).toHaveText("alpha.ts")
  await expect(page.getByRole("heading", { name: "Something went wrong" })).toHaveCount(0)
})

test("cached same-file review updates preserve the preview owner and render the new diff", async ({ page }) => {
  await setup(page)
  await page.route("**/vcs/diff**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([
        diff(new URL(route.request().url()).searchParams.get("mode") === "branch" ? "branch-v2" : "git-v1"),
      ]),
    }),
  )
  await openReview(page)
  await expect(page.getByText("export const value = 'git-v1'", { exact: true })).toBeVisible()
  await selectMode(page, "Git changes", "Branch changes")
  await expect(page.getByText("export const value = 'branch-v2'", { exact: true })).toBeVisible()
  await selectMode(page, "Branch changes", "Git changes")
  await expect(page.getByText("export const value = 'git-v1'", { exact: true })).toBeVisible()

  const header = page.locator('[data-slot="session-review-v2-file-header"]')
  await header.evaluate((element) => element.setAttribute("data-e2e-preview-owner", "same-file"))
  await selectMode(page, "Git changes", "Branch changes")
  await expect(header).toHaveAttribute("data-e2e-preview-owner", "same-file")
  await expect(page.locator('[data-slot="session-review-v2-file-name"]')).toHaveText("alpha.ts")
  await expect(page.getByText("export const value = 'branch-v2'", { exact: true })).toBeVisible()
  await expect(page.getByText("export const value = 'git-v1'", { exact: true })).toHaveCount(0)
  await expect(page.getByRole("heading", { name: "Something went wrong" })).toHaveCount(0)
})

async function selectMode(page: Page, current: string, next: string) {
  await page.getByRole("button", { name: current, exact: true }).click()
  await page.getByRole("option", { name: next, exact: true }).click()
}

async function openReview(page: Page) {
  await page.goto(`/server/${base64Encode(server)}/session/${sessionID}`)
  await expectSessionTitle(page, title)
  await page.getByRole("button", { name: "Toggle review" }).click()
}

async function setup(page: Page) {
  await mockStodexServer(page, {
    directory,
    project: {
      id: "proj_review_preview_lifecycle",
      worktree: directory,
      vcs: "git",
      name: "review-preview-lifecycle",
      time: { created: 1700000000000, updated: 1700000000000 },
      sandboxes: [],
    },
    provider: { all: [], connected: [], default: {} },
    sessions: [
      {
        id: sessionID,
        slug: sessionID,
        projectID: "proj_review_preview_lifecycle",
        directory,
        title,
        version: "dev",
        time: { created: 1700000000000, updated: 1700000000000 },
      },
    ],
    pageMessages: () => ({ items: [] }),
    vcsDiff: [diff("git-v1")],
  })
  await page.route(/\/vcs(?:\?.*)?$/, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ branch: "feature", default_branch: "dev" }),
    }),
  )
  await page.addInitScript(() =>
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } })),
  )
}

function diff(value: string) {
  return {
    file: "src/alpha.ts",
    additions: 1,
    deletions: 1,
    status: "modified",
    patch: `diff --git a/src/alpha.ts b/src/alpha.ts\n--- a/src/alpha.ts\n+++ b/src/alpha.ts\n@@ -1 +1 @@\n-export const value = 'before'\n+export const value = '${value}'\n`,
  }
}
