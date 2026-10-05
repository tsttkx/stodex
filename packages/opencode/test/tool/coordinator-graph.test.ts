import { expect } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { Effect, Exit } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Agent } from "@/agent/agent"
import { BackgroundJob } from "@/background/job"
import { MessageID, SessionID } from "@/session/schema"
import { CoordinatorGraphTool, runCoordinatorTick } from "@/tool/coordinator"
import { createCoordinatorExecution, listCoordinatorOutbox, publishTaskGraph, readTaskGraphSnapshot, type TaskGraph } from "@/tool/coordinator-state"
import { Truncate } from "@/tool/truncate"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([Agent.node, Truncate.node, BackgroundJob.node])))

for (const name of ["relative-plan.json", "..literal-plan.json"]) {
  it.instance(`publishes the instance-local graph source ${name}`, () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const sessionID = SessionID.make("ses_graph_relative")
      const execution = createCoordinatorExecution({
        project_directory: instance.directory,
        session_id: sessionID,
        mode: "ensure",
        start_paused: true,
      })
      const graph: TaskGraph = { tasks: [{ id: "task", type: "lesson", title: "Task", outputs: [] }] }
      fs.writeFileSync(path.join(instance.directory, name), JSON.stringify(graph))
      const tool = yield* CoordinatorGraphTool
      const definition = yield* tool.init()
      const result = yield* definition.execute(
        { source: name.startsWith("..") ? path.join(instance.directory, name) : name, expected_revision: 0 },
        {
          sessionID,
          messageID: MessageID.ascending(),
          agent: "general",
          abort: new AbortController().signal,
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      )
      expect(result.metadata.revision).toBe(1)
      expect(readTaskGraphSnapshot(execution)?.graph).toEqual(graph)
      const jobs = yield* BackgroundJob.Service
      expect(yield* jobs.list()).toEqual([])
      expect(execution.status).toBe("paused")
    }),
  )
}

for (const scope of ["outside", "another-execution"]) {
  it.instance(`rejects a graph source from ${scope}`, () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const sessionID = SessionID.make("ses_graph_boundary")
      const execution = createCoordinatorExecution({
        project_directory: instance.directory,
        session_id: sessionID,
        mode: "ensure",
        start_paused: true,
      })
      const other = createCoordinatorExecution({
        project_directory: instance.directory,
        session_id: "ses_graph_other",
        mode: "ensure",
        start_paused: true,
      })
      const file = path.join(other.directory, "plan", "task-graph.draft.json")
      fs.writeFileSync(file, JSON.stringify({ tasks: [{ id: "task", type: "lesson", title: "Task", outputs: [] }] }))
      const tool = yield* CoordinatorGraphTool
      const definition = yield* tool.init()
      const result = yield* definition
        .execute(
          {
            source: scope === "outside" ? path.resolve(import.meta.dir, "coordinator-graph.test.ts") : file,
            expected_revision: 0,
          },
          {
            sessionID,
            messageID: MessageID.ascending(),
            agent: "general",
            abort: new AbortController().signal,
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        )
        .pipe(Effect.exit)
      expect(Exit.isFailure(result)).toBe(true)
      expect(String(result)).toContain("Graph source must be inside the project")
      expect(readTaskGraphSnapshot(execution)).toBeNull()
      expect(readTaskGraphSnapshot(other)).toBeNull()
    }),
  )
}

it.instance("publish reports phase-only waiting and review tiers without rewriting the approved graph", () => Effect.gen(function* () {
  const instance = yield* TestInstance
  const sessionID = SessionID.make("ses_graph_throughput")
  const execution = createCoordinatorExecution({ project_directory: instance.directory, session_id: sessionID, mode: "ensure", start_paused: true })
  const tool = yield* CoordinatorGraphTool
  const definition = yield* tool.init()
  const graph: TaskGraph = { tasks: [
    { id: "identity", type: "code", title: "Identity", phase: 1, outputs: [], review_mode: "full" },
    { id: "catalog", type: "code", title: "Catalog", phase: 2, outputs: [], review_mode: "light" },
  ] }
  const file = path.join(execution.directory, "plan", "task-graph.draft.json")
  fs.writeFileSync(file, JSON.stringify(graph))
  const result = yield* definition.execute({ source: file, expected_revision: 0 }, {
    sessionID, messageID: MessageID.ascending(), agent: "general", abort: new AbortController().signal,
    messages: [], metadata: () => Effect.void, ask: () => Effect.void,
  })
  expect(result.output).toContain("review_tiers: gates_only=0, light=1, full=1")
  expect(result.output).toContain("phase_only_wait: catalog waits for identity")
  expect(result.output).toContain("不要为减少派发数合并成长任务")
  expect(readTaskGraphSnapshot(execution)?.graph).toEqual(graph)
  expect(readTaskGraphSnapshot(execution)?.revision).toBe(1)
  expect(execution.status).toBe("paused")
  const jobs = yield* BackgroundJob.Service
  expect(yield* jobs.list()).toEqual([])
}))

