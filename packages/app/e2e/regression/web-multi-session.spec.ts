import { expandHistorySession } from "../utils/history-navigation"
import { realServerHeaders } from "../utils/real-server-auth"
import { expect, test, type Page, type Response } from "@playwright/test"
import { createStodexClient, type SessionMessage, type PermissionRequest } from "@stodex-ai/sdk/v2/client"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { execFile } from "node:child_process"
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import { projects } from "./web-multi-session.fixture"
import { adaptV2PermissionRequest } from "../../src/context/session-v2-messages"

const enabled = process.env.STODEX_MULTI_WEB_E2E === "1"
const backend = process.env.STODEX_MULTI_WEB_SERVER ?? "http://127.0.0.1:43566"
const model = {
  providerID: process.env.STODEX_MULTI_WEB_PROVIDER ?? "tiaohe",
  id: process.env.STODEX_MULTI_WEB_MODEL ?? "gpt-5.6-luna",
}
const execute = promisify(execFile)
const options = () => ({ throwOnError: true as const, signal: AbortSignal.timeout(30_000) })
type Activity = {
  sessionID: string
  type: string
  at: number
  timestamp?: number
  assistantMessageID?: string
  status?: string
  retry?: {
    attempt?: number
    maxRetries?: number
    delayMs?: number
    error: { message?: string; statusCode?: number; isRetryable?: boolean }
  }
}
type Request = { path: string; at: number; body?: Record<string, unknown> }
type Target = { directory: string; sessionID: string }

