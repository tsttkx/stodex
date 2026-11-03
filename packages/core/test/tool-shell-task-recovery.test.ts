import { describe, expect, test } from "bun:test"
import path from "node:path"
import { DateTime, Effect } from "effect"
import { Model } from "@stodex-ai/schema/model"
import { Project } from "@stodex-ai/schema/project"
import { Provider } from "@stodex-ai/schema/provider"
import { BackgroundJob } from "../src/background-job"
import { Database } from "../src/database/database"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { EventV2 } from "../src/event"
import { EventTable } from "../src/event/sql"
import { Global } from "../src/global"
import { ProjectTable } from "../src/project/sql"
import { AbsolutePath } from "../src/schema"
import { SessionBackgroundTask } from "../src/session/background-task"
import { SessionEvent } from "../src/session/event"
import { SessionInput } from "../src/session/input"
import { SessionMessage } from "../src/session/message"
import { Prompt } from "../src/session/prompt"
import { SessionProjector } from "../src/session/projector"
import { SessionSchema } from "../src/session/schema"
import { SessionMessageTable, SessionTable } from "../src/session/sql"
import { TaskOutputTool } from "../src/tool/task-output"
import { TaskStopTool } from "../src/tool/task-stop"
import { ToolRegistry } from "../src/tool/registry"
import { ToolOutputStore } from "../src/tool-output-store"
import { tmpdir } from "./fixture/tmpdir"
import { settleTool, toolIdentity } from "./lib/tool"

function fixture(directory: string) {
  const sessionID = SessionSchema.ID.create()
  const assistantMessageID = SessionMessage.ID.create()
  const taskID = "job_shell_recovery"
  const toolCallID = "start-shell"
  const layer = AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      EventV2.node,
      SessionProjector.node,
      BackgroundJob.node,
      ToolRegistry.node,
      ToolOutputStore.node,
      TaskOutputTool.node,
      TaskStopTool.node,
    ]),
    [
      [Database.node, Database.layerFromPath(path.join(directory, "recovery.sqlite"))],
      [Global.node, Global.layerWith({ data: directory, config: path.join(directory, "config") })],
      [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
    ],
  )
  const services = Effect.gen(function* () {
    const database = yield* Database.Service
    const events = yield* EventV2.Service
    const jobs = yield* BackgroundJob.Service
    const registry = yield* ToolRegistry.Service
    const outputStore = yield* ToolOutputStore.Service
    return { db: database.db, events, jobs, registry, outputStore }
  })
  const run = <A>(body: (ctx: Effect.Success<typeof services>) => Effect.Effect<A, unknown>) =>
    services.pipe(Effect.flatMap(body), Effect.provide(layer), Effect.scoped, Effect.runPromise)
  const call = (registry: ToolRegistry.Interface, name = "TaskOutput", owner = sessionID, block = true) =>
    settleTool(registry, {
      sessionID: owner,
      ...toolIdentity,
      call: {
        type: "tool-call",
        id: "observe-shell",
        name,
        input: { task_id: taskID, ...(name === "TaskOutput" ? { block, timeout: 600000 } : {}) },
      },
    })
  const seed = (
    status?: "completed" | "error" | "cancelled",
    options: { tool?: string; trusted?: boolean; wrongCall?: boolean; outside?: boolean } = {},
  ) =>
    run((ctx) =>
      Effect.gen(function* () {
        yield* ctx.db
          .insert(ProjectTable)
          .values({ id: Project.ID.global, worktree: AbsolutePath.make(directory), sandboxes: [] })
          .run()
        yield* ctx.db
          .insert(SessionTable)
          .values({
            id: sessionID,
            project_id: Project.ID.global,
            slug: "shell",
            directory,
            title: "Shell",
            version: "test",
          })
          .run()
        const base = { sessionID, assistantMessageID, timestamp: DateTime.makeUnsafe(1) }
        yield* ctx.events.publish(SessionEvent.Step.Started, {
          ...base,
          agent: "general",
          model: { id: Model.ID.make("fixture"), providerID: Provider.ID.make("test") },
        })
        yield* ctx.events.publish(SessionEvent.Tool.Called, {
          ...base,
          callID: toolCallID,
          tool: options.tool ?? "bash",
          input: { command: "echo recovery", description: "Shell recovery" },
          provider: { executed: false },
        })
        const output = yield* ctx.outputStore.persist({ sessionID, toolCallID, content: "saved shell output\n" })
        yield* ctx.events.publish(SessionEvent.Tool.Success, {
          ...base,
          callID: toolCallID,
          structured: {
            task_id: taskID,
            outputFile: options.outside ? path.join(directory, "outside.txt") : output.filepath,
          },
          content: [],
          provider: { executed: false },
        })
        if (status)
          yield* SessionInput.admit(ctx.db, ctx.events, {
            id: SessionMessage.ID.make(`msg_task_notification_${taskID}`),
            sessionID,
            delivery: "steer",
            prompt: Prompt.make({ text: `<task-notification><status>${status}</status></task-notification>` }),
            ...(options.trusted === false
              ? {}
              : {
                  provenance: SessionBackgroundTask.provenance(
                    {
                      id: taskID,
                      type: "bash",
                      status,
                      started_at: 1,
                      output: "saved terminal preview",
                      exitCode: status === "completed" ? 0 : 7,
                      ...(status === "error" ? { error: "shell failed" } : {}),
                    },
                    options.wrongCall ? "wrong-call" : toolCallID,
                  ),
                }),
          })
        yield* ctx.jobs.start({ id: taskID, type: "bash", metadata: { sessionID }, run: Effect.succeed("old process") })
        yield* ctx.jobs.wait({ id: taskID })
        return ctx.jobs
      }),
    )
  return { run, call, seed, sessionID, taskID }
}

