import { expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { Agent } from "@/agent/agent"
import { BackgroundJob } from "@/background/job"
import { MessageID, SessionID } from "@/session/schema"
import { checkReviewSubmission, runCoordinatorTick } from "@/tool/coordinator"
import { persistToolExecutions } from "@/tool/coordinator-evidence"
import {
  claimCoordinatorDispatch,
  confirmCoordinatorDispatch,
  finishCoordinatorJob,
  registerCoordinatorJob,
  startCoordinatorJob,
  taskSpecHash,
  getCoordinatorExecution,
} from "@/tool/coordinator-state"
import { CoordinatorControlTool } from "@/tool/coordinator-control"
import { buildTaskContextCapsule } from "@/tool/coordinator-context"
import {
  approveCoordinatorPhase,
  createCoordinatorExecution,
  listCoordinatorDispatchActions,
  listCoordinatorOutbox,
  readTaskGraph,
  readTaskRuntime,
  writeTaskGraph,
  validateTaskGraph,
  type TaskGraph,
} from "@/tool/coordinator-state"
import {
  artifactOutputDirectory,
  artifactOutputPaths,
  verifyDeclaredOutputs,
  captureOutputBaseline,
  outputsChangedSinceBaseline,
} from "@/tool/coordinator-workspace"
import { Truncate } from "@/tool/truncate"
import { TestInstance, tmpdir } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([Agent.node, Truncate.node, BackgroundJob.node])))

it.instance(
  "review submission checks independent evidence and committed internal artifacts before accepting PASS",
  () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const jobs = yield* BackgroundJob.Service
      const execution = createCoordinatorExecution({
        project_directory: instance.directory,
        session_id: "evidence",
        mode: "ensure",
        context_protocol: "capsule_v1",
        review_protocol: "structured",
      })
      const graph: TaskGraph = {
        description: "Current approved scope",
        tasks: [
          {
            id: "research",
            type: "report",
            title: "Research",
            outputs: [],
            artifact_outputs: ["report.md"],
            verification_mode: "factual_verification",
            review_mode: "full",
          },
        ],
      }
      writeTaskGraph(execution, graph)
      expect(getCoordinatorExecution(instance.directory, execution.id)?.description).toBe("Current approved scope")
      yield* runCoordinatorTick(execution, {}, jobs, "evidence")
      const worker = listCoordinatorDispatchActions(execution)[0]!
      expect(claimCoordinatorDispatch(instance.directory, worker.dispatch_key, "worker", "evidence-worker").ok).toBe(
        true,
      )
      const ownership = registerCoordinatorJob({
        execution,
        id: "evidence-worker",
        dispatch_key: worker.dispatch_key,
        task_id: "research",
        role: "worker",
        artifact_revision: "current",
      })
      confirmCoordinatorDispatch(instance.directory, worker.dispatch_key, "evidence-worker")
      startCoordinatorJob(execution, "evidence-worker", ownership.owner_epoch)
      yield* Effect.promise(() =>
        Bun.write(`${artifactOutputDirectory(execution.directory, "research")}/report.md`, "Verified research"),
      )
      const evidence = [
        {
          tool: "webfetch",
          ok: true,
          target: "https://example.com",
          startedAt: 1,
          endedAt: 2,
          outputExcerpt: "Source",
        },
      ]
      persistToolExecutions({
        executionDir: execution.directory,
        taskID: "research",
        role: "worker",
        executionID: execution.id,
        dispatchKey: worker.dispatch_key,
        jobID: "evidence-worker",
        sessionID: "evidence-worker",
        specHash: taskSpecHash(graph.tasks[0]!),
        workdir: ".",
        executions: evidence,
      })
      finishCoordinatorJob(execution, "evidence-worker", "completed", "Verified research", ownership.owner_epoch)
      yield* runCoordinatorTick(execution, {}, jobs, "evidence")
      const reviewer = listCoordinatorDispatchActions(execution).find((action) => action.subagent_type === "reviewer")!
      expect(reviewer).toBeDefined()
      expect(
        claimCoordinatorDispatch(instance.directory, reviewer.dispatch_key, "reviewer", "evidence-reviewer").ok,
      ).toBe(true)
      const reviewOwnership = registerCoordinatorJob({
        execution,
        id: "evidence-reviewer",
        dispatch_key: reviewer.dispatch_key,
        task_id: "research",
        role: "reviewer",
        artifact_revision: "current",
      })
      confirmCoordinatorDispatch(instance.directory, reviewer.dispatch_key, "evidence-reviewer")
      startCoordinatorJob(execution, "evidence-reviewer", reviewOwnership.owner_epoch)
      const missing = checkReviewSubmission(execution, "research", "evidence-reviewer", "审查结论: PASS", "PASS", [])
      expect(missing.ok).toBe(false)
      if (!missing.ok) expect(missing.reason).toContain("独立查证")
      expect(
        checkReviewSubmission(execution, "research", "evidence-reviewer", "审查结论: PASS", "PASS", evidence).ok,
      ).toBe(true)
      yield* Effect.promise(() =>
        Bun.write(`${artifactOutputDirectory(execution.directory, "research")}/report.md`, "Changed after commit"),
      )
      const changed = checkReviewSubmission(
        execution,
        "research",
        "evidence-reviewer",
        "审查结论: PASS",
        "PASS",
        evidence,
      )
      expect(changed.ok).toBe(false)
      if (!changed.ok) expect(changed.reason).toContain("提交后被改动")
    }),
)

