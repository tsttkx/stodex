export * as BackgroundJob from "./background-job"

import { Cause, Clock, Context, Deferred, Effect, Exit, Fiber, Layer, Scope, SynchronizedRef } from "effect"
import { Identifier } from "./id/id"
import { makeGlobalNode } from "./effect/app-node"

export type Status = "running" | "completed" | "error" | "cancelled"

export type Info = {
  id: string
  type: string
  title?: string
  status: Status
  started_at: number
  completed_at?: number
  output?: string
  exitCode?: number
  error?: string
  cancellationSource?: "agent" | "user"
  metadata?: Record<string, unknown>
  settlement?: {
    state: "pending" | "failed"
    /** The reconciled outcome; delivery can remain pending after work is terminal. */
    chosenStatus: Exclude<Status, "running">
    error?: string
  }
}

export type Settlement = {
  /** Reconciles the local candidate with durable ownership; success is cached. */
  resolve?: (candidate: Readonly<Info>) => Effect.Effect<Readonly<Info>, unknown>
  /** Also runs after failed resolution; successful cleanup is not repeated. */
  cleanup?: (chosen: Readonly<Info>) => Effect.Effect<void, unknown>
  /** Runs after terminal status is published. Retries deliver the same result, never new work. */
  persist: (chosen: Readonly<Info>) => Effect.Effect<void, unknown>
}

type SettlementState = {
  handlers?: Settlement
  chosen?: Info
  observed: Deferred.Deferred<Info>
  processing: boolean
  resolved: boolean
  closed: boolean
  cancelled: boolean
  cleaned: boolean
  error?: string
}

type Active = {
  info: Info
  done: Deferred.Deferred<Info>
  scope: Scope.Closeable
  token: object
  pending: number
  next: number
  output?: { sequence: number; text: string; exitCode?: number; failed?: boolean; outputFile?: string }
  tail: Deferred.Deferred<void>
  promoted: Deferred.Deferred<Info>
  onPromote?: Effect.Effect<void>
  onCancel?: Effect.Effect<void>
  onComplete?: (info: Info) => Effect.Effect<void>
  settlement?: SettlementState
}

type State = {
  jobs: SynchronizedRef.SynchronizedRef<Map<string, Active>>
  scope: Scope.Scope
}

type FinishResult = {
  info?: Info
  done?: Deferred.Deferred<Info>
  scope?: Scope.Closeable
  onCancel?: Effect.Effect<void>
  onComplete?: (info: Info) => Effect.Effect<void>
  settlement?: { token: object; observed: Deferred.Deferred<Info> }
  guarded?: boolean
}

type PromoteResult = {
  info?: Info
  promoted?: Deferred.Deferred<Info>
  onPromote?: Effect.Effect<void>
}

type StartResult = { info: Info } | { info: Info; scope: Scope.Closeable; token: object }

type ExtendResult =
  | { extended: false }
  | {
      extended: true
      previous: Deferred.Deferred<void>
      scope: Scope.Closeable
      tail: Deferred.Deferred<void>
      token: object
      sequence: number
      guarded: boolean
    }

export type StartInput = {
  id?: string
  type: string
  title?: string
  metadata?: Record<string, unknown>
  onPromote?: Effect.Effect<void>
  onCancel?: Effect.Effect<void>
  onComplete?: (info: Info) => Effect.Effect<void>
  /** Durable task reconciliation and required cleanup precede terminal status; delivery follows it. */
  settlement?: Settlement
  run: Effect.Effect<Result, unknown>
}

/** Process completion retains its exit status independently of successful output collection. */
export type Result = string | { output: string; exitCode?: number; failed?: boolean; outputFile?: string }

export type ExtendInput = {
  id: string
  run: Effect.Effect<Result, unknown>
}

export type WaitInput = {
  id: string
  timeout?: number
}

export type WaitResult = {
  info?: Info
  timedOut: boolean
  settlementError?: string
}

