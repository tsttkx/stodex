export * as Watcher from "./watcher"

// @ts-ignore
import { createWrapper } from "@parcel/watcher/wrapper"
import type ParcelWatcher from "@parcel/watcher"
import { makeLocationNode } from "../effect/app-node"
import { Cause, Context, Effect, Layer } from "effect"
import { FileSystemWatcher } from "@opencode-ai/schema/filesystem-watcher"
import path from "path"
import { Config } from "../config"
import { EventV2 } from "../event"
import { Flag } from "../flag/flag"
import { FSUtil } from "../fs-util"
import { Git } from "../git"
import { Hook } from "../hook"
import { Location } from "../location"
import { SessionSchema } from "../session/schema"
import { SessionEnvironment } from "../session/environment"
import { lazy } from "../util/lazy"
import { Ignore } from "./ignore"
import { Protected } from "./protected"

declare const OPENCODE_LIBC: string | undefined

const SUBSCRIBE_TIMEOUT_MS = 10_000
type ParcelUpdate = Parameters<ParcelWatcher.SubscribeCallback>[1][number]

export const Event = FileSystemWatcher.Event

const watcher = lazy((): typeof import("@parcel/watcher") | undefined => {
  try {
    const libc = typeof OPENCODE_LIBC === "undefined" ? undefined : OPENCODE_LIBC
    const binding = require(
      `@parcel/watcher-${process.platform}-${process.arch}${process.platform === "linux" ? `-${libc || "glibc"}` : ""}`,
    )
    return createWrapper(binding) as typeof import("@parcel/watcher")
  } catch {
    return
  }
})

function getBackend() {
  if (process.platform === "win32") return "windows"
  if (process.platform === "darwin") return "fs-events"
  if (process.platform === "linux") return "inotify"
}

function protecteds(dir: string) {
  return Protected.paths().filter((item) => {
    const relative = path.relative(dir, item)
    return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
  })
}

export const hasNativeBinding = () => !!watcher()

export interface Interface {
  readonly initialize: (input: {
    readonly sessionID: SessionSchema.ID
    readonly cwd: string
  }) => Effect.Effect<void>
  readonly cwdChanged: (input: {
    readonly sessionID: SessionSchema.ID
    readonly oldCwd: string
    readonly newCwd: string
  }) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/FileWatcher") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const disabled = yield* Flag.OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER
    const backend = disabled ? undefined : getBackend()
    const location = yield* Location.Service
    if (!disabled && !backend) {
      yield* Effect.logError("watcher backend not supported", {
        directory: location.directory,
        platform: process.platform,
      })
    }

    const w = backend ? watcher() : undefined

    if (w && backend)
      yield* Effect.logInfo("watcher backend", { directory: location.directory, platform: process.platform, backend })
    const events = yield* EventV2.Service
    const fs = yield* FSUtil.Service
    const git = yield* Git.Service
    const configService = yield* Config.Service
    const hooks = yield* Hook.Service
    const sessionEnvironment = yield* SessionEnvironment.Service
    const context = yield* Effect.context()
    const runFork = Effect.runForkWith(context)
    const subscriptions: ParcelWatcher.AsyncSubscription[] = []
    yield* Effect.addFinalizer(() =>
      Effect.promise(() => Promise.allSettled(subscriptions.map((subscription) => subscription.unsubscribe()))),
    )

    const callback: ParcelWatcher.SubscribeCallback = (_error, updates) => {
      for (const update of updates) {
        if (update.type === "create") runFork(events.publish(Event.Updated, { file: update.path, event: "add" }))
        if (update.type === "update") runFork(events.publish(Event.Updated, { file: update.path, event: "change" }))
        if (update.type === "delete") runFork(events.publish(Event.Updated, { file: update.path, event: "unlink" }))
      }
    }

