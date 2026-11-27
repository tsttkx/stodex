import { test } from "@playwright/test"
import { verifyWorkspaceReview } from "../utils/workspace-review"

test.use({ viewport: { width: 1440, height: 900 } })

test("keeps the v2 review pane mounted when switching history sessions in a workspace", async ({ page }) => {
  const server = `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`
  await verifyWorkspaceReview(page, server, path => page.goto(path))
})
