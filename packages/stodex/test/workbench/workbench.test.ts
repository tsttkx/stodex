import { createDynamicWorkflowProgressBus, createDynamicWorkflowProgressStore } from "../../src/dynamic-workflow/progress"
import { readDynamicWorkflowRun, writeDynamicWorkflowRun } from "../../src/dynamic-workflow/persistence"
import { expect, test } from "bun:test"
import path from "node:path"
import { mkdir, symlink } from "node:fs/promises"
import { Schema } from "effect"
import { Workbench } from "@stodex-ai/schema/workbench"
import {
  createFileJournalStore,
  createHostHandle,
  runWorkflow,
  parseScript,
  persistInlineScript,
  type WorkflowPorts,
  type AgentRunParams,
} from "@stodex-ai/workflow-engine"
import {
  listWorkbench,
  libraryHistory,
  mutateLibrary,
  readWorkbench,
  readPublication,
  saveWorkbench,
  publishWorkbench,
  uploadLibraryFile,
  WorkbenchConflict,
} from "../../src/workbench/store"
import { canvasRunGraph, canvasRunOrigin, compileWorkflow, workflowLevels } from "../../src/workbench/workflow"
import { makeWorkflowGeneration, type WorkflowMediaTool } from "../../src/workbench/workflow-generation"
import { listCanvasRuns, listSharedCanvasRuns, prepareCanvasRun } from "../../src/workbench/runs"
import { tmpdir } from "../fixture/fixture"

function graph(): Workbench.Workflow {
  return {
    kind: "workflow",
    name: "check-document",
    nodes: [
      { id: "n_start", kind: "start", title: "Start", prompt: "", agent: "general", x: 20, y: 20 },
      {
        id: "n_decide",
        kind: "condition",
        title: "Check",
        prompt: "Check whether the document needs revision",
        agent: "general",
        x: 300,
        y: 20,
      },
      { id: "n_yes", kind: "agent", title: "Revise", prompt: "Revise the document", agent: "general", x: 600, y: 20 },
      {
        id: "n_no",
        kind: "agent",
        title: "Explain",
        prompt: "Explain why no revision is needed",
        agent: "explore",
        x: 600,
        y: 200,
      },
      { id: "n_output", kind: "output", title: "Deliver", prompt: "", agent: "general", x: 900, y: 20 },
    ],
    edges: [
      { source: "n_start", target: "n_decide" },
      { source: "n_decide", target: "n_yes", branch: "yes" },
      { source: "n_decide", target: "n_no", branch: "no" },
      { source: "n_yes", target: "n_output" },
      { source: "n_no", target: "n_output" },
    ],
  }
}

test("visual generation chains typed files through the isolated canvas, resumes video downloads and never repeats a submission", async () => {
  await using project = await tmpdir()
  const calls: Record<string, unknown>[] = []
  let interrupted = false
  const call: WorkflowMediaTool = async ({ input }) => {
    calls.push(input)
    if (input.action === "video") return { job: "video-job" }
    if (input.action === "video_status" && !interrupted) {
      interrupted = true
      throw new Error("status temporarily unavailable")
    }
    const file = String(input.output_file)
    const bytes = await Bun.write(file, input.action === "image" ? "image bytes" : "video bytes")
    return { file, bytes }
  }
  const options = { project: project.path, directory: path.join(project.path, "runs", "one"), runId: "one", call }
  const base = graph().nodes[0]!
  const data: Workbench.Workflow = {
    kind: "workflow", name: "generate-shots", nodes: [
      { ...base, config: { fields: [{ name: "scene", type: "string", required: true }] } },
      { ...base, id: "n_frame", kind: "image-generation", prompt: "{{n_start.scene}}", config: { model: "images/exact", size: "1024x1024" } },
      { ...base, id: "n_shot", kind: "video-generation", prompt: "Animate {{n_start.scene}}", config: {
        model: "videos/exact", input: "n_frame", size: "1280x720", seconds: 4,
      } },
      { ...base, id: "n_end", kind: "output", config: { references: { video: "n_shot" },
        fields: [{ name: "video", type: "video", required: true }] } },
    ], edges: [{ source: "n_start", target: "n_frame" }, { source: "n_frame", target: "n_shot" }, { source: "n_shot", target: "n_end" }],
  }
  const compiled = compileWorkflow({ id: "draft", revision: "", title: "Test", description: "Two shots", data })
  expect(canvasRunGraph(compiled.source)).toEqual(data)
  expect(canvasRunGraph(compiled.source.replace(", media: __stodexVisualMedia", ""))).toEqual(data)
  const script = parseScript(compiled.source)
  const hooks = {
    agent: async () => { throw new Error("Native generation should not use a chat model") }, log: () => {}, phase: () => {},
    workflow: async () => {}, parallel: async () => [], pipeline: async () => [],
  }
  const run = () => {
    const media = makeWorkflowGeneration(options)
    return script.execute({ ...hooks, media: (key, request) => media(key, request, new AbortController().signal) }, { scene: "ocean" }, undefined)
  }
  expect(await script.execute(hooks, { scene: "ocean" }, undefined).catch(String)).toContain("configured visual media node")
  expect(await run().catch(String)).toContain("status temporarily unavailable")
  const output = await run()
  expect(output).toMatchObject({ n_end: { video: { kind: "video", mime: "video/mp4", bytes: 11 } } })
  expect(await run()).toEqual(output)
  expect(calls.map(it => it.action)).toEqual(["image", "video", "video_status", "video_status"])
  expect(calls[0]).toMatchObject({ prompt: "ocean", model: "images/exact", size: "1024x1024" })
  expect(calls[1]).toMatchObject({ model: "videos/exact", prompt: "Animate ocean", seconds: 4, input_file: calls[0]!.output_file })
  expect(calls[3]).toMatchObject({ model: "videos/exact", job: "video-job" })
  const signal = new AbortController().signal
  let submits = 0
  const unknown = makeWorkflowGeneration({ ...options, call: async () => { submits++; throw new Error("connection closed") } })
  const request = { kind: "video", model: "videos/exact", prompt: "animate" }
  expect(await unknown("root/n_other", request, signal).catch(String)).toContain("connection closed")
  expect(await unknown("root/n_other", request, signal).catch(String)).toContain("not submit it twice")
  expect(await unknown("root/n_forged", { ...request, reference: {
    kind: "image", path: "../outside.png", mime: "image/png", name: "outside.png",
  } }, signal).catch(String)).toContain("from this project")
  expect(submits).toBe(1)
}, 30_000)