// Uses an already-running isolated server and real configured model executions. No
// network routes or model responses are mocked. Preserve artifacts for inspection.
test.describe(`Real Web sessions with ${model.providerID}/${model.id}`, () => {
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
          client: createStodexClient({ headers: realServerHeaders(), baseUrl: backend, directory }),
          sessionID: "",
          inputID: "",
          text: "",
          draftURL: "",
        }
      }),
    )
    const client = createStodexClient({ headers: realServerHeaders(), baseUrl: backend })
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
    const completedBeforeStop: string[] = []
    const verification: {
      providerOverlap?: boolean
      overlapCheckedAt?: number
      overlapTimeoutMs: number
      postOverlapChecksCompleted: boolean
    } = {
      overlapTimeoutMs: 45_000,
      postOverlapChecksCompleted: false,
    }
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
        const payload = event.payload as {
          type: string
          properties?: {
            sessionID?: string
            assistantMessageID?: string
            timestamp?: number
            status?: { type: string }
            attempt?: number
            maxRetries?: number
            delayMs?: number
            error?: { message?: string; statusCode?: number; isRetryable?: boolean }
          }
        }
        const sessionID = payload.properties?.sessionID
        if (
          !sessionID ||
          !targets.some((target) => target.sessionID === sessionID || target.directory === event.directory)
        )
          continue
        activities.push({
          sessionID,
          type: payload.type,
          at: Date.now(),
          timestamp:
            typeof payload.properties?.timestamp === "number" && Number.isFinite(payload.properties.timestamp)
              ? payload.properties.timestamp
              : undefined,
          assistantMessageID: payload.properties?.assistantMessageID,
          status: payload.properties?.status?.type,
          retry:
            payload.type === "session.next.retried"
              ? {
                  attempt: payload.properties?.attempt,
                  maxRetries: payload.properties?.maxRetries,
                  delayMs: payload.properties?.delayMs,
                  error: {
                    message: payload.properties?.error?.message,
                    statusCode: payload.properties?.error?.statusCode,
                    isRetryable: payload.properties?.error?.isRetryable,
                  },
                }
              : undefined,
        })
      }
    })().catch((error: unknown) => {
      if (!abort.signal.aborted) errors.push(error instanceof Error ? error.message : String(error))
    })
    const approvalPage = await context.newPage()
    approvalPage.on("pageerror", (error) => errors.push(error.message))
    const approvals = monitorPermissions(approvalPage, baseURL, targets, abort.signal).catch((error: unknown) => {
      if (!abort.signal.aborted) errors.push(error instanceof Error ? error.message : String(error))
    })

    try {
      await page.goto("/")
      for (const target of targets) {
        // An empty draft must not create a backend session or a sidebar task row.
        const before = requests.filter((request) => request.path === "/session").length
        await openProjectDraft(page, target.name)
        await expect(page.locator('[data-component="web-session-history"]')).toBeVisible()
        await expect(
          page.locator(
            '[data-component="web-session-history"] a[data-action="history-session-select"][href*="/new-session"]',
          ),
        ).toHaveCount(0)
        await selectModel(page)
        await page.locator('[data-action="prompt-permission"]').click()
        await page.getByRole("menuitemradio", { name: "Bypass permissions", exact: true }).click()
        await expect(page.locator('[data-action="prompt-permission"]')).toContainText("Bypass permissions")
        expect(requests.filter((request) => request.path === "/session")).toHaveLength(before)
        target.text = task(target)
        await page.locator('[data-component="prompt-input"]').fill(target.text)
        target.draftURL = page.url()
        await expect(page.locator('[data-action="prompt-submit"]')).toBeEnabled()
      }
      // Prepare every project before submitting, so directory/model setup does
      // not serialize the measured real provider activity across projects.
      expect(new Set(targets.map((target) => target.draftURL)).size).toBe(3)
      expect(requests.filter((request) => request.path === "/session")).toHaveLength(0)
      expect(requests.filter((request) => request.path.endsWith("/prompt"))).toHaveLength(0)
      const prepared = await Promise.all(
        targets.map(async (target) => {
          const sessions = (await target.client.session.list({ directory: target.directory }, options())).data ?? []
          expect(sessions).toEqual([])
          return {
            name: target.name,
            directory: target.directory,
            draftURL: target.draftURL,
            sessionCount: sessions.length,
          }
        }),
      )
      await test.info().attach("prepared-drafts-without-sessions", {
        body: JSON.stringify({ checkedAt: Date.now(), projects: prepared }),
        contentType: "application/json",
      })
      console.log("Prepared all three real drafts; backend session creation and prompt counts are zero")
      for (const target of targets) {
        await page.goto(target.draftURL)
        await expect(page.locator('[data-component="prompt-input"]')).toHaveText(target.text)
        await expect(page.locator('[data-action="prompt-permission"]')).toContainText("Bypass permissions")
        const created = page.waitForResponse(
          (response) => new URL(response.url()).pathname === "/session" && response.request().method() === "POST",
        )
        const admitted = page.waitForResponse(
          (response) =>
            /\/api\/session\/[^/]+\/prompt$/.test(new URL(response.url()).pathname) &&
            response.request().method() === "POST",
        )
        await page.locator('[data-action="prompt-submit"]').click()
        const creation = await created
        expect(creation.ok()).toBe(true)
        const info = (await creation.json()) as { id: string; directory: string }
        target.sessionID = info.id
        console.log(`Created ${target.name}: ${target.sessionID}`)
        expect(path.normalize(info.directory)).toBe(path.normalize(target.directory))
        target.inputID = await admittedInput(await admitted)
        await expect(page).toHaveURL(sessionHref(baseURL, target.sessionID))
        await expect(page.locator('[data-action="prompt-submit"]')).toHaveAttribute("aria-label", /^(Stop|Send)$/)
        console.log(`Admitted ${target.name}`)
      }
      const admissions = requests.filter((request) =>
        targets.some((target) => request.path === `/api/session/${target.sessionID}/prompt`),
      )
      expect(admissions).toHaveLength(3)
      console.log(`Three real prompt requests span ${admissions[2].at - admissions[0].at}ms`)

      expect(new Set(targets.map((target) => target.sessionID)).size).toBe(3)
      const errorsBeforeOverlap = test.info().errors.length
      // Keep a failed concurrency acceptance in the final test result, while
      // still exercising Stop isolation and the independent task contracts.
      await expect
        .configure({ soft: true })
        .poll(
          () => {
            expect(errors).toEqual([])
            return providerOverlap(
              activities,
              targets.map((target) => target.sessionID),
            )
          },
          {
            timeout: 45_000,
            message: "Insufficient concurrency evidence: all three real provider-turn intervals must overlap",
          },
        )
        .toBe(true)
      verification.providerOverlap = test.info().errors.length === errorsBeforeOverlap
      verification.overlapCheckedAt = Date.now()
      expect(errors).toEqual([])
      const status = (await client.session.status(undefined, options())).data ?? {}
      console.log(
        verification.providerOverlap
          ? "Observed overlapping provider turns for all three sessions"
          : "Three-provider overlap FAILED; continuing Stop and contract checks without clearing the failure",
      )
      await test.info().attach("concurrent-status", {
        body: JSON.stringify({
          status: Object.fromEntries(targets.map((target) => [target.sessionID, status[target.sessionID]])),
          activities,
          verification,
        }),
        contentType: "application/json",
      })

      // Change conversations while provider streams and tool calls are in flight.
      for (const target of [targets[0], targets[1], targets[2]]) {
        console.log(`Switching to ${target.name}`)
        const historySessionLink = page.locator(
          `[data-component="web-session-history"] a[data-action="history-session-select"][href="${sessionHref(baseURL, target.sessionID)}"]`,
        )
        await expandHistorySession(historySessionLink)
        await historySessionLink.click()
        await expect(page).toHaveURL(sessionHref(baseURL, target.sessionID))
        await expect(page.locator('[data-component="session-timeline"]')).toContainText(target.marker)
        await expect(page.locator('[data-action="prompt-submit"]')).toHaveAttribute("aria-label", /^(Stop|Send)$/)
        console.log(`Visible streaming transcript: ${target.name}`)
      }

      const stoppedAt = Date.now()
      const beforeStop = (await client.session.status(undefined, options())).data ?? {}
      for (const target of targets.slice(0, 2)) {
        if (beforeStop[target.sessionID] && beforeStop[target.sessionID].type !== "idle") continue
        const history = await messages(target.client, target.sessionID)
        if (hasCompletion(history, target.marker, target.inputID)) completedBeforeStop.push(target.sessionID)
      }
      expect(
        ["busy", "retry"],
        "Stop isolation needs the third task still running; a finished task is insufficient evidence",
      ).toContain(beforeStop[targets[2].sessionID]?.type)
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
      await Promise.all(
        targets
          .slice(0, 2)
          .map((target) => completed(target.client, target.sessionID, target.marker, target.inputID, errors)),
      )
      console.log("First two sessions completed independently")
      for (const target of targets.slice(0, 2)) {
        expect(
          completedBeforeStop.includes(target.sessionID) ||
            activities.some(
              (entry) =>
                entry.sessionID === target.sessionID &&
                entry.at > stoppedAt &&
                /(?:delta|success|ended)$/.test(entry.type),
            ),
          `${target.name} must finish independently or keep progressing after the other Session is stopped`,
        ).toBe(true)
      }
      await expect(mirror.locator('[data-component="session-timeline"]')).toContainText(targets[0].marker)
      await expect(mirror.locator('[data-action="prompt-submit"]')).toHaveAttribute("aria-label", "Send")

      // Resume the interrupted task through the same visible Web composer.
      await selectModel(page)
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
      targets[2].inputID = await admittedInput(await resumed)
      await completed(targets[2].client, targets[2].sessionID, targets[2].marker, targets[2].inputID, errors)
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
        const historySessionLink = page.locator(
          `[data-component="web-session-history"] a[data-action="history-session-select"][href="${sessionHref(baseURL, target.sessionID)}"]`,
        )
        await expandHistorySession(historySessionLink)
        await historySessionLink.click()
        await page.reload()
        await expect(page).toHaveURL(sessionHref(baseURL, target.sessionID))
        await expect(page.locator('[data-component="session-timeline"]')).toContainText(target.marker)
        await selectModel(page)
        await page.screenshot({ path: test.info().outputPath(`${target.name}-reloaded.png`), fullPage: true })
      }
      requests
        .filter((request) => request.path.endsWith("/model"))
        .forEach((request) => expect(request.body?.model).toMatchObject(model))
      expect(requests.some((request) => request.path.endsWith("/prompt_async"))).toBe(false)
      expect(errors).toEqual([])
      verification.postOverlapChecksCompleted = true
      console.log("Stop isolation, task contracts, model identity and independent reload checks all completed")
    } finally {
      abort.abort()
      await approvalPage.close()
      await approvals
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
            completedBeforeStop,
            errors,
            verification,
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
          completedBeforeStop,
          errors,
          verification,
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
    completedBeforeStop?: string[]
    verification?: {
      providerOverlap?: boolean
      overlapCheckedAt?: number
      overlapTimeoutMs: number
      postOverlapChecksCompleted: boolean
    }
  }
  expect(audit.targets.map((target) => target.name)).toEqual(projects.map((project) => project.name))
  expect(audit.errors).toEqual([])
  expect
    .soft(audit.verification?.providerOverlap, "The original 45-second overlap acceptance must have passed")
    .toBe(true)
  expect(audit.verification?.overlapTimeoutMs).toBe(45_000)
  expect(audit.verification?.postOverlapChecksCompleted).toBe(true)
  expect
    .soft(
      providerOverlap(
        audit.activities,
        audit.targets.map((target) => target.sessionID),
      ),
    )
    .toBe(true)
  if (!audit.verification?.providerOverlap)
    console.log("Source 45-second overlap FAILED; retained run remains FAILED while checking reload and resume")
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
        audit.completedBeforeStop?.includes(target.sessionID) ||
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
  const client = createStodexClient({ headers: realServerHeaders(), baseUrl: backend, directory: target.directory })
  const approvalPage = await context.newPage()
  approvalPage.on("pageerror", (error) => errors.push(error.message))
  const approvalAbort = new AbortController()
  const approvals = monitorPermissions(approvalPage, baseURL, audit.targets, approvalAbort.signal, true).catch(
    (error: unknown) => {
      if (!approvalAbort.signal.aborted) errors.push(error instanceof Error ? error.message : String(error))
    },
  )
  try {
    await page.goto(sessionHref(baseURL, target.sessionID))
    await selectModel(page)
    await page
      .locator('[data-component="prompt-input"]')
      .fill(
        `刚才已完成实现与18项契约测试。只在当前项目读取RESULT.md并执行一次bun test确认，随后直接总结结果并输出 ${projects[2].marker}，不要修改任何文件，也不要访问其他项目。`,
      )
    const admitted = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === `/api/session/${target.sessionID}/prompt`,
    )
    await page.locator('[data-action="prompt-submit"]').click()
    await completed(client, target.sessionID, projects[2].marker, await admittedInput(await admitted), errors)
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
      const historySessionLink = page.locator(
        `[data-component="web-session-history"] a[data-action="history-session-select"][href="${sessionHref(baseURL, item.sessionID)}"]`,
      )
      await expandHistorySession(historySessionLink)
      await historySessionLink.click()
      await page.reload()
      await expect(page).toHaveURL(sessionHref(baseURL, item.sessionID))
      await expect(page.locator('[data-component="session-timeline"]')).toContainText(projects[index].marker)
      await selectModel(page)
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
      JSON.stringify(
        {
          results,
          errors,
          stopIsolation: true,
          reloads: 3,
          independentPage: true,
          verification: {
            sourceProviderOverlap: audit.verification?.providerOverlap,
            sourceOverlapCheckedAt: audit.verification?.overlapCheckedAt,
            reloadResumeChecksCompleted: true,
            recordedTestErrors: test.info().errors.length,
          },
        },
        null,
        2,
      ),
    )
  } finally {
    approvalAbort.abort()
    await approvalPage.close()
    await approvals
  }
})

