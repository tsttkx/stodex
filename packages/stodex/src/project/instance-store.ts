import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { makeGlobalNode, Node } from "@stodex-ai/core/effect/app-node"
import { GlobalBus } from "@/bus/global"
import { serviceUse } from "@stodex-ai/core/effect/service-use"
import { WorkspaceContext } from "@/control-plane/workspace-context"
import { InstanceRef } from "@/effect/instance-ref"
import { disposeInstance as runDisposers } from "@/effect/instance-registry"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { Context, Deferred, Duration, Effect, Exit, Layer, Scope, Semaphore } from "effect"
import { type InstanceContext } from "./instance-context"
import type { ProjectV2 } from "@stodex-ai/core/project"
import { InstanceBootstrap } from "./bootstrap-service"
import * as Project from "./project"

export interface LoadInput {
  directory: string
  worktree?: string
  project?: Project.Info
}

export interface Interface {
  readonly load: (input: LoadInput) => Effect.Effect<InstanceContext>
  readonly placement: (input: LoadInput, options?: { bootstrap: false }) => Effect.Effect<InstanceContext>
  readonly configured: (input: LoadInput) => Effect.Effect<InstanceContext>
  readonly takeStartupPlacement: (directory: string) => Effect.Effect<ProjectV2.Resolved | undefined>
  readonly reload: (input: LoadInput) => Effect.Effect<InstanceContext>
  readonly dispose: (ctx: InstanceContext) => Effect.Effect<void>
  readonly disposeDirectory: (directory: string) => Effect.Effect<void>
  readonly disposeAll: (options?: { afterConfigChange?: boolean }) => Effect.Effect<void>
  readonly provide: <A, E, R>(input: LoadInput, effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/InstanceStore") {}

export const use = serviceUse(Service)

interface Entry {
  readonly deferred: Deferred.Deferred<InstanceContext>
  readonly placement: Deferred.Deferred<InstanceContext>
  readonly configured: Deferred.Deferred<InstanceContext>
  claimed?: boolean
}

const layer: Layer.Layer<Service, never, Project.Service | InstanceBootstrap.Service> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const project = yield* Project.Service
    const bootstrap = yield* InstanceBootstrap.Service
    const scope = yield* Scope.Scope
    const cache = new Map<string, Entry>()

    const resolvePlacement = (input: LoadInput): Effect.Effect<InstanceContext> =>
      input.project && input.worktree
        ? Effect.succeed({ directory: input.directory, worktree: input.worktree, project: input.project })
        : project.fromDirectory(input.directory).pipe(
            Effect.map((result) => ({
              directory: input.directory,
              worktree: result.sandbox,
              project: result.project,
              resolved: result.resolved,
            })),
          )

    const boot = (input: LoadInput & { directory: string }, entry: Entry) =>
      Effect.gen(function* () {
        const ctx = yield* resolvePlacement(input)
        // Core-backed compatibility routes only need the resolved placement.
        // Legacy consumers still await `deferred`, after plugin config hooks and init.
        yield* Deferred.succeed(entry.placement, ctx)
        yield* bootstrap.run.pipe(
          Effect.provideService(InstanceRef, ctx),
          Effect.provideService(InstanceBootstrap.ConfigurationReady, Deferred.succeed(entry.configured, ctx).pipe(Effect.asVoid)),
        )
        return ctx
      }).pipe(Effect.withSpan("InstanceStore.boot"))

    const removeEntry = (directory: string, entry: Entry) =>
      Effect.sync(() => {
        if (cache.get(directory) !== entry) return false
        cache.delete(directory)
        return true
      })

    const completeLoad = (directory: string, entry: Entry, work: Effect.Effect<InstanceContext>) =>
      // Reload cleanup and boot must both settle the deferred, including interruption,
      // 否则 disposeAll 的 Deferred.await 会对着一个永不完成的句柄死等。
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const exit = yield* Effect.exit(restore(work))
          if (Exit.isFailure(exit)) yield* removeEntry(directory, entry)
          // Project resolution and reload cleanup can fail before placement is ready.
          yield* Deferred.done(entry.placement, exit).pipe(Effect.asVoid)
          yield* Deferred.done(entry.configured, exit).pipe(Effect.asVoid)
          yield* Deferred.done(entry.deferred, exit).pipe(Effect.asVoid)
        }),
      )

    const emitDisposed = (input: { directory: string; project?: string }) =>
      Effect.sync(() =>
        GlobalBus.emit("event", {
          directory: input.directory,
          project: input.project,
          workspace: WorkspaceContext.workspaceID,
          payload: {
            type: "server.instance.disposed",
            properties: {
              directory: input.directory,
            },
          },
        }),
      )

    const disposeContext = Effect.fn("InstanceStore.disposeContext")(function* (ctx: InstanceContext) {
      yield* Effect.logInfo("disposing instance", { directory: ctx.directory })
      yield* Effect.promise(() => runDisposers(ctx.directory))
      yield* emitDisposed({ directory: ctx.directory, project: ctx.project.id })
    })

    const disposeEntry = Effect.fnUntraced(function* (directory: string, entry: Entry, ctx: InstanceContext) {
      if (cache.get(directory) !== entry) return false
      yield* disposeContext(ctx)
      if (cache.get(directory) !== entry) return false
      cache.delete(directory)
      return true
    })

    const load = (input: LoadInput, ready: "deferred" | "placement" | "configured" = "deferred"): Effect.Effect<InstanceContext> => {
      const directory = FSUtil.resolve(input.directory)
      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const existing = cache.get(directory)
          if (existing) {
            return yield* restore(Deferred.await(existing[ready]))
          }

          const entry: Entry = {
            deferred: Deferred.makeUnsafe<InstanceContext>(),
            placement: Deferred.makeUnsafe<InstanceContext>(),
            configured: Deferred.makeUnsafe<InstanceContext>(),
          }
          cache.set(directory, entry)
          yield* Effect.gen(function* () {
            yield* Effect.logInfo("creating instance", { directory: directory })
            yield* completeLoad(directory, entry, boot({ ...input, directory }, entry))
          }).pipe(Effect.forkIn(scope, { startImmediately: true }))
          return yield* restore(Deferred.await(entry[ready]))
        }),
      ).pipe(Effect.withSpan("InstanceStore.load"))
    }

    const reload = (input: LoadInput): Effect.Effect<InstanceContext> => {
      const directory = FSUtil.resolve(input.directory)
      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const previous = cache.get(directory)
          const entry: Entry = {
            deferred: Deferred.makeUnsafe<InstanceContext>(),
            placement: Deferred.makeUnsafe<InstanceContext>(),
            configured: Deferred.makeUnsafe<InstanceContext>(),
          }
          cache.set(directory, entry)
          yield* completeLoad(
            directory,
            entry,
            Effect.gen(function* () {
              yield* Effect.logInfo("reloading instance", { directory: directory })
              if (previous) {
                yield* Deferred.await(previous.deferred).pipe(Effect.ignoreCause)
                yield* Effect.promise(() => runDisposers(directory))
                yield* emitDisposed({ directory, project: input.project?.id })
              }
              return yield* boot({ ...input, directory }, entry)
            }),
          ).pipe(Effect.forkIn(scope, { startImmediately: true }))
          return yield* restore(Deferred.await(entry.deferred))
        }),
      ).pipe(Effect.withSpan("InstanceStore.reload"))
    }

    const dispose = Effect.fn("InstanceStore.dispose")(function* (ctx: InstanceContext) {
      const entry = cache.get(ctx.directory)
      if (!entry) return yield* disposeContext(ctx)

      const exit = yield* Deferred.await(entry.deferred).pipe(Effect.exit)
      if (Exit.isFailure(exit)) return yield* removeEntry(ctx.directory, entry).pipe(Effect.asVoid)
      if (exit.value !== ctx) return
      yield* disposeEntry(ctx.directory, entry, ctx).pipe(Effect.asVoid)
    })

    const disposeDirectory = Effect.fn("InstanceStore.disposeDirectory")(function* (input: string) {
      const directory = FSUtil.resolve(input)
      const entry = cache.get(directory)
      if (!entry) return
      const exit = yield* Deferred.await(entry.deferred).pipe(Effect.exit)
      if (Exit.isFailure(exit)) return yield* removeEntry(directory, entry).pipe(Effect.asVoid)
      yield* disposeEntry(directory, entry, exit.value).pipe(Effect.asVoid)
    })

    const disposeAllOnce = Effect.fnUntraced(function* () {
      yield* Effect.logInfo("disposing all instances")
      yield* Effect.forEach(
        [...cache.entries()],
        (item) =>
          Effect.gen(function* () {
            const exit = yield* Deferred.await(item[1].deferred).pipe(Effect.exit)
            if (Exit.isFailure(exit)) {
              yield* Effect.logWarning("instance dispose failed", { key: item[0], cause: exit.cause })
              yield* removeEntry(item[0], item[1])
              return
            }
            yield* disposeEntry(item[0], item[1], exit.value)
          }),
        { discard: true },
      )
    })

    const withDisposal = (yield* Semaphore.make(1)).withPermit
    const pass = withDisposal(disposeAllOnce())
    const cachedDisposeAll = yield* Effect.cachedWithTTL(pass, Duration.zero)
    const disposeAll = Effect.fn("InstanceStore.disposeAll")(function* (options?: { afterConfigChange?: boolean }) {
      // A previous pass may already have visited a project that reopened before this write.
      return yield* options?.afterConfigChange ? pass : cachedDisposeAll
    })

    const provide = <A, E, R>(input: LoadInput, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      load(input).pipe(Effect.flatMap((ctx) => effect.pipe(Effect.provideService(InstanceRef, ctx))))

    const takeStartupPlacement = Effect.fn("InstanceStore.takeStartupPlacement")(function* (input: string) {
      const directory = FSUtil.resolve(input)
      const entry = cache.get(directory)
      // A standalone Core request must not start legacy hooks. A later Location
      // generation must resolve again, even while the legacy instance survives.
      if (!entry || entry.claimed || (yield* Deferred.isDone(entry.deferred))) return
      const ctx = yield* Deferred.await(entry.placement)
      if (yield* Deferred.isDone(entry.deferred)) return
      if (cache.get(directory) !== entry || entry.claimed || ctx.directory !== directory || !ctx.resolved) return
      entry.claimed = true
      return ctx.resolved
    })

    yield* Effect.addFinalizer(() => disposeAll().pipe(Effect.ignore))

    return Service.of({
      load,
      placement: (input, options) => {
        if (!options) return load(input, "placement")
        // Inspecting a plugin must not start it or leave a pending startup
        // that blocks the next install/uninstall when instances are disposed.
        return Effect.suspend(() => {
          const directory = FSUtil.resolve(input.directory)
          const entry = cache.get(directory)
          return entry ? Deferred.await(entry.placement) : resolvePlacement({ ...input, directory })
        })
      },
      configured: (input) => load(input, "configured"),
      takeStartupPlacement,
      reload,
      dispose,
      disposeDirectory,
      disposeAll,
      provide,
    })
  }),
)

export const bootstrapNode = LayerNode.unbound(InstanceBootstrap.Service, Node.tags.values.global)

export const node = makeGlobalNode({
  service: Service,
  layer: layer,
  deps: [Project.node, bootstrapNode],
})

export * as InstanceStore from "./instance-store"
