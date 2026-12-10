import * as InstanceState from "@/effect/instance-state"
import { FileSystem } from "@stodex-ai/core/filesystem"
import { LocationServiceMap } from "@stodex-ai/core/location-service-map"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { Ripgrep } from "@stodex-ai/core/ripgrep"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { KeyedMutex } from "@stodex-ai/core/effect/keyed-mutex"
import { ConflictError, InvalidRequestError } from "@stodex-ai/protocol/errors"
import { Location } from "@stodex-ai/core/location"
import { AbsolutePath, RelativePath } from "@stodex-ai/core/schema"
import { Effect, Layer, Option } from "effect"
import ignore from "ignore"
import path from "path"
import fuzzysort from "fuzzysort"
import { HttpApiBuilder, HttpApiError } from "effect/unstable/httpapi"
import { InstanceHttpApi } from "../runtime-api"
import { PersonalLibraryPreview } from "../middleware/instance-context"

const saves = KeyedMutex.makeUnsafe<string>()

export const fileHandlers = HttpApiBuilder.group(InstanceHttpApi, "file", (handlers) =>
  Effect.gen(function* () {
    const ripgrep = yield* Ripgrep.Service
    const locations = yield* LocationServiceMap.Service

    const filesystem = Effect.fnUntraced(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
      const ctx = yield* InstanceState.context
      if ((yield* PersonalLibraryPreview) && ctx.resolved) {
        // Previews need the same realpath checks as project files, without building
        // agents, tools and provider services just to display a library attachment.
        const location = Location.Service.of({
          directory: AbsolutePath.make(ctx.directory),
          project: { id: ctx.resolved.id, directory: ctx.resolved.directory },
          vcs: ctx.resolved.vcs,
        })
        return yield* effect.pipe(Effect.provide(AppNodeBuilder.build(
          LayerNode.group([FileSystem.node, Location.node, FSUtil.node]),
          [[Location.node, Layer.succeed(Location.Service, location)]],
        ).pipe(Layer.orDie)))
      }
      return yield* effect.pipe(
        Effect.provide(
          locations
            .get(Location.Ref.make({ directory: AbsolutePath.make(ctx.directory) }))
            .pipe(Layer.orDie),
        ),
      )
    })

    const findText = Effect.fn("FileHttpApi.findText")(function* (ctx: { query: { pattern: string } }) {
      return (yield* ripgrep
        .grep({ cwd: (yield* InstanceState.context).directory, pattern: ctx.query.pattern, limit: 10 })
        .pipe(Effect.orDie)).map((match) => ({
        path: { text: match.entry.path },
        lines: { text: match.text },
        line_number: match.line,
        absolute_offset: match.offset,
        submatches: match.submatches.map((submatch) => ({
          match: { text: submatch.text },
          start: submatch.start,
          end: submatch.end,
        })),
      }))
    })

    const findFile = Effect.fn("FileHttpApi.findFile")(function* (ctx: {
      query: {
        query: string
        dirs?: "true" | "false"
        fresh?: "true" | "false"
        type?: "file" | "directory"
        limit?: number
      }
    }) {
      const directory = (yield* InstanceState.context).directory
      const limit = ctx.query.limit ?? 10
      const type = ctx.query.type ?? (ctx.query.dirs === "false" ? "file" : undefined)
      const started = performance.now()
      // Web pickers must see edits made after the location's static search index was initialized.
      // Keep default callers on the existing index and reuse its ignore and fuzzy matching rules.
      if (ctx.query.fresh === "true") {
        const instance = yield* InstanceState.context
        const files = (yield* ripgrep
          .find({
            cwd: directory,
            pattern: "*",
            limit: instance.project.vcs ? Number.MAX_SAFE_INTEGER : 100_000,
          })
          .pipe(Effect.orDie)).map((entry) => entry.path)
        const directories = new Set<string>()
        if (type !== "file")
          files.forEach((file) => {
            const parts = file.split("/")
            parts.slice(0, -1).forEach((_, index) => directories.add(parts.slice(0, index + 1).join("/") + "/"))
          })
        const candidates =
          type === "file" ? files : type === "directory" ? [...directories] : [...files, ...directories]
        return fuzzysort
          .go(ctx.query.query.replaceAll("\\", "/"), candidates, { limit, all: !ctx.query.query.trim() })
          .map((item) => item.target)
      }
      const found = yield* filesystem(FileSystem.Service.use((fs) => fs.find({ query: ctx.query.query, limit, type })))
      yield* Effect.logInfo("find file", {
        query: ctx.query.query,
        type,
        directory,
        limit,
        results: found.length,
        duration: Math.round(performance.now() - started),
      })
      return found.map((item) => item.path)
    })

    const findSymbol = Effect.fn("FileHttpApi.findSymbol")(function* () {
      return []
    })

    const list = Effect.fn("FileHttpApi.list")(function* (ctx: { query: { path: string } }) {
      const directory = (yield* InstanceState.context).directory
      return yield* filesystem(
        Effect.gen(function* () {
          const fs = yield* FileSystem.Service
          const raw = yield* FSUtil.Service
          const location = yield* Location.Service
          const ignored = ignore()
          const gitignore = yield* raw
            .readFileString(path.join(location.project.directory, ".gitignore"))
            .pipe(Effect.catch(() => Effect.succeed("")))
          if (gitignore) ignored.add(gitignore)
          const ignorefile = yield* raw
            .readFileString(path.join(location.project.directory, ".ignore"))
            .pipe(Effect.catch(() => Effect.succeed("")))
          if (ignorefile) ignored.add(ignorefile)
          return (yield* fs.list({ path: RelativePath.make(ctx.query.path) })).map((item) => ({
            name: path.basename(item.path),
            path: item.path,
            absolute: path.resolve(location.directory, item.path),
            type: item.type,
            ignored: ignored.ignores(
              path.relative(location.project.directory, path.resolve(location.directory, item.path)) +
                (item.type === "directory" ? "/" : ""),
            ),
          }))
        }),
      )
    })

    const content = Effect.fn("FileHttpApi.content")(function* (ctx: { query: { path: string } }) {
      const directory = (yield* InstanceState.context).directory
      const file = path.resolve(directory, ctx.query.path)
      if (!FSUtil.contains(directory, file)) return yield* Effect.die(new Error("Path escapes the location"))
      if (!(yield* FSUtil.Service.use((fs) => fs.existsSafe(file)))) return { type: "text" as const, content: "" }
      return yield* filesystem(
        FileSystem.Service.use((fs) => fs.read({ path: RelativePath.make(ctx.query.path) })),
      ).pipe(
        Effect.flatMap((item) =>
          Effect.gen(function* () {
            const text = item.content.includes(0)
              ? Option.none<string>()
              : yield* Effect.try({
                  try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(item.content),
                  catch: (cause) => cause,
                }).pipe(Effect.option)
            return { item, text }
          }),
        ),
        Effect.map(({ item, text }) =>
          Option.isSome(text)
            ? { type: "text" as const, content: text.value }
            : {
                type: "binary" as const,
                content: Buffer.from(item.content).toString("base64"),
                encoding: "base64" as const,
                mimeType: item.mime,
              },
        ),
      )
    })

    const status = Effect.fn("FileHttpApi.status")(function* () {
      return []
    })

    const save = Effect.fn("FileHttpApi.save")(function* (ctx: {
      payload: { path: string; content: string; expectedContent: string }
    }) {
      const directory = (yield* InstanceState.context).directory
      const input = process.platform === "win32" ? ctx.payload.path.replace(/\\/g, "/") : ctx.payload.path
      if (
        !input ||
        input.includes("\0") ||
        /^[\\/]/.test(input) ||
        /^[a-z]:/i.test(input) ||
        input.replace(/\\/g, "/").split("/").includes("..") ||
        (process.platform === "win32" && input.includes(":"))
      )
        return yield* new InvalidRequestError({ message: "Use a file path relative to the workspace." })
      const absolute = path.resolve(directory, input)
      if (!FSUtil.contains(directory, absolute))
        return yield* new InvalidRequestError({ message: "Path escapes the workspace." })
      const fs = yield* FSUtil.Service
      const root = yield* fs.realPath(directory).pipe(Effect.orDie)
      const real = yield* fs.realPath(absolute).pipe(Effect.mapError(() => new HttpApiError.NotFound({})))
      if (!FSUtil.contains(root, real))
        return yield* new InvalidRequestError({ message: "Path escapes the workspace." })
      return yield* saves.withLock(process.platform === "win32" ? real.toLowerCase() : real)(
        Effect.gen(function* () {
          const info = yield* fs.stat(real).pipe(Effect.mapError(() => new HttpApiError.NotFound({})))
          if (info.type !== "File")
            return yield* new InvalidRequestError({ message: "Only existing text files can be saved." })
          const bytes = yield* fs.readFile(real).pipe(Effect.mapError(() => new HttpApiError.Forbidden({})))
          if (bytes.includes(0) || ctx.payload.content.includes("\0"))
            return yield* new InvalidRequestError({ message: "Binary files cannot be edited as text." })
          const current = yield* Effect.try({
            try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
            catch: () => new InvalidRequestError({ message: "This file is not UTF-8 text." }),
          })
          if (current !== ctx.payload.expectedContent)
            return yield* new ConflictError({ message: "File changed on disk. Your edits have not been saved." })
          const temporary = `${real}.stodex-save-${crypto.randomUUID()}`
          yield* fs.writeFileString(temporary, ctx.payload.content, { flag: "wx", mode: info.mode }).pipe(
            Effect.andThen(fs.rename(temporary, real)),
            Effect.ensuring(fs.remove(temporary).pipe(Effect.ignore)),
            Effect.mapError(() => new HttpApiError.Forbidden({})),
          )
          return { type: "text" as const, content: ctx.payload.content }
        }),
      )
    })

    return handlers
      .handle("findText", findText)
      .handle("findFile", findFile)
      .handle("findSymbol", findSymbol)
      .handle("list", list)
      .handle("content", content)
      .handle("save", save)
      .handle("status", status)
  }),
)