test("library items persist in the selected project, list only metadata, and reject stale saves", async () => {
  await using first = await tmpdir()
  await using second = await tmpdir()
  expect(await listWorkbench(first.path)).toEqual({ items: [] })
  expect(await Bun.file(path.join(first.path, ".stodex", "workspace")).exists()).toBe(false)
  const page = await saveWorkbench(first.path, {
    title: "项目说明",
    description: "Keep the actual context",
    data: { kind: "page", content: "# Hello\n\n$E=mc^2$" },
  })
  expect(Schema.decodeUnknownSync(Workbench.Item)(page)).toEqual(page)
  expect((await readWorkbench(first.path, page.id)).data).toEqual({ kind: "page", content: "# Hello\n\n$E=mc^2$" })
  const list = await listWorkbench(first.path)
  expect(list.items).toHaveLength(1)
  expect(list.items[0]).not.toHaveProperty("data")
  expect((await listWorkbench(second.path)).items).toEqual([])
  const changes = await Promise.allSettled(
    ["first edit", "second edit"].map((content) =>
      saveWorkbench(first.path, {
        id: page.id,
        expectedRevision: page.revision,
        title: page.title,
        description: page.description,
        data: { kind: "page", content },
      }),
    ),
  )
  expect(changes.filter((result) => result.status === "fulfilled")).toHaveLength(1)
  expect(changes.find((result) => result.status === "rejected")?.reason).toBeInstanceOf(WorkbenchConflict)
  expect((await listWorkbench(first.path)).items).toHaveLength(1)
})

test("nested library entries stay in the same project and follow their parent into the trash", async () => {
  await using project = await tmpdir()
  await using other = await tmpdir()
  const space = await saveWorkbench(project.path, { title: "教学资料", description: "", data: { kind: "space" } })
  const folder = await saveWorkbench(project.path, {
    title: "图形题", description: "", parentID: space.id, data: { kind: "folder" },
  })
  const page = await saveWorkbench(project.path, {
    title: "评分标准", description: "", parentID: folder.id, data: { kind: "page", content: "版本一" },
  })
  const subpage = await saveWorkbench(project.path, {
    title: "样例", description: "", parentID: page.id, data: { kind: "page", content: "案例" },
  })
  expect((await listWorkbench(project.path)).items.find((item) => item.id === subpage.id)?.parentID).toBe(page.id)
  await expect(saveWorkbench(other.path, {
    title: "外部页面", description: "", parentID: space.id, data: { kind: "page", content: "" },
  })).rejects.toThrow()
  await expect(saveWorkbench(project.path, {
    ...folder, expectedRevision: folder.revision, parentID: subpage.id,
  })).rejects.toThrow("descendant")
  const trashed = await mutateLibrary(project.path, { id: folder.id, expectedRevision: folder.revision, action: "trash" })
  expect((await listWorkbench(project.path)).items.map((item) => item.id)).toEqual([space.id])
  expect((await listWorkbench(project.path, undefined, undefined, true)).items.map((item) => item.id)).toEqual([folder.id])
  await expect(readWorkbench(project.path, subpage.id)).rejects.toThrow("trash")
  await expect(mutateLibrary(project.path, { id: folder.id, expectedRevision: folder.revision, action: "restore" })).rejects.toBeInstanceOf(WorkbenchConflict)
  await mutateLibrary(project.path, { id: folder.id, expectedRevision: trashed.revision, action: "restore" })
  expect(await readWorkbench(project.path, subpage.id)).toEqual(subpage)
  const latest = await saveWorkbench(project.path, { ...page, expectedRevision: page.revision, data: { kind: "page", content: "版本二" } })
  expect((await libraryHistory(project.path, page.id)).map((item) => item.revision)).toEqual([latest.revision, page.revision])
  const restored = await mutateLibrary(project.path, {
    id: page.id, action: "restore-version", expectedRevision: latest.revision, revision: page.revision,
  })
  expect(restored.data).toEqual(page.data)
  expect(restored.parentID).toBe(folder.id)
})