function task(project: (typeof projects)[number] & { directory: string }) {
  return `这是隔离的多会话模块实现任务，核验标记 ${project.marker}。工作目录必须保持 ${project.directory}，只准读取和修改本目录，不能读取或改动父级及其他项目，不能调用外网、下载依赖、创建子agent或workflow。先读取 README.md、src/index.ts、contract.test.ts，运行初始 bun test 确认失败边界，再说明设计并实现功能，重新运行 bun test，根据失败修复直至全部通过。不得修改contract.test.ts与SENTINEL.txt，可以添加额外测试；补充RESULT.md说明实现、验证结果和复杂度。需求：${project.task} 最后回复必须包含 ${project.marker} 和实际通过的测试数。`
}

async function openProjectDraft(page: Page, name: string) {
  await page.locator(".web-rail .web-brand").click()
  const project = page.locator('[data-component="home-project-row"]').filter({ hasText: name }).locator("..")
  await project.hover()
  await project.locator('[data-action="home-project-new-session"]').click()
  await expect(page).toHaveURL(/\/new-session\?draftId=/)
  await expect(page.locator('[data-action="prompt-project"]')).toContainText(name)
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
}

async function selectModel(page: Page) {
  await page.locator('[data-action="prompt-model"]').click()
  const selected = page.locator(`[data-option-key="${model.providerID}:${model.id}"]`)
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
  const result: SessionMessage[] = []
  const cursors = new Set<string>()
  const ids = new Set<string>()
  let cursor: string | undefined
  do {
    const page = (
      await client.v2.session.messages(
        { sessionID, limit: 200, ...(cursor ? { cursor } : { order: "asc" as const }) },
        options(),
      )
    ).data
    if (!page) throw new Error(`Missing history response for ${sessionID}`)
    for (const message of page.data) {
      if (ids.has(message.id)) throw new Error(`Repeated history message ${message.id}`)
      ids.add(message.id)
      result.push(message)
    }
    cursor = page.cursor.next
    if (cursor && cursors.has(cursor)) throw new Error(`Repeated history cursor for ${sessionID}`)
    if (cursor) cursors.add(cursor)
  } while (cursor)
  return result
}