describe("saved shell task observation after owner restart", () => {
  test.each([true, false])(
    "orphan block=%s returns saved output immediately without fabricating completion",
    async (block) => {
      await using temp = await tmpdir()
      const env = fixture(temp.path)
      const previous = await env.seed()
      await env.run((ctx) =>
        Effect.gen(function* () {
          expect(ctx.jobs).not.toBe(previous)
          expect(yield* ctx.jobs.list()).toEqual([])
          const before = yield* ctx.db.select().from(EventTable).all()
          const result = yield* env.call(ctx.registry, "TaskOutput", env.sessionID, block)
          expect(result.output?.structured).toMatchObject({
            retrieval_status: "not_ready",
            task: {
              task_id: env.taskID,
              status: "unavailable",
              output: "saved shell output\n",
              exitCode: null,
              error: expect.stringContaining("No live execution owner"),
            },
          })
          const stop = yield* env.call(ctx.registry, "TaskStop")
          expect(stop.result).toEqual({ type: "error", value: expect.stringContaining("No process was stopped") })
          expect(yield* ctx.jobs.list()).toEqual([])
          expect(yield* ctx.db.select().from(EventTable).all()).toEqual(before)
        }),
      )
    },
    10000,
  )

  test.each(["completed", "error", "cancelled"] as const)(
    "recovers durable %s even before its notification is promoted",
    async (status) => {
      await using temp = await tmpdir()
      const env = fixture(temp.path)
      await env.seed(status)
      await env.run((ctx) =>
        Effect.gen(function* () {
          const result = yield* env.call(ctx.registry)
          expect(result.output?.structured).toMatchObject({
            retrieval_status: "success",
            task: {
              status: status === "error" ? "failed" : status === "cancelled" ? "killed" : "completed",
              exitCode: status === "completed" ? 0 : 7,
              output: "saved shell output\n",
            },
          })
          expect((yield* env.call(ctx.registry, "TaskStop")).output?.structured).toEqual({
            task_id: env.taskID,
            stopped: false,
          })
        }),
      )
    },
  )

  test.each([{ trusted: false }, { wrongCall: true }])(
    "notification text or mismatched provenance cannot invent completion: %j",
    async (options) => {
      await using temp = await tmpdir()
      const env = fixture(temp.path)
      await env.seed("completed", options)
      await env.run((ctx) =>
        Effect.gen(function* () {
          expect((yield* env.call(ctx.registry)).output?.structured).toMatchObject({
            retrieval_status: "not_ready",
            task: { status: "unavailable", exitCode: null },
          })
        }),
      )
    },
  )

  test("a different session cannot read or stop the saved task", async () => {
    await using temp = await tmpdir()
    const env = fixture(temp.path)
    await env.seed("completed")
    await env.run((ctx) =>
      Effect.gen(function* () {
        for (const name of ["TaskOutput", "TaskStop"])
          expect((yield* env.call(ctx.registry, name, SessionSchema.ID.create())).result).toEqual({
            type: "error",
            value: `Unknown task: ${env.taskID}`,
          })
      }),
    )
  })

  test("a different tool cannot manufacture a shell receipt", async () => {
    await using temp = await tmpdir()
    const env = fixture(temp.path)
    await env.seed("completed", { tool: "echo" })
    await env.run((ctx) =>
      Effect.gen(function* () {
        expect((yield* env.call(ctx.registry)).result).toEqual({ type: "error", value: `Unknown task: ${env.taskID}` })
      }),
    )
  })

  test("saved paths stay inside managed output storage", async () => {
    await using temp = await tmpdir()
    const env = fixture(temp.path)
    await env.seed(undefined, { outside: true })
    await env.run((ctx) =>
      Effect.gen(function* () {
        expect((yield* env.call(ctx.registry)).result).toEqual({
          type: "error",
          value: expect.stringContaining("outside managed tool storage"),
        })
      }),
    )
  })

  test("durable observation survives cleared projection and expired output files", async () => {
    await using temp = await tmpdir()
    const env = fixture(temp.path)
    await env.seed("completed")
    await env.run((ctx) =>
      Effect.gen(function* () {
        const saved = yield* SessionBackgroundTask.get(ctx.db, env.sessionID, env.taskID)
        if (!saved?.outputFile) return yield* Effect.die("Missing fixture output")
        yield* Effect.promise(() => Bun.file(saved.outputFile!).delete())
        yield* ctx.db.delete(SessionMessageTable).run()
        expect((yield* env.call(ctx.registry)).output?.structured).toMatchObject({
          retrieval_status: "success",
          task: { status: "completed", exitCode: 0, output: "saved terminal preview" },
        })
      }),
    )
  })
})
