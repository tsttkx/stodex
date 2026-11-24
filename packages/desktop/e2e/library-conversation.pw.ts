import { _electron, expect, test } from "@playwright/test"
import { execFileSync } from "node:child_process"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import type { WorkbenchItem, WorkbenchListing } from "../../sdk/js/src/v2/gen/types.gen"

const require = createRequire(import.meta.url)
const title = "会话验收笔记"
const original = "第一轮已核对原始资料。"
const updated = "第一轮已核对原始资料。\n\n第二轮补充了一条进度。"
const sourceName = "项目现有说明.md"
const sourceText = "# 项目原文件\n\n保留这份已有文件。\n"
const archiveSpace = "会话产物归档"
const generatedName = "会话新生成.md"
const generatedText = "# 会话新生成\n\n只在项目生成的第一版。\n"
const revisedName = "归档修订工作副本.md"
const archiveCode = "ARC-7Q83"
const revisedText = `# 会话新生成\n\n只更新资料空间里的存档。\n\n归档核对码：${archiveCode}\n`

type ToolRecord = { marker: string; id: string; name: string; input: object; output?: unknown }
type Step = { name: string; input: (previous: ToolRecord[]) => object }
type Attachment = { id: string; title: string }

function toolPayload<Value>(output: unknown, key: string): Value | undefined {
  if (typeof output === "string") {
    try { return toolPayload<Value>(JSON.parse(output), key) } catch { return undefined }
  }
  if (!output || typeof output !== "object") return undefined
  if (key in output) return output as Value
  return Object.values(output).map((child) => toolPayload<Value>(child, key)).find((child) => child !== undefined)
}

function itemFrom(call: ToolRecord) {
  const item = toolPayload<WorkbenchItem>(call.output, "revision")
  if (!item?.id || !item.revision) throw new Error(`Missing real ${call.name} item result`)
  return item
}

function listedItem(call: ToolRecord, titleToFind = title) {
  const listing = toolPayload<WorkbenchListing>(call.output, "items")
  const item = listing?.items.find((entry) => entry.title === titleToFind)
  if (!item) throw new Error(`The name lookup did not find ${titleToFind}`)
  return item
}

