import { describe, expect, spyOn, test } from "bun:test"
import { createHash } from "crypto"
import { Token } from "../../src/util/token"
import {
  buildTaskContextCapsule,
  persistReviewFeedback,
  readTaskContextCapsule,
} from "../../src/tool/coordinator-context"
import {
  claimCoordinatorDispatch,
  commitTaskArtifact,
  createCoordinatorExecution,
  issueTaskDispatch,
  observeTaskDispatch,
  readTaskRuntime,
  registerCoordinatorJob,
  writeTaskGraph,
  writeTaskRuntime,
  type TaskGraph,
} from "../../src/tool/coordinator-state"
import { persistToolExecutions, readToolExecutions, type ToolExecution } from "../../src/tool/coordinator-evidence"
import { tmpdir } from "../fixture/fixture"
import fs from "fs"
import path from "path"

describe("coordinator context capsule", () => {
  test.each(["worker", "reviewer"] as const)("on-demand %s artifacts retain requirements, feedback and file scope without reading source", async (role) => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({ project_directory: directory.path, session_id: `references-${role}`, mode: "ensure", context_protocol: "capsule_v1" })
    await Bun.write(path.join(directory.path, "result.ts"), "export const source = 'actual artifact'\n".repeat(180))
    await Bun.write(path.join(directory.path, "private.txt"), "outside the task index")
    const graph: TaskGraph = { tasks: [{ id: "task", type: "code", title: "Implement contract", description: "Complete requirement. ".repeat(80), acceptance_criteria: ["Independently verify the complete contract"], outputs: ["result.ts"], review_mode: "full", verification_mode: "executable_check" }] }
    writeTaskGraph(execution, graph)
    const runtime = readTaskRuntime(execution, graph).tasks.task!
    runtime.artifact_revision = "revision-1"
    runtime.failure_history = [{ at: 1, kind: "审查 FAIL", detail: "A real behavioral gap must be repaired", report: persistReviewFeedback({ execution, task_id: "task", spec_hash: "spec", dispatch_key: "review-1", job_id: "reviewer-1", report: "Complete independent finding\n".repeat(100) }) }]
    const input = { execution, task: graph.tasks[0]!, runtime, taskMap: new Map(graph.tasks.map(task => [task.id, task])), role, spec_hash: "spec" }
    const baseline = buildTaskContextCapsule(input)
    expect(baseline.files.length).toBeGreaterThan(0)
    expect(baseline.artifact_delivery).toBeUndefined()
    const read = spyOn(fs, "readSync")
    try {
      const candidate = buildTaskContextCapsule({ ...input, referenceArtifacts: true })
      expect(read).not.toHaveBeenCalled()
      expect(candidate.files).toEqual([])
      expect(candidate.artifact_delivery).toBe("on-demand")
      expect(candidate.allowed_paths).toEqual(baseline.allowed_paths)
      expect(candidate.allowed_paths).not.toContain("private.txt")
      expect(candidate.task).toEqual(baseline.task)
      expect(candidate.task_contract_path).toBe(baseline.task_contract_path)
      expect(candidate.previous_failures).toEqual(baseline.previous_failures)
      expect(candidate.verification).toEqual(baseline.verification)
      expect(candidate.artifact_revision).toBe("revision-1")
      expect(candidate.truncated).toBe(true)
      expect(candidate.estimated_tokens).toBeLessThan(baseline.estimated_tokens)
      expect(Token.estimate(JSON.stringify(candidate))).toBeLessThanOrEqual(3000)
      expect(readTaskContextCapsule(execution, "task", role)).toEqual(candidate)
      expect(JSON.parse(await Bun.file(candidate.task_contract_path!).text()).description.text_fragments.join("")).toBe(input.task.description)
    } finally {
      read.mockRestore()
    }
    expect(buildTaskContextCapsule({ ...input, referenceArtifacts: false })).toEqual(baseline)
  })

  test("complete review feedback is immutable across dispatches and scoped to its specification", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "feedback",
      mode: "ensure",
      context_protocol: "capsule_v1",
    })
    const input = {
      execution,
      task_id: "task",
      spec_hash: "spec-a",
      dispatch_key: "review-a",
      job_id: "job-a",
      report: '重复引用与换行 "quoted"\n'.repeat(500) + "最后缺陷不能丢失",
    }
    const first = persistReviewFeedback(input)
    const bytes = await Bun.file(first.path).text()
    expect(JSON.parse(bytes).report_fragments.join("")).toBe(input.report)
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(first.sha256)
    expect(persistReviewFeedback(input)).toEqual(first)
    const second = persistReviewFeedback({ ...input, dispatch_key: "review-b", job_id: "job-b", report: "不同缺陷" })
    expect(second.path).not.toBe(first.path)
    expect(await Bun.file(first.path).text()).toBe(bytes)
    const graph: TaskGraph = { tasks: [{ id: "task", title: "Repair", type: "code", outputs: [] }] }
    writeTaskGraph(execution, graph)
    const runtime = readTaskRuntime(execution, graph).tasks.task!
    runtime.failure_history = [{ at: Date.now(), kind: "审查 FAIL", detail: input.report, report: first }]
    writeTaskRuntime(execution, { ...readTaskRuntime(execution, graph), tasks: { task: runtime } })
    const restored = readTaskRuntime(execution, graph).tasks.task!
    expect(restored.failure_history![0]!.report).toEqual(first)
    const build = (spec_hash: string) =>
      buildTaskContextCapsule({
        execution,
        task: graph.tasks[0]!,
        taskMap: new Map([["task", graph.tasks[0]!]]),
        runtime: restored,
        role: "reviewer",
        spec_hash,
      })
    const current = build("spec-a")
    expect(current.previous_failures[0]!.report).toEqual(first)
    expect(current.previous_failures[0]!.detail.length).toBeLessThanOrEqual(300)
    expect(Token.estimate(JSON.stringify(current))).toBeLessThanOrEqual(3000)
    expect(build("spec-b").previous_failures[0]!.report).toBeUndefined()
  })

  test("large binary and text artifacts only read their prefixes and never claim a partial hash is complete", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "bounded-file-reads",
      mode: "ensure",
      context_protocol: "capsule_v1",
    })
    fs.mkdirSync(path.join(directory.path, "assets"))
    fs.writeFileSync(path.join(directory.path, "assets/database.sqlite"), Buffer.alloc(2 * 1024 * 1024))
    fs.writeFileSync(path.join(directory.path, "assets/large.txt"), Buffer.alloc(2 * 1024 * 1024, "a"))
    fs.writeFileSync(path.join(directory.path, "assets/small.txt"), "Exact small text")
    const graph: TaskGraph = { tasks: [{ id: "task", type: "data", title: "Files", outputs: ["assets/"] }] }
    writeTaskGraph(execution, graph)
    const runtime = readTaskRuntime(execution, graph).tasks.task!
    const read = spyOn(fs, "readSync")
    try {
      const capsule = buildTaskContextCapsule({
        execution,
        task: graph.tasks[0]!,
        runtime,
        taskMap: new Map(graph.tasks.map((task) => [task.id, task])),
        role: "reviewer",
        spec_hash: "bounded-reads",
      })
      const bytesRead = read.mock.results.reduce(
        (sum, result) => sum + (result.type === "return" && typeof result.value === "number" ? result.value : 0),
        0,
      )
      expect(bytesRead).toBe(2 * 8192 + Buffer.byteLength("Exact small text"))
      expect(capsule.files[0]).toMatchObject({
        path: "assets/database.sqlite",
        bytes: 2 * 1024 * 1024,
        mode: "outline",
      })
      expect(capsule.files[0]!.content).toContain("Binary artifact")
      expect(capsule.files[0]!.sha256).toBeUndefined()
      expect(capsule.files[1]).toMatchObject({ path: "assets/large.txt", bytes: 2 * 1024 * 1024, mode: "outline" })
      expect(capsule.files[1]!.content).toContain("Content omitted")
      expect(capsule.files[1]!.sha256).toBeUndefined()
      expect(capsule.files[2]).toMatchObject({
        path: "assets/small.txt",
        mode: "full",
        content: "Exact small text",
        sha256: createHash("sha256").update("Exact small text").digest("hex"),
      })
      expect(capsule.allowed_paths).toEqual(["assets/database.sqlite", "assets/large.txt", "assets/small.txt"])
      expect(capsule.truncated).toBe(true)
      expect(Token.estimate(JSON.stringify(capsule))).toBeLessThanOrEqual(3000)
      expect(readTaskContextCapsule(execution, "task", "reviewer")).toEqual(capsule)
    } finally {
      read.mockRestore()
    }
  })

  test("an exhausted capsule budget does not read artifact contents", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "exhausted-file-budget",
      mode: "ensure",
      context_protocol: "capsule_v1",
    })
    const outputs = Array.from({ length: 32 }, (_, i) => `${String(i).padStart(2, "0")}-${"a".repeat(170)}.txt`)
    outputs.forEach((output) => fs.writeFileSync(path.join(directory.path, output), "Do not read"))
    const graph: TaskGraph = {
      tasks: [
        {
          id: "task",
          type: "text",
          title: "Full budget",
          outputs,
          prompt: "p".repeat(1200),
          description: "d".repeat(800),
          acceptance_criteria: Array.from({ length: 12 }, () => "criterion ".repeat(30)),
        },
      ],
    }
    writeTaskGraph(execution, graph)
    const runtime = readTaskRuntime(execution, graph).tasks.task!
    const read = spyOn(fs, "readFileSync")
    const open = spyOn(fs, "openSync")
    try {
      const capsule = buildTaskContextCapsule({
        execution,
        task: graph.tasks[0]!,
        runtime,
        taskMap: new Map(graph.tasks.map((task) => [task.id, task])),
        role: "reviewer",
        spec_hash: "no-budget",
      })
      const artifacts = new Set(outputs.map((output) => path.join(directory.path, output)))
      expect(read.mock.calls.filter((call) => artifacts.has(String(call[0])))).toHaveLength(0)
      expect(open.mock.calls.filter((call) => artifacts.has(String(call[0])))).toHaveLength(0)
      expect(capsule.files).toEqual([])
      expect(capsule.truncated).toBe(true)
      expect(Token.estimate(JSON.stringify(capsule))).toBeLessThanOrEqual(3000)
    } finally {
      read.mockRestore()
      open.mockRestore()
    }
  })

  test("directory context describes binary artifacts without injecting their bytes as source text", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "binary-capsule",
      mode: "ensure",
      context_protocol: "capsule_v1",
    })
    fs.mkdirSync(path.join(directory.path, "assets"))
    const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 13])
    fs.writeFileSync(path.join(directory.path, "assets/image.png"), binary)
    fs.writeFileSync(path.join(directory.path, "assets/label.txt"), "Visible label")
    const graph: TaskGraph = { tasks: [{ id: "task", type: "asset", title: "Assets", outputs: ["assets/"] }] }
    writeTaskGraph(execution, graph)
    const capsule = buildTaskContextCapsule({
      execution,
      task: graph.tasks[0]!,
      runtime: readTaskRuntime(execution, graph).tasks.task!,
      taskMap: new Map(graph.tasks.map((task) => [task.id, task])),
      role: "reviewer",
      spec_hash: "binary",
    })
    expect(capsule.files[0]).toMatchObject({ path: "assets/image.png", bytes: 8, mode: "outline" })
    expect(capsule.files[0]!.content).toContain("Binary artifact")
    expect(capsule.files[0]!.content).not.toContain("\u0000")
    expect(capsule.files[1]).toMatchObject({ path: "assets/label.txt", mode: "full", content: "Visible label" })
    expect(capsule.truncated).toBe(true)
    expect(fs.readFileSync(path.join(directory.path, "assets/image.png"))).toEqual(binary)
  })
  test("retains an immutable full contract when requirements exceed the context budget", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "full-contract",
      mode: "ensure",
      context_protocol: "capsule_v1",
    })
    const graph: TaskGraph = {
      tasks: [
        {
          id: "task",
          type: "code",
          title: "Full specification",
          description: "Required behavior. ".repeat(300) + "Do not lose this final requirement.",
          acceptance_criteria: Array.from({ length: 20 }, (_, i) => `Requirement ${i}: ${"check ".repeat(100)}`),
          outputs: ["result.ts"],
        },
      ],
    }
    writeTaskGraph(execution, graph)
    const input = {
      execution,
      task: graph.tasks[0]!,
      runtime: readTaskRuntime(execution, graph).tasks.task!,
      taskMap: new Map(graph.tasks.map((task) => [task.id, task])),
      spec_hash: "full",
    }
    const worker = buildTaskContextCapsule({ ...input, role: "worker" })
    expect(worker.task_contract_path).toBeDefined()
    const contract = fs.readFileSync(worker.task_contract_path!, "utf-8")
    expect(JSON.parse(contract).description.text_fragments.join("")).toBe(graph.tasks[0]!.description)
    expect(
      JSON.parse(contract).acceptance_criteria.map((criterion: { text_fragments: string[] }) =>
        criterion.text_fragments.join(""),
      ),
    ).toEqual(graph.tasks[0]!.acceptance_criteria)
    expect(Math.max(...contract.split("\n").map((line) => line.length))).toBeLessThan(2000)
    expect(worker.truncated).toBe(true)
    expect(Token.estimate(JSON.stringify(worker))).toBeLessThanOrEqual(3000)
    const reviewer = buildTaskContextCapsule({ ...input, role: "reviewer" })
    expect(reviewer.task_contract_path).toBe(worker.task_contract_path)
    expect(Token.estimate(JSON.stringify(reviewer))).toBeLessThanOrEqual(3000)
    const revised = buildTaskContextCapsule({
      ...input,
      task: { ...input.task, description: input.task.description + " Changed." },
      role: "worker",
    })
    expect(revised.task_contract_path).not.toBe(worker.task_contract_path)
    expect(fs.readFileSync(worker.task_contract_path!, "utf-8")).toBe(contract)
  })
  test("domain-only truncation preserves complete role-isolated rules in immutable contracts", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "full-domain-contract",
      mode: "ensure",
      context_protocol: "capsule_v1",
    })
    const domain = {
      ref: "complete",
      display_name: "Domain",
      default_verification_mode: "human_judgment",
      production_checklist: Array.from(
        { length: 10 },
        (_, i) => `Production ${i}: ${"required ".repeat(35)}worker-tail`,
      ),
      evidence_spec: {
        required: Array.from({ length: 9 }, (_, i) => `Evidence ${i}: ${"required ".repeat(35)}evidence-tail`),
      },
      review_checklist: Array.from({ length: 10 }, (_, i) => `Review ${i}: ${"private ".repeat(35)}review-tail`),
      review_report_must_include: Array.from(
        { length: 9 },
        (_, i) => `Report ${i}: ${"private ".repeat(35)}report-tail`,
      ),
    }
    fs.mkdirSync(path.join(directory.path, ".stodex/domains"), { recursive: true })
    const profile = path.join(directory.path, ".stodex/domains/complete.json")
    fs.writeFileSync(profile, JSON.stringify(domain))
    const graph: TaskGraph = {
      tasks: [{ id: "task", type: "text", title: "Rules", outputs: [], domain_ref: domain.ref }],
    }
    writeTaskGraph(execution, graph)
    const input = {
      execution,
      task: graph.tasks[0]!,
      runtime: readTaskRuntime(execution, graph).tasks.task!,
      taskMap: new Map(graph.tasks.map((task) => [task.id, task])),
      spec_hash: "domain-spec",
    }
    const decodeContract = (file: string) =>
      JSON.parse(fs.readFileSync(file, "utf-8"), (_key, value: unknown) =>
        value && typeof value === "object" && "text_fragments" in value && Array.isArray(value.text_fragments)
          ? value.text_fragments.join("")
          : value,
      )
    const worker = buildTaskContextCapsule({ ...input, role: "worker" })
    const reviewer = buildTaskContextCapsule({ ...input, role: "reviewer" })
    expect(worker.task_contract_path).toBeDefined()
    expect(reviewer.task_contract_path).toBeDefined()
    expect(worker.task_contract_path).not.toBe(reviewer.task_contract_path)
    const original = fs.readFileSync(worker.task_contract_path!, "utf-8")
    const workerContract = decodeContract(worker.task_contract_path!)
    const reviewerContract = decodeContract(reviewer.task_contract_path!)
    expect(workerContract.title).toBe("Rules")
    expect(workerContract.domain_profile).toEqual({
      ref: domain.ref,
      display_name: domain.display_name,
      available: true,
      production_checklist: domain.production_checklist,
      evidence_required: domain.evidence_spec.required,
    })
    expect(reviewerContract.domain_profile).toEqual({
      ref: domain.ref,
      display_name: domain.display_name,
      available: true,
      review_checklist: domain.review_checklist,
      review_report_must_include: domain.review_report_must_include,
    })
    expect(worker.domain_profile?.production_checklist).toHaveLength(8)
    expect(reviewer.domain_profile?.review_checklist).toHaveLength(8)
    expect(Token.estimate(JSON.stringify(worker))).toBeLessThanOrEqual(3000)
    expect(Token.estimate(JSON.stringify(reviewer))).toBeLessThanOrEqual(3000)
    fs.writeFileSync(
      profile,
      JSON.stringify({ ...domain, production_checklist: [...domain.production_checklist, "new worker rule"] }),
    )
    expect(buildTaskContextCapsule({ ...input, role: "worker" }).task_contract_path).not.toBe(worker.task_contract_path)
    expect(buildTaskContextCapsule({ ...input, role: "reviewer" }).task_contract_path).toBe(reviewer.task_contract_path)
    expect(fs.readFileSync(worker.task_contract_path!, "utf-8")).toBe(original)
    fs.writeFileSync(
      profile,
      JSON.stringify({ ...domain, review_checklist: [...domain.review_checklist, "new review rule"] }),
    )
    expect(buildTaskContextCapsule({ ...input, role: "reviewer" }).task_contract_path).not.toBe(
      reviewer.task_contract_path,
    )
    expect(buildTaskContextCapsule({ ...input, role: "worker" }).task_contract_path).toBe(worker.task_contract_path)
  })

  test("uses task cwd configuration and expands upstream directory contracts without false truncation", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "cwd-capsule",
      mode: "ensure",
      context_protocol: "capsule_v1",
    })
    fs.mkdirSync(path.join(directory.path, "app/src"), { recursive: true })
    fs.writeFileSync(path.join(directory.path, "package.json"), '{"name":"unrelated-root"}')
    fs.writeFileSync(path.join(directory.path, "app/package.json"), '{"scripts":{"verify":"bun test"}}')
    fs.writeFileSync(path.join(directory.path, "app/src/schema.ts"), "export const schema = 'actual-upstream'\n")
    const graph: TaskGraph = {
      tasks: [
        { id: "schema", type: "code", title: "Schema", outputs: ["app/src/"] },
        {
          id: "feature",
          type: "code",
          title: "Feature",
          outputs: ["app/new.ts"],
          dependencies: ["schema"],
          constraints: { workdir: "app" },
        },
      ],
    }
    writeTaskGraph(execution, graph)
    const input = {
      execution,
      task: graph.tasks[1]!,
      runtime: readTaskRuntime(execution, graph).tasks.feature!,
      taskMap: new Map(graph.tasks.map((task) => [task.id, task])),
      spec_hash: "cwd",
    }
    const capsule = buildTaskContextCapsule({ ...input, role: "worker" })
    expect(capsule.allowed_paths).toEqual(["app/package.json", "app/src/schema.ts"])
    expect(capsule.files.map((file) => file.mode)).toEqual(["full", "full"])
    expect(capsule.files[0]!.content).toContain("bun test")
    expect(capsule.files[1]!.content).toContain("actual-upstream")
    expect(capsule.truncated).toBe(false)
    expect(capsule.task_contract_path).toBeUndefined()
    const reviewer = buildTaskContextCapsule({ ...input, role: "reviewer" })
    expect(reviewer.allowed_paths).toEqual(["app/src/schema.ts"])
    expect(reviewer.files[0]?.content).toContain("actual-upstream")
    expect(reviewer.allowed_paths).not.toContain("app/package.json")
  })

  test("missing outputs do not consume the file budget and broad directories remain bounded", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "bounded-capsule",
      mode: "ensure",
      context_protocol: "capsule_v1",
    })
    fs.mkdirSync(path.join(directory.path, "app"))
    fs.writeFileSync(path.join(directory.path, "app/package.json"), "{}")
    for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(directory.path, `app/file-${i}.txt`), "x")
    const graph: TaskGraph = {
      tasks: [
        {
          id: "task",
          type: "code",
          title: "Files",
          outputs: [...Array.from({ length: 40 }, (_, i) => `missing-${i}.ts`), "app/"],
          constraints: { workdir: "app" },
        },
      ],
    }
    writeTaskGraph(execution, graph)
    const capsule = buildTaskContextCapsule({
      execution,
      task: graph.tasks[0]!,
      runtime: readTaskRuntime(execution, graph).tasks.task!,
      taskMap: new Map(graph.tasks.map((task) => [task.id, task])),
      role: "worker",
      spec_hash: "bounded",
    })
    expect(capsule.allowed_paths).toHaveLength(32)
    expect(capsule.allowed_paths[0]).toBe("app/package.json")
    expect(capsule.files.some((file) => file.path === "app/package.json")).toBe(true)
    expect(capsule.truncated).toBe(true)
    expect(Token.estimate(JSON.stringify(capsule))).toBeLessThanOrEqual(3000)
  })

  test("a budget-truncated small file is never described as full content", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "partial-capsule",
      mode: "ensure",
      context_protocol: "capsule_v1",
    })
    const content = "export const value = 1\n".repeat(530)
    fs.writeFileSync(path.join(directory.path, "module.ts"), content)
    const graph: TaskGraph = { tasks: [{ id: "task", type: "code", title: "Module", outputs: ["module.ts"] }] }
    writeTaskGraph(execution, graph)
    const capsule = buildTaskContextCapsule({
      execution,
      task: graph.tasks[0]!,
      runtime: readTaskRuntime(execution, graph).tasks.task!,
      taskMap: new Map(graph.tasks.map((task) => [task.id, task])),
      role: "reviewer",
      spec_hash: "partial",
    })
    expect(capsule.files[0]!.content.length).toBeLessThan(content.length)
    expect(capsule.files[0]!.mode).toBe("outline")
    expect(capsule.truncated).toBe(true)
    expect(Token.estimate(JSON.stringify(capsule))).toBeLessThanOrEqual(3000)
  })

  test("bounds large files and preserves exact capsule identity", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "capsule",
      mode: "ensure",
      context_protocol: "capsule_v1",
    })
    const graph: TaskGraph = {
      tasks: [
        {
          id: "t-001",
          type: "data",
          title: "Large dataset",
          outputs: ["src/data.json"],
          acceptance_criteria: ["JSON remains parseable"],
        },
        {
          id: "t-002",
          type: "page",
          title: "Render dataset",
          outputs: ["src/Page.vue"],
          dependencies: ["t-001"],
        },
      ],
    }
    writeTaskGraph(execution, graph)
    fs.mkdirSync(path.join(directory.path, "src"), { recursive: true })
    fs.writeFileSync(
      path.join(directory.path, "src", "data.json"),
      JSON.stringify(Array.from({ length: 2_000 }, (_, id) => ({ id, title: `Movie ${id}`, genres: ["Drama"] }))),
      "utf-8",
    )
    const runtime = readTaskRuntime(execution, graph)
    const capsule = buildTaskContextCapsule({
      execution,
      task: graph.tasks[0]!,
      runtime: runtime.tasks["t-001"]!,
      taskMap: new Map(graph.tasks.map((task) => [task.id, task])),
      role: "worker",
      spec_hash: "spec-hash",
    })

    expect(capsule.files[0]).toMatchObject({ path: "src/data.json", mode: "outline" })
    expect(capsule.files[0]?.content).toContain('"length": 2000')
    expect(Token.estimate(JSON.stringify(capsule))).toBeLessThanOrEqual(3_000)
    expect(readTaskContextCapsule(execution, "t-001", "worker")).toEqual(capsule)
    const reviewer = buildTaskContextCapsule({
      execution,
      task: graph.tasks[0]!,
      runtime: runtime.tasks["t-001"]!,
      taskMap: new Map(graph.tasks.map((task) => [task.id, task])),
      role: "reviewer",
      spec_hash: "spec-hash",
    })
    expect(reviewer.task.acceptance_criteria).toEqual(["JSON remains parseable"])
    expect(reviewer.downstream_contracts).toEqual([
      { task_id: "t-002", title: "Render dataset", outputs: ["src/Page.vue"] },
    ])
    expect(Token.estimate(JSON.stringify(reviewer))).toBeLessThanOrEqual(3_000)
  })

  test("write-path audit data never changes reviewer capsule tokens or truncation", async () => {
    await using directory = await tmpdir()
    const execution = createCoordinatorExecution({
      project_directory: directory.path,
      session_id: "capsule-write-projection",
      mode: "ensure",
      context_protocol: "capsule_v1",
    })
    const graph: TaskGraph = {
      tasks: [{ id: "t-001", type: "code", title: "Module", outputs: ["src/mod.ts"] }],
    }
    writeTaskGraph(execution, graph)
    fs.mkdirSync(path.join(directory.path, "src"), { recursive: true })
    fs.writeFileSync(path.join(directory.path, "src", "mod.ts"), "export const value = 1\n", "utf-8")
    const issued = readTaskRuntime(execution, graph)
    const dispatch = issueTaskDispatch(execution.id, "t-001", issued.tasks["t-001"]!, "worker")
    writeTaskRuntime(execution, issued)
    expect(claimCoordinatorDispatch(directory.path, dispatch, "worker", "capsule-job").ok).toBe(true)
    registerCoordinatorJob({
      execution,
      id: "capsule-job",
      dispatch_key: dispatch,
      task_id: "t-001",
      role: "worker",
    })
    const runtime = readTaskRuntime(execution, graph)
    observeTaskDispatch(runtime.tasks["t-001"]!, "capsule-job", Date.now())
    runtime.tasks["t-001"]!.artifact_spec_hash = "spec-hash"
    commitTaskArtifact(runtime.tasks["t-001"]!, "capsule-job")
    writeTaskRuntime(execution, runtime)
    const base: ToolExecution = {
      tool: "bash",
      ok: true,
      command: "bun test",
      exitCode: 0,
      startedAt: 1,
      endedAt: 2,
      outputExcerpt: "1 pass",
    }
    const persist = (...records: ToolExecution[]) =>
      persistToolExecutions({
        executionDir: execution.directory,
        taskID: "t-001",
        role: "worker",
        executionID: execution.id,
        dispatchKey: dispatch,
        jobID: "capsule-job",
        sessionID: "capsule-job",
        specHash: "spec-hash",
        workdir: ".",
        executions: records,
      })
    const build = () =>
      buildTaskContextCapsule({
        execution,
        task: graph.tasks[0]!,
        runtime: runtime.tasks["t-001"]!,
        taskMap: new Map(graph.tasks.map((task) => [task.id, task])),
        role: "reviewer",
        spec_hash: "spec-hash",
      })
    persist(base)
    const before = build()
    persist({
      ...base,
      writes: Array.from({ length: 50 }, (_, index) => `generated/file-${index}.ts`),
      invocations: Array.from({ length: 50 }, (_, index) => ({ command: `tool-${index}`, cwd: directory.path })),
    })
    const after = build()
    expect(after.verification).toEqual(before.verification)
    expect(after.files).toEqual(before.files)
    expect(after.estimated_tokens).toBe(before.estimated_tokens)
    expect(after.truncated).toBe(before.truncated)

    persist(
      base,
      ...Array.from({ length: 10 }, (_, i) => ({
        ...base,
        tool: i % 2 ? "read" : "apply_patch",
        command: undefined,
        outputExcerpt: "routine read or write",
      })),
    )
    const noisy = build()
    expect(noisy.verification).toEqual(before.verification)
    expect(noisy.truncated).toBe(before.truncated)
    expect(noisy.estimated_tokens).toBe(before.estimated_tokens)
    expect(
      readToolExecutions(execution.directory, "t-001", "worker", {
        executionID: execution.id,
        dispatchKey: dispatch,
        jobID: "capsule-job",
        specHash: "spec-hash",
      }),
    ).toHaveLength(11)
    persist(base, { ...base, tool: "apply_patch", command: undefined, ok: false, outputExcerpt: "patch failed" })
    expect(build().verification).toHaveLength(2)
    expect(build().verification[1]).toMatchObject({ tool: "apply_patch", ok: false, outputExcerpt: "patch failed" })

    persist({
      ...base,
      command: `bun test "${path.join(directory.path, "src", "mod.ts")}" ${"x".repeat(5_000)}`,
      outputExcerpt: `${execution.directory} ${"y".repeat(5_000)}`,
    })
    const bounded = build()
    expect(bounded.verification).toHaveLength(1)
    expect(bounded.verification[0]?.command?.length).toBeLessThanOrEqual(500)
    expect(bounded.verification[0]?.command).toContain("<project_root>")
    expect(bounded.verification[0]?.command).not.toContain(directory.path)
    expect(bounded.verification[0]?.outputExcerpt.length).toBeLessThanOrEqual(400)
    expect(bounded.verification[0]?.outputExcerpt).toContain("<execution_root>")
    expect(bounded.verification[0]?.outputExcerpt).not.toContain(execution.directory)
    expect(bounded.path_placeholders).toEqual({
      "<project_root>": "执行命令前替换为本 capsule 的 project_root",
      "<execution_root>": "执行命令前替换为 dispatch 声明的当前执行实例产物根目录",
    })
    expect(bounded.files).toHaveLength(1)
    expect(bounded.truncated).toBe(true)
    expect(Token.estimate(JSON.stringify(bounded))).toBeLessThanOrEqual(3_000)
  })
})