function messageText(message: SessionMessage) {
  if (message.type === "user") return message.text
  if (message.type === "assistant")
    return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
  return ""
}

async function completed(
  client: ReturnType<typeof createStodexClient>,
  sessionID: string,
  marker: string,
  inputID: string,
  errors: string[],
) {
  await expect
    .poll(
      async () => {
        expect(errors).toEqual([])
        const history = await messages(client, sessionID)
        const status = (await client.session.status(undefined, options())).data?.[sessionID]?.type ?? "idle"
        return status === "idle" && hasCompletion(history, marker, inputID)
      },
      { timeout: 420_000, intervals: [500, 1_000, 2_000] },
    )
    .toBe(true)
}

async function admittedInput(response: Response) {
  expect(response.ok()).toBe(true)
  const body: unknown = response.request().postDataJSON()
  if (!body || typeof body !== "object" || !("id" in body) || typeof body.id !== "string" || !body.id)
    throw new Error("A real admitted prompt ID is required to correlate completion")
  return body.id
}

function hasCompletion(history: SessionMessage[], marker: string, inputID: string) {
  const start = history.findIndex((message) => message.type === "user" && message.id === inputID)
  if (start < 0) return false
  const next = history.findIndex((message, index) => index > start && message.type === "user")
  return history
    .slice(start + 1, next < 0 ? undefined : next)
    .some(
      (message) =>
        message.type === "assistant" &&
        message.time.completed !== undefined &&
        !message.error &&
        messageText(message).includes(marker),
    )
}

