import { expect, test, type Page, type Route } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { installSseTransport } from "../utils/sse-transport"

const serverA = `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`
const serverB = `http://127.0.0.1:${Number(new URL(serverA).port) + 1}`
const sessionA = session("ses_server_a", "C:/server-a", "Server A session")
const sessionB = session("ses_server_b", "/home/server-b", "Server B session")

test("history navigation preserves each server's composer busy state and routes Send and Stop to its owner", async ({
  page,
}) => {
  const state = {
    busy: new Set([serverB]),
    writes: [] as Array<{ origin: string; path: string; directory: string | null; body: unknown }>,
  }
  await mockServers(page, state)
  const stream = await installSseTransport<unknown>(page, { server: serverA })
  await page.addInitScript(
    ({ serverA, serverB, sessionA, sessionB }) => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [serverB] }))
      localStorage.setItem(
        "stodex.window.browser.dat:tabs",
        JSON.stringify([
          { type: "session", server: serverA, sessionId: sessionA },
          { type: "session", server: serverB, sessionId: sessionB },
        ]),
      )
    },
    { serverA, serverB, sessionA: sessionA.id, sessionB: sessionB.id },
  )

  const hrefA = `/server/${base64Encode(serverA)}/session/${sessionA.id}`
  const hrefB = `/server/${base64Encode(serverB)}/session/${sessionB.id}`
  await page.goto(hrefA)
  await expect(page.getByText(sessionA.title).first()).toBeVisible()

  await stream.waitForConnection()
  const submit = page.locator('[data-action="prompt-submit"]')
  await expect(submit).toHaveAttribute("aria-label", "Send")
  await page.locator('[data-component="prompt-input"]').fill("Run only on server A")
  await expect(submit).toBeEnabled()
  await submit.click()
  await expect.poll(() => state.writes.filter((item) => item.path.endsWith("/prompt"))).toHaveLength(1)
  await stream.send({
    directory: sessionA.directory,
    payload: { type: "session.status", properties: { sessionID: sessionA.id, status: { type: "busy" } } },
  })
  await expect(submit).toHaveAttribute("aria-label", "Stop")

  await selectServer(page, serverB, sessionB.title)
  await expect(page).toHaveURL(hrefB)
  await expect(submit).toHaveAttribute("aria-label", "Stop")
  await expect(submit.locator("svg use")).toHaveAttribute("href", "#stodex-icon-stop")
  await submit.click()
  await expect.poll(() => state.writes.filter((item) => item.path.endsWith("/interrupt"))).toHaveLength(1)
  await page.reload()
  await expect(submit).toHaveAttribute("aria-label", "Send")
  await page.locator('[data-component="prompt-input"]').fill("Run only on server B")
  await expect(submit).toBeEnabled()
  await submit.click()
  await expect.poll(() => state.writes.filter((item) => item.path.endsWith("/prompt"))).toHaveLength(2)
  await selectServer(page, serverA, sessionA.title)
  await expect(page).toHaveURL(hrefA)
  await expect(submit).toHaveAttribute("aria-label", "Stop")
  expect(state.writes.map(({ origin, path, directory }) => ({ origin, path, directory }))).toEqual([
    { origin: serverA, path: `/api/session/${sessionA.id}/prompt`, directory: sessionA.directory },
    { origin: serverB, path: `/api/session/${sessionB.id}/interrupt`, directory: sessionB.directory },
    { origin: serverB, path: `/api/session/${sessionB.id}/prompt`, directory: sessionB.directory },
  ])
  expect(state.writes[0].body).toMatchObject({ prompt: { text: "Run only on server A" } })
  expect(state.writes[2].body).toMatchObject({ prompt: { text: "Run only on server B" } })
})

async function selectServer(page: Page, server: string, title: string) {
  await page.locator(".web-brand").click()
  await page
    .getByRole("button")
    .filter({ has: page.locator('[data-action="home-server-collapse"]') })
    .filter({ hasText: new URL(server).host })
    .click()
  await page.locator('[data-component="home-session-row"]').filter({ hasText: title }).click()
}

function session(id: string, directory: string, title: string) {
  return {
    id,
    slug: id,
    projectID: `project-${id}`,
    directory,
    title,
    version: "dev",
    time: { created: 1, updated: 1 },
  }
}

