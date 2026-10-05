import { expect, test } from "bun:test"
import { Effect } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Agent } from "@/agent/agent"
import { BackgroundJob } from "@/background/job"
import { runCoordinatorTick } from "@/tool/coordinator"
import {
  commitTaskArtifact,
  createCoordinatorExecution,
  estimateTaskGraphCost,
  issueTaskDispatch,
  listCoordinatorDispatchActions,
  observeTaskDispatch,
  readTaskGraphSnapshot,
  readTaskRuntime,
  setTaskCancelled,
  setTaskCompleted,
  writeTaskGraph,
  writeTaskRuntime,
  type TaskGraph,
} from "@/tool/coordinator-state"
import { Truncate } from "@/tool/truncate"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { contractStageGraph } from "../../script/fixtures/workflow-benchmark/contract-stages"
import { schemaWorkflowGraph } from "../../script/fixtures/workflow-benchmark/schema-graph"


const it = testEffect(LayerNode.compile(LayerNode.group([Agent.node, Truncate.node, BackgroundJob.node])))

it.instance("two delivery units keep Assembly waiting through Schema production and independent review", () =>
  Effect.gen(function* () {
    const instance = yield* TestInstance
    const jobs = yield* BackgroundJob.Service
    const original = schemaWorkflowGraph(false)
    original.tasks[0]!.outputs!.push("app/test/contract.test.ts")
    const graph = contractStageGraph(original)
    const execution = createCoordinatorExecution({project_directory:instance.directory,session_id:"stage-control",mode:"ensure"})
    writeTaskGraph(execution,graph)
    yield* runCoordinatorTick(execution,{},jobs,"stage-control")
    const runtime = readTaskRuntime(execution,graph)
    expect(runtime.tasks.schema!.state.kind).toBe("worker_issued")
    expect(runtime.tasks.assembly!.state.kind).toBe("waiting")
    observeTaskDispatch(runtime.tasks.schema!,"schema-producer",Date.now())
    commitTaskArtifact(runtime.tasks.schema!,"schema-producer")
    issueTaskDispatch(execution.id,"schema",runtime.tasks.schema!,"reviewer")
    writeTaskRuntime(execution,runtime)
    yield* runCoordinatorTick(execution,{},jobs,"stage-control")
    const reviewing = readTaskRuntime(execution,graph)
    expect(reviewing.tasks.assembly!.state.kind).toBe("waiting")
    observeTaskDispatch(reviewing.tasks.schema!,"schema-review",Date.now())
    setTaskCompleted(reviewing.tasks.schema!)
    writeTaskRuntime(execution,reviewing)
    yield* runCoordinatorTick(execution,{},jobs,"stage-control")
    expect(readTaskRuntime(execution,graph).tasks.assembly!.state.kind).toBe("worker_issued")
    expect(readTaskGraphSnapshot(execution)?.graph.tasks.map(task=>task.review_mode)).toEqual(["full","full"])
  }),
)

test("cost diagnostics distinguish implicit phase waits from direct and transitive dependencies", () => {
  const graph: TaskGraph = {
    tasks: [
      { id: "database", type: "code", title: "Database", phase: 1, outputs: [], review_mode: "full" },
      { id: "identity", type: "code", title: "Identity", phase: 2, outputs: [], dependencies: ["database"] },
      { id: "catalog", type: "code", title: "Catalog", phase: 3, outputs: [], dependencies: [{ task_id: "database" }] },
      {
        id: "integration",
        type: "code",
        title: "Integration",
        phase: 4,
        outputs: [],
        dependencies: ["identity", "catalog"],
      },
    ],
  }
  const before = JSON.stringify(graph)
  expect(estimateTaskGraphCost(graph).phase_only_waits).toEqual([{ task_id: "catalog", waits_for: ["identity"] }])
  expect(estimateTaskGraphCost(graph).review_tiers).toEqual({ gates_only: 0, light: 3, full: 1 })
  expect(JSON.stringify(graph)).toBe(before)

  const grouped = { ...graph, tasks: graph.tasks.map((task) => (task.id === "catalog" ? { ...task, phase: 2 } : task)) }
  expect(estimateTaskGraphCost(grouped).phase_only_waits).toEqual([])
  expect(estimateTaskGraphCost(grouped).expected_reviewers).toBe(4)
})

