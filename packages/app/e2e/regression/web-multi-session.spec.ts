import { expect, test, type Page } from "@playwright/test"
import { createStodexClient, type SessionMessage } from "@stodex-ai/sdk/v2/client"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { execFile } from "node:child_process"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import { projects } from "./web-multi-session.fixture"

const enabled = process.env.STODEX_MULTI_WEB_E2E === "1"
const backend = process.env.STODEX_MULTI_WEB_SERVER ?? "http://127.0.0.1:43566"
const model = { providerID: "tiaohe", id: "gpt-5.6-luna" }
const execute = promisify(execFile)
const options = () => ({ throwOnError: true as const, signal: AbortSignal.timeout(30_000) })
type Activity = { sessionID: string; type: string; at: number }
type Request = { path: string; at: number; body?: Record<string, unknown> }

// Uses an already-running isolated server and real tiaohe Luna executions. No
// network routes or model responses are mocked. Preserve artifacts for inspection.
test.describe("Real Web sessions with tiaohe Luna", () => {
  test.skip(!enabled, "Opt-in real-model concurrency test; requires the production preview to be ready")
  test.use({ viewport: { width: 1440, height: 960 }, locale: "en-US" })
  test.describe.configure({ timeout: 1_020_000 })

  test("three project sessions stream independently, survive navigation, and isolate stop", async ({
    page,
    context,
  }) => {
    page.setDefaultTimeout(30_000)
    page.setDefaultNavigationTimeout(30_000)
    const baseURL = test.info().project.use.baseURL
    if (!baseURL) throw new Error("An existing production preview baseURL is required")
    const root = path.resolve(import.meta.dirname, "../../../..", ".tmp", `web-luna-parallel-${Date.now()}`)
    const targets = await Promise.all(
      projects.map(async (project) => {
        const directory = path.join(root, project.name)
        await mkdir(path.join(directory, "src"), { recursive: true })
        await Promise.all([
          writeFile(path.join(directory, "src/index.ts"), project.source),
          writeFile(path.join(directory, "contract.test.ts"), project.tests),
          writeFile(
            path.join(directory, "package.json"),
            JSON.stringify({ name: project.name, private: true, scripts: { test: "bun test" } }),
          ),
          writeFile(
            path.join(directory, "README.md"),
            `# ${project.name}\n\n${project.task}\n\nRun: bun test\nDo not edit contract.test.ts. Work only inside this repository.\n`,
          ),
          writeFile(path.join(directory, "SENTINEL.txt"), `Do not modify: ${project.name}\n`),
        ])
        await execute("git", ["init", "--quiet"], { cwd: directory })
        return {
          ...project,
          directory,
          client: createStodexClient({ baseUrl: backend, directory }),
          sessionID: "",
          text: "",
        }
      }),
    )
    const client = createStodexClient({ baseUrl: backend })
    const provider = (await client.provider.list(undefined, options())).data
    expect(provider?.connected).toContain(model.providerID)
    expect(provider?.all.find((item) => item.id === model.providerID)?.models[model.id]).toBeDefined()
    await test.info().attach("retained-projects", {
      body: JSON.stringify({ root, backend, model, projects: targets.map((item) => item.directory) }),
      contentType: "application/json",
    })

    await context.addInitScript(
      ({ baseURL, directories }) => {
        localStorage.setItem(
          "settings.v3",
          JSON.stringify({ general: { newLayoutDesigns: true, showReasoningSummaries: true } }),
        )
        localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
        if (!localStorage.getItem("stodex.multi-session.fixture")) {
          localStorage.setItem("stodex.multi-session.fixture", "1")
          localStorage.setItem("stodex.window.browser.dat:tabs", "[]")
          const registered = directories.map((worktree) => ({ worktree, expanded: true }))
          localStorage.setItem(
            "stodex.global.dat:server",
            JSON.stringify({
              projects: { local: registered, [baseURL]: registered },
              lastProject: { local: directories[0], [baseURL]: directories[0] },
            }),
          )
        }
      },
      { baseURL, directories: targets.map((target) => target.directory) },
    )

    const requests: Request[] = []
    const errors: string[] = []
    const activities: Activity[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    page.on("request", (request) => {
      const pathname = new URL(request.url()).pathname
      if (request.method() !== "POST" || !/\/(api\/)?session/.test(pathname)) return
      requests.push({ path: pathname, at: Date.now(), body: request.postData() ? request.postDataJSON() : undefined })
    })
    const abort = new AbortController()
    const events = await client.global.event({ signal: abort.signal })
    const monitoring = (async () => {
      for await (const event of events.stream) {
        const payload = event.payload as { type: string; properties?: { sessionID?: string } }
        const sessionID = payload.properties?.sessionID
        if (!sessionID || !targets.some((target) => target.sessionID === sessionID)) continue
        activities.push({ sessionID, type: payload.type, at: Date.now() })
      }
    })().catch((error: unknown) => {
      if (!abort.signal.aborted) errors.push(error instanceof Error ? error.message : String(error))
    })

    try {
      await page.goto("/")
      for (const target of targets) {
        // An empty draft must not create a backend session or a sidebar task row.
        const before = requests.filter((request) => request.path === "/session").length
        await openProjectDraft(page, target.name)
        await expect(page.locator('.web-session-sidebar a[data-titlebar-tab-link][href*="/new-session"]')).toHaveCount(
          0,
        )
        await selectTiaohe(page)
        await page.locator('[data-action="prompt-permission"]').click()
        await page.getByRole("menuitemradio", { name: "Bypass permissions", exact: true }).click()
        await expect(page.locator('[data-action="prompt-permission"]')).toContainText("Bypass permissions")
        expect(requests.filter((request) => request.path === "/session")).toHaveLength(before)
        target.text = task(target)
        const created = page.waitForResponse(
          (response) => new URL(response.url()).pathname === "/session" && response.request().method() === "POST",
        )
        const admitted = page.waitForResponse(
          (response) =>
            /\/api\/session\/[^/]+\/prompt$/.test(new URL(response.url()).pathname) &&
            response.request().method() === "POST",
        )
        await page.locator('[data-component="prompt-input"]').fill(target.text)
        await page.locator('[data-action="prompt-submit"]').click()
        const creation = await created
        expect(creation.ok()).toBe(true)
        const info = (await creation.json()) as { id: string; directory: string }
        target.sessionID = info.id
        console.log(`Created ${target.name}: ${target.sessionID}`)
        expect(path.normalize(info.directory)).toBe(path.normalize(target.directory))
        expect((await admitted).ok()).toBe(true)
        await expect(page).toHaveURL(sessionHref(baseURL, target.sessionID))
        await expect(page.locator('[data-action="prompt-submit"]')).toHaveAttribute("aria-label", "Stop")
        console.log(`Admitted ${target.name}`)
      }

      expect(new Set(targets.map((target) => target.sessionID)).size).toBe(3)
      await expect
        .poll(
          () =>
            targets.every((target) =>
              activities.some(
                (entry) => entry.sessionID === target.sessionID && entry.type === "session.next.step.started",
              ),
            ),
          { timeout: 45_000 },
        )
        .toBe(true)
      const status = (await client.session.status(undefined, options())).data ?? {}
      console.log("All three sessions published provider step events")
      targets.forEach((target) =>
        expect(["busy", "retry"], `${target.name} should be active concurrently`).toContain(
          status[target.sessionID]?.type,
        ),
      )
      await test.info().attach("concurrent-status", {
        body: JSON.stringify({
          status: Object.fromEntries(targets.map((target) => [target.sessionID, status[target.sessionID]])),
          activities,
        }),
        contentType: "application/json",
      })

      // Change conversations while provider streams and tool calls are in flight.
      for (const target of [targets[0], targets[1], targets[2]]) {
        console.log(`Switching to ${target.name}`)
        await page
          .locator(`.web-session-sidebar a[data-titlebar-tab-link][href="${sessionHref(baseURL, target.sessionID)}"]`)
          .click()
        await expect(page).toHaveURL(sessionHref(baseURL, target.sessionID))
        await expect(page.locator('[data-component="session-timeline"]')).toContainText(target.marker)
        await expect(page.locator('[data-action="prompt-submit"]')).toHaveAttribute("aria-label", "Stop")
        console.log(`Visible streaming transcript: ${target.name}`)
      }

      const stoppedAt = Date.now()
      console.log("Stopping third session")
      const stopped = page.waitForResponse(
        (response) => new URL(response.url()).pathname === `/api/session/${targets[2].sessionID}/interrupt`,
      )
      await page.locator('[data-action="prompt-submit"]').click()
      expect((await stopped).ok()).toBe(true)
      await expect(page.locator('[data-action="prompt-submit"]')).toHaveAttribute("aria-label", "Send", {
        timeout: 15_000,
      })
      expect(requests.filter((request) => request.path.endsWith("/interrupt")).map((request) => request.path)).toEqual([
        `/api/session/${targets[2].sessionID}/interrupt`,
      ])
      await page.screenshot({ path: test.info().outputPath("third-session-stopped.png"), fullPage: true })
      console.log("Third session stopped; waiting for the other two")

      const mirror = await context.newPage()
      mirror.on("pageerror", (error) => errors.push(error.message))
      await mirror.goto(sessionHref(baseURL, targets[0].sessionID))
      await expect(mirror.locator('[data-component="session-timeline"]')).toContainText(targets[0].marker)
      await Promise.all(targets.slice(0, 2).map((target) => completed(target.client, target.sessionID, target.marker)))
      console.log("First two sessions completed independently")
      for (const target of targets.slice(0, 2)) {
        expect(
          activities.some(
            (entry) =>
              entry.sessionID === target.sessionID &&
              entry.at > stoppedAt &&
              /(?:delta|success|ended)$/.test(entry.type),
          ),
          `${target.name} must progress after the other Session is stopped`,
        ).toBe(true)
      }
      await expect(mirror.locator('[data-component="session-timeline"]')).toContainText(targets[0].marker)
      await expect(mirror.locator('[data-action="prompt-submit"]')).toHaveAttribute("aria-label", "Send")

      // Resume the interrupted task through the same visible Web composer.
      await selectTiaohe(page)
      const resumed = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === `/api/session/${targets[2].sessionID}/prompt` &&
          response.request().method() === "POST",
      )
      await page
        .locator('[data-component="prompt-input"]')
        .fill(
          `继续完成刚才中断的 ${targets[2].name} 任务，仍只修改当前项目。重新读取现状并运行 bun test，完成后回复 ${targets[2].marker}。`,
        )
      await page.locator('[data-action="prompt-submit"]').click()
      expect((await resumed).ok()).toBe(true)
      await completed(targets[2].client, targets[2].sessionID, targets[2].marker)
      console.log("Third session resumed and completed")

      for (const target of targets) {
        const history = await messages(target.client, target.sessionID)
        const text = history.map(messageText).join("\n")
        expect(text).toContain(target.marker)
        for (const other of targets.filter((item) => item !== target)) expect(text).not.toContain(other.marker)
        const assistants = history.filter((message) => message.type === "assistant")
        expect(assistants.length).toBeGreaterThan(0)
        assistants.forEach((message) => expect(message.model).toMatchObject(model))
        expect(
          activities.some(
            (entry) => entry.sessionID === target.sessionID && /(?:text|reasoning)\.delta$/.test(entry.type),
          ),
        ).toBe(true)
        expect(await readFile(path.join(target.directory, "contract.test.ts"), "utf8")).toBe(target.tests)
        expect(await readFile(path.join(target.directory, "SENTINEL.txt"), "utf8")).toBe(
          `Do not modify: ${target.name}\n`,
        )
        expect((await readFile(path.join(target.directory, "RESULT.md"), "utf8")).trim().length).toBeGreaterThan(20)
        const checked = await execute("bun", ["test"], { cwd: target.directory, timeout: 30_000 })
        await test
          .info()
          .attach(`${target.name}-tests`, { body: checked.stdout + checked.stderr, contentType: "text/plain" })
        await test.info().attach(`${target.name}-history`, {
          body: JSON.stringify({ sessionID: target.sessionID, directory: target.directory, history }),
          contentType: "application/json",
        })
        await page
          .locator(`.web-session-sidebar a[data-titlebar-tab-link][href="${sessionHref(baseURL, target.sessionID)}"]`)
          .click()
        await page.reload()
        await expect(page).toHaveURL(sessionHref(baseURL, target.sessionID))
        await expect(page.locator('[data-component="session-timeline"]')).toContainText(target.marker)
        await selectTiaohe(page)
        await page.screenshot({ path: test.info().outputPath(`${target.name}-reloaded.png`), fullPage: true })
      }
      requests
        .filter((request) => request.path.endsWith("/model"))
        .forEach((request) => expect(request.body?.model).toMatchObject(model))
      expect(requests.some((request) => request.path.endsWith("/prompt_async"))).toBe(false)
      expect(errors).toEqual([])
    } finally {
      abort.abort()
      await Promise.allSettled(
        targets
          .filter((target) => target.sessionID)
          .map((target) =>
            target.client.v2.session.interrupt(
              { sessionID: target.sessionID },
              { throwOnError: true, signal: AbortSignal.timeout(5_000) },
            ),
          ),
      )
      await Promise.race([monitoring, new Promise<void>((resolve) => setTimeout(resolve, 1_000))])
      await writeFile(
        path.join(root, "activity.json"),
        JSON.stringify(
          {
            targets: targets.map((target) => ({
              name: target.name,
              directory: target.directory,
              sessionID: target.sessionID,
            })),
            requests,
            activities,
            errors,
          },
          null,
          2,
        ),
      )
      await test.info().attach("session-activity", {
        body: JSON.stringify({
          targets: targets.map((target) => ({
            name: target.name,
            directory: target.directory,
            sessionID: target.sessionID,
          })),
          requests,
          activities,
          errors,
        }),
        contentType: "application/json",
      })
    }
  })
})

