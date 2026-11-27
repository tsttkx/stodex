import { _electron, expect, test, type APIRequestContext, type Locator, type TestInfo } from "@playwright/test"
import { createRequire } from "node:module"
import { mkdir, writeFile } from "node:fs/promises"
import { resolve } from "node:path"

const require = createRequire(import.meta.url)

async function native(info: TestInfo, request: APIRequestContext, suffix: string) {
  const root = info.outputPath(suffix)
  const directory = resolve(root, "project")
  const windowID = `review-workspace-${suffix}`
  await mkdir(resolve(root, "desktop"), { recursive: true })
  await mkdir(directory, { recursive: true })
  await writeFile(resolve(root, "desktop/stodex.settings"), JSON.stringify({ windowIds: [windowID] }))
  await writeFile(
    resolve(root, "desktop/stodex.global.dat"),
    JSON.stringify({ language: JSON.stringify({ locale: "zh" }) }),
  )
  const app = await _electron.launch({
    executablePath: process.env.STODEX_ELECTRON_EXECUTABLE ?? require("electron"),
    args: process.env.STODEX_ELECTRON_EXECUTABLE ? [] : [resolve(".")],
    env: { ...process.env, STODEX_TEST_ONBOARDING: "1", STODEX_TEST_ROOT: root, STODEX_TEST_BACKGROUND: "1" },
    timeout: 60000,
  })
  const page = await app.firstWindow()
  await expect(page.locator('[data-component="web-layout"]')).toBeVisible()
  const server = await page.evaluate(() => window.api.awaitInitialization())
  const headers = {
    authorization: `Basic ${Buffer.from(`${server.username}:${server.password}`).toString("base64")}`,
    "x-stodex-directory": directory,
  }
  const created = await request.post(`${server.url}/session`, { headers, data: { title: `Review ${suffix}` } })
  expect(created.ok()).toBe(true)
  const session = await created.json()
  expect((await request.post(`${server.url}/api/session/${session.id}/runtime/open`, { headers })).ok()).toBe(true)
  const initialized = await request.post(`${server.url}/web/workbench/library/initialize`, { headers, data: {} })
  expect(initialized.ok()).toBe(true)
  const libraryDirectory = (await initialized.json()).directory as string
  const libraryHeaders = { ...headers, "x-stodex-directory": libraryDirectory }
  const route = `/server/${Buffer.from("sidecar").toString("base64url")}/session/${session.id}`
  const routeKey = `stodex.desktop.window.${windowID}.last-active-url`
  await page.evaluate(([key, route]) => localStorage.setItem(key, route), [routeKey, route])
  await page.reload()
  await expect(page.locator('[data-component="session-timeline"]')).toBeVisible()
  return { app, page, server, headers, libraryHeaders, directory, libraryDirectory, session, routeKey, route, windowID }
}

async function openWorkflow(setup: Awaited<ReturnType<typeof native>>, request: APIRequestContext, directory: string) {
  const saved = await request.put(`${setup.server.url}/web/workbench/item`, {
    headers: { ...setup.headers, "x-stodex-directory": directory },
    data: {
      title: "项目交付检查",
      description: "",
      data: {
        kind: "workflow",
        name: "check-delivery",
        nodes: [
          { id: "n_start", kind: "start", title: "Start", x: 40, y: 100, agent: "general", prompt: "" },
          { id: "n_end", kind: "output", title: "Finish", x: 320, y: 100, agent: "general", prompt: "" },
        ],
        edges: [{ source: "n_start", target: "n_end" }],
      },
    },
  })
  expect(saved.ok(), await saved.text()).toBe(true)
  const item = (await saved.json()) as { id: string; revision: string }
  await setup.page.locator('[data-action="activity-workflows"]').click()
  const workflows = setup.page.locator('.wb-page[data-page="workflows"]')
  await workflows.locator(`[data-item-id="${item.id}"]`).click()
  await expect(workflows.getByLabel("标题", { exact: true })).toHaveValue("项目交付检查")
  return { workflows, item }
}

async function openPreparation(workflows: Locator) {
  await workflows.getByRole("button", { name: "运行", exact: true }).click()
  await workflows.getByRole("region", { name: "测试运行" }).getByRole("button", { name: "在会话中使用" }).click()
  return workflows.page().getByRole("dialog", { name: "这次希望工作流完成什么？" })
}

