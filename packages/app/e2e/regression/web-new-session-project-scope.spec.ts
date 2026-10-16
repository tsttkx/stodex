import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"

const session = fixture.sessions.find((item) => item.id === fixture.sourceID)!
const remote = fixture.serverKey.replace("127.0.0.1", "localhost")

async function setup(page: Page, multiple: boolean) {
  const server = multiple ? remote : fixture.serverKey
  const state = { picker: 0, creates: 0, sessionOrigins: [] as string[] }
  await mockStodexServer(page, {
    directory: fixture.directory,
    project: fixture.project,
    provider: fixture.provider,
    sessions: [session],
    pageMessages: () => ({ items: [] }),
  })
  const projectName = multiple ? "remote-draft-project" : fixture.project.name
  if (multiple)
    await page.route(
      (url) => url.origin === remote && ["/project", "/project/current"].includes(url.pathname),
      (route) =>
        route.fulfill({
          headers: { "access-control-allow-origin": "*" },
          json:
            new URL(route.request().url()).pathname === "/project"
              ? [{ ...fixture.project, name: projectName }]
              : { ...fixture.project, name: projectName },
        }),
    )
  await page.route(
    (url) => url.pathname === `/session/${session.id}`,
    (route) => {
      if (route.request().method() !== "GET") return route.fallback()
      state.sessionOrigins.push(new URL(route.request().url()).origin)
      return route.fallback()
    },
  )
  await page.route(
    (url) => url.pathname === "/native/directory-picker" || url.pathname === "/session",
    (route) => {
      if (route.request().method() !== "POST") return route.fallback()
      if (new URL(route.request().url()).pathname === "/session") state.creates++
      else state.picker++
      return route.fulfill({ status: 409, json: { message: "No creation or picker expected before sending" } })
    },
  )
  await page.addInitScript(
    ({ multiple, remote, local, directory }) => {
      if (sessionStorage.getItem("new-session-project-scope-initialized")) return
      sessionStorage.setItem("new-session-project-scope-initialized", "true")
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem(
        "stodex.global.dat:server",
        JSON.stringify({
          list: multiple ? [remote] : [],
          projects: multiple
            ? { local: [{ worktree: directory, expanded: true }], [local]: [{ worktree: directory, expanded: true }] }
            : {},
          lastProject: multiple ? { local: directory, [local]: directory } : {},
          recentlyClosed: multiple ? { [remote]: [directory] } : { local: [directory], [local]: [directory] },
        }),
      )
    },
    { multiple, remote, local: fixture.serverKey, directory: fixture.directory },
  )
  await page.goto(`/server/${base64Encode(server)}/session/${session.id}`)
  await expect(page).toHaveTitle(session.title)
  await expect.poll(() => state.sessionOrigins.includes(server)).toBe(true)
  return { server, state, projectName }
}

for (const multiple of [false, true]) {
  test(`New session visibly inherits its directory with ${multiple ? "the project opened only on another server" : "no opened project"}`, async ({
    page,
  }) => {
    const { server, state, projectName } = await setup(page, multiple)
    const catalog = () =>
      page.evaluate(() => {
        const stored = JSON.parse(localStorage.getItem("stodex.global.dat:server") ?? "{}")
        return { projects: stored.projects, recentlyClosed: stored.recentlyClosed }
      })
    const closedProjects = await catalog()
    await page.locator(".web-sidebar-actions").getByRole("button", { name: "New session", exact: true }).click()
    await expect(page).toHaveURL(/\/new-session\?draftId=/)

    const currentDraft = () =>
      page.evaluate(() => {
        const id = new URL(location.href).searchParams.get("draftId")
        const tabs: { type: string; draftID?: string; server: string; directory?: string }[] = JSON.parse(
          localStorage.getItem("stodex.window.browser.dat:tabs") ?? "[]",
        )
        const draft = tabs.find((tab) => tab.type === "draft" && tab.draftID === id)
        return draft ? { server: draft.server, directory: draft.directory } : undefined
      })

    await expect.poll(currentDraft).toEqual({ server, directory: session.directory })
    expect(state.picker).toBe(0)
    expect(state.creates).toBe(0)
    await expect(page.locator('[data-component="new-session-workspace"] [data-action="prompt-project"]')).toContainText(
      projectName,
    )
    expect(await catalog()).toEqual(closedProjects)

    await page.reload()
    await expect.poll(currentDraft).toEqual({ server, directory: session.directory })
    await expect(page.locator('[data-component="new-session-workspace"] [data-action="prompt-project"]')).toContainText(
      projectName,
    )
    expect(state.picker).toBe(0)
    expect(state.creates).toBe(0)
    expect(await catalog()).toEqual(closedProjects)
  })
}
