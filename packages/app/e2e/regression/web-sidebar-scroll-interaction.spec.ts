import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { session, sessionID } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"

test("sidebar scrolling dismisses its preview and the first click still opens the pointed conversation", async ({
  page,
}) => {
  const sessions = [
    session(),
    ...Array.from({ length: 95 }, (_, index) =>
      session({ id: "ses_scroll_click_" + index, title: "Saved conversation " + index }),
    ),
  ]
  await mockStodexServer(page, {
    sessions,
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({ items: [] }),
  })
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  const list = page.locator('[data-component="web-session-history"]')
  const first = list.locator(".web-history-recent .web-history-session").first()
  await first.hover()
  await expect(page.locator('[data-component="web-history-preview"]')).toBeVisible()
  const bounds = (await list.boundingBox())!
  const point = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }
  await page.mouse.move(point.x, point.y)
  await page.mouse.wheel(0, 500)
  await expect(page.locator('[data-component="web-history-preview"]')).toHaveCount(0)
  const target = await page.evaluate(
    ({ x, y }) =>
      document.elementFromPoint(x, y)?.closest<HTMLAnchorElement>(".web-history-session")?.getAttribute("href"),
    point,
  )
  expect(target).toBeTruthy()
  // Wheel delivery is asynchronous. Record the link under the actual click,
  // which can differ from the one at this point before that wheel is applied.
  await list.evaluate((element) =>
    element.addEventListener(
      "click",
      (event) => {
        const link = (event.target as Element).closest<HTMLAnchorElement>(".web-history-session")
        if (link) element.setAttribute("data-tested-click-href", link.getAttribute("href")!)
      },
      { capture: true, once: true },
    ),
  )
  await page.mouse.click(point.x, point.y)
  await expect(list).toHaveAttribute("data-tested-click-href", /\/session\//)
  await expect(page).toHaveURL((await list.getAttribute("data-tested-click-href"))!)
  await expect(list.locator('[aria-current="page"]')).toBeVisible()
  await list.locator('[aria-current="page"]').focus()
  await page.keyboard.press("Shift+F10")
  await expect(page.getByRole("menu")).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(page.getByRole("menu")).toHaveCount(0)
})
