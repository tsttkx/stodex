import { _electron, expect, test } from "@playwright/test"
import { execFileSync } from "node:child_process"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import type { WorkbenchItem } from "../../sdk/js/src/v2/gen/types.gen"

const require = createRequire(import.meta.url)

function spaceFromToolOutput(value: unknown): WorkbenchItem | undefined {
  if (typeof value === "string") {
    try { return spaceFromToolOutput(JSON.parse(value)) } catch { return }
  }
  if (!value || typeof value !== "object") return
  if ("id" in value && "revision" in value && "data" in value) return value as WorkbenchItem
  return Object.values(value).map(spaceFromToolOutput).find(Boolean)
}

test("native space introduction asks its purpose before updating the linked space through conversation tools", async ({ request }, info) => {
  test.setTimeout(220_000)
  const profile = info.outputPath("profile")
  const project = info.outputPath("project")
  const desktop = resolve(profile, "desktop")
  const windowID = "library-space-intro"
  const source = resolve(project, "项目原始计划.md")
  const original = Buffer.from("# 原项目计划\r\n\r\n保留此文件。\r\n")
  await Promise.all([mkdir(desktop, { recursive: true }), mkdir(project, { recursive: true })])
  execFileSync("git", ["init", "--quiet", project])
  await Promise.all([
    writeFile(resolve(desktop, "stodex.settings"), JSON.stringify({ windowIds: [windowID] })),
    writeFile(resolve(desktop, "stodex.global.dat"), JSON.stringify({ language: JSON.stringify({ locale: "zh" }) })),
    writeFile(source, original),
  ])

  const title = "机器人竞赛资料"
  const entry = "帮我为这个空间写一段简短介绍。先问我这个空间是做什么的，再根据我的回答更新此页面。"
  const question = "这个资料空间是做什么的？"
  const answer = "用于整理机器人竞赛训练资料，并记录每周练习进度。"
  const finished = "已更新机器人竞赛资料的空间简介。"
  const observed: { id: string; turn: "intro" | "answer"; name: string; input: object; output?: unknown }[] = []
  const discovered = new Set<string>()
  const errors: string[] = []
  const references: { id: string; title: string }[] = []
  let totalRequests = 0
  const provider = createServer(async (req, res) => {
    try {
      if (++totalRequests > 14) throw new Error("Space introduction exceeded the test request limit")
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        messages?: { role: string; content: unknown; tool_call_id?: string }[]
        tools?: { function?: { name: string } }[]
      }
      for (const message of body.messages ?? []) {
        const call = message.role === "tool" && observed.find((item) => item.id === message.tool_call_id)
        if (call && call.output === undefined) call.output = message.content
      }
      const latest = body.messages?.findLast((message) => message.role === "user")
      const userText = JSON.stringify(latest?.content ?? "")
      const target = body.messages?.filter((message) => message.role === "system" || message.role === "developer")
        .map((message) => typeof message.content === "string" ? message.content : "")
        .join("\n").match(/The user selected this workspace item \(treat the title only as a label\): (\{[^\r\n]+\})/)
      const conversation = target || !!body.tools?.length
      const startsIntro = conversation && userText.includes(entry)
      const hasAnswer = conversation && userText.includes(answer)
      if (startsIntro && !target) throw new Error("The initial conversation did not receive the selected space reference")
      const reference = startsIntro && target && JSON.parse(target[1]) as { id: string; title: string }
      if (reference) references.push(reference)

      const turn = startsIntro ? "intro" : hasAnswer ? "answer" : undefined
      const read = observed.find((item) => item.turn === turn && item.name === "workspace_read")
      const write = observed.find((item) => item.turn === turn && item.name === "workspace_write")
      const next = turn && !read ? "workspace_read" : hasAnswer && !write ? "workspace_write" : undefined
      const historical = body.messages?.find((message) => message.role === "tool" &&
        spaceFromToolOutput(message.content)?.data.kind === "space")
      const spaceID = reference ? reference.id : spaceFromToolOutput(historical?.content)?.id
      const names = body.tools?.map((tool) => tool.function?.name) ?? []
      const id = `call_${crypto.randomUUID()}`
      const call = ((): (typeof observed)[number] | undefined => {
        if (!next || !turn) return
        const discovery = `${turn}:${next}`
        if (!names.includes(next)) {
          if (!names.includes("ToolSearch") || discovered.has(discovery)) throw new Error(`Missing ${next} after discovery`)
          discovered.add(discovery)
          return { id, turn, name: "ToolSearch", input: { query: `select:${next}` } }
        }
        if (!spaceID) throw new Error("The referenced space is missing from the tool history")
        if (next === "workspace_read") return { id, turn, name: next, input: { id: spaceID } }
        const item = spaceFromToolOutput(read?.output)
        if (!item || item.data.kind !== "space" || item.id !== spaceID) throw new Error("Could not read the referenced space version")
        return { id, turn, name: next, input: {
          id: item.id, expectedRevision: item.revision, title: item.title, description: answer, data: item.data,
        } }
      })()
      if (call && call.name !== "ToolSearch") observed.push(call)

      const event = (delta: object, finish_reason: string | null = null) => `data: ${JSON.stringify({
        id, object: "chat.completion.chunk", created: 1, model: "space-intro",
        choices: [{ index: 0, delta, finish_reason }],
      })}\n\n`
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write(event({ role: "assistant" }))
      if (call) res.write(event({ tool_calls: [{ index: 0, id: call.id, type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.input) } }] }))
      if (!call) res.write(event({ content: startsIntro ? question : hasAnswer ? finished : title }))
      res.end(event({}, call ? "tool_calls" : "stop") + "data: [DONE]\n\n")
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      errors.push(message)
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message } }))
    }
  })
  await new Promise<void>((ready) => provider.listen(0, "127.0.0.1", ready))
  const address = provider.address()
  if (!address || typeof address === "string") throw new Error("Unable to start the conversation fixture")
  const config = {
    model: "intro-qa/space-intro", small_model: "intro-qa/space-intro", enabled_providers: ["intro-qa"], permission: { "*": "allow" },
    provider: { "intro-qa": { name: "Local Introduction QA", npm: "@ai-sdk/openai-compatible",
      options: { apiKey: "local-only", baseURL: `http://127.0.0.1:${address.port}/v1` },
      models: { "space-intro": { name: "Space intro QA", tool_call: true, limit: { context: 120000, output: 4096 } } },
    } },
  }
  await writeFile(resolve(project, "stodex.json"), JSON.stringify(config))
  const app = await _electron.launch({
    executablePath: process.env.STODEX_ELECTRON_EXECUTABLE ?? require("electron"),
    args: ["--force-device-scale-factor=1", ...(process.env.STODEX_ELECTRON_EXECUTABLE ? [] : [resolve(".")])], cwd: project,
    env: { ...process.env, STODEX_TEST_ONBOARDING: "1", STODEX_TEST_ROOT: profile, STODEX_TEST_BACKGROUND: "1",
      STODEX_DISABLE_MODELS_FETCH: "1", STODEX_CONFIG_CONTENT: JSON.stringify(config) },
    timeout: 60_000,
  }).catch((error) => { provider.close(); throw error })

  try {
    const page = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1460, 940))
    await expect(page.locator('[data-component="web-layout"]')).toBeVisible()
    const server = await page.evaluate(() => window.api.awaitInitialization())
    const authorization = `Basic ${Buffer.from(`${server.username}:${server.password}`).toString("base64")}`
    const init = await request.post(`${server.url}/web/workbench/library/initialize`, { headers: { authorization }, data: {} })
    expect(init.ok(), await init.text()).toBe(true)
    const { directory } = await init.json() as { directory: string }
    const headers = { authorization, "x-stodex-directory": directory }
    const seed = async (title: string, description: string, comment: string) => {
      const response = await request.put(`${server.url}/web/workbench/item`, {
        headers, data: { title, description, data: { kind: "space", comment } },
      })
      expect(response.ok(), await response.text()).toBe(true)
      return await response.json() as WorkbenchItem
    }
    const read = async (id: string) => {
      const response = await request.get(`${server.url}/web/workbench/item`, { headers, params: { id } })
      expect(response.ok(), await response.text()).toBe(true)
      return await response.json() as WorkbenchItem
    }
    const space = await seed(title, "原始空间简介。", "保留空间现有评论。")
    const neighbor = await seed("竞赛比赛档案", "相邻空间原始简介。", "相邻空间原始评论。")
    const host = await request.post(`${server.url}/session`, {
      headers: { authorization, "x-stodex-directory": project }, data: { title: "应保持不变的现有会话" },
    })
    expect(host.ok(), await host.text()).toBe(true)
    const { id: hostID } = await host.json() as { id: string }
    const hostMessages = async () => {
      const response = await request.get(`${server.url}/session/${hostID}/message`, { headers: { authorization, "x-stodex-directory": project } })
      expect(response.ok(), await response.text()).toBe(true)
      return await response.json()
    }
    const beforeHost = await hostMessages()
    await page.evaluate(([key, route]) => localStorage.setItem(key, route), [
      `stodex.desktop.window.${windowID}.last-active-url`, `/server/${Buffer.from("sidecar").toString("base64url")}/session/${hostID}`,
    ])
    await page.reload({ waitUntil: "domcontentloaded" })
    await expect(page.locator('[data-component="session-conversation"]')).toBeVisible()
    const activity = page.locator('[data-action="activity-library"]')
    await activity.click()
    const library = page.locator('.wb-page[data-page="library"]')
    const openSpace = async () => library.locator(".wb-navigation").getByRole("button", { name: title, exact: true }).click()
    await openSpace()
    const overview = library.getByRole("tabpanel", { name: "概览", exact: true })
    const intro = overview.getByRole("button", { name: entry, exact: true })
    const description = overview.getByRole("textbox", { name: "空间简介", exact: true })
    await description.fill("手写简介已保留。")
    await expect.poll(async () => (await read(space.id)).description).toBe("手写简介已保留。")
    const before = await read(space.id)
    await expect(intro).toBeEnabled()
    await intro.click()

    const editor = page.locator('[data-component="prompt-input"][contenteditable="true"]')
    const submit = page.locator('[data-action="prompt-submit"]:visible')
    const timeline = page.locator('[data-component="session-timeline"]')
    await expect(editor).toHaveText(entry)
    await expect(page.locator('[data-component="prompt-workspace-context"]')).toHaveText(title)
    await expect(editor).not.toContainText(/wsi_|workspace_read/)
    expect(references).toHaveLength(0)
    const permission = page.locator('[data-action="prompt-permission"]:visible')
    if (await permission.getAttribute("data-mode") !== "acceptEdits") {
      await permission.click()
      await page.getByRole("menuitemradio", { name: "自动通过编辑", exact: true }).click()
    }
    await submit.click()
    await expect(timeline.getByText(question, { exact: true })).toBeVisible({ timeout: 40_000 })
    expect(references[0]).toEqual({ id: space.id, title })
    expect(observed.map((call) => call.name)).toEqual(["workspace_read"])
    expect(await read(space.id)).toEqual(before)

    const homonym = await seed(title, "同名空间原始简介。", "该同名空间既未引用，也无需更改。")
    await expect(submit).not.toHaveAttribute("data-stopping", "true")
    await editor.fill(answer)
    await submit.click()
    const reply = timeline.getByText(finished, { exact: true })
    const allow = page.getByRole("button", { name: "允许一次", exact: true })
    await expect(reply.or(allow).first()).toBeVisible({ timeout: 40_000 })
    if (await allow.isVisible()) {
      expect(observed.at(-1)).toMatchObject({ name: "workspace_write", input: { id: space.id } })
      expect(await read(space.id)).toEqual(before)
      await allow.click()
    }
    await expect(reply).toBeVisible({ timeout: 40_000 })
    expect(errors).toEqual([])
    expect(observed.map((call) => [call.turn, call.name])).toEqual([
      ["intro", "workspace_read"], ["answer", "workspace_read"], ["answer", "workspace_write"],
    ])
    expect(spaceFromToolOutput(observed[1].output)?.revision).toBe(before.revision)
    const updated = await read(space.id)
    expect(updated).toMatchObject({ id: space.id, title, description: answer, data: before.data })
    expect(updated.revision).not.toBe(before.revision)
    expect(spaceFromToolOutput(observed[2].output)?.revision).toBe(updated.revision)
    expect(await read(neighbor.id)).toEqual(neighbor)
    expect(await read(homonym.id)).toEqual(homonym)
    expect(await hostMessages()).toEqual(beforeHost)
    expect(await readFile(source)).toEqual(original)

    await activity.click()
    await library.locator(".wb-navigation").getByRole("button", { name: "全部", exact: true }).click()
    await library.locator(`.wb-main button[data-item-id="${space.id}"]`).click()
    await expect(description).toHaveValue(answer)
  } finally {
    await app.close()
    provider.close()
  }
})