export interface Interface {
  readonly list: () => Effect.Effect<Info[]>
  readonly get: (id: string) => Effect.Effect<Info | undefined>
  readonly updateMetadata: (id: string, metadata: Readonly<Record<string, unknown>>) => Effect.Effect<Info | undefined>
  readonly start: (input: StartInput) => Effect.Effect<Info>
  readonly extend: (input: ExtendInput) => Effect.Effect<boolean>
  readonly wait: (input: WaitInput) => Effect.Effect<WaitResult>
  readonly waitForPromotion: (id: string) => Effect.Effect<Info>
  readonly promote: (id: string) => Effect.Effect<Info | undefined>
  readonly cancel: (id: string, source?: "agent" | "user") => Effect.Effect<Info | undefined>
  /** Retries settlement of the same chosen result without restarting work. */
  readonly retrySettlement: (id: string) => Effect.Effect<Info | undefined>
  readonly forget: (id: string) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/BackgroundJob") {}

function snapshot(job: Active): Info {
  return {
    ...job.info,
    ...(job.info.metadata ? { metadata: { ...job.info.metadata } } : {}),
    ...(job.settlement?.chosen
      ? {
          settlement: {
            state: job.settlement.error === undefined ? "pending" as const : "failed" as const,
            chosenStatus: job.settlement.chosen.status as Exclude<Status, "running">,
            ...(job.settlement.error === undefined ? {} : { error: job.settlement.error }),
          },
        }
      : {}),
  }
}

function errorText(error: unknown) {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * Makes one scoped, process-local registry. Entries are intentionally not
 * durable: process restart or owner-scope closure loses status and interrupts
 * live work. Persisted observation, restart recovery, and remote workers need a
 * separate durable ownership slice rather than pretending this registry has
 * those semantics.
 */
export const make = Effect.gen(function* () {
  const state: State = {
    jobs: yield* SynchronizedRef.make(new Map()),
    scope: yield* Scope.Scope,
  }

  const commitSettlement = Effect.fn("BackgroundJob.commitSettlement")(function* (id: string, token: object) {
    const job = (yield* SynchronizedRef.get(state.jobs)).get(id)
    const settlement = job?.settlement
    if (!job || job.token !== token || !settlement?.chosen || !settlement.handlers || !settlement.processing) return
    const candidate = settlement.chosen
    const handlers = settlement.handlers
    const mark = (stage: "closed" | "cancelled" | "cleaned") => SynchronizedRef.update(state.jobs, (jobs) => {
      const current = jobs.get(id)
      if (current?.token !== token || current.settlement?.observed !== settlement.observed) return jobs
      return new Map(jobs).set(id, { ...current, settlement: { ...current.settlement, [stage]: true } })
    })
    const resolution = yield* Effect.gen(function* () {
      if (state.scope.state._tag === "Closed")
        return yield* Effect.fail(new Error("BackgroundJob owner scope closed before settlement completed"))
      const chosen = !settlement.resolved && handlers.resolve
        ? yield* handlers.resolve({ ...candidate })
        : candidate
      if (chosen.id !== id || !["completed", "error", "cancelled"].includes(chosen.status))
        return yield* Effect.fail(new Error("Settlement must preserve the task ID and resolve a terminal result"))
      yield* SynchronizedRef.update(state.jobs, (jobs) => {
        const current = jobs.get(id)
        if (current?.token !== token || current.settlement?.observed !== settlement.observed) return jobs
        return new Map(jobs).set(id, { ...current, settlement: { ...current.settlement, chosen: { ...chosen }, resolved: true } })
      })
      return chosen
    }).pipe(Effect.interruptible, Effect.exit)
    const chosen = Exit.isSuccess(resolution) ? resolution.value : candidate
    // Failed reconciliation must not prevent cancellation from reaching actual work.
    const cleanup = yield* Effect.gen(function* () {
      if (state.scope.state._tag === "Closed")
        return yield* Effect.fail(new Error("BackgroundJob owner scope closed before settlement completed"))
      if (!settlement.closed) {
        yield* Scope.close(job.scope, Exit.void)
        yield* mark("closed")
      }
      if (!settlement.cancelled) {
        if (chosen.status === "cancelled" && job.onCancel) yield* job.onCancel
        yield* mark("cancelled")
      }
      if (!settlement.cleaned) {
        if (handlers.cleanup) yield* handlers.cleanup({ ...chosen })
        yield* mark("cleaned")
      }
    }).pipe(Effect.interruptible, Effect.exit)
    if (Exit.isSuccess(resolution) && Exit.isSuccess(cleanup)) {
      // CCB LocalAgentTask completes before enqueueAgentNotification. Keep the
      // durable winner and required cleanup, but do not report delivery as work.
      const terminal = yield* SynchronizedRef.modify(state.jobs, (jobs): readonly [FinishResult, Map<string, Active>] => {
        const current = jobs.get(id)
        if (current?.token !== token || current.settlement?.observed !== settlement.observed) return [{}, jobs]
        const next = { ...current, info: { ...chosen, metadata: current.info.metadata }, onCancel: undefined }
        return [{ info: snapshot(next), done: current.done }, new Map(jobs).set(id, next)]
      })
      if (terminal.info && terminal.done) yield* Deferred.succeed(terminal.done, terminal.info)
    }
    const exit = Exit.isFailure(resolution) ? resolution : Exit.isFailure(cleanup) ? cleanup
      : yield* Effect.suspend(() => handlers.persist({ ...chosen })).pipe(Effect.interruptible, Effect.exit)
    const result = yield* SynchronizedRef.modify(state.jobs, (jobs): readonly [FinishResult, Map<string, Active>] => {
      const current = jobs.get(id)
      if (current?.token !== token || current.settlement?.observed !== settlement.observed) return [{}, jobs]
      if (Exit.isFailure(exit)) {
        const next = {
          ...current,
          settlement: { ...current.settlement, processing: false, error: state.scope.state._tag === "Closed"
            ? "BackgroundJob owner scope closed before settlement completed"
            : errorText(Cause.squash(exit.cause)) },
        }
        return [{ info: snapshot(next), settlement: { token, observed: settlement.observed } }, new Map(jobs).set(id, next)]
      }
      const next = {
        ...current,
        info: { ...chosen, metadata: current.info.metadata },
        onCancel: undefined,
        onComplete: undefined,
        // Keep the identity marker while releasing callbacks and the chosen copy.
        settlement: { ...current.settlement, handlers: undefined, chosen: undefined, processing: false },
      }
      return [{ info: snapshot(next), done: current.done, onComplete: current.onComplete,
        settlement: { token, observed: settlement.observed } }, new Map(jobs).set(id, next)]
    })
    if (result.info && result.done) yield* Deferred.succeed(result.done, result.info)
    if (result.info && result.settlement) yield* Deferred.succeed(result.settlement.observed, result.info)
    if (result.info && result.onComplete)
      yield* result.onComplete(result.info).pipe(Effect.ignore, Effect.forkIn(state.scope))
  }, Effect.uninterruptible)

  const launchSettlement = (id: string, token: object) => Effect.suspend(() =>
    state.scope.state._tag === "Closed"
      ? commitSettlement(id, token)
      : commitSettlement(id, token).pipe(Effect.forkIn(state.scope), Effect.asVoid),
  )

  const settle = Effect.fn("BackgroundJob.settle")(function* (
    id: string,
    token: object,
    sequence: number,
    exit: Exit.Exit<Result, unknown>,
  ) {
    const completed_at = yield* Clock.currentTimeMillis
    const result = yield* SynchronizedRef.modify(state.jobs, (jobs): readonly [FinishResult, Map<string, Active>] => {
      const job = jobs.get(id)
      if (!job) return [{}, jobs]
      if (job.token !== token) return [{}, jobs]
      if (job.info.status !== "running") return [{ info: snapshot(job) }, jobs]
      if (job.settlement?.chosen) return [{ info: snapshot(job) }, jobs]
      const pending = job.pending - 1
      const output =
        Exit.isSuccess(exit) && (!job.output || sequence > job.output.sequence)
          ? {
              sequence,
              ...(typeof exit.value === "string" ? { text: exit.value } : { ...exit.value, text: exit.value.output }),
            }
          : job.output
      if (Exit.isSuccess(exit) && output?.failed !== true && pending > 0) {
        return [{}, new Map(jobs).set(id, { ...job, pending, output })]
      }
      const status: Exclude<Status, "running"> =
        output?.failed === true
          ? "error"
          : Exit.isSuccess(exit)
            ? "completed"
            : Cause.hasInterruptsOnly(exit.cause)
              ? "cancelled"
              : "error"
      const next = {
        ...job,
        onPromote: undefined,
        onCancel: undefined,
        onComplete: undefined,
        pending: 0,
        output,
        info: {
          ...job.info,
          status,
          completed_at,
          ...(output ? { output: output.text } : {}),
          ...(output?.exitCode === undefined ? {} : { exitCode: output.exitCode }),
          ...(output?.outputFile ? { metadata: { ...job.info.metadata, outputFile: output.outputFile } } : {}),
          ...(output?.failed
            ? {
                error:
                  output.exitCode === undefined
                    ? "Task returned an error"
                    : `Command failed with exit code ${output.exitCode}`,
              }
            : {}),
          ...(Exit.isFailure(exit) ? { error: errorText(Cause.squash(exit.cause)) } : {}),
        },
      }
      if (job.settlement) {
        const sealed = {
          ...job,
          onPromote: undefined,
          pending: 0,
          output,
          settlement: { ...job.settlement, chosen: next.info, processing: true },
        }
        return [{ info: snapshot(sealed), settlement: { token, observed: job.settlement.observed } }, new Map(jobs).set(id, sealed)]
      }
      return [
        { info: snapshot(next), done: job.done, scope: job.scope, onComplete: job.onComplete },
        new Map(jobs).set(id, next),
      ]
    })
    if (result.settlement) {
      // This finalizer must outlive the job fiber whose scope it closes.
      yield* launchSettlement(id, result.settlement.token)
      return result.info
    }
    if (result.info && result.done) yield* Deferred.succeed(result.done, result.info).pipe(Effect.ignore)
    if (result.info && result.onComplete)
      yield* result.onComplete(result.info).pipe(Effect.ignore, Effect.forkIn(state.scope))
    if (result.scope) {
      yield* Scope.close(result.scope, Exit.void).pipe(Effect.forkIn(state.scope, { startImmediately: true }))
    }
    return result.info
  })

  const fork = Effect.fn("BackgroundJob.fork")(function* (
    scope: Scope.Scope,
    id: string,
    token: object,
    sequence: number,
    run: Effect.Effect<Result, unknown>,
    guarded = false,
  ) {
    if (guarded) return yield* run.pipe(
      // onExit also runs when the owning scope interrupts the worker. A regular
      // error handler can be skipped by that interruption before claiming a result.
      Effect.onExit((exit) => settle(id, token, sequence, exit)),
      Effect.exit,
      Effect.asVoid,
      Effect.forkIn(scope, { startImmediately: true }),
    )
    return yield* run.pipe(
      Effect.matchCauseEffect({
        onSuccess: (output) => settle(id, token, sequence, Exit.succeed(output)),
        onFailure: (cause) => settle(id, token, sequence, Exit.failCause(cause)),
      }),
      Effect.asVoid,
      Effect.forkIn(scope, { startImmediately: true }),
    )
  })

  const list: Interface["list"] = Effect.fn("BackgroundJob.list")(function* () {
    return Array.from((yield* SynchronizedRef.get(state.jobs)).values())
      .map(snapshot)
      .toSorted((a, b) => a.started_at - b.started_at)
  })

  const get: Interface["get"] = Effect.fn("BackgroundJob.get")(function* (id) {
    const job = (yield* SynchronizedRef.get(state.jobs)).get(id)
    if (!job) return
    return snapshot(job)
  })

  const updateMetadata: Interface["updateMetadata"] = Effect.fn("BackgroundJob.updateMetadata")(
    function* (id, metadata) {
      return yield* SynchronizedRef.modify(state.jobs, (jobs): readonly [Info | undefined, Map<string, Active>] => {
        const job = jobs.get(id)
        if (!job) return [undefined, jobs]
        const next = {
          ...job,
          info: {
            ...job.info,
            metadata: { ...job.info.metadata, ...metadata },
          },
        }
        return [snapshot(next), new Map(jobs).set(id, next)]
      })
    },
  )

  const start: Interface["start"] = Effect.fn("BackgroundJob.start")(function* (input) {
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const id = input.id ?? Identifier.ascending("job")
        const started_at = yield* Clock.currentTimeMillis
        const done = yield* Deferred.make<Info>()
        const promoted = yield* Deferred.make<Info>()
        const tail = yield* Deferred.make<void>()
        const observed = input.settlement ? yield* Deferred.make<Info>() : undefined
        const result = yield* SynchronizedRef.modifyEffect(
          state.jobs,
          Effect.fnUntraced(function* (jobs) {
            const existing = jobs.get(id)
            if (existing?.info.status === "running" || existing?.settlement) {
              return [{ info: snapshot(existing) }, jobs] as readonly [StartResult, Map<string, Active>]
            }
            const scope = yield* Scope.fork(state.scope, "parallel")
            const token = {}
            const job = {
              info: {
                id,
                type: input.type,
                title: input.title,
                status: "running" as const,
                started_at,
                metadata: input.metadata,
              },
              done,
              scope,
              token,
              pending: 1,
              next: 1,
              tail,
              promoted,
              onPromote: input.onPromote,
              onCancel: input.onCancel,
              onComplete: input.onComplete,
              ...(input.settlement && observed ? {
                settlement: { handlers: input.settlement, observed, processing: false, resolved: false, closed: false, cancelled: false, cleaned: false },
              } : {}),
            }
            return [{ info: snapshot(job), scope, token }, new Map(jobs).set(id, job)] as readonly [
              StartResult,
              Map<string, Active>,
            ]
          }),
        )
        if ("scope" in result)
          yield* fork(
            result.scope,
            id,
            result.token,
            0,
            restore(input.run).pipe(Effect.ensuring(Deferred.succeed(tail, undefined))),
            input.settlement !== undefined,
          )
        return result.info
      }),
    )
  })

