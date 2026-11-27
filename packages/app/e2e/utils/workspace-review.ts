import { base64Encode } from "@stodex-ai/core/util/encode"
import { expect, type Page } from "@playwright/test"
import { mockStodexServer } from "./mock-server"
import { expectAppVisible, expectSessionTitle } from "./waits"

const directory = "C:/Stodex/ReviewTabSwitch"
const projectID = "proj_review_tab_switch"
const sessionA = "ses_review_tab_a"
const sessionB = "ses_review_tab_b"
const titleA = "Alpha session"
const titleB = "Beta session"
const diffs = Array.from({ length: 2_740 }, (_, index) =>
  fileDiff(`src/generated-${String(index).padStart(4, "0")}.ts`),
)
// Marks the review pane DOM node so a remount (fresh node) is detectable.
const PROBE = "original"

// The v2 review pane's diff data is workspace-scoped: switching between session
// tabs in the same workspace must update its parameters reactively instead of
// tearing the pane down and remounting it (which flickers).
export async function verifyWorkspaceReview(page: Page, server: string, openRoute: (path: string) => Promise<unknown>) {
  await setup(page, server)

  await openRoute(`/server/${base64Encode(server)}/session/${sessionA}`)
  await expectSessionTitle(page, titleA)

  await page.locator(".web-change-summary").click()
  const reviewTab = page.getByRole("tab", { name: /^Changes/ })
  const reviewTabPanel = page.getByRole("tabpanel", { name: /^Changes/ })
  await expect(reviewTab).toHaveAttribute("aria-controls", "session-side-panel-review-tabpanel")
  await expect(reviewTabPanel).toHaveAttribute("id", "session-side-panel-review-tabpanel")
  const review = page.locator('#review-panel [data-component="web-review-panel"]')
  await expectAppVisible(review)
  await review.getByRole("button", { name: "Change scope" }).click()
  await page.getByRole("menuitem", { name: "Unstaged", exact: true }).click()
  await expectAppVisible(page.locator('.web-review-file[data-file="src/generated-0000.ts"] .web-review-file-toggle'))
  await expect.poll(() => page.locator(".web-review-file").count()).toBeLessThan(80)
  await writeProbe(page)

  await switchTab(page, titleB)
  await expectSessionTitle(page, titleB)
  await expectAppVisible(review)
  await expectAppVisible(page.locator('.web-review-file[data-file="src/generated-0000.ts"] .web-review-file-toggle'))
  expect(await readProbe(page)).toBe(PROBE)

  await switchTab(page, titleA)
  await expectSessionTitle(page, titleA)
  await expectAppVisible(review)
  await expectAppVisible(page.locator('.web-review-file[data-file="src/generated-0000.ts"] .web-review-file-toggle'))
  expect(await readProbe(page)).toBe(PROBE)

  const viewport = page.locator("#review-panel .web-review-files")
  await viewport.hover()
  await page.mouse.wheel(0, await viewport.evaluate((element) => element.scrollHeight))
  await expect
    .poll(() => viewport.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop))
    .toBeLessThanOrEqual(1)
  await expect(
    page.locator('.web-review-file[data-file="src/generated-2739.ts"] .web-review-file-toggle'),
  ).toBeVisible()
  await page.locator('.web-review-file[data-file="src/generated-2739.ts"] .web-review-file-toggle').click()
  await expect(page.locator('.web-review-file[data-file="src/generated-2739.ts"] .web-review-detail')).toBeVisible()
  await expect.poll(() => page.locator(".web-review-file").count()).toBeLessThan(80)
}

type Probed = HTMLElement & { __e2eProbe?: string }

async function switchTab(page: Page, title: string) {
  await page.locator('a[data-action="history-session-select"]', { hasText: title }).click()
}

async function writeProbe(page: Page) {
  await page.locator('#review-panel [data-component="web-review-panel"]').evaluate((el, probe) => {
    ;(el as Probed).__e2eProbe = probe
  }, PROBE)
}

async function readProbe(page: Page) {
  return page.locator('#review-panel [data-component="web-review-panel"]').evaluate((el) => (el as Probed).__e2eProbe)
}

async function setup(page: Page, server: string) {
  await mockStodexServer(page, {
    directory,
    project: {
      id: projectID,
      worktree: directory,
      vcs: "git",
      name: "review-tab-switch",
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
    sessions: [session(sessionA, titleA, 1700000000000), session(sessionB, titleB, 1700000001000)],
    pageMessages: sessionID => {
      const messageID = "msg_" + sessionID
      return { items: [{
        info: { id: messageID, sessionID, role: "user", time: { created: 1700000000000 }, agent: "general",
          model: { providerID: "stodex", modelID: "test" }, summary: { diffs: [diffs[0]] } },
        parts: [{ id: "prt_" + sessionID, sessionID, messageID, type: "text", text: "Review the changed file." }],
      }] }
    },
  })
  await page.route("**/vcs/review?*", route => route.fulfill({ json: { diffs, commits: [], more: false } }))

  await page.addInitScript(
    ({ directory, server, sessions }) => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem(
        "stodex.global.dat:server",
        JSON.stringify({
          list: [server],
          projects: { [server]: [{ worktree: directory, expanded: true }] },
          lastProject: { [server]: directory },
        }),
      )
      localStorage.setItem(
        "stodex.window.browser.dat:tabs",
        JSON.stringify(sessions.map((sessionId: string) => ({ type: "session", server, sessionId }))),
      )
    },
    { directory, server, sessions: [sessionA, sessionB] },
  )
}

function session(id: string, title: string, created: number) {
  return {
    id,
    slug: id,
    projectID,
    directory,
    title,
    version: "dev",
    time: { created, updated: created },
  }
}

function fileDiff(file: string) {
  return {
    file,
    additions: 1,
    deletions: 1,
    status: "modified",
    patch: `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-export const value = 'before'\n+export const value = 'after'\n`,
  }
}