async function mockServers(
  page: Page,
  state: {
    busy: Set<string>
    writes: Array<{ origin: string; path: string; directory: string | null; body: unknown }>
  },
) {
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== serverA && url.origin !== serverB) return route.fallback()
    if (["document", "script", "stylesheet", "font", "image", "manifest"].includes(route.request().resourceType()))
      return route.fallback()
    const current = url.origin === serverA ? sessionA : sessionB
    const header = route.request().headers()["x-stodex-directory"]
    const directory = url.searchParams.get("directory") ?? (header ? decodeURIComponent(header) : null)
    if (directory && directory !== current.directory) return json(route, { name: "InvalidDirectory" }, 500)
    if (route.request().method() === "OPTIONS")
      return route.fulfill({
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-headers": "*",
          "access-control-allow-methods": "*",
        },
      })
    if (/^\/api\/session\/[^/]+\/(prompt|interrupt)$/.test(url.pathname)) {
      expect(url.pathname).toContain(`/session/${current.id}/`)
      state.writes.push({
        origin: url.origin,
        path: url.pathname,
        directory,
        body: route.request().postData() ? route.request().postDataJSON() : undefined,
      })
      if (url.pathname.endsWith("/prompt")) state.busy.add(url.origin)
      if (url.pathname.endsWith("/interrupt")) state.busy.delete(url.origin)
      return json(route, {})
    }
    if (/^\/api\/session\/[^/]+\/message$/.test(url.pathname)) return json(route, { data: [], cursor: {} })
    if (
      url.pathname === "/api/permission/request" ||
      url.pathname === "/api/question/request" ||
      url.pathname.endsWith("/agent-tasks")
    )
      return json(route, { data: [] })
    if (url.pathname === "/api/session/active")
      return json(route, { data: state.busy.has(url.origin) ? { [current.id]: { type: "running" } } : {} })
    if (url.pathname === "/global/event" || url.pathname === "/event") return sse(route)
    if (url.pathname === "/global/health") return json(route, { healthy: true })
    if (url.pathname === "/session/status")
      return json(route, state.busy.has(url.origin) ? { [current.id]: { type: "busy" } } : {})
    if (url.pathname === "/experimental/session" || url.pathname === "/session") return json(route, [current])
    if (url.pathname === `/session/${current.id}`) return json(route, current)
    if (/^\/session\/[^/]+$/.test(url.pathname)) return json(route, { name: "NotFoundError" }, 404)
    if (url.pathname === `/session/${current.id}/message`) return json(route, [])
    if (/^\/session\/[^/]+\/(children|todo|diff)$/.test(url.pathname)) return json(route, [])
    if (
      ["/skill", "/command", "/lsp", "/formatter", "/permission", "/question", "/vcs/diff", "/find/file"].includes(
        url.pathname,
      )
    )
      return json(route, [])
    if (url.pathname === "/config") return json(route, { model: "stodex/claude-opus-4-6" })
    if (["/global/config", "/provider/auth", "/mcp"].includes(url.pathname)) return json(route, {})
    if (url.pathname === "/provider" || url.pathname === "/config/providers") return json(route, fixture.provider)
    if (url.pathname === "/agent") return json(route, [{ name: "build", mode: "primary" }])
    if (url.pathname === "/project" || url.pathname === "/project/current") {
      const project = {
        id: current.projectID,
        worktree: current.directory,
        vcs: "git",
        time: { created: 1, updated: 1 },
        sandboxes: [],
      }
      return json(route, url.pathname === "/project" ? [project] : project)
    }
    if (url.pathname === "/path")
      return json(route, {
        state: current.directory,
        config: current.directory,
        worktree: current.directory,
        directory: current.directory,
        home: current.directory,
      })
    if (url.pathname === "/vcs") return json(route, { branch: "main", default_branch: "main" })
    return json(route, {})
  })
}

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    headers: { "access-control-allow-origin": "*" },
    body: JSON.stringify(body),
  })
}

function sse(route: Route) {
  return route.fulfill({ status: 200, contentType: "text/event-stream", body: ": ok\n\n" })
}