it.instance("explicit phase checkpoint survives ticks and only matching user approval releases the next phase", () =>
  Effect.gen(function* () {
    const instance = yield* TestInstance
    const jobs = yield* BackgroundJob.Service
    const execution = createCoordinatorExecution({
      project_directory: instance.directory,
      session_id: "checkpoint",
      mode: "ensure",
    })
    const graph: TaskGraph = {
      phases: [
        { id: 1, name: "Research", require_approval: true },
        { id: 2, name: "Build" },
      ],
      tasks: [
        { id: "research", type: "report", title: "Research", phase: 1, outputs: [], status: "completed" },
        { id: "build", type: "code", title: "Build", phase: 2, outputs: [], dependencies: ["research"] },
      ],
    }
    writeTaskGraph(execution, graph)
    expect(approveCoordinatorPhase(execution, 1, execution.graph_revision).ok).toBe(false)
    yield* runCoordinatorTick(execution, {}, jobs, "checkpoint")
    yield* runCoordinatorTick(execution, {}, jobs, "checkpoint")
    expect(listCoordinatorDispatchActions(execution)).toHaveLength(0)
    expect(readTaskRuntime(execution, readTaskGraph(execution)!).phases["1"]?.approval?.approved_at).toBeUndefined()
    expect(
      listCoordinatorOutbox(execution).filter(
        (record) =>
          record.kind === "notify_main" &&
          record.payload.kind === "notify_main" &&
          record.payload.notification_id.includes(":approval:"),
      ),
    ).toHaveLength(1)
    expect(approveCoordinatorPhase(execution, 1, execution.graph_revision + 1).ok).toBe(false)
    expect(approveCoordinatorPhase(execution, 1, execution.graph_revision).ok).toBe(true)
    expect(approveCoordinatorPhase(execution, 1, execution.graph_revision).ok).toBe(true)
    yield* runCoordinatorTick(execution, {}, jobs, "checkpoint")
    expect(listCoordinatorDispatchActions(execution).map((action) => action.task_id)).toEqual(["build"])
  }),
)

it.instance("control tool preserves retry clarification and exposes clarify_task without bypassing failures", () =>
  Effect.gen(function* () {
    const instance = yield* TestInstance
    const sessionID = SessionID.make("ses_control_contract")
    const execution = createCoordinatorExecution({
      project_directory: instance.directory,
      session_id: sessionID,
      mode: "ensure",
    })
    const graph: TaskGraph = { tasks: [{ id: "research", type: "report", title: "Research", outputs: [] }] }
    writeTaskGraph(execution, graph)
    const tool = yield* CoordinatorControlTool
    const definition = yield* tool.init()
    const input = Schema.decodeUnknownSync(definition.parameters)({
      action: "retry_task",
      task_id: "research",
      clarification: "2 yellow and 3 green; no algorithm blacklist",
    })
    yield* definition.execute(input, {
      sessionID,
      messageID: MessageID.make("msg_control_contract"),
      agent: "general",
      abort: new AbortController().signal,
      messages: [],
      metadata: () => Effect.void,
      ask: () => Effect.void,
    })
    expect(readTaskRuntime(execution, graph).tasks.research?.clarification).toBe(input.clarification)
    expect(
      Schema.decodeUnknownSync(definition.parameters)({
        action: "clarify_task",
        task_id: "research",
        clarification: "Answer",
      }).action,
    ).toBe("clarify_task")
  }),
)