    const configEntries = yield* configService.entries()
    const hookContexts = new Map<
      SessionSchema.ID,
      { readonly cwd: string; readonly staticPatterns: Set<string>; readonly dynamicPatterns: Set<string> }
    >()
    const hookSubscriptions = new Map<string, ParcelWatcher.AsyncSubscription>()
    const configuredHookPatterns = (entries: ReadonlyArray<Config.Entry>) =>
      entries.flatMap((entry) =>
        entry.type === "document"
          ? (entry.info.hooks?.FileChanged ?? []).flatMap((matcher) =>
              (matcher.matcher ?? "")
                .split("|")
                .map((value) => value.trim())
                .filter(Boolean),
            )
          : [],
      )
    const hasEnvironmentHooks = (entries: ReadonlyArray<Config.Entry>) =>
      entries.some(
        (entry) =>
          entry.type === "document" &&
          ((entry.info.hooks?.CwdChanged?.length ?? 0) > 0 || (entry.info.hooks?.FileChanged?.length ?? 0) > 0),
      )
    const hookPaths = (hookContext: {
      readonly staticPatterns: Set<string>
      readonly dynamicPatterns: Set<string>
    }) => [...hookContext.staticPatterns, ...hookContext.dynamicPatterns]
    const hookPathMatches = (
      hookContext: {
        readonly cwd: string
        readonly staticPatterns: Set<string>
        readonly dynamicPatterns: Set<string>
      },
      file: string,
    ) => {
      const normalizedFile = path.normalize(file)
      return hookPaths(hookContext).some((pattern) => {
        const normalizedPattern = path.normalize(path.isAbsolute(pattern) ? pattern : path.join(hookContext.cwd, pattern))
        if (normalizedFile === normalizedPattern || normalizedFile.startsWith(`${normalizedPattern}${path.sep}`)) return true
        return fs.globMatch(normalizedPattern.replaceAll("\\", "/"), normalizedFile.replaceAll("\\", "/"))
      })
    }
    const hookRoot = (cwd: string, pattern: string) => {
      const absolute = path.normalize(path.isAbsolute(pattern) ? pattern : path.join(cwd, pattern))
      const wildcard = absolute.search(/[*?[{]/)
      if (wildcard < 0) return path.dirname(absolute)
      const before = absolute.slice(0, wildcard)
      const separator = Math.max(before.lastIndexOf("/"), before.lastIndexOf("\\"))
      if (separator < 0) return cwd
      return before.slice(0, separator) || path.parse(absolute).root
    }
    const subscribeHookRoot = Effect.fnUntraced(function* (root: string) {
      if (!w || !backend) return
      if (hookSubscriptions.has(root)) return
      const pending = w.subscribe(root, hookCallback, { ignore: [], backend })
      yield* Effect.promise(() => pending).pipe(
        Effect.tap((subscription) =>
          Effect.sync(() => {
            hookSubscriptions.set(root, subscription)
            subscriptions.push(subscription)
          }),
        ),
        Effect.timeout(SUBSCRIBE_TIMEOUT_MS),
        Effect.catchCause((cause) => {
          pending.then((subscription) => subscription.unsubscribe()).catch(() => {})
          return Effect.logError("failed to subscribe FileChanged hook path", { root, cause: Cause.pretty(cause) })
        }),
      )
    })
    const refreshHookSubscriptions = Effect.fnUntraced(function* () {
      const roots = new Set(
        [...hookContexts.values()].flatMap((hookContext) =>
          hookPaths(hookContext).map((pattern) => hookRoot(hookContext.cwd, pattern)),
        ),
      )
      yield* Effect.forEach(
        [...hookSubscriptions.entries()].filter(([root]) => !roots.has(root)),
        ([root, subscription]) =>
          Effect.promise(() => subscription.unsubscribe()).pipe(
            Effect.ignore,
            Effect.andThen(Effect.sync(() => hookSubscriptions.delete(root))),
          ),
        { concurrency: "unbounded", discard: true },
      )
      yield* Effect.forEach([...roots], subscribeHookRoot, { concurrency: "unbounded", discard: true })
    })
    const updateDynamicHookPaths = Effect.fnUntraced(function* (
      sessionID: SessionSchema.ID,
      paths: ReadonlyArray<string>,
    ) {
      const hookContext = hookContexts.get(sessionID)
      if (!hookContext) return
      hookContext.dynamicPatterns.clear()
      for (const item of paths) hookContext.dynamicPatterns.add(path.normalize(item))
      yield* refreshHookSubscriptions()
    })
    const runFileChangedHook = Effect.fnUntraced(function* (update: ParcelUpdate) {
      const fileChanged = hooks.fileChanged
      if (fileChanged === undefined) return
      yield* Effect.forEach(
        [...hookContexts.entries()].filter(([, hookContext]) => hookPathMatches(hookContext, update.path)),
        ([sessionID]) =>
          Effect.gen(function* () {
            const result = yield* fileChanged({
              sessionID,
              filePath: update.path,
              event: update.type === "create" ? "add" : update.type === "delete" ? "unlink" : "change",
            })
            if (result.executions.length > 0) yield* sessionEnvironment.invalidate(sessionID)
            if (result.watchPaths.length > 0) yield* updateDynamicHookPaths(sessionID, result.watchPaths)
            for (const message of result.systemMessages) yield* Effect.logInfo("FileChanged hook message", { message })
            for (const execution of result.executions) {
              if (execution.outcome === "success") continue
              yield* Effect.logWarning("FileChanged hook failed", {
                file: update.path,
                message: execution.blockingError ?? execution.stderr,
              })
            }
          }),
        { concurrency: "unbounded", discard: true },
      )
    })
    const hookCallback: ParcelWatcher.SubscribeCallback = (_error, updates) => {
      for (const update of updates) runFork(runFileChangedHook(update).pipe(Effect.catchCause((cause) => Effect.logError("FileChanged hook execution failed", { cause: Cause.pretty(cause) }))))
    }

    const initialize = Effect.fn("Watcher.initialize")(function* (input: {
      readonly sessionID: SessionSchema.ID
      readonly cwd: string
    }) {
      if (hookContexts.has(input.sessionID)) return
      const currentEntries = yield* configService.entries()
      if (!hasEnvironmentHooks(currentEntries)) return
      hookContexts.set(input.sessionID, {
        cwd: input.cwd,
        staticPatterns: new Set(configuredHookPatterns(currentEntries)),
        dynamicPatterns: new Set(),
      })
      yield* refreshHookSubscriptions()
    })

    const cwdChanged = Effect.fn("Watcher.cwdChanged")(function* (input: {
      readonly sessionID: SessionSchema.ID
      readonly oldCwd: string
      readonly newCwd: string
    }) {
      if (input.oldCwd === input.newCwd || hooks.cwdChanged === undefined) return
      const currentEntries = yield* configService.entries()
      if (!hasEnvironmentHooks(currentEntries)) return

      hookContexts.set(input.sessionID, {
        cwd: input.newCwd,
        staticPatterns: new Set(configuredHookPatterns(currentEntries)),
        dynamicPatterns: hookContexts.get(input.sessionID)?.dynamicPatterns ?? new Set(),
      })
      yield* sessionEnvironment.clearCwdFiles(input.sessionID)
      const result = yield* hooks
        .cwdChanged({ sessionID: input.sessionID, oldCwd: input.oldCwd, newCwd: input.newCwd })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logError("CwdChanged hook execution failed", { cause: Cause.pretty(cause) }).pipe(
              Effect.as({ executions: [], watchPaths: [], systemMessages: [] }),
            ),
          ),
        )
      if (result.executions.length > 0) yield* sessionEnvironment.invalidate(input.sessionID)
      yield* updateDynamicHookPaths(input.sessionID, result.watchPaths)
      for (const message of result.systemMessages) yield* Effect.logInfo("CwdChanged hook message", { message })
      for (const execution of result.executions) {
        if (execution.outcome === "success") continue
        yield* Effect.logWarning("CwdChanged hook failed", {
          message: execution.blockingError ?? execution.stderr,
        })
      }
    })

