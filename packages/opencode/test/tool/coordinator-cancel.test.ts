import { expect } from "bun:test"
import { Deferred, Effect, Fiber } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { AppNodeBuilderV1 } from "@/effect/app-node-builder-v1"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { BackgroundJob } from "@/background/job"
import { InstanceState } from "@/effect/instance-state"
import { Question } from "@/question"
import { SessionID } from "@/session/schema"
import { Session } from "@/session/session"
import { cancelCoordinatorBackgroundJobs, stopCoordinatorExecution } from "@/tool/coordinator-cancel"
import { cancelCoordinatorExecution, createCoordinatorExecution, getCoordinatorExecution, withCoordinatorProcessLock } from "@/tool/coordinator-state"
import { testEffect } from "../lib/effect"

const it = testEffect(AppNodeBuilderV1.build(LayerNode.group([BackgroundJob.node, Question.node, Session.node, SessionProjector.node])))

it.instance("cancel persists the stopped intake status while retaining already completed children", () =>
  Effect.gen(function* () {
    const background = yield* BackgroundJob.Service
    const sessions = yield* Session.Service
    const directory = (yield* InstanceState.context).directory
    const execution = createCoordinatorExecution({ project_directory: directory, session_id: "root", mode: "ensure" })
    const metadata = { staticWorkflow: { executionID: execution.id, role: "intake" } }
    const intake = yield* sessions.create({ agent: "intake", metadata })
    const completed = yield* sessions.create({ agent: "intake", metadata })
    yield* background.start({ id: intake.id, type: "task", metadata: { coordinator_execution: execution.id, sessionId: intake.id }, run: Effect.never })
    yield* background.start({ id: completed.id, type: "task", metadata: { coordinator_execution: execution.id, sessionId: completed.id }, run: Effect.succeed("done") })
    yield* background.wait({ id: completed.id })
    yield* stopCoordinatorExecution(execution, background)
    expect((yield* sessions.get(intake.id)).metadata?.staticWorkflow).toMatchObject({ status: "cancelled", finishedAt: expect.any(Number) })
    expect((yield* sessions.get(completed.id)).metadata?.staticWorkflow).toEqual(metadata.staticWorkflow)
  }),
)

it.instance("stop waits for in-flight registration but releases the execution lock before job cleanup", () =>
  Effect.gen(function* () {
    const background = yield* BackgroundJob.Service
    const directory = (yield* InstanceState.context).directory
    const execution = createCoordinatorExecution({ project_directory: directory, session_id: "root", mode: "ensure" })
    const admitted = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const stopping = yield* Deferred.make<void>()
    const cleaned = yield* Deferred.make<void>()
    const launch = yield* Effect.gen(function* () {
      yield* Deferred.succeed(admitted, undefined)
      yield* Deferred.await(release)
      return yield* background.start({
        id: "late-planning-child", type: "task", metadata: { coordinator_execution: execution.id },
        run: Effect.never.pipe(Effect.ensuring(
          Deferred.succeed(cleaned, undefined).pipe(withCoordinatorProcessLock(execution)),
        )),
      })
    }).pipe(withCoordinatorProcessLock(execution), Effect.forkScoped)
    yield* Deferred.await(admitted)
    const stop = yield* Deferred.succeed(stopping, undefined).pipe(
      Effect.andThen(stopCoordinatorExecution(execution, background)), Effect.forkScoped,
    )
    yield* Deferred.await(stopping)
    expect(getCoordinatorExecution(directory, execution.id)?.status).toBe("active")
    yield* Deferred.succeed(release, undefined)
    const job = yield* Fiber.join(launch)
    expect((yield* Fiber.join(stop)).ok).toBe(true)
    yield* Deferred.await(cleaned)
    expect((yield* background.get(job.id))?.status).toBe("cancelled")
    expect(getCoordinatorExecution(directory, execution.id)?.status).toBe("cancelled")
  }),
)

it.instance("stopping planning cancels its coordinator and waiting question without touching another execution", () =>
  Effect.gen(function* () {
    const background = yield* BackgroundJob.Service
    const questions = yield* Question.Service
    const directory = (yield* InstanceState.context).directory
    const execution = createCoordinatorExecution({ project_directory: directory, session_id: "root", mode: "ensure" })
    const asked = yield* Deferred.make<void>()
    const cleaned = yield* Deferred.make<void>()
    const coordinator = yield* background.start({
      id: "coordinator", type: "task", metadata: { coordinator_execution: execution.id },
      run: questions.askDetailed({
        sessionID: SessionID.make("ses_original"),
        questions: [{ header: "Rules", question: "Confirm rules?", options: [{ label: "Yes", description: "Use rules" }] }],
        onAsked: () => Deferred.succeed(asked, undefined).pipe(Effect.asVoid),
      }).pipe(Effect.as("answered"), Effect.ensuring(Deferred.succeed(cleaned, undefined))),
    })
    const intake = yield* background.start({ id: "intake", type: "task", metadata: { coordinator_execution: execution.id }, run: Effect.never })
    const other = yield* background.start({ id: "other", type: "task", metadata: { coordinator_execution: "another" }, run: Effect.never })
    yield* Deferred.await(asked)
    yield* cancelCoordinatorBackgroundJobs(execution, background)
    expect((yield* background.get(coordinator.id))?.status).toBe("running")
    expect((yield* questions.list()).length).toBe(1)

    expect(cancelCoordinatorExecution(execution).status).toBe("cancelled")
    yield* cancelCoordinatorBackgroundJobs(execution, background)
    yield* Deferred.await(cleaned)
    expect(getCoordinatorExecution(directory, execution.id)?.status).toBe("cancelled")
    expect((yield* background.get(coordinator.id))?.status).toBe("cancelled")
    expect((yield* background.get(intake.id))?.status).toBe("cancelled")
    expect((yield* background.get(other.id))?.status).toBe("running")
    expect(yield* questions.list()).toEqual([])
    yield* cancelCoordinatorBackgroundJobs(execution, background)
    expect((yield* background.get(coordinator.id))?.cancellationSource).toBe("user")
  }),
)