test("cost estimates preserve explicit review tiers and tolerate legacy graphs without phases", () => {
  const graph: TaskGraph = {
    tasks: [
      { id: "scaffold", type: "code", title: "Scaffold", outputs: [], review_mode: "gates_only" },
      { id: "api", type: "code", title: "API", outputs: [], review_mode: "full", dependencies: ["scaffold"] },
      { id: "docs", type: "code", title: "Docs", outputs: [], review_mode: "light", dependencies: ["api"] },
    ],
  }
  expect(estimateTaskGraphCost(graph)).toMatchObject({
    expected_workers: 3,
    expected_reviewers: 2,
    projected_dispatches: 5,
    review_tiers: { gates_only: 1, light: 1, full: 1 },
    phase_only_waits: [],
  })
  expect(estimateTaskGraphCost({ tasks: [] })).toMatchObject({
    projected_dispatches: 0,
    phase_only_waits: [],
    warnings: [],
  })
})

test("diagnosing malformed historical cycles terminates without claiming to validate the graph", () => {
  expect(
    estimateTaskGraphCost({
      tasks: [
        { id: "a", type: "code", title: "A", phase: 1, outputs: [], dependencies: ["b"] },
        { id: "b", type: "code", title: "B", phase: 2, outputs: [], dependencies: ["a", "missing"] },
      ],
    }).phase_only_waits,
  ).toEqual([])
})

for (const scenario of [
  { name: "serial phases", phases: [1, 2, 3], dispatched: ["identity"] },
  { name: "independent branches in one phase", phases: [1, 1, 1], dispatched: ["identity", "catalog", "web"] },
]) {
  it.instance(`real scheduler respects ${scenario.name} and keeps dependent integration waiting`, () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const jobs = yield* BackgroundJob.Service
      const execution = createCoordinatorExecution({
        project_directory: instance.directory,
        session_id: "throughput",
        mode: "ensure",
        max_concurrency: 3,
      })
      const graph: TaskGraph = {
        tasks: [
          ...["identity", "catalog", "web"].map((id, index) => ({
            id,
            type: "code",
            title: id,
            phase: scenario.phases[index],
            outputs: [`src/${id}.ts`],
            verification_mode: "executable_check" as const,
            review_mode: "full" as const,
            constraints: { verifiers: [`bun test test/${id}.test.ts`] },
          })),
          {
            id: "integration",
            type: "code",
            title: "Integration",
            phase: 3,
            outputs: ["test/integration.test.ts"],
            dependencies: ["identity", "catalog", "web"],
            verification_mode: "executable_check",
            constraints: { verifiers: ["bun test"] },
          },
        ],
      }
      writeTaskGraph(execution, graph)
      const hash = readTaskGraphSnapshot(execution)?.graph_hash
      yield* runCoordinatorTick(execution, {}, jobs, "throughput-test")
      expect(listCoordinatorDispatchActions(execution).map((action) => action.task_id)).toEqual(scenario.dispatched)
      const runtime = readTaskRuntime(execution, graph)
      expect(runtime.tasks.integration?.state.kind).toBe("waiting")
      expect(scenario.dispatched.every((id) => runtime.tasks[id]?.state.kind === "worker_issued")).toBe(true)
      expect(readTaskGraphSnapshot(execution)?.graph_hash).toBe(hash)
      expect(
        readTaskGraphSnapshot(execution)
          ?.graph.tasks.slice(0, 3)
          .every((task) => task.review_mode === "full"),
      ).toBe(true)
    }),
  )
}

for (const terminal of ["completed", "cancelled"] as const) {
  it.instance(`releases review output protection after ${terminal}`, () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const jobs = yield* BackgroundJob.Service
      const execution = createCoordinatorExecution({
        project_directory: instance.directory,
        session_id: "review-release",
        mode: "ensure",
        max_concurrency: 3,
      })
      const graph: TaskGraph = {
        tasks: [
          { id: "first", type: "code", title: "First", outputs: ["shared.ts"] },
          { id: "next", type: "code", title: "Next", outputs: ["shared.ts"] },
          { id: "dependent", type: "code", title: "Dependent", outputs: ["dependent.ts"], dependencies: ["first"] },
        ],
      }
      writeTaskGraph(execution, graph)
      const runtime = readTaskRuntime(execution, graph)
      const task = runtime.tasks.first!
      issueTaskDispatch(execution.id, "first", task, "worker")
      observeTaskDispatch(task, "production-job", Date.now())
      commitTaskArtifact(task, "production-job")
      issueTaskDispatch(execution.id, "first", task, "reviewer")
      observeTaskDispatch(task, "review-job", Date.now())
      if (terminal === "completed") setTaskCompleted(task)
      if (terminal === "cancelled") setTaskCancelled(task, "test cancellation")
      writeTaskRuntime(execution, runtime)
      yield* runCoordinatorTick(execution, {}, jobs, "review-release")
      const after = readTaskRuntime(execution, graph)
      expect(after.tasks.next!.state.kind).toBe("worker_issued")
      expect(after.tasks.dependent!.state.kind).toBe(terminal === "completed" ? "worker_issued" : "blocked")
    }),
  )
}