    const subscribe = (directory: string, ignore: string[]) => {
      if (!w || !backend) return Effect.void
      const pending = w.subscribe(directory, callback, { ignore, backend })
      return Effect.promise(() => pending).pipe(
        Effect.tap((subscription) => Effect.sync(() => subscriptions.push(subscription))),
        Effect.timeout(SUBSCRIBE_TIMEOUT_MS),
        Effect.catchCause((cause) => {
          pending.then((subscription) => subscription.unsubscribe()).catch(() => {})
          return Effect.logError("failed to subscribe", { directory, cause: Cause.pretty(cause) })
        }),
      )
    }

    const config = configEntries
      .filter((entry): entry is Config.Document => entry.type === "document")
      .flatMap((item) => item.info.watcher?.ignore ?? [])
    if (w && backend && location.vcs && (yield* Flag.OPENCODE_EXPERIMENTAL_FILEWATCHER)) {
      yield* Effect.forkScoped(
        subscribe(location.directory, [...Ignore.PATTERNS, ...config, ...protecteds(location.directory)]),
      )
    }

    if (w && backend && location.vcs?.type === "git") {
      const resolved = (yield* git.repo.discover(location.directory))?.gitDirectory
      const vcs = resolved ? yield* fs.realPath(resolved).pipe(Effect.catch(() => Effect.succeed(resolved))) : undefined
      if (vcs && !config.includes(".git") && !config.includes(vcs) && (!resolved || !config.includes(resolved))) {
        const ignore = (yield* fs.readDirectoryEntries(vcs).pipe(Effect.catch(() => Effect.succeed([])))).flatMap(
          (entry) => (entry.name === "HEAD" ? [] : [entry.name]),
        )
        yield* Effect.forkScoped(subscribe(vcs, ignore))
      }
    }

    return Service.of({ initialize, cwdChanged })
  }).pipe(
    Effect.catchCause((cause) => {
      return Effect.logError("failed to init watcher service", { cause: Cause.pretty(cause) }).pipe(
        Effect.as(Service.of({ initialize: () => Effect.void, cwdChanged: () => Effect.void })),
      )
    }),
  ),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [FSUtil.node, Location.node, Config.node, Git.node, EventV2.node, SessionEnvironment.node, Hook.node],
})