test("uploaded files and saved versions preserve the original bytes", async () => {
  await using project = await tmpdir()
  const content = Buffer.from([0, 255, 31, 123])
  const uploaded = await uploadLibraryFile(project.path, { filename: "真实文件.bin", base64: content.toString("base64") })
  expect(uploaded.data.kind).toBe("file")
  if (uploaded.data.kind !== "file") throw new Error("Expected an uploaded file")
  const original = path.join(project.path, uploaded.data.path)
  expect(Buffer.from(await Bun.file(original).arrayBuffer())).toEqual(content)
  await Bun.write(original, "new content")
  const newer = await mutateLibrary(project.path, { id: uploaded.id, action: "record-version", expectedRevision: uploaded.revision })
  const history = await libraryHistory(project.path, uploaded.id)
  expect(history.map((item) => item.revision)).toEqual([newer.revision, uploaded.revision])
  expect(Buffer.from(await Bun.file(path.join(project.path, history[1]!.versionPath!)).arrayBuffer())).toEqual(content)
  const restored = await mutateLibrary(project.path, {
    id: uploaded.id, action: "restore-version", expectedRevision: newer.revision, revision: uploaded.revision,
  })
  if (restored.data.kind !== "file") throw new Error("Expected a restored file")
  expect(restored.data.path).not.toBe(uploaded.data.path)
  expect(Buffer.from(await Bun.file(path.join(project.path, restored.data.path)).arrayBuffer())).toEqual(content)
  expect(await Bun.file(original).text()).toBe("new content")
  const replacement = Buffer.from([3, 7, 11, 255])
  const file = await uploadLibraryFile(project.path, {
    id: uploaded.id, expectedRevision: restored.revision, filename: "真实文件.bin", base64: replacement.toString("base64"),
  })
  expect(file.id).toBe(uploaded.id)
  expect(file.revision).not.toBe(restored.revision)
  if (file.data.kind !== "file") throw new Error("Expected a revised file")
  expect(Buffer.from(await Bun.file(path.join(project.path, file.data.path)).arrayBuffer())).toEqual(replacement)
  expect(Buffer.from(await Bun.file(path.join(project.path, restored.data.path)).arrayBuffer())).toEqual(content)
  await expect(uploadLibraryFile(project.path, {
    id: uploaded.id, expectedRevision: restored.revision, filename: "真实文件.bin", base64: "YQ==",
  })).rejects.toThrow("changed")
  await expect(uploadLibraryFile(project.path, { filename: "../outside.bin", base64: "" })).rejects.toThrow("filename")
})

test("accepted long Chinese pages remain readable after UTF-8 encoding", async () => {
  await using project = await tmpdir()
  const content = "中".repeat(190_000)
  const saved = await saveWorkbench(project.path, {
    title: "中文资料",
    description: "",
    data: { kind: "page", content },
  })
  expect((await readWorkbench(project.path, saved.id)).data).toEqual({ kind: "page", content })
  expect((await listWorkbench(project.path)).items).toHaveLength(1)
})

test("project file registration checks real paths and does not copy or modify original files", async () => {
  await using project = await tmpdir()
  await using outside = await tmpdir()
  await Bun.write(path.join(project.path, "report.html"), "<h1>My actual report</h1>")
  await Bun.write(path.join(outside.path, "secret.txt"), "outside")
  const file = await saveWorkbench(project.path, {
    title: "Report",
    description: "",
    data: { kind: "file", path: "report.html" },
  })
  expect(file.data).toEqual({ kind: "file", path: "report.html" })
  expect(await Bun.file(path.join(project.path, "report.html")).text()).toBe("<h1>My actual report</h1>")
  await expect(
    saveWorkbench(project.path, {
      title: "Outside",
      description: "",
      data: { kind: "file", path: path.join(outside.path, "secret.txt") },
    }),
  ).rejects.toThrow("current project")
  await symlink(outside.path, path.join(project.path, "linked"), process.platform === "win32" ? "junction" : "dir")
  await expect(
    saveWorkbench(project.path, {
      title: "Linked",
      description: "",
      data: { kind: "file", path: "linked/secret.txt" },
    }),
  ).rejects.toThrow("current project")
})

test("independent graph tasks really run in parallel and the output waits for both", async () => {
  await using project = await tmpdir()
  const source = graph()
  const item = await saveWorkbench(project.path, {
    title: "并行检查",
    description: "同时从两个角度检查文档。",
    data: {
      ...source,
      nodes: source.nodes.filter((node) => node.id !== "n_decide"),
      edges: [
        { source: "n_start", target: "n_yes" },
        { source: "n_start", target: "n_no" },
        { source: "n_yes", target: "n_output" },
        { source: "n_no", target: "n_output" },
      ],
    },
  })
  const state = { active: 0, peak: 0, started: 0 }
  const gate = Promise.withResolvers<void>()
  const ports: WorkflowPorts = {
    agentRunner: {
      runAgentToResult: async () => {
        state.active++
        state.started++
        state.peak = Math.max(state.peak, state.active)
        if (state.started === 2) gate.resolve()
        await gate.promise
        state.active--
        return { kind: "ok", output: "verified", usage: { outputTokens: 1 } }
      },
    },
    progressEmitter: { emit: () => {} },
    taskRegistrar: {
      register: () => ({ runId: "parallel", signal: new AbortController().signal }),
      complete: () => {},
      fail: () => {},
      kill: () => {},
      pendingAction: () => null,
    },
    journalStore: createFileJournalStore(path.join(project.path, "runs")),
    permissionGate: { isAborted: () => false },
    logger: { debug: () => {}, event: () => {} },
    hostFactory: () => ({ handle: createHostHandle(null), cwd: project.path, budgetTotal: 100 }),
  }
  const result = await runWorkflow({
    script: compileWorkflow(item).source,
    args: "Review",
    runId: "parallel",
    ports,
    host: createHostHandle(null),
    signal: new AbortController().signal,
    cwd: project.path,
    budgetTotal: 100,
  })
  expect(state.peak).toBe(2)
  expect(result.status).toBe("completed")
  expect(result.returnValue).toEqual({ n_output: { n_yes: "verified", n_no: "verified" } })
})

