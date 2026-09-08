import { Effect, Layer } from "effect"
import { FileMutationHooks } from "@opencode-ai/core/file-mutation-hooks"
import { Location } from "@opencode-ai/core/location"
import { makeLocationNode } from "@opencode-ai/core/effect/app-node"
import { LSP } from "@/lsp/lsp"
import { InstanceRef } from "@/effect/instance-ref"
import { Project } from "@/project/project"
import type { InstanceContext } from "@/project/instance-context"

const layer = Layer.effect(
  FileMutationHooks.Service,
  Effect.gen(function* () {
    const location = yield* Location.Service
    const lsp = yield* LSP.Service
    const project = yield* Project.Service

    return FileMutationHooks.Service.of({
      afterWrite: (input) =>
        Effect.gen(function* () {
          const info = yield* project.get(location.project.id)
          if (!info) return []
          const instance: InstanceContext = {
            directory: location.directory,
            worktree: info.worktree,
            project: info,
          }
          const withInstance = <A>(effect: Effect.Effect<A>) => effect.pipe(Effect.provideService(InstanceRef, instance))
          if (!(yield* withInstance(lsp.hasClients(input.target.canonical)))) return []
          yield* withInstance(lsp.touchFile(input.target.canonical, "document"))
          const diagnostics = yield* withInstance(lsp.diagnostics())
          return Object.entries(diagnostics).flatMap(([file, items]) =>
            items.filter((item) => item.severity === 1).map((item) => ({
              file,
              severity: item.severity === 1 ? "error" : item.severity === 2 ? "warning" : item.severity === 3 ? "info" : "hint",
              line: item.range.start.line + 1,
              character: item.range.start.character + 1,
              message: item.message,
            } satisfies FileMutationHooks.Diagnostic)),
          )
        }).pipe(Effect.catch(() => Effect.succeed([]))),
    })
  }),
)

export const node = makeLocationNode({
  service: FileMutationHooks.Service,
  layer,
  deps: [Location.node, LSP.node, Project.node],
})

export * as FileMutationLsp from "./file-mutation-lsp"