function providerOverlap(activities: Activity[], sessionIDs: string[]) {
  // Only server timestamps prove overlap. Client receipt times are separate
  // evidence for UI actions and must never extend a provider interval.
  const observedAt = activities.reduce((latest, entry) => Math.max(latest, entry.timestamp ?? 0), 0)
  const intervals = sessionIDs.map((sessionID) =>
    activities.flatMap((entry, index) => {
      if (entry.sessionID !== sessionID || entry.type !== "session.next.step.started" || entry.timestamp === undefined)
        return []
      const endIndex = activities.findIndex(
        (candidate, candidateIndex) =>
          candidateIndex > index &&
          candidate.sessionID === sessionID &&
          ((["session.next.step.ended", "session.next.step.failed"].includes(candidate.type) &&
            candidate.assistantMessageID === entry.assistantMessageID) ||
            (candidate.type === "session.status" && candidate.status === "idle")),
      )
      const ended = activities[endIndex]
      // Legacy idle has no server timestamp: conservatively end at this
      // session's last known server timestamp before idle, never its receipt.
      const end =
        ended?.timestamp ??
        (endIndex < 0
          ? observedAt
          : activities
              .slice(index, endIndex)
              .reduce(
                (latest, candidate) =>
                  candidate.sessionID === sessionID ? Math.max(latest, candidate.timestamp ?? 0) : latest,
                entry.timestamp,
              ))
      return [{ start: entry.timestamp, end }]
    }),
  )
  return intervals[0].some((first) =>
    intervals[1].some((second) =>
      intervals[2].some(
        (third) => Math.max(first.start, second.start, third.start) < Math.min(first.end, second.end, third.end),
      ),
    ),
  )
}