test.skipIf(process.platform !== "win32")("lists workflows from a Windows drive root as an absolute directory", async () => {
  const root = path.parse(process.cwd()).root
  const listing = await listWorkbench(root, undefined, "workflow")
  expect(listing.items).toBeArray()
  expect(await listWorkbench(path.toNamespacedPath(root), undefined, "workflow")).toEqual(listing)
})

test("workspace storage refuses junctions before any write", async () => {
  await using project = await tmpdir()
  await using outside = await tmpdir()
  await mkdir(path.join(project.path, ".stodex"))
  await symlink(
    outside.path,
    path.join(project.path, ".stodex", "workspace"),
    process.platform === "win32" ? "junction" : "dir",
  )
  await expect(
    saveWorkbench(project.path, { title: "Page", description: "", data: { kind: "page", content: "blocked" } }),
  ).rejects.toThrow("symbolic link or junction")
  expect((await listWorkbench(outside.path)).items).toEqual([])
})

test("draft test history keeps the run mode and the archived graph after the draft changes", async () => {
  await using project = await tmpdir()
  const data = graph()
  const item = await saveWorkbench(project.path, { title: "First", description: "", data })
  await publishWorkbench(project.path, item.id, item.revision)
  const draftData = { ...data, nodes: data.nodes.map((node) => node.id === "n_decide" ? { ...node, title: 'Draft "check"' } : node) }
  const draft = await saveWorkbench(project.path, { id: item.id, expectedRevision: item.revision, title: item.title, description: "", data: draftData })
  const testRun = await prepareCanvasRun(project.path, { id: item.id, expectedRevision: draft.revision, args: "Test", mode: "draft" })
  const published = await prepareCanvasRun(project.path, { id: item.id, expectedRevision: item.revision, args: "API", mode: "published" })
  const runs = [
    { runId: "draft-history", script: testRun.script },
    { runId: "api-history", script: published.script },
  ]
  for (const each of runs) {
    await persistInlineScript(each.script, each.runId, project.path)
    await writeDynamicWorkflowRun(project.path, {
      runId: each.runId, workflowName: "check-document", status: "completed", canvas: canvasRunOrigin(each.script),
      phases: [], declaredPhases: [], currentPhase: null, agents: [], agentCount: 0, startedAt: 100, updatedAt: 120,
    })
  }
  await saveWorkbench(project.path, { id: item.id, expectedRevision: draft.revision, title: "Edited later", description: "", data })
  const history = await listCanvasRuns(project.path, { id: item.id })
  expect(history.runs.map((run) => run.canvas?.mode).sort()).toEqual(["draft", "published"])
  expect(history.snapshot).toBeUndefined()
  const result = await listCanvasRuns(project.path, { id: item.id, runId: "draft-history", snapshot: "true" })
  expect(result.runs[0]?.canvas?.revision).toBe(draft.revision)
  expect(result.snapshot).toEqual(draftData)
  const api = await listCanvasRuns(project.path, { id: item.id, runId: "api-history", snapshot: "true" })
  expect(api.snapshot).toEqual(data)
  await using other = await tmpdir()
  const unrelated = await saveWorkbench(other.path, { title: item.title, description: "", data })
  const oldRun = (await listCanvasRuns(project.path, { runId: "api-history" })).runs[0]!
  await writeDynamicWorkflowRun(other.path, { ...oldRun, runId: "another-workflow", canvas: { ...oldRun.canvas!, itemID: unrelated.id } })
  const sources = [other.path, project.path, path.join(other.path, "offline"), project.path]
  expect((await listCanvasRuns(other.path, { id: item.id })).runs).toHaveLength(0)
  const shared = await listSharedCanvasRuns(other.path, sources, { id: item.id })
  expect(shared.runs.map(run => run.runId).sort()).toEqual(["api-history", "draft-history"])
  expect(shared.runs.every(run => run.runDirectory === project.path)).toBe(true)
  expect((await listSharedCanvasRuns(other.path, sources, { id: item.id, runId: "draft-history", snapshot: "true" })).snapshot).toEqual(draftData)
  expect((await listSharedCanvasRuns(other.path, sources, { id: item.id, runId: "another-workflow" })).runs).toEqual([])
})