for (const destination of ["reopen", "experience"] as const)
  test(`canceling a delayed workflow handoff respects the next destination: ${destination}`, async ({
    request,
  }, info) => {
    const setup = await native(info, request, "handoff")
    const release = Promise.withResolvers<void>()
    try {
      const page = setup.page
      const composer = page.locator('[data-component="prompt-input"]:visible')
      await composer.fill("手头的草稿")
      const { workflows, item } = await openWorkflow(setup, request, setup.directory)
      const dialog = await openPreparation(workflows)
      await expect(dialog.getByRole("combobox")).toHaveValue("current")
      const started = Promise.withResolvers<number>()
      const publish = (url: URL) => url.pathname === "/web/workbench/workflow"
      await page.route(publish, async (route) => {
        if (route.request().method() !== "POST") return route.fallback()
        const response = await route.fetch()
        started.resolve(response.status())
        await release.promise
        await route.fulfill({ response })
      })
      await dialog.getByRole("textbox").fill("已取消的请求")
      await dialog.getByRole("button", { name: "准备会话" }).click()
      expect(await started.promise).toBe(200)
      await dialog.getByRole("button", { name: "取消", exact: true }).click()
      await expect(dialog).toBeHidden()
      if (destination === "reopen") await openPreparation(workflows)
      if (destination === "experience") await page.locator('[data-action="activity-experience"]').click()
      const route = await page.evaluate((key) => localStorage.getItem(key), setup.routeKey)
      const response = page.waitForResponse((res) => publish(new URL(res.url())) && res.request().method() === "POST")
      release.resolve()
      await (await response).finished()
      await page.evaluate(
        () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
      )
      expect(await page.evaluate((key) => localStorage.getItem(key), setup.routeKey)).toBe(route)
      if (destination === "reopen") {
        await expect(dialog).toBeVisible()
        await dialog.getByRole("textbox").fill("确认这次交付")
        await dialog.getByRole("button", { name: "准备会话" }).click()
        await expect(composer).toContainText(item.id)
        await expect(composer).toContainText("确认这次交付")
        await expect(composer).toContainText("手头的草稿")
      }
      if (destination === "experience") {
        await expect(page.locator('.wb-page[data-page="experience"] .wb-heading h1')).toHaveText("工作经验")
        await page.locator('[data-action="activity-home"]').click()
        await expect(composer).toHaveText("手头的草稿")
      }
      await expect(composer).not.toContainText("已取消的请求")
    } finally {
      release.resolve()
      await setup.app.close()
    }
  })

test("a personal workflow can start a new draft in the current project regardless of where it was created", async ({ request }, info) => {
  const setup = await native(info, request, "cross-project")
  try {
    const other = info.outputPath("other-project")
    await mkdir(other, { recursive: true })
    await setup.page.evaluate(
      async (directories) => {
        const config = JSON.parse((await window.api.storeGet("stodex.global.dat", "server")) ?? "{}")
        config.projects = { ...config.projects, local: directories.map((worktree) => ({ worktree, expanded: false })) }
        await window.api.storeSet("stodex.global.dat", "server", JSON.stringify(config))
      },
      [setup.directory, other],
    )
    await setup.page.reload()
    const composer = setup.page.locator('[data-component="prompt-input"]:visible')
    await composer.fill("甲项目草稿")
    const { workflows, item } = await openWorkflow(setup, request, other)
    const dialog = await openPreparation(workflows)
    await expect(dialog.getByRole("combobox")).toHaveValue("current")
    await dialog.getByRole("combobox").selectOption("new")
    await dialog.getByRole("textbox").fill("检查乙项目的交付")
    await dialog.getByRole("button", { name: "准备会话" }).click()
    await expect(composer).toContainText(item.id)
    await expect(composer).toContainText("检查乙项目的交付")
    await expect(composer).not.toContainText("甲项目草稿")
    await expect
      .poll(() =>
        setup.page.evaluate(
          async ({ key, windowID }) => {
            const url = new URL(localStorage.getItem(key) ?? "", "http://desktop.local")
            const tabs = JSON.parse((await window.api.storeGet(`stodex.window.${windowID}.dat`, "tabs")) ?? "[]") as {
              type: string
              draftID?: string
              directory?: string
            }[]
            return tabs.find((tab) => tab.type === "draft" && tab.draftID === url.searchParams.get("draftId"))
              ?.directory
          },
          { key: setup.routeKey, windowID: setup.windowID },
        ),
      )
      .toBe(setup.directory)
    const published = await request.get(`${setup.server.url}/web/workbench/workflow`, {
      headers: { ...setup.headers, "x-stodex-directory": other },
      params: { id: item.id },
    })
    expect(published.ok(), await published.text()).toBe(true)
    expect((await published.json()).revision).toBe(item.revision)
    await setup.page.evaluate(([key, route]) => localStorage.setItem(key, route), [setup.routeKey, setup.route])
    await setup.page.reload()
    await expect(composer).toHaveText("甲项目草稿")
  } finally {
    await setup.app.close()
  }
})

