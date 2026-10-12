import { base64Encode } from "@stodex-ai/core/util/encode"
import { expect, test, type Page } from "@playwright/test"
import { mockStodexServer } from "../utils/mock-server"
import { expectSessionTitle } from "../utils/waits"

const directory = "C:/Stodex/FileTreeRowLifecycle"
const sessionID = "ses_file_tree_row_lifecycle"
const title = "File tree row lifecycle"
const server = `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`
const row = (file: string) => `#review-panel [data-slot="file-tree-v2-row"][data-path="src/${file}"]`

test.use({ viewport: { width: 1440, height: 900 } })

test("review tree disposes removed rows after reload without reading a stale Show accessor", async ({ page }) => {
  await setup(page)
  await selectMode(page, "Git changes", "Branch changes")
  await page.locator(row("beta.ts")).click()
  await page.reload()
  await expect(page.locator('[data-slot="session-review-v2-file-name"]')).toHaveText("beta.ts")
  const requested = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  await page.route("**/vcs/diff**", async (route) => {
    if (new URL(route.request().url()).searchParams.get("mode") !== "git") return route.fallback()
    requested.resolve()
    await release.promise
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(diffs("git")) })
  })
  try {
    await selectMode(page, "Branch changes", "Git changes")
    await requested.promise
    await expect(page.locator(row("beta.ts"))).toHaveCount(0)
    await expect(page.getByRole("heading", { name: "Something went wrong" })).toHaveCount(0)
    await expect(page.getByRole("button", { name: "Git changes", exact: true })).toBeVisible()
  } finally {
    release.resolve()
  }
  await expect(page.locator(row("gamma.ts"))).toBeVisible()
  await expect(page.locator(row("beta.ts"))).toHaveCount(0)
  await page.locator(row("gamma.ts")).click()
  await expect(page.locator('[data-slot="session-review-v2-file-name"]')).toHaveText("gamma.ts")
  await expect(page.getByRole("heading", { name: "Something went wrong" })).toHaveCount(0)
})

test("shared file paths retain their row DOM while cached branch data replaces other rows", async ({ page }) => {
  await setup(page)
  await selectMode(page, "Git changes", "Branch changes")
  await expect(page.locator(row("beta.ts"))).toBeVisible()
  await selectMode(page, "Branch changes", "Git changes")
  await expect(page.locator(row("gamma.ts"))).toBeVisible()
  const shared = page.locator(row("alpha.ts"))
  await shared.evaluate((element) => element.setAttribute("data-e2e-row-owner", "shared-alpha"))
  await selectMode(page, "Git changes", "Branch changes")
  await expect(shared).toHaveAttribute("data-e2e-row-owner", "shared-alpha")
  await expect(page.locator(row("beta.ts"))).toBeVisible()
  await expect(page.locator(row("gamma.ts"))).toHaveCount(0)
  await shared.click()
  await expect(page.getByText("export const value = 'branch-alpha.ts'", { exact: true })).toBeVisible()
  await selectMode(page, "Branch changes", "Git changes")
  await expect(shared).toHaveAttribute("data-e2e-row-owner", "shared-alpha")
  await expect(page.locator(row("gamma.ts"))).toBeVisible()
  await expect(page.locator(row("beta.ts"))).toHaveCount(0)
  await expect(page.getByText("export const value = 'git-alpha.ts'", { exact: true })).toBeVisible()
  await expect(page.getByRole("heading", { name: "Something went wrong" })).toHaveCount(0)
})

async function selectMode(page: Page, current: string, next: string) {
  await page.getByRole("button", { name: current, exact: true }).click()
  await page.getByRole("option", { name: next, exact: true }).click()
}

async function setup(page: Page) {
  await mockStodexServer(page, {
    directory,
    project: {
      id: "proj_file_tree_row_lifecycle",
      worktree: directory,
      vcs: "git",
      name: "file-tree-row-lifecycle",
      time: { created: 1700000000000, updated: 1700000000000 },
      sandboxes: [],
    },
    provider: { all: [], connected: [], default: {} },
    sessions: [
      {
        id: sessionID,
        slug: sessionID,
        projectID: "proj_file_tree_row_lifecycle",
        directory,
        title,
        version: "dev",
        time: { created: 1700000000000, updated: 1700000000000 },
      },
    ],
    pageMessages: () => ({ items: [] }),
  })
  await page.route(/\/vcs(?:\?.*)?$/, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ branch: "feature", default_branch: "dev" }),
    }),
  )
  await page.route("**/vcs/diff**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(diffs(new URL(route.request().url()).searchParams.get("mode") ?? "git")),
    }),
  )
  await page.addInitScript(() =>
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } })),
  )
  await page.goto(`/server/${base64Encode(server)}/session/${sessionID}`)
  await expectSessionTitle(page, title)
  await page.getByRole("button", { name: "Toggle review" }).click()
  await expect(page.locator(row("alpha.ts"))).toBeVisible()
}

function diffs(mode: string) {
  return ["alpha.ts", mode === "branch" ? "beta.ts" : "gamma.ts"].map((file) => ({
    file: `src/${file}`,
    additions: 1,
    deletions: 1,
    status: "modified",
    patch: `diff --git a/src/${file} b/src/${file}\n--- a/src/${file}\n+++ b/src/${file}\n@@ -1 +1 @@\n-export const value = 'before'\n+export const value = '${mode}-${file}'\n`,
  }))
}