async function monitorPermissions(
  page: Page,
  baseURL: string,
  targets: Target[],
  signal: AbortSignal,
  readOnly = false,
) {
  while (!signal.aborted) {
    for (const target of targets.filter((item) => item.sessionID)) {
      if (signal.aborted) return
      const client = createStodexClient({ headers: realServerHeaders(), baseUrl: backend, directory: target.directory })
      const [legacy, native] = await Promise.all([
        client.permission.list({ directory: target.directory }, options()),
        client.v2.permission.request.list({ location: { directory: target.directory } }, options()),
      ])
      const pending = new Map<string, { source: "legacy" | "native"; request: PermissionRequest }>()
      for (const request of legacy.data ?? []) pending.set(request.id, { source: "legacy", request })
      for (const item of native.data?.data ?? []) {
        const request = adaptV2PermissionRequest(item)
        pending.set(request.id, { source: "native", request })
      }
      const next = [...pending.values()]
        .filter((item) => item.request.sessionID === target.sessionID)
        .sort((a, b) => a.request.id.localeCompare(b.request.id))[0]
      if (!next) continue
      const request = next.request
      await authorizedPermission(client, target, request, readOnly)
      if (signal.aborted) return
      await page.goto(sessionHref(baseURL, target.sessionID))
      const dock = page.locator('[data-component="dock-prompt"][data-kind="permission"]')
      await expect(dock).toBeVisible()
      await expect(dock.locator('[data-slot="permission-patterns"] code')).toHaveText(request.patterns)
      const reply = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname ===
            (next.source === "native"
              ? `/api/session/${target.sessionID}/permission/${request.id}/reply`
              : `/session/${target.sessionID}/permissions/${request.id}`),
      )
      await dock.getByRole("button", { name: "Allow once", exact: true }).click()
      const response = await reply
      expect(response.request().postDataJSON()).toEqual(
        next.source === "native" ? { reply: "once" } : { response: "once" },
      )
      expect(response.ok()).toBe(true)
      await test.info().attach(`ui-permission-${request.id}`, {
        body: JSON.stringify({
          sessionID: target.sessionID,
          source: next.source,
          directory: target.directory,
          permission: request.permission,
          patterns: request.patterns,
        }),
        contentType: "application/json",
      })
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 500))
  }
}

async function authorizedPermission(
  client: ReturnType<typeof createStodexClient>,
  target: Target,
  request: PermissionRequest,
  readOnly: boolean,
) {
  const action = request.permission.toLowerCase()
  if (!request.patterns.length || !["read", "edit", "write", "apply_patch", "bash"].includes(action))
    throw new Error(`Permission ${request.permission} is outside this isolated module test's authorization`)
  if (readOnly && action !== "read" && action !== "bash")
    throw new Error("The retained audit authorizes read-only work")
  const inside = (candidate: string) => {
    const relative = path.relative(target.directory, candidate)
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
  }
  if (action === "bash") {
    const history = await messages(client, target.sessionID)
    const assistant = history.find((message) => message.type === "assistant" && message.id === request.tool?.messageID)
    const tool =
      assistant?.type === "assistant"
        ? assistant.content.find((part) => part.type === "tool" && part.id === request.tool?.callID)
        : undefined
    if (!tool || tool.type !== "tool" || tool.state.status === "pending")
      throw new Error("Cannot verify the exact tool input for a shell approval")
    const command = tool.state.input.command
    if (
      typeof command !== "string" ||
      !/^(?:bun test|git status(?: --short)?|git diff(?: --stat)?)$/.test(command.trim()) ||
      request.patterns.some((pattern) => pattern.trim() !== command.trim())
    )
      throw new Error("Shell approval is limited to exact local tests or read-only Git inspection")
    const workdir = tool.state.input.workdir
    if (workdir !== undefined && typeof workdir !== "string") throw new Error("Unknown shell working directory")
    if (!inside(await realpath(path.resolve(target.directory, workdir ?? "."))))
      throw new Error("Shell approval escapes the isolated project")
    return
  }
  for (const pattern of request.patterns) {
    if (/[\0*?{}]/.test(pattern)) throw new Error("Broad file permissions require manual review")
    const candidate = path.resolve(target.directory, pattern)
    if (!inside(candidate)) throw new Error("File approval escapes the isolated project")
    const resolved = await realpath(candidate).catch(async (error: unknown) => {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error
      return path.join(await realpath(path.dirname(candidate)), path.basename(candidate))
    })
    if (!inside(resolved)) throw new Error("File approval resolves outside the isolated project")
    if (action !== "read") {
      const relative = path.relative(target.directory, resolved).toLowerCase()
      if (!relative || ["contract.test.ts", "sentinel.txt"].includes(relative))
        throw new Error("The contract and sentinel are immutable")
      const info = await stat(resolved).catch((error: unknown) => {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error
        return undefined
      })
      if (info?.isDirectory()) throw new Error("Directory-wide edit permissions require manual review")
    }
  }
}