test("single-step tests use saved settings and execute only the selected node of an incomplete draft", async () => {
  await using project = await tmpdir()
  const base = graph().nodes[0]!
  const node = (id: string, kind: Workbench.NodeKind, config: Workbench.NodeConfig, prompt = ""): Workbench.Node =>
    ({ ...base, id, kind, title: id, prompt, config })
  const nodes = [
    node("n_start", "start", { fields: [
      { name: "profile", type: "string", widget: "select", options: ["normal", "strict"], required: true },
      { name: "summary", type: "string", widget: "paragraph", maxLength: 3, required: false },
    ] }),
    node("n_list", "list", { input: "n_source.items", method: "combined", rules: [{ input: "task", operator: "in", value: [1, 2, 3] }], sort: "desc", limit: 2 }),
    node("n_merge", "aggregate", { groups: [{ name: "accepted", type: "boolean", inputs: ["n_absent", "n_source.ok"] }] }),
    node("n_assign", "assign", { variable: "count", operation: "multiply", constant: 0 }),
    node("n_python", "code", { language: "python3", references: { arg1: "task" }, fields: [{ name: "result", type: "number", required: true }] },
      'import json, re\ndef main(arg1: str) -> dict:\n    return {"result": json.loads(re.sub("one", "1", arg1))[0]}'),
    node("n_jinja", "template", { language: "jinja2", references: { items: "task" } },
      '{% for item in items if item > 1 %}{{ item * 2 }}{% if not loop.last %}, {% endif %}{% endfor %}'),
    node("n_model", "llm", { model: "local/example", maxTokens: 120, contextSelector: "task.note", imageSelector: "task.files",
      systemPrompt: "Review {{task.note}}", sampling: { temperature: 0, topP: 0.5, frequencyPenalty: 0.5, presencePenalty: 0.5 },
      retry: { enabled: true, maxRetries: 1, intervalMs: 10 }, fields: [{ name: "ok", type: "boolean", required: true }] }, "Classify"),
    node("n_iter", "iteration", { input: "task", parallel: true, parallelism: 2, iterationError: "remove", outputSelector: "n_code", flatten: true }),
  ]
  const item = await saveWorkbench(project.path, { title: "Inspect", description: "Check each step.", data: {
    kind: "workflow", name: "inspect", nodes, edges: [], scopes: { n_iter: {
      nodes: [node("n_begin", "start", {}), node("n_code", "code", { references: { x: "task.item" } },
        'if (inputs.x === 0) throw new Error("zero"); return [inputs.x, inputs.x]'), node("n_finish", "output", {})],
      edges: [{ source: "n_begin", target: "n_code" }, { source: "n_code", target: "n_finish" }],
    } },
  } })
  const saved = await readWorkbench(project.path, item.id)
  expect(saved.data).toEqual(item.data)
  const calls: Record<string, unknown>[] = []
  const trace: string[] = []
  const run = (id: string, args: unknown) => parseScript(compileWorkflow(saved, id).source).execute({
    agent: async (prompt, options) => {
      calls.push({ prompt, ...options })
      if (calls.length === 1) throw new Error("Transient provider failure")
      return { ok: false }
    },
    log: message => { trace.push(message) }, phase: () => {}, workflow: async () => {}, parallel: async () => [], pipeline: async () => [],
  }, args, undefined)
  expect(() => compileWorkflow(saved)).toThrow("output")
  expect(await run("n_list", { values: { n_source: { items: [2, 1, 4, 3] } } })).toEqual({ n_list: { result: [3, 2], first_record: 3, last_record: 2 } })
  expect(trace.every(message => message.includes('"node":"n_list"'))).toBe(true)
  expect(await run("n_merge", { values: { n_source: { ok: false } } })).toEqual({ n_merge: { accepted: false } })
  expect(await run("n_assign", { vars: { count: 23 } })).toEqual({ n_assign: 0 })
  expect(await run("n_python", { task: "[one]" })).toEqual({ n_python: { result: 1 } })
  expect(await run("n_jinja", { task: [1, 3, 4] })).toEqual({ n_jinja: "6, 8" })
  await expect(run("n_assign", { vars: { count: "wrong" } })).rejects.toThrow("requires two numbers")
  await expect(run("n_start", { task: { profile: "other" } })).rejects.toThrow("configured options")
  await expect(run("n_start", { task: { profile: "strict", summary: "long" } })).rejects.toThrow("limit")
  expect(await run("n_start", { task: { profile: "normal" } })).toEqual({ n_start: { profile: "normal" } })
  expect(await run("n_iter", { task: [3, 0, 1] })).toEqual({ n_iter: [3, 3, 1, 1] })
  expect(await run("n_code", { task: { item: 2 } })).toEqual({ n_code: [2, 2] })
  expect(calls).toEqual([])
  const image = { name: "figure.png", mime: "image/png", base64: "aGVsbG8=" }
  expect(await run("n_model", { task: { note: "small", files: [image] } })).toEqual({ n_model: { ok: false } })
  expect(calls).toHaveLength(2)
  expect(calls[1]).toMatchObject({ model: "local/example", maxTokens: 120, systemPrompt: "Review small",
    prompt: "Classify\n\nContext:\nsmall", images: [image], sampling: { temperature: 0, topP: 0.5, frequencyPenalty: 0.5, presencePenalty: 0.5 } })
}, 30_000)