test.each(["declared", "legacy-prose"])("independent input contract excludes solution text and handoffs: %s", async kind => {
  await using directory = await tmpdir()
  const execution = createCoordinatorExecution({
    project_directory: directory.path,
    session_id: "oracle",
    mode: "ensure",
    context_protocol: "capsule_v1",
  })
  const graph: TaskGraph = {
    tasks: [
      { id: "statement", type: "report", title: "Statement", outputs: ["problem/statement.md", "problem/solution.md"] },
      {
        id: "oracle",
        type: "code",
        title: "Independent oracle",
        outputs: ["problem/oracle.cpp"],
        dependencies: ["statement"],
        prompt: "仅依据题面和样例编写独立 oracle。禁止读取 solution.md。",
        ...(kind === "declared" ? { constraints: { context_inputs: ["problem/statement.md"] } } : {}),
      },
    ],
  }
  writeTaskGraph(execution, graph)
  await Bun.write(`${directory.path}/problem/statement.md`, "PUBLIC_INPUT")
  await Bun.write(`${directory.path}/problem/solution.md`, "SECRET_SOLUTION")
  await Bun.write(`${execution.directory}/artifacts/statement/handoff.md`, "SECRET_HANDOFF")
  const runtime = readTaskRuntime(execution, graph)
  for (const referenceArtifacts of [false, true]) {
    const capsule = buildTaskContextCapsule({
      execution,
      task: graph.tasks[1]!,
      runtime: runtime.tasks.oracle!,
      taskMap: new Map(graph.tasks.map((task) => [task.id, task])),
      role: "worker",
      spec_hash: "oracle-spec",
      referenceArtifacts,
    })
    if (kind === "declared") expect(capsule.allowed_paths).toContain("problem/statement.md")
    expect(capsule.allowed_paths).not.toContain("problem/solution.md")
    expect(JSON.stringify(capsule)).not.toContain("SECRET_")
    const scope = await Bun.file(capsule.context_scope!.path).json()
    expect(scope.declarations).not.toContain("problem/solution.md")
  }
})

test("durable internal outputs have existence, change and context contracts without exposing execution state", async () => {
  await using directory = await tmpdir()
  const execution = createCoordinatorExecution({
    project_directory: directory.path,
    session_id: "reports",
    mode: "ensure",
    context_protocol: "capsule_v1",
  })
  const graph: TaskGraph = {
    tasks: [{ id: "research", type: "report", title: "Research", outputs: [], artifact_outputs: ["candidates.md"] }],
  }
  writeTaskGraph(execution, graph)
  const root = artifactOutputDirectory(execution.directory, "research")
  expect(verifyDeclaredOutputs(root, ["candidates.md"]).ok).toBe(false)
  const baseline = captureOutputBaseline(root, ["candidates.md"])
  await Bun.write(`${root}/candidates.md`, "RESEARCH_REPORT")
  expect(verifyDeclaredOutputs(root, ["candidates.md"]).ok).toBe(true)
  expect(outputsChangedSinceBaseline(root, ["candidates.md"], baseline).changed).toBe(true)
  expect(artifactOutputPaths(directory.path, execution.directory, "research", ["candidates.md"])).toHaveLength(1)
  const capsule = buildTaskContextCapsule({
    execution,
    task: graph.tasks[0]!,
    runtime: readTaskRuntime(execution, graph).tasks.research!,
    taskMap: new Map([["research", graph.tasks[0]!]]),
    role: "reviewer",
    spec_hash: "reports",
  })
  expect(capsule.files.some((file) => file.content === "RESEARCH_REPORT")).toBe(true)
  expect(() => verifyDeclaredOutputs(root, ["../attempt-manifest.json"])).toThrow()
  expect(
    validateTaskGraph({ tasks: [{ ...graph.tasks[0]!, artifact_outputs: ["../manifest.json"] }] }).length,
  ).toBeGreaterThan(0)
})