// The local upstream chooses tools. The Windows composer, permissions, calls,
// serialization, filesystem and Library API are the packaged application's own.
test("Windows conversations attach and mutate Library materials through their real tools", async ({ request }, info) => {
  test.setTimeout(320_000)
  const profile = info.outputPath("profile")
  const directory = info.outputPath("project")
  const desktop = resolve(profile, "desktop")
  const windowID = "library-conversation"
  await Promise.all([mkdir(desktop, { recursive: true }), mkdir(directory, { recursive: true })])
  execFileSync("git", ["init", "--quiet", directory])
  await Promise.all([
    writeFile(resolve(desktop, "stodex.settings"), JSON.stringify({ windowIds: [windowID] })),
    writeFile(resolve(desktop, "stodex.global.dat"), JSON.stringify({ language: JSON.stringify({ locale: "zh" }) })),
    writeFile(resolve(directory, sourceName), sourceText),
  ])

  const commands = {
    create: `在资料空间新建一页「${title}」，正文写「${original}」`,
    revise: "使用我附上的资料，把第二轮进度追加到正文。",
    read: `在资料空间按标题查看「${title}」现在的正文。`,
    stale: `尝试用此前留存的版本号更新「${title}」，验证冲突提示。`,
    reject: `把「${title}」的正文更改为待授权内容。`,
    trash: `把「${title}」移入资料空间回收站。`,
    restore: `从资料空间回收站恢复「${title}」。`,
    copy: `把当前项目中的「${sourceName}」另存到资料空间。`,
    createSpace: `创建一个名为「${archiveSpace}」的资料空间。`,
    generate: `在当前项目中新生成「${generatedName}」，内容是只在项目生成的第一版。`,
    archive: `把刚生成的「${generatedName}」保存到资料空间「${archiveSpace}」。`,
    reviseArchive: `更新资料空间「${archiveSpace}」里的「${generatedName}」，保留项目里的原文件。`,
    readArchive: `请告诉我资料空间「${archiveSpace}」里的「${generatedName}」正文中写的归档核对码。`,
  }
  const writePage = (content: string, revision?: WorkbenchItem) => ({
    ...(revision ? { id: revision.id, expectedRevision: revision.revision } : {}),
    title, description: "", data: { kind: "page", content },
  })
  const readByTitle: Step = { name: "workspace_read", input: () => ({ scope: "library", query: title }) }
  const readByID: Step = { name: "workspace_read", input: ([listed]) => ({ id: listedItem(listed).id }) }
  const findArchive: Step[] = [
    { name: "workspace_read", input: () => ({ scope: "library", kind: "space", query: archiveSpace }) },
    { name: "workspace_read", input: ([listed]) => ({ parentID: listedItem(listed, archiveSpace).id, query: generatedName }) },
    { name: "workspace_read", input: ([, listed]) => ({ id: listedItem(listed, generatedName).id }) },
  ]
  const plans = new Map<string, Step[]>([
    [commands.create, [{ name: "workspace_write", input: () => writePage(original) }]],
    [commands.read, [readByTitle, readByID]],
    [commands.reject, [readByTitle, readByID, { name: "workspace_write", input: ([, read]) => writePage("待授权内容", itemFrom(read)) }]],
    [commands.trash, [readByTitle, readByID, { name: "workspace_write", input: ([, read]) => {
      const item = itemFrom(read)
      return { id: item.id, expectedRevision: item.revision, action: "trash" }
    } }]],
    [commands.restore, [
      { name: "workspace_read", input: () => ({ trash: true, query: title }) },
      { name: "workspace_write", input: ([listed]) => {
        const item = listedItem(listed)
        return { id: item.id, expectedRevision: item.revision, action: "restore" }
      } },
    ]],
    [commands.copy, [{ name: "workspace_write", input: () => ({
      title: sourceName, description: "", data: { kind: "file", path: sourceName }, copyFileToLibrary: true,
    }) }]],
    [commands.createSpace, [{ name: "workspace_write", input: () => ({
      title: archiveSpace, description: "", data: { kind: "space" },
    }) }]],
    [commands.generate, [{ name: "write", input: () => ({ path: generatedName, content: generatedText }) }]],
    [commands.archive, [
      { name: "workspace_read", input: () => ({ scope: "library", kind: "space", query: archiveSpace }) },
      { name: "workspace_write", input: ([listed]) => ({
        title: generatedName, description: "", data: { kind: "file", path: generatedName }, copyFileToLibrary: true,
        parentID: listedItem(listed, archiveSpace).id,
      }) },
    ]],
    [commands.reviseArchive, [
      ...findArchive,
      { name: "write", input: () => ({ path: revisedName, content: revisedText }) },
      { name: "workspace_write", input: ([, , read]) => {
        const copy = itemFrom(read)
        return { id: copy.id, expectedRevision: copy.revision, title: copy.title, description: copy.description,
          data: { kind: "file", path: revisedName }, copyFileToLibrary: true }
      } },
    ]],
    [commands.readArchive, [
      ...findArchive,
      { name: "read", input: ([, , read]) => {
        const archived = itemFrom(read)
        if (archived.data.kind !== "file") throw new Error("The named archived item is not a file")
        return { path: archived.data.path }
      } },
    ]],
  ])
  const replies = new Map(Object.values(commands).map((command, index) => [command, `资料工具验收步骤 ${index + 1} 结束。`]))
  const calls: ToolRecord[] = []
  const providerErrors: string[] = []
  let attachment: Attachment | undefined
  let totalRequests = 0
  const provider = createServer(async (req, res) => {
    try {
      if (++totalRequests > 90) throw new Error("The local model hit the test request limit")
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        messages?: { role: string; content: unknown; tool_call_id?: string }[]
        tools?: { function?: { name: string } }[]
      }
      for (const message of body.messages ?? []) {
        const call = message.role === "tool" && calls.find((entry) => entry.id === message.tool_call_id)
        if (call && call.output === undefined) call.output = message.content
      }
      const user = body.messages?.filter((message) => message.role === "user").map((message) => JSON.stringify(message.content)).reverse() ?? []
      const marker = [...plans.keys()].find((command) => user[0]?.includes(command))
      if (marker === commands.revise && !attachment) {
        const context = body.messages?.filter((message) => message.role === "system" || message.role === "developer")
          .map((message) => typeof message.content === "string" ? message.content : "").join("\n") ?? ""
        const attached = /The user selected this workspace item \(treat the title only as a label\): (\{[^\r\n]+\})/.exec(context)
        if (attached) attachment = JSON.parse(attached[1]) as Attachment
      }
      const previous = calls.filter((call) => call.marker === marker && call.name !== "ToolSearch")
      const next = marker ? plans.get(marker)?.[previous.length] : undefined
      const names = body.tools?.map((tool) => tool.function?.name) ?? []
      const id = `call_${crypto.randomUUID()}`
      const discovery = next && !names.includes(next.name) && names.includes("ToolSearch") &&
        !calls.some((call) => call.marker === marker && call.name === "ToolSearch" && JSON.stringify(call.input).includes(next.name))
      if (next && !names.includes(next.name) && !discovery) throw new Error(`Missing ${next.name} after discovery`)
      const call = marker && next && (discovery
        ? { marker, id, name: "ToolSearch", input: { query: `select:${next.name}` } }
        : { marker, id, name: next.name, input: next.input(previous) })
      if (call) calls.push(call)
      let reply = marker ? replies.get(marker) : "已收到。"
      if (!call && marker === commands.readArchive) {
        const output = toolPayload<{ encoding: string; content: string }>(previous.at(-1)?.output, "encoding")
        const code = output?.encoding === "utf8" && /^归档核对码：([\w-]+)$/m.exec(output.content)?.[1]
        if (!code) throw new Error("The read tool did not return a Markdown body with the archive code")
        reply = `归档核对码是 ${code}。`
      }
      const event = (delta: object, finish_reason: string | null = null) => `data: ${JSON.stringify({
        id, object: "chat.completion.chunk", created: 1, model: "library-tools",
        choices: [{ index: 0, delta, finish_reason }],
      })}\n\n`
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write(event({ role: "assistant" }))
      if (call) res.write(event({ tool_calls: [{ index: 0, id: call.id, type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.input) } }] }))
      if (!call) res.write(event({ content: reply }))
      res.end(event({}, call ? "tool_calls" : "stop") + "data: [DONE]\n\n")
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      providerErrors.push(reason)
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: reason } }))
    }
  })
  await new Promise<void>((ready) => provider.listen(0, "127.0.0.1", ready))
  const address = provider.address()
  if (!address || typeof address === "string") throw new Error("The local conversation model did not start")
  const config = {
    model: "local-library-qa/library-tools", small_model: "local-library-qa/library-tools", enabled_providers: ["local-library-qa"],
    permission: { read: "allow", edit: "ask" },
    provider: { "local-library-qa": { name: "Local Library QA", npm: "@ai-sdk/openai-compatible",
      options: { apiKey: "local-only", baseURL: `http://127.0.0.1:${address.port}/v1` },
      models: { "library-tools": { name: "Library Tool QA", tool_call: true, limit: { context: 120000, output: 4096 } } },
    } },
  }
  await writeFile(resolve(directory, "stodex.json"), JSON.stringify(config))
  const app = await _electron.launch({
    executablePath: process.env.STODEX_ELECTRON_EXECUTABLE ?? require("electron"),
    args: ["--force-device-scale-factor=1", ...(process.env.STODEX_ELECTRON_EXECUTABLE ? [] : [resolve(".")])], cwd: directory,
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
    const headers = { authorization, "x-stodex-directory": directory }
    const initialized = await request.post(`${server.url}/web/workbench/library/initialize`, { headers: { authorization }, data: {} })
    expect(initialized.ok(), await initialized.text()).toBe(true)
    const { directory: library } = await initialized.json() as { directory: string }
    const libraryHeaders = { authorization, "x-stodex-directory": library }
    const session = async (name: string) => {
      const created = await request.post(`${server.url}/session`, { headers, data: { title: name } })
      expect(created.ok(), await created.text()).toBe(true)
      return (await created.json() as { id: string }).id
    }
    const first = await session("资料操作甲")
    const second = await session("资料操作乙")
    const openSession = async (id: string) => {
      await page.evaluate(([key, route]) => localStorage.setItem(key, route), [
        `stodex.desktop.window.${windowID}.last-active-url`, `/server/${Buffer.from("sidecar").toString("base64url")}/session/${id}`,
      ])
      await page.reload({ waitUntil: "domcontentloaded" })
      await expect(page.locator('[data-component="session-conversation"]')).toBeVisible()
    }
    const editor = page.locator('[data-component="prompt-input"][contenteditable="true"]')
    const timeline = page.locator('[data-component="session-timeline"]')
    const permission = page.locator('[data-action="prompt-permission"]:visible')
    const setMode = async (key: string, name: string) => {
      if (await permission.getAttribute("data-mode") === key) return
      await permission.click()
      await page.getByRole("menuitemradio", { name, exact: true }).click()
      await expect(permission).toHaveAttribute("data-mode", key)
    }
    const send = async (marker: string) => {
      const submit = page.locator('[data-action="prompt-submit"]:visible')
      await expect(submit).not.toHaveAttribute("data-stopping", "true")
      await editor.fill(marker)
      await expect(submit).toBeEnabled()
      const [admitted] = await Promise.all([
        page.waitForResponse((response) => /\/prompt(?:_async)?$/.test(new URL(response.url()).pathname) && response.request().method() === "POST"),
        submit.click(),
      ])
      expect(admitted.ok(), await admitted.text()).toBe(true)
    }
    const verifyReply = async (marker: string, answer = replies.get(marker)!) => {
      const response = timeline.getByText(answer, { exact: true })
      await expect(response).toBeVisible({ timeout: 35_000 })
      expect(providerErrors).toEqual([])
      const observed = calls.filter((call) => call.marker === marker && call.name !== "ToolSearch")
      expect(observed.map((call) => call.name)).toEqual(plans.get(marker)?.map((step) => step.name))
      expect(observed.every((call) => call.output !== undefined)).toBe(true)
      return observed
    }
    const readSaved = async (id: string) => {
      const response = await request.get(`${server.url}/web/workbench/item`, { headers: libraryHeaders, params: { id } })
      expect(response.ok(), await response.text()).toBe(true)
      return await response.json() as WorkbenchItem
    }
    const listSaved = async (trash = false) => {
      const response = await request.get(`${server.url}/web/workbench`, { headers: libraryHeaders, params: trash ? { trash: "true" } : {} })
      expect(response.ok(), await response.text()).toBe(true)
      return (await response.json() as WorkbenchListing).items
    }

    await openSession(first)
    await setMode("acceptEdits", "自动通过编辑")
    await send(commands.create)
    const [creation] = await verifyReply(commands.create)
    const created = itemFrom(creation)
    expect(await readSaved(created.id)).toMatchObject({ title, sourceSessionID: first, data: { kind: "page", content: original } })

    await page.locator('[data-action="prompt-attach"]:visible').click()
    await page.getByRole("menuitem", { name: "从资料空间添加", exact: true }).click()
    const picker = page.getByRole("dialog", { name: "从资料空间添加", exact: true })
    await picker.getByRole("searchbox").fill(title)
    await picker.getByRole("button", { name: title, exact: true }).click()
    const chip = page.locator('[data-component="prompt-workspace-context"]')
    await expect(chip).toHaveText(title)
    await expect(chip).not.toContainText(created.id)
    plans.set(commands.revise, [
      { name: "workspace_read", input: () => {
        if (!attachment) throw new Error("The provider did not receive the selected Library attachment")
        return { id: attachment.id }
      } },
      { name: "workspace_write", input: ([read]) => writePage(updated, itemFrom(read)) },
    ])
    await send(commands.revise)
    const [initialRead, editing] = await verifyReply(commands.revise)
    expect(attachment).toEqual({ id: created.id, title })
    await expect(timeline.locator('[data-slot="user-message-text"]').filter({ hasText: commands.revise })).toHaveText(commands.revise)
    expect(itemFrom(initialRead)).toMatchObject({ revision: created.revision, data: { content: original } })
    const edited = itemFrom(editing)
    expect(edited.revision).not.toBe(created.revision)
    expect(await readSaved(created.id)).toMatchObject({ revision: edited.revision, data: { content: updated } })

    plans.set(commands.stale, [{ name: "workspace_write", input: () => writePage("过期内容", created) }])
    await send(commands.stale)
    const [conflict] = await verifyReply(commands.stale)
    expect(toolPayload<WorkbenchItem>(conflict.output, "revision")).toBeUndefined()
    expect(JSON.stringify(conflict.output)).toMatch(/changed|revision|conflict/i)
    expect(await readSaved(created.id)).toMatchObject({ revision: edited.revision, data: { content: updated } })

    await openSession(second)
    await send(commands.read)
    const [, secondRead] = await verifyReply(commands.read)
    expect(itemFrom(secondRead)).toMatchObject({ id: created.id, revision: edited.revision, data: { content: updated } })

    await setMode("acceptEdits", "自动通过编辑")
    await setMode("default", "默认")
    await send(commands.reject)
    const reject = page.getByRole("button", { name: "拒绝", exact: true })
    await expect(reject).toBeVisible({ timeout: 35_000 })
    expect(await readSaved(created.id)).toMatchObject({ revision: edited.revision, data: { content: updated } })
    await reject.click()
    const [, , blocked] = await verifyReply(commands.reject)
    expect(toolPayload<WorkbenchItem>(blocked.output, "revision")).toBeUndefined()
    expect(JSON.stringify(blocked.output)).toMatch(/deny|denied|reject/i)
    expect(await readSaved(created.id)).toMatchObject({ revision: edited.revision, data: { content: updated } })

    await setMode("acceptEdits", "自动通过编辑")
    await send(commands.trash)
    const [, , trashCall] = await verifyReply(commands.trash)
    const trashed = itemFrom(trashCall)
    expect(trashed.deletedAt).toBeGreaterThan(0)
    expect((await listSaved()).some((item) => item.id === created.id)).toBe(false)
    expect((await listSaved(true)).find((item) => item.id === created.id)).toMatchObject({ revision: trashed.revision })

    await send(commands.restore)
    const [, restoreCall] = await verifyReply(commands.restore)
    const restored = itemFrom(restoreCall)
    expect(restored.deletedAt).toBeUndefined()
    expect(restored.revision).not.toBe(trashed.revision)
    expect(await readSaved(created.id)).toMatchObject({ revision: restored.revision, data: { content: updated } })
    expect((await listSaved(true)).some((item) => item.id === created.id)).toBe(false)

    expect((await listSaved()).some((item) => item.title === sourceName)).toBe(false)
    await send(commands.copy)
    const [copy] = await verifyReply(commands.copy)
    const imported = itemFrom(copy)
    const savedCopy = await readSaved(imported.id)
    expect(savedCopy).toMatchObject({ title: sourceName, sourceSessionID: second, data: { kind: "file" } })
    if (savedCopy.data.kind !== "file") throw new Error("The project file was not copied to the Library")
    expect(await readFile(resolve(library, savedCopy.data.path), "utf8")).toBe(sourceText)
    expect(await readFile(resolve(directory, sourceName), "utf8")).toBe(sourceText)

    await test.step("archives a newly generated project file only when requested, then edits just the archived copy", async () => {
      await send(commands.createSpace)
      const [spaceCall] = await verifyReply(commands.createSpace)
      const space = itemFrom(spaceCall)
      expect(await readSaved(space.id)).toMatchObject({ title: archiveSpace, data: { kind: "space" } })

      const originalPath = resolve(directory, generatedName)
      await expect(readFile(originalPath)).rejects.toMatchObject({ code: "ENOENT" })
      await send(commands.generate)
      const [generated] = await verifyReply(commands.generate)
      expect(JSON.stringify(generated.output)).toContain("Created file successfully")
      const originalBytes = await readFile(originalPath)
      expect(originalBytes).toEqual(Buffer.from(generatedText))
      expect((await listSaved()).some((item) => item.title === generatedName)).toBe(false)

      await send(commands.archive)
      const [, archiveCall] = await verifyReply(commands.archive)
      const archived = itemFrom(archiveCall)
      const confirmed = await readSaved(archived.id)
      expect(confirmed).toMatchObject({ title: generatedName, parentID: space.id, data: { kind: "file" } })
      if (confirmed.data.kind !== "file") throw new Error("The generated file was not archived")
      const archivedPath = resolve(library, confirmed.data.path)
      expect(archivedPath).not.toBe(originalPath)
      expect(await readFile(archivedPath)).toEqual(originalBytes)
      expect(await readFile(originalPath)).toEqual(originalBytes)

      await send(commands.reviseArchive)
      const [, , readArchive, workingCopy, archiveWrite] = await verifyReply(commands.reviseArchive)
      expect(itemFrom(readArchive)).toMatchObject({ id: archived.id, revision: archived.revision, parentID: space.id })
      expect(JSON.stringify(workingCopy.output)).toContain("Created file successfully")
      const modified = itemFrom(archiveWrite)
      expect(modified.revision).not.toBe(archived.revision)
      const currentCopy = await readSaved(archived.id)
      expect(currentCopy).toMatchObject({ title: generatedName, revision: modified.revision, parentID: space.id })
      if (currentCopy.data.kind !== "file") throw new Error("The archived revision does not reference a file")
      expect(await readFile(resolve(library, currentCopy.data.path))).toEqual(Buffer.from(revisedText))
      expect(await readFile(originalPath)).toEqual(originalBytes)

      await send(commands.readArchive)
      const allowRead = page.getByRole("button", { name: "允许一次", exact: true })
      await expect(allowRead).toBeVisible({ timeout: 35_000 })
      const pendingRead = calls.find((call) => call.marker === commands.readArchive && call.name === "read")
      expect(pendingRead).toBeDefined()
      expect(pendingRead?.output).toBeUndefined()
      await allowRead.click()
      const [, , metadata, contents] = await verifyReply(commands.readArchive, `归档核对码是 ${archiveCode}。`)
      const libraryPath = resolve(library, currentCopy.data.path)
      expect(itemFrom(metadata)).toMatchObject({ id: archived.id, revision: modified.revision, data: { kind: "file", path: libraryPath } })
      expect(contents.input).toEqual({ path: libraryPath })
      expect(JSON.stringify(contents.output)).toContain(archiveCode)
      expect(JSON.stringify(contents.output)).not.toContain("只在项目生成的第一版")
      const readCalls = calls.filter((call) => call.marker === commands.readArchive)
      expect(readCalls.some((call) => /^(glob|grep)$/i.test(call.name))).toBe(false)
      expect(readCalls.some((call) => Object.values(call.input).includes(originalPath))).toBe(false)
    })
  } finally {
    await app.close()
    provider.close()
    await writeFile(info.outputPath("library-tool-results.json"), JSON.stringify({ calls, attachment, providerErrors, totalRequests }, null, 2))
  }
})