test("conversation drafts arrange overlapping branches and resolve typed defaults through named aggregate outputs", async () => {
  await using project = await tmpdir()
  const node = (id: string, kind: Workbench.NodeKind, config: Workbench.NodeConfig = {}, prompt = "") =>
    ({ id, kind, config, title: id, agent: "general", prompt, x: 100, y: 100 })
  const flow: Workbench.Workflow = {
    kind: "workflow", name: "review-profile",
    nodes: [
      node("n_start", "start", { fields: [
        { name: "profile", type: "string", widget: "select", options: ["plus", "strict"], default: "plus", required: true },
        { name: "count", type: "number", default: 0, required: true },
        { name: "flag", type: "boolean", default: false, required: true },
      ] }),
      node("n_switch", "condition", { branches: [{ id: "true", label: "zero", match: "all", rules: [
        { input: "task.count", operator: "equals", value: 0 },
      ] }] }),
      node("n_zero", "template", {}, "{{task.profile}}"),
      node("n_other", "template", {}, "{{n_start.profile}}"),
      node("n_merge", "aggregate", { aggregateType: "string", references: { zero: "n_zero", other: "n_other" } }),
      node("n_end", "output", { references: { result: "n_merge.output", enabled: "n_start.flag" } }),
    ],
    edges: [
      { source: "n_start", target: "n_switch" },
      { source: "n_switch", target: "n_zero", branch: "true" }, { source: "n_switch", target: "n_other", branch: "else" },
      { source: "n_zero", target: "n_merge" }, { source: "n_other", target: "n_merge" },
      { source: "n_merge", target: "n_end" },
    ],
  }
  const input = { title: "Review", description: "", data: flow }
  const item = await saveWorkbench(project.path, { ...input, sourceSessionID: "session-test" })
  if (item.data.kind !== "workflow") throw new Error("Expected workflow")
  expect(item.data.nodes[2]!.x).toBe(item.data.nodes[3]!.x)
  expect(item.data.nodes[3]!.y - item.data.nodes[2]!.y).toBeGreaterThan(84)
  expect(item.data.nodes[2]!.x - item.data.nodes[1]!.x).toBeGreaterThan(238)
  const run = (args: object) => parseScript(compileWorkflow(item).source).execute({
    agent: async () => { throw new Error("Unexpected model call") }, log: () => {}, phase: () => {},
    workflow: async () => {}, parallel: async () => [], pipeline: async () => [],
  }, args, undefined)
  expect(await run({})).toEqual({ n_end: { result: "plus", enabled: false } })
  expect(await run({ count: 1, profile: "strict", flag: true })).toEqual({ n_end: { result: "strict", enabled: true } })
  await expect(run({ profile: "unknown" })).rejects.toThrow("configured options")
  expect(() => compileWorkflow({ ...item, data: { ...flow, nodes: [
    node("n_start", "start", { fields: [{ name: "count", required: true, type: "number", default: "0" }] }), ...flow.nodes.slice(1),
  ] } })).toThrow("default")
  expect((await saveWorkbench(project.path, input)).data).toEqual(flow)
  expect((await saveWorkbench(project.path, { ...input, id: item.id, expectedRevision: item.revision })).data).toEqual(flow)
})

test("Python receives an explicitly bound optional text control even when the form omits it", async () => {
  const base = graph().nodes[0]!
  const item: Pick<Workbench.Item, "id" | "revision" | "title" | "description" | "data"> = {
    id: "draft", revision: "", title: "Prepare request", description: "", data: {
      kind: "workflow", name: "prepare-request",
      nodes: [
        { ...base, config: { fields: [{ name: "problem_text", type: "string", required: false, widget: "paragraph" }] } },
        { ...base, id: "n_request", kind: "code", config: { language: "python3", references: {
          problem_text: "n_start.problem_text", alias: "task.problem_text",
        } }, prompt: 'def main(problem_text, alias, extra="untouched"):\n    return [problem_text, alias, extra]' },
        { ...base, id: "n_end", kind: "output" },
      ],
      edges: [{ source: base.id, target: "n_request" }, { source: "n_request", target: "n_end" }],
    },
  }
  const script = parseScript(compileWorkflow(item).source)
  for (const [input, value] of [[{}, ""], [{ problem_text: "题面" }, "题面"]] as const) {
    expect(await script.execute({
      agent: async () => { throw new Error("Unexpected model call") }, log: () => {}, phase: () => {},
      workflow: async () => {}, parallel: async () => [], pipeline: async () => [],
    }, input, undefined)).toEqual({ n_end: { n_request: [value, value, "untouched"] } })
  }
}, 30_000)