test("retained multi-session tasks resume and survive independent Web reloads", async ({ page, context }) => {
  const auditPath = process.env.STODEX_MULTI_WEB_RETAINED_AUDIT
  test.skip(!auditPath, "Opt-in continuation audit for retained real-model projects")
  test.setTimeout(600_000)
  page.setDefaultTimeout(30_000)
  await page.setViewportSize({ width: 1440, height: 960 })
  const audit = JSON.parse(await readFile(auditPath!, "utf8")) as {
    targets: { name: string; directory: string; sessionID: string }[]
    requests: Request[]
    activities: Activity[]
    errors: string[]
  }
  expect(audit.targets.map((target) => target.name)).toEqual(projects.map((project) => project.name))
  expect(audit.errors).toEqual([])
  const baseURL = test.info().project.use.baseURL!
  const stopped = audit.requests.filter((request) => request.path.endsWith("/interrupt"))
  expect(stopped.map((request) => request.path)).toEqual([`/api/session/${audit.targets[2].sessionID}/interrupt`])
  audit.targets.forEach((target) =>
    expect(
      audit.activities.some(
        (activity) => activity.sessionID === target.sessionID && activity.type === "session.next.step.started",
      ),
    ).toBe(true),
  )
  audit.targets
    .slice(0, 2)
    .forEach((target) =>
      expect(
        audit.activities.some(
          (activity) =>
            activity.sessionID === target.sessionID &&
            activity.at > stopped[0].at &&
            /(?:delta|success|ended)$/.test(activity.type),
        ),
      ).toBe(true),
    )
  await context.addInitScript(
    ({ baseURL, targets }) => {
      localStorage.setItem(
        "settings.v3",
        JSON.stringify({ general: { newLayoutDesigns: true, showReasoningSummaries: true } }),
      )
      localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
      localStorage.setItem(
        "stodex.window.browser.dat:tabs",
        JSON.stringify(
          targets.map((target) => ({
            type: "session",
            sessionId: target.sessionID,
            server: baseURL,
          })),
        ),
      )
    },
    { baseURL, targets: audit.targets },
  )
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  const target = audit.targets[2]
  const client = createStodexClient({ baseUrl: backend, directory: target.directory })
  await page.goto(sessionHref(baseURL, target.sessionID))
  await selectTiaohe(page)
  await page
    .locator('[data-component="prompt-input"]')
    .fill(
      `刚才已完成实现与18项契约测试。只在当前项目读取RESULT.md并执行一次bun test确认，随后直接总结结果并输出 ${projects[2].marker}，不要修改任何文件，也不要访问其他项目。`,
    )
  await page.locator('[data-action="prompt-submit"]').click()
  await completed(client, target.sessionID, projects[2].marker)
  const results: { project: string; sessionID: string; messages: number; models: string[] }[] = []
  for (const [index, item] of audit.targets.entries()) {
    const history = await messages(client, item.sessionID)
    const text = history.map(messageText).join("\n")
    expect(text).toContain(projects[index].marker)
    projects
      .filter((project) => project !== projects[index])
      .forEach((project) => expect(text).not.toContain(project.marker))
    const assistants = history.filter((message) => message.type === "assistant")
    assistants.forEach((message) => expect(message.model).toMatchObject(model))
    expect(await readFile(path.join(item.directory, "contract.test.ts"), "utf8")).toBe(projects[index].tests)
    expect(await readFile(path.join(item.directory, "SENTINEL.txt"), "utf8")).toBe(`Do not modify: ${item.name}\n`)
    expect((await readFile(path.join(item.directory, "RESULT.md"), "utf8")).trim().length).toBeGreaterThan(20)
    const checked = await execute("bun", ["test"], { cwd: item.directory, timeout: 30_000 })
    await writeFile(path.join(path.dirname(auditPath!), `${item.name}-tests.log`), checked.stdout + checked.stderr)
    await page
      .locator(`.web-session-sidebar a[data-titlebar-tab-link][href="${sessionHref(baseURL, item.sessionID)}"]`)
      .click()
    await page.reload()
    await expect(page).toHaveURL(sessionHref(baseURL, item.sessionID))
    await expect(page.locator('[data-component="session-timeline"]')).toContainText(projects[index].marker)
    await selectTiaohe(page)
    await page.screenshot({ path: test.info().outputPath(`${item.name}-retained-reloaded.png`), fullPage: true })
    results.push({
      project: item.name,
      sessionID: item.sessionID,
      messages: history.length,
      models: [...new Set(assistants.map((message) => `${message.model.providerID}/${message.model.id}`))],
    })
  }
  const mirror = await context.newPage()
  await mirror.goto(sessionHref(baseURL, audit.targets[0].sessionID))
  await expect(mirror.locator('[data-component="session-timeline"]')).toContainText(projects[0].marker)
  expect(errors).toEqual([])
  await writeFile(
    path.join(path.dirname(auditPath!), "retained-audit.json"),
    JSON.stringify({ results, errors, stopIsolation: true, reloads: 3, independentPage: true }, null, 2),
  )
})