  const extend: Interface["extend"] = Effect.fn("BackgroundJob.extend")(function* (input) {
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const tail = yield* Deferred.make<void>()
        const result = yield* SynchronizedRef.modify(
          state.jobs,
          (jobs): readonly [ExtendResult, Map<string, Active>] => {
            const job = jobs.get(input.id)
            if (!job || job.info.status !== "running" || job.settlement?.chosen) return [{ extended: false }, jobs]
            return [
              { extended: true, previous: job.tail, scope: job.scope, tail, token: job.token, sequence: job.next, guarded: job.settlement !== undefined },
              new Map(jobs).set(input.id, {
                ...job,
                pending: job.pending + 1,
                next: job.next + 1,
                tail,
              }),
            ]
          },
        )
        if (!result.extended) return false
        yield* fork(
          result.scope,
          input.id,
          result.token,
          result.sequence,
          Deferred.await(result.previous).pipe(
            Effect.andThen(restore(input.run)),
            Effect.ensuring(Deferred.succeed(result.tail, undefined)),
          ),
          result.guarded,
        )
        return true
      }),
    )
  })

  const wait: Interface["wait"] = Effect.fn("BackgroundJob.wait")(function* (input) {
    const job = (yield* SynchronizedRef.get(state.jobs)).get(input.id)
    if (!job) return { timedOut: false }
    const result = (info: Info | undefined, timedOut: boolean): WaitResult => ({
      info,
      timedOut,
      ...(info?.settlement?.state === "failed" ? { settlementError: info.settlement.error } : {}),
    })
    if (job.info.status !== "running") return result(snapshot(job), false)
    if (job.settlement?.error !== undefined) return result(snapshot(job), false)
    const done = job.settlement
      ? Effect.raceFirst(Deferred.await(job.done), Deferred.await(job.settlement.observed))
      : Deferred.await(job.done)
    if (input.timeout === undefined) return result(yield* done, false)
    if (input.timeout <= 0) return { info: snapshot(job), timedOut: true }
    const info = yield* done.pipe(Effect.timeoutOption(input.timeout))
    if (info._tag === "Some") return result(info.value, false)
    return result(yield* get(input.id), true)
  })

  const waitForPromotion: Interface["waitForPromotion"] = Effect.fn("BackgroundJob.waitForPromotion")(function* (id) {
    const job = (yield* SynchronizedRef.get(state.jobs)).get(id)
    if (!job || job.info.status !== "running") return yield* Effect.never
    if (job.info.metadata?.background === true) return snapshot(job)
    return yield* Deferred.await(job.promoted)
  })

  const promote: Interface["promote"] = Effect.fn("BackgroundJob.promote")(function* (id) {
    const result = yield* SynchronizedRef.modifyEffect(
      state.jobs,
      Effect.fnUntraced(function* (jobs) {
        const job = jobs.get(id)
        if (
          !job ||
          job.info.status !== "running" ||
          job.settlement?.chosen ||
          job.info.metadata?.foregroundOnly === true
        ) return [{}, jobs] as readonly [PromoteResult, Map<string, Active>]
        if (job.info.metadata?.background === true)
          return [{ info: snapshot(job) }, jobs] as readonly [PromoteResult, Map<string, Active>]
        const next = {
          ...job,
          onPromote: undefined,
          info: {
            ...job.info,
            metadata: { ...job.info.metadata, background: true },
          },
        }
        return [
          { info: snapshot(next), onPromote: job.onPromote, promoted: job.promoted },
          new Map(jobs).set(id, next),
        ] as readonly [PromoteResult, Map<string, Active>]
      }),
    )
    if (result.info && result.promoted) yield* Deferred.succeed(result.promoted, result.info).pipe(Effect.ignore)
    if (result.onPromote) yield* result.onPromote.pipe(Effect.ignore)
    return result.info
  })

  const cancelSettlement = Effect.fn("BackgroundJob.cancelSettlement")((id: string, source: "agent" | "user") =>
    Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
      const completed_at = yield* Clock.currentTimeMillis
      const result = yield* SynchronizedRef.modify(state.jobs, (jobs): readonly [FinishResult, Map<string, Active>] => {
        const job = jobs.get(id)
        if (!job) return [{}, jobs]
        if (!job.settlement || job.info.status !== "running" || job.settlement.chosen)
          return [{ info: snapshot(job) }, jobs]
        const next = {
          ...job,
          onPromote: undefined,
          pending: 0,
          settlement: { ...job.settlement, processing: true, chosen: {
            ...job.info,
            status: "cancelled" as const,
            cancellationSource: source,
            completed_at,
            ...(job.output ? { output: job.output.text } : {}),
          } },
        }
        return [{ info: snapshot(next), done: job.done, settlement: { token: job.token, observed: job.settlement.observed } }, new Map(jobs).set(id, next)]
      })
      if (!result.settlement) return result.info
      yield* launchSettlement(id, result.settlement.token)
      return yield* restore(result.done
        ? Effect.raceFirst(Deferred.await(result.done), Deferred.await(result.settlement.observed))
        : Deferred.await(result.settlement.observed))
    })),
  )

  const retrySettlement: Interface["retrySettlement"] = Effect.fn("BackgroundJob.retrySettlement")((id) =>
    Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
      const observed = yield* Deferred.make<Info>()
      const result = yield* SynchronizedRef.modify(state.jobs, (jobs): readonly [FinishResult, Map<string, Active>] => {
        const job = jobs.get(id)
        if (!job) return [{}, jobs]
        if (!job.settlement?.chosen || state.scope.state._tag === "Closed") return [{ info: snapshot(job) }, jobs]
        if (job.settlement.processing)
          return [{ settlement: { token: job.token, observed: job.settlement.observed } }, jobs]
        const next = {
          ...job,
          settlement: { ...job.settlement, observed, processing: true, error: undefined },
        }
        return [{ guarded: true, settlement: { token: job.token, observed } }, new Map(jobs).set(id, next)]
      })
      if (!result.settlement) return result.info
      if (result.guarded) yield* launchSettlement(id, result.settlement.token)
      return yield* restore(Deferred.await(result.settlement.observed))
    })),
  )

  const cancel: Interface["cancel"] = Effect.fn("BackgroundJob.cancel")((id, source = "user") =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const completed_at = yield* Clock.currentTimeMillis
        const result = yield* SynchronizedRef.modify(
          state.jobs,
          (jobs): readonly [FinishResult, Map<string, Active>] => {
            const job = jobs.get(id)
            if (!job) return [{}, jobs]
            if (job.settlement) return [{ guarded: true }, jobs]
            if (job.info.status !== "running") return [{ info: snapshot(job) }, jobs]
            const next = {
              ...job,
              onPromote: undefined,
              onCancel: undefined,
              pending: 0,
              info: {
                ...job.info,
                status: "cancelled" as const,
                cancellationSource: source,
                completed_at,
              },
            }
            next.onComplete = undefined
            return [
              {
                info: snapshot(next),
                done: job.done,
                scope: job.scope,
                onCancel: job.onCancel,
                onComplete: job.onComplete,
              },
              new Map(jobs).set(id, next),
            ]
          },
        )
        if (result.guarded) return yield* restore(cancelSettlement(id, source))
        if (result.info && result.done) yield* Deferred.succeed(result.done, result.info).pipe(Effect.ignore)
        if (!result.scope) return result.info
        const cleanup = yield* Effect.gen(function* () {
          if (result.scope) yield* Scope.close(result.scope, Exit.void)
          if (result.onCancel) yield* result.onCancel
          if (result.info && result.onComplete)
            yield* result.onComplete(result.info).pipe(Effect.ignore, Effect.forkIn(state.scope))
        }).pipe(restore, Effect.forkIn(state.scope))
        yield* restore(Fiber.join(cleanup))
        return result.info
      }),
    ),
  )

  const forget: Interface["forget"] = (id) =>
    SynchronizedRef.update(state.jobs, (jobs) => {
      if (!jobs.has(id) || jobs.get(id)?.info.status === "running" || jobs.get(id)?.settlement) return jobs
      const next = new Map(jobs)
      next.delete(id)
      return next
    })
  return Service.of({ list, get, updateMetadata, start, extend, wait, waitForPromotion, promote, cancel, retrySettlement, forget })
})

const layer = Layer.effect(Service, make)

export const node = makeGlobalNode({ service: Service, layer, deps: [] })