test("incomplete visual drafts can be saved, but only validated graphs can be published", async () => {
  await using project = await tmpdir()
  const source = graph()
  const item = await saveWorkbench(project.path, {
    title: "文档检查",
    description: "检查文档并交付结果。",
    data: { ...source, edges: [] },
  })
  await expect(publishWorkbench(project.path, item.id, item.revision)).rejects.toThrow("Connect every task")
  const valid = await saveWorkbench(project.path, { ...item, expectedRevision: item.revision, data: source })
  const published = await publishWorkbench(project.path, valid.id, valid.revision)
  expect(published.name).toStartWith("studio-check-document-")
  expect(published.path).toBe(`.stodex/workflows/${published.name}.js`)
  const script = await Bun.file(path.join(project.path, published.path)).text()
  expect(() => parseScript(script)).not.toThrow()
  await expect(publishWorkbench(project.path, valid.id, item.revision)).rejects.toBeInstanceOf(WorkbenchConflict)
  const options: Record<string, unknown>[] = []
  await parseScript(script).execute({
    agent: async (_, opts) => { options.push(opts ?? {}); return opts?.schema ? { matches: true } : "done" },
    phase: () => {}, log: () => {}, workflow: async () => {}, parallel: async () => [], pipeline: async () => [],
  }, "test", undefined)
  expect(options.length).toBeGreaterThan(0)
  for (const opts of options) {
    expect(opts).not.toHaveProperty("model")
    expect(opts).not.toHaveProperty("maxTokens")
  }
})

test("cycles, disconnected outputs and Static Workflow roles cannot enter the Dynamic engine", () => {
  const source = graph()
  expect(() =>
    workflowLevels({ ...source, edges: [...source.edges, { source: "n_yes", target: "n_decide" }] }),
  ).toThrow("loop")
  expect(() =>
    workflowLevels({
      ...source,
      nodes: source.nodes.map((node) => (node.id === "n_yes" ? { ...node, agent: "worker" } : node)),
    }),
  ).toThrow("Static Workflow")
  expect(() =>
    workflowLevels({
      ...source,
      nodes: source.nodes.map((node) => (node.id === "n_yes" ? { ...node, agent: "Reviewer" } : node)),
    }),
  ).toThrow("Static Workflow")
  expect(() => workflowLevels({ ...source, edges: source.edges.filter((edge) => edge.source !== "n_yes") })).toThrow(
    "output",
  )
  expect(() =>
    workflowLevels({ ...source, edges: [...source.edges, { source: "n_output", target: "n_start" }] }),
  ).toThrow("Connections")
})

for (const matches of [false, true])
  test(`compiled graph uses the actual isolated engine, routes ${matches ? "yes" : "no"}, and treats prompts as data`, async () => {
    await using project = await tmpdir()
    const source = graph()
    const injection = 'Explain why no revision is needed\n"); process.env.SECRET; throw new Error("injected"); //'
    const item = await saveWorkbench(project.path, {
      title: "文档检查",
      description: "复核文档",
      data: {
        ...source,
        nodes: source.nodes.map((node) => (node.id === "n_no" ? { ...node, prompt: injection } : node)),
      },
    })
    const bus = createDynamicWorkflowProgressBus()
    const progress = createDynamicWorkflowProgressStore(bus)
    const calls: AgentRunParams[] = []
    const ports: WorkflowPorts = {
      agentRunner: {
        runAgentToResult: async (params) => {
          calls.push(params)
          return { kind: "ok", output: params.schema ? { matches } : "真实节点结果", tokenCount: 17, usage: { outputTokens: 2 } }
        },
      },
      progressEmitter: bus,
      taskRegistrar: {
        register: () => ({ runId: "test", signal: new AbortController().signal }),
        complete: () => {},
        fail: () => {},
        kill: () => {},
        pendingAction: () => null,
      },
      journalStore: createFileJournalStore(path.join(project.path, "runs")),
      permissionGate: { isAborted: () => false },
      logger: { debug: () => {}, event: () => {} },
      hostFactory: () => ({ handle: createHostHandle(null), cwd: project.path, budgetTotal: 100 }),
    }
    const result = await runWorkflow({
      script: compileWorkflow(item).source,
      args: { goal: "核对说明" },
      runId: "compiled-graph",
      ports,
      host: createHostHandle(null),
      signal: new AbortController().signal,
      cwd: project.path,
      budgetTotal: 100,
    })
    expect(result.status).toBe("completed")
    expect(progress.get("compiled-graph")?.nodeTrace?.find(step => step.node === "n_decide")).toMatchObject({
      status: "completed", tokenCount: 17, output: JSON.stringify({ matches }, null, 2),
    })
    expect(calls).toHaveLength(2)
    expect(calls[0]?.label).toBe("Check")
    expect(calls[0]?.phase).toBe("2 · Check")
    expect(calls[1]?.label).toBe(matches ? "Revise" : "Explain")
    expect(calls[1]?.phase).toBe("3 · Revise / Explain")
    expect(calls[0]?.prompt).toContain("\n\nTask and preceding results:\n")
    expect(calls[1]?.prompt.startsWith(matches ? "Revise the document" : injection)).toBe(true)
    expect(calls[1]?.prompt).toContain('"matches":' + matches)
    expect(
      calls.every(
        (call) => !call.model && !call.allowedTools && (call.maxTokens === undefined || call.maxTokens <= 100),
      ),
    ).toBe(true)
    expect(result.returnValue).toEqual({ n_output: { [matches ? "n_yes" : "n_no"]: "真实节点结果" } })
  })