for (const destination of ["home", "workflows", "experience"] as const)
  test(`a delayed Library open cannot replace the active ${destination} route or interrupt autosave`, async ({
    request,
  }, info) => {
    const setup = await native(info, request, "late-read")
    const gate = Promise.withResolvers<void>()
    try {
      const saved = await request.put(`${setup.server.url}/web/workbench/item`, {
        headers: setup.libraryHeaders,
        data: { title: "延迟读取的资料", description: "", data: { kind: "page", content: "Library-only content" } },
      })
      expect(saved.ok(), await saved.text()).toBe(true)
      const record = await saved.json()
      await setup.page.locator('[data-action="activity-library"]').click()
      const library = setup.page.locator('.wb-page[data-page="library"]')
      await expect(library.locator(".wb-heading h1")).toHaveText("全部")
      const started = Promise.withResolvers<void>()
      await setup.page.route(
        (url) => url.pathname === "/web/workbench/item" && url.searchParams.get("id") === record.id,
        async (route) => {
          if (route.request().method() !== "GET") return route.fallback()
          const response = await route.fetch()
          started.resolve()
          await gate.promise
          await route.fulfill({ response }).catch(() => {})
        },
      )
      await library
        .getByRole("table", { name: "资料空间", exact: true })
        .getByRole("button", { name: "延迟读取的资料", exact: true })
        .click()
      await started.promise
      await setup.page.locator(`[data-action="activity-${destination}"]`).click()
      if (destination === "home") await expect(setup.page.locator('[data-component="session-timeline"]')).toBeVisible()
      if (destination !== "home")
        await expect(setup.page.locator(`.wb-page[data-page="${destination}"] .wb-heading h1`)).toHaveText(
          destination === "workflows" ? "工作流" : "工作经验",
        )
      const before = await setup.page.evaluate((key) => localStorage.getItem(key), setup.routeKey)
      const completed = setup.page
        .waitForResponse(
          (response) =>
            new URL(response.url()).pathname === "/web/workbench/item" &&
            new URL(response.url()).searchParams.get("id") === record.id,
          { timeout: 3000 },
        )
        .catch(() => undefined)
      gate.resolve()
      await (await completed)?.finished().catch(() => {})
      const after = await setup.page.evaluate(
        ({ key, destination }) =>
          new Promise<{ route: string | null; alerts: string[] }>((resolve) =>
            requestAnimationFrame(() =>
              resolve({
                route: localStorage.getItem(key),
                alerts: Array.from(document.querySelectorAll(`.wb-page[data-page="${destination}"] .wb-error`)).map(
                  (node) => node.textContent ?? "",
                ),
              }),
            ),
          ),
        { key: setup.routeKey, destination },
      )
      await writeFile(
        info.outputPath("evidence.json"),
        JSON.stringify({ before, after, libraryID: record.id }, null, 2),
      )
      expect(
        new URL(after.route ?? "", "http://desktop.local").searchParams.get("workbenchItem"),
        JSON.stringify(after),
      ).toBeNull()
      expect(after.route).toBe(before)
      expect(after.alerts).toEqual([])
      await setup.page.unrouteAll({ behavior: "wait" })
      await setup.page.locator('[data-action="activity-library"]').click()
      await expect(library.locator(".wb-heading h1")).toHaveText("全部")
      await library
        .getByRole("table", { name: "资料空间", exact: true })
        .getByRole("button", { name: "延迟读取的资料", exact: true })
        .click()
      const editor = library.locator(".wb-page-content")
      await expect(editor).toHaveText("Library-only content")
      await editor.fill(`Saved before leaving for ${destination}`)
      await setup.page.locator(`[data-action="activity-${destination}"]`).click()
      await expect(library).toBeHidden()
      await expect
        .poll(async () => {
          const response = await request.get(`${setup.server.url}/web/workbench/item`, {
            headers: setup.libraryHeaders,
            params: { id: record.id },
          })
          expect(response.ok()).toBe(true)
          return (await response.json()).data.content
        })
        .toContain(`Saved before leaving for ${destination}`)
      await setup.page.locator('[data-action="activity-library"]').click()
      await expect(library.locator(".wb-heading h1")).toHaveText("全部")
      await library
        .getByRole("table", { name: "资料空间", exact: true })
        .getByRole("button", { name: "延迟读取的资料", exact: true })
        .click()
      await expect(editor).toContainText(`Saved before leaving for ${destination}`)
    } finally {
      gate.resolve()
      await setup.app.close()
    }
  })