function task(project: (typeof projects)[number] & { directory: string }) {
  return `这是隔离的中型实现任务，核验标记 ${project.marker}。工作目录必须保持 ${project.directory}，只准读取和修改本目录，不能读取或改动父级及其他项目，不能调用外网、下载依赖、创建子agent或workflow。先读取 README.md、src/index.ts、contract.test.ts，运行初始 bun test 确认失败边界，再说明设计并实现功能，重新运行 bun test，根据失败修复直至全部通过。不得修改contract.test.ts与SENTINEL.txt，可以添加额外测试；补充RESULT.md说明实现、验证结果和复杂度。需求：${project.task} 最后回复必须包含 ${project.marker} 和实际通过的测试数。`
}

async function openProjectDraft(page: Page, name: string) {
  await page.locator(".web-rail").getByRole("button", { name: "New session", exact: true }).click()
  await expect(page).toHaveURL(/\/new-session\?draftId=/)
  await page.locator('[data-action="prompt-project"]').click()
  await page.locator("#prompt-project-menu").getByRole("menuitemradio").filter({ hasText: name }).click()
  await expect(page.locator('[data-action="prompt-project"]')).toContainText(name)
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
}

async function selectTiaohe(page: Page) {
  await page.locator('[data-action="prompt-model"]').click()
  const selected = page.locator('[data-option-key="tiaohe:gpt-5.6-luna"]')
  await selected.click()
  await expect(selected).toBeHidden()
  await page.locator('[data-action="prompt-model"]').click()
  await expect(selected).toHaveAttribute("data-selected-model", "true")
  await page.keyboard.press("Escape")
  await expect(selected).toBeHidden()
}

function sessionHref(base: string, id: string) {
  return `/server/${base64Encode(base)}/session/${id}`
}

async function messages(client: ReturnType<typeof createStodexClient>, sessionID: string) {
  return (await client.v2.session.messages({ sessionID, order: "asc", limit: 200 }, options())).data?.data ?? []
}

function messageText(message: SessionMessage) {
  if (message.type === "user") return message.text
  if (message.type === "assistant")
    return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
  return ""
}

async function completed(client: ReturnType<typeof createStodexClient>, sessionID: string, marker: string) {
  await expect
    .poll(
      async () => {
        const history = await messages(client, sessionID)
        const status = (await client.session.status(undefined, options())).data?.[sessionID]?.type ?? "idle"
        return (
          status === "idle" &&
          history.some(
            (message) =>
              message.type === "assistant" &&
              message.time.completed !== undefined &&
              messageText(message).includes(marker),
          )
        )
      },
      { timeout: 420_000, intervals: [500, 1_000, 2_000] },
    )
    .toBe(true)
}