test("visual branches choose the first matching outlet, execute subflows and preserve the published revision", async () => {
  await using project = await tmpdir()
  const node = (id: string, kind: Workbench.NodeKind, prompt = "", config?: Workbench.NodeConfig): Workbench.Node =>
    ({ id: `n_${id}`, kind, title: id, prompt, agent: "general", x: 20, y: 20, config })
  const flow: Workbench.Workflow = {
    kind: "workflow", name: "route-work-items", environment: { prefix: "ORD" }, settings: { maxConcurrency: 6 },
    nodes: [
      node("start", "start", "", { fields: [{ name: "amount", type: "number", required: true }] }),
      node("route", "condition", "", { branches: [
        { id: "priority", label: "Priority", match: "all", rules: [{ input: "task.amount", operator: "gte", value: 100 }] },
        { id: "normal", label: "Normal", match: "any", rules: [{ input: "task.amount", operator: "gt", value: 0 }] },
      ] }),
      node("priority", "iteration", "", { input: "task.items", parallel: true }),
      node("normal", "template", "{{env.prefix}}-{{task.amount}}"),
      node("bad", "code", "throw new Error('amount unavailable')", { error: "branch" }),
      node("result", "output"),
    ],
    edges: [
      { source: "n_start", target: "n_route" },
      { source: "n_route", target: "n_priority", branch: "priority" },
      { source: "n_route", target: "n_normal", branch: "normal" },
      { source: "n_route", target: "n_bad", branch: "else" },
      { source: "n_priority", target: "n_result" },
      { source: "n_normal", target: "n_result" },
      { source: "n_bad", target: "n_result" },
      { source: "n_bad", target: "n_result", branch: "error" },
    ],
    scopes: { n_priority: {
      nodes: [
        node("begin", "start"),
        node("transform", "code", 'return { amount: inputs.item * 2, restricted: typeof process === "undefined" && typeof fetch === "undefined" && typeof require === "undefined" }',
          { references: { item: "task.item" } }),
        node("final", "output", "", { references: { result: "n_transform" } }),
      ],
      edges: [{ source: "n_begin", target: "n_transform" }, { source: "n_transform", target: "n_final" }],
    } },
  }
  const item = await saveWorkbench(project.path, { title: "Route work items", description: "Route orders by amount.", data: flow })
  const version = await publishWorkbench(project.path, item.id, item.revision)
  const changed = await saveWorkbench(project.path, { ...item, expectedRevision: item.revision, data: { ...flow, settings: { maxConcurrency: 2 } } })
  const saved = await readPublication(project.path, item.id)
  expect(saved?.publication.revision).toBe(version.revision)
  expect(saved?.publication.revision).not.toBe(changed.revision)
  expect(saved?.maxConcurrency).toBe(6)
  expect(() => workflowLevels({ ...flow, edges: flow.edges.filter((edge) => edge.branch !== "else") })).toThrow("connect every configured branch")
  const bus = createDynamicWorkflowProgressBus()
  const progress = createDynamicWorkflowProgressStore(bus)
  const ports: WorkflowPorts = {
    agentRunner: { runAgentToResult: async () => { throw new Error("Deterministic nodes must not call a provider") } },
    progressEmitter: bus,
    taskRegistrar: {
      register: () => ({ runId: "visual", signal: new AbortController().signal }),
      complete: () => {}, fail: () => {}, kill: () => {}, pendingAction: () => null,
    },
    journalStore: createFileJournalStore(path.join(project.path, "runs")),
    permissionGate: { isAborted: () => false },
    logger: { debug: () => {}, event: () => {} },
    hostFactory: () => ({ handle: createHostHandle(null), cwd: project.path, budgetTotal: 100 }),
  }
  const run = (amount: number, runId: string) => runWorkflow({
    script: saved!.source, args: { amount, items: [2, 7] }, runId, ports, host: createHostHandle(null),
    signal: new AbortController().signal, cwd: project.path, budgetTotal: 100,
  })
  expect((await run(100, "priority")).returnValue).toEqual({ n_result: { n_priority: [
    { n_final: { result: { amount: 4, restricted: true } } }, { n_final: { result: { amount: 14, restricted: true } } },
  ] } })
  expect((await run(5, "normal")).returnValue).toEqual({ n_result: { n_normal: "ORD-5" } })
  expect((await run(0, "fallback")).returnValue).toEqual({ n_result: { n_bad: { error_message: "amount unavailable" } } })
  const priority = progress.get("priority")!
  const transforms = priority.nodeTrace!.filter(step => step.node === "n_transform")
  expect(transforms.map(step => step.address)).toEqual(["root/n_priority/0/n_transform", "root/n_priority/1/n_transform"])
  expect(transforms.map(step => JSON.parse(step.input!))).toEqual([{ item: 2 }, { item: 7 }])
  expect(transforms.map(step => JSON.parse(step.output!))).toEqual([{ amount: 4, restricted: true }, { amount: 14, restricted: true }])
  expect(transforms.every(step => step.status === "completed" && step.startedAt! <= step.time)).toBe(true)
  expect(progress.get("normal")?.nodeTrace?.find(step => step.node === "n_priority")).toMatchObject({ status: "skipped" })
  expect(progress.get("fallback")?.nodeTrace?.find(step => step.node === "n_bad")).toMatchObject({
    status: "failed", detail: "amount unavailable", output: JSON.stringify({ error_message: "amount unavailable" }, null, 2),
  })
  await writeDynamicWorkflowRun(project.path, { ...priority, runId: "wfr_tracehistory" })
  const history = await readDynamicWorkflowRun(project.path, "wfr_tracehistory")
  expect(history?.nodeTrace).toEqual(priority.nodeTrace)
})