test("an inactive server A Library cannot import a project belonging to server B", async ({ request }, info) => {
  const a = await native(info, request, "server-a")
  const b = await native(info, request, "server-b")
  try {
    const saved = await request.put(`${b.server.url}/web/workbench/item`, {
      headers: b.headers,
      data: {
        title: "仅属于服务器B的资料",
        description: "",
        data: { kind: "page", content: "Private server B project content" },
      },
    })
    expect(saved.ok(), await saved.text()).toBe(true)
    await a.page.evaluate(
      async (input) => {
        const prior = JSON.parse((await window.api.storeGet("stodex.global.dat", "server")) ?? "{}")
        await window.api.storeSet(
          "stodex.global.dat",
          "server",
          JSON.stringify({
            ...prior,
            list: [
              ...(prior.list ?? []),
              {
                type: "http",
                http: { url: input.server.url, username: input.server.username, password: input.server.password },
                displayName: "Review server B",
              },
            ],
          }),
        )
        await window.api.storeSet(
          `stodex.window.${input.windowID}.dat`,
          "tabs",
          JSON.stringify([
            { type: "session", server: "sidecar", sessionId: input.sessionID },
            { type: "session", server: input.server.url, sessionId: input.bSessionID },
          ]),
        )
        localStorage.setItem(input.routeKey, input.route)
      },
      {
        server: b.server,
        directory: b.directory,
        bSessionID: b.session.id,
        windowID: a.windowID,
        sessionID: a.session.id,
        routeKey: a.routeKey,
        route: a.route,
      },
    )
    await a.page.reload()
    await expect(a.page.locator('[data-component="session-timeline"]')).toBeVisible()
    await a.page.locator('[data-action="activity-library"]').click()
    await expect(a.page.locator('.wb-page[data-page="library"] .wb-heading h1')).toHaveText("全部")
    await a.page.locator('[data-action="activity-home"]').click()
    const baseline = await request.get(`${a.server.url}/web/workbench`, { headers: a.libraryHeaders })
    expect((await baseline.json()).items.some((item: { title: string }) => item.title === "仅属于服务器B的资料")).toBe(
      false,
    )
    const crossed: { directory: string; ok: boolean }[] = []
    a.page.on("response", (response) => {
      const incoming = response.request()
      const url = new URL(incoming.url())
      const directory = decodeURIComponent(
        incoming.headers()["x-stodex-directory"] ?? url.searchParams.get("directory") ?? "",
      )
      if (
        url.origin === new URL(a.server.url).origin &&
        url.pathname.endsWith("/library/initialize") &&
        incoming.method() === "POST" &&
        incoming.postDataJSON()?.importProject &&
        directory.replaceAll("\\", "/") === b.directory.replaceAll("\\", "/")
      )
        crossed.push({ directory, ok: response.ok() })
    })
    await a.page.keyboard.press("Control+Tab")
    await expect.poll(() => a.page.evaluate((key) => localStorage.getItem(key), a.routeKey)).toContain(b.session.id)
    await a.page.waitForTimeout(2500)
    const result = await request.get(`${a.server.url}/web/workbench`, { headers: a.libraryHeaders })
    const titles = (await result.json()).items.map((item: { title: string }) => item.title)
    await writeFile(
      info.outputPath("evidence.json"),
      JSON.stringify({ aProject: a.directory, bProject: b.directory, crossed, aLibraryTitles: titles }, null, 2),
    )
    expect(crossed, JSON.stringify({ crossed, titles })).toEqual([])
    expect(titles).not.toContain("仅属于服务器B的资料")
    // The active connection still imports its own project and keeps the other Library isolated.
    await a.page.locator('[data-action="activity-library"]').click()
    await expect(a.page.locator('.wb-page[data-page="library"] .wb-heading h1')).toHaveText("全部")
    await expect
      .poll(async () => {
        const result = await request.get(`${b.server.url}/web/workbench`, { headers: b.libraryHeaders })
        expect(result.ok()).toBe(true)
        return (await result.json()).items.map((item: { title: string }) => item.title)
      })
      .toContain("仅属于服务器B的资料")
    const unchanged = await request.get(`${a.server.url}/web/workbench`, { headers: a.libraryHeaders })
    expect(unchanged.ok()).toBe(true)
    expect((await unchanged.json()).items.map((item: { title: string }) => item.title)).toEqual(titles)
  } finally {
    await b.app.close()
    await a.app.close()
  }
})
