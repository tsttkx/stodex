import { base64Encode } from "@stodex-ai/core/util/encode"
import { expect, test, type Page, type WebSocketRoute } from "@playwright/test"
import { mockStodexServer } from "../utils/mock-server"
import { expectSessionTitle } from "../utils/waits"

const directory = "C:/Stodex/TerminalInputConnect"
const sessionID = "ses_terminal_input_connect"
const ptyID = "pty_terminal_input_connect"
test.use({ viewport: { width: 1440, height: 900 } })

test("preserves input typed while the terminal connection ticket is pending", async ({ page }) => {
  const fixture = await setup(page)
  await expect.poll(() => fixture.requests).toBe(1)
  await page.locator('textarea[aria-label="Terminal input"]').focus()
  await page.keyboard.type("echo before-connect")
  await page.keyboard.press("Enter")
  expect(fixture.received).toEqual([])
  fixture.ticket.resolve()
  await expect.poll(() => fixture.received.join("")).toBe("echo before-connect\r")
  await page.keyboard.type("echo after-connect")
  await page.keyboard.press("Enter")
  await expect.poll(() => fixture.received.join("")).toBe("echo before-connect\recho after-connect\r")
})

test("preserves unsent input during reconnect without repeating delivered input", async ({ page }) => {
  const fixture = await setup(page)
  fixture.ticket.resolve()
  await expect.poll(() => fixture.connections.length).toBe(1)
  await page.locator('textarea[aria-label="Terminal input"]').focus()
  await page.keyboard.type("delivered")
  await expect.poll(() => fixture.received.join("")).toBe("delivered")
  fixture.ticket = Promise.withResolvers<void>()
  await fixture.connections[0].close({ code: 1011, reason: "connection interrupted" })
  await expect.poll(() => fixture.requests).toBe(2)
  await page.keyboard.type("pending")
  await page.keyboard.press("Enter")
  fixture.ticket.resolve()
  await expect.poll(() => fixture.connections.length).toBe(2)
  await expect.poll(() => fixture.received.join("")).toBe("deliveredpending\r")
})

test("discards unsent input when the terminal is unmounted before connecting", async ({ page }) => {
  const fixture = await setup(page)
  await expect.poll(() => fixture.requests).toBe(1)
  await page.locator('textarea[aria-label="Terminal input"]').focus()
  await page.keyboard.type("discarded")
  await page.getByRole("button", { name: "Close tab", exact: true }).click()
  await expect(page.locator('[data-component="terminal"]')).toHaveCount(0)
  fixture.ticket.resolve()
  await page.keyboard.press("Control+Backquote")
  await expect.poll(() => fixture.connections.length).toBe(1)
  await page.locator('textarea[aria-label="Terminal input"]').focus()
  await page.keyboard.type("current")
  await expect.poll(() => fixture.received.join("")).toBe("current")
})

async function setup(page: Page) {
  const fixture = {
    ticket: Promise.withResolvers<void>(),
    requests: 0,
    received: [] as string[],
    connections: [] as WebSocketRoute[],
  }
  await mockStodexServer(page, {
    directory,
    project: { id: "proj_terminal_input", worktree: directory, time: { created: 1 }, sandboxes: [] },
    provider: { all: [], connected: [], default: {} },
    sessions: [
      {
        id: sessionID,
        projectID: "proj_terminal_input",
        directory,
        title: "Terminal input",
        version: "dev",
        time: { created: 1, updated: 1 },
      },
    ],
    pageMessages: () => ({ items: [] }),
  })
  await page.route("**/pty", (route) => route.fulfill({ json: { id: ptyID, title: "Terminal 1" } }))
  await page.route(
    (url) => url.pathname === `/pty/${ptyID}`,
    (route) => route.fulfill({ json: { id: ptyID } }),
  )
  await page.route(`**/pty/${ptyID}/connect-token*`, async (route) => {
    fixture.requests++
    await fixture.ticket.promise
    await route.fulfill({ json: { ticket: "e2e-ticket" }, headers: { "access-control-allow-origin": "*" } })
  })
  await page.routeWebSocket(new RegExp(`/pty/${ptyID}/connect`), (socket) => {
    fixture.connections.push(socket)
    socket.onMessage((message) => fixture.received.push(message.toString()))
  })
  await page.goto(`/${base64Encode(directory)}/session/${sessionID}`)
  await expectSessionTitle(page, "Terminal input")
  await page.keyboard.press("Control+Backquote")
  await expect(page.locator('textarea[aria-label="Terminal input"]')).toBeAttached()
  return fixture
}