for (const mode of ["executable_check", "human_judgment"] as const) {
  it.instance(`dispatch separates runtime evidence from written evidence for ${mode}`, () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const jobs = yield* BackgroundJob.Service
      const execution = createCoordinatorExecution({
        project_directory: instance.directory,
        session_id: "submission-contract",
        mode: "ensure",
        context_protocol: "capsule_v1",
      })
      writeTaskGraph(execution, {
        tasks: [
          {
            id: "item",
            type: "code",
            title: "Item",
            outputs: ["result.txt"],
            verification_mode: mode,
            constraints: { verifiers: ["bun test"] },
          },
        ],
      })
      yield* runCoordinatorTick(execution, {}, jobs, "submission-contract")
      const action = listCoordinatorDispatchActions(execution)[0]!
      expect(action.subagent_type).toBe("worker")
      expect(action.prompt).toContain(
        mode === "human_judgment" ? "必须写人工核对说明" : "验证命令、退出码和输出由系统自动采集",
      )
      if (mode === "executable_check") expect(action.prompt).toContain("完整任务规格或领域规则未要求书面材料时")
    }),
  )
}

it.instance("parallel grouping still serializes shared outputs and honors the configured concurrency", () =>
  Effect.gen(function* () {
    const instance = yield* TestInstance
    const jobs = yield* BackgroundJob.Service
    const execution = createCoordinatorExecution({
      project_directory: instance.directory,
      session_id: "throughput-conflicts",
      mode: "ensure",
      max_concurrency: 2,
    })
    const graph: TaskGraph = {
      tasks: [
        { id: "schema", type: "code", title: "Schema", phase: 1, outputs: ["db/schema/"] },
        { id: "schema-other", type: "code", title: "Other schema", phase: 1, outputs: ["db/schema/orders.ts"] },
        { id: "ui", type: "code", title: "UI", phase: 1, outputs: ["ui/index.ts"] },
        { id: "docs", type: "code", title: "Docs", phase: 1, outputs: ["docs/readme.md"] },
      ],
    }
    writeTaskGraph(execution, graph)
    yield* runCoordinatorTick(execution, {}, jobs, "throughput-conflicts")
    expect(listCoordinatorDispatchActions(execution).map((action) => action.task_id)).toEqual(["schema", "ui"])
    const runtime = readTaskRuntime(execution, graph)
    expect(runtime.tasks["schema-other"]?.state.kind).toBe("waiting")
    expect(runtime.tasks.docs?.state.kind).toBe("waiting")
  }),
)

for (const stage of ["review_ready", "reviewer_issued", "reviewer_running"] as const) {
  for (const outputs of [["db/schema/orders.ts"], ["db/schema/"], ["db/**/*.ts"], ["db/{schema,migrations}/*.ts"]]) {
    it.instance(`protects ${outputs[0]} during ${stage} without blocking independent work`, () =>
      Effect.gen(function* () {
        const instance = yield* TestInstance
        const jobs = yield* BackgroundJob.Service
        const execution = createCoordinatorExecution({
          project_directory: instance.directory,
          session_id: "review-conflicts",
          mode: "ensure",
          max_concurrency: 3,
        })
        const graph: TaskGraph = {
          tasks: [
            { id: "schema", type: "code", title: "Schema", outputs },
            { id: "overlap", type: "code", title: "Other schema", outputs: ["db/schema/orders.ts"] },
            { id: "independent", type: "code", title: "UI", outputs: ["ui/index.ts"] },
            {
              id: "dependent",
              type: "code",
              title: "Integration",
              outputs: ["tests/integration.ts"],
              dependencies: ["schema"],
            },
          ],
        }
        writeTaskGraph(execution, graph)
        const runtime = readTaskRuntime(execution, graph)
        const task = runtime.tasks.schema!
        issueTaskDispatch(execution.id, "schema", task, "worker")
        observeTaskDispatch(task, "production-job", Date.now())
        commitTaskArtifact(task, "production-job")
        if (stage !== "review_ready") issueTaskDispatch(execution.id, "schema", task, "reviewer")
        if (stage === "reviewer_running") observeTaskDispatch(task, "review-job", Date.now())
        writeTaskRuntime(execution, runtime)
        yield* runCoordinatorTick(execution, {}, jobs, "review-conflicts")
        const dispatched = listCoordinatorDispatchActions(execution)
        expect(
          dispatched.filter((action) => action.subagent_type === "worker").map((action) => action.task_id),
        ).toEqual(["independent"])
        const after = readTaskRuntime(execution, graph)
        expect(after.tasks.overlap!.state.kind).toBe("waiting")
        expect(after.tasks.dependent!.state.kind).toBe("waiting")
        expect(after.tasks.schema!.state.kind).toBe(stage === "review_ready" ? "reviewer_issued" : stage)
      }),
    )
  }
}