it.instance("canonical graph edits survive inspection and publish through the real tool with revision CAS", () => Effect.gen(function* () {
  const instance = yield* TestInstance
  const sessionID = SessionID.make("ses_graph_publish")
  const execution = createCoordinatorExecution({ project_directory: instance.directory, session_id: sessionID, mode: "ensure", start_paused: true })
  const tool = yield* CoordinatorGraphTool
  const definition = yield* tool.init()
  const context = { sessionID, messageID: MessageID.ascending(), agent: "general", abort: new AbortController().signal,
    messages: [], metadata: () => Effect.void, ask: () => Effect.void }
  const file = path.join(execution.directory, "plan", "task-graph.json")
  const initial: TaskGraph = { tasks: [{ id: "task", type: "code", title: "Initial", outputs: [], verification_mode: "executable_check", constraints: { verifiers: ["bun test"] } }] }
  publishTaskGraph(execution, initial, 0, "user")
  const edited = JSON.stringify({ tasks: [{ ...initial.tasks[0], title: "Architect revised", constraints: { verifiers: ["bun test --coverage"] } }] }, null, 4)
  fs.writeFileSync(file, edited)
  const inspection = yield* definition.execute({}, context)
  expect(inspection.metadata.revision).toBe(1)
  expect(fs.readFileSync(file, "utf8")).toBe(edited)
  expect(listCoordinatorOutbox(execution).filter((item) => item.kind === "notify_main")).toHaveLength(1)
  const published = yield* definition.execute({ source: file, expected_revision: 1 }, context)
  expect(published.metadata.revision).toBe(2)
  expect(readTaskGraphSnapshot(execution)?.graph.tasks[0]).toMatchObject({ title: "Architect revised", constraints: { verifiers: ["bun test --coverage"] } })
  fs.writeFileSync(file, edited.replace("Architect revised", "Still editing"))
  const conflict = yield* definition.execute({ source: file, expected_revision: 1 }, context).pipe(Effect.exit)
  expect(Exit.isFailure(conflict)).toBe(true)
  expect(readTaskGraphSnapshot(execution)?.revision).toBe(2)
  expect(fs.readFileSync(file, "utf8")).toContain("Still editing")
  const notifications = listCoordinatorOutbox(execution).filter((item) => item.kind === "notify_main")
  expect(notifications).toHaveLength(2)
  expect(notifications.map((item) => item.payload)).toMatchObject([
    { notification_id: `${execution.id}:blueprint:published:1` },
    { notification_id: `${execution.id}:blueprint:published:2` },
  ])
}))

it.instance("inspection cannot implicitly publish a draft that fails user verification gates", () => Effect.gen(function* () {
  const instance = yield* TestInstance
  const sessionID = SessionID.make("ses_graph_draft")
  const execution = createCoordinatorExecution({ project_directory: instance.directory, session_id: sessionID, mode: "ensure", start_paused: true })
  const tool = yield* CoordinatorGraphTool
  const definition = yield* tool.init()
  const context = { sessionID, messageID: MessageID.ascending(), agent: "general", abort: new AbortController().signal,
    messages: [], metadata: () => Effect.void, ask: () => Effect.void }
  const file = path.join(execution.directory, "plan", "task-graph.json")
  const draft = JSON.stringify({ tasks: [{ id: "task", type: "code", title: "Needs verifier", outputs: [], verification_mode: "executable_check" }] })
  fs.writeFileSync(file, draft)
  expect((yield* definition.execute({}, context)).metadata.revision).toBe(0)
  expect(readTaskGraphSnapshot(execution)).toBeNull()
  const jobs = yield* BackgroundJob.Service
  const tick = yield* runCoordinatorTick(execution, {}, jobs, "draft-inspection")
  expect(tick.output).toContain("尚无正式发布")
  expect(yield* jobs.list()).toEqual([])
  expect(readTaskGraphSnapshot(execution)).toBeNull()
  const rejected = yield* definition.execute({ source: file, expected_revision: 0 }, context).pipe(Effect.exit)
  expect(Exit.isFailure(rejected)).toBe(true)
  expect(String(rejected)).toContain("constraints.verifiers")
  expect(readTaskGraphSnapshot(execution)).toBeNull()
  expect(fs.readFileSync(file, "utf8")).toBe(draft)
  expect(listCoordinatorOutbox(execution).filter((item) => item.kind === "notify_main")).toHaveLength(0)
  const valid = JSON.parse(draft)
  valid.tasks[0].constraints = { verifiers: ["bun test"] }
  fs.writeFileSync(file, JSON.stringify(valid))
  expect((yield* definition.execute({ source: file, expected_revision: 0 }, context)).metadata.revision).toBe(1)
  expect(listCoordinatorOutbox(execution).filter((item) => item.kind === "notify_main")).toHaveLength(1)
}))
