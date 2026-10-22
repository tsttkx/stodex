import { InstanceState } from "@/effect/instance-state"
import { Effect, Schema } from "effect"
import { createHash } from "crypto"
import fs from "fs"
import path from "path"
import { Glob } from "@stodex-ai/core/util/glob"
import { Tool } from "./tool"
import { coordinatorSessionScope, getCoordinatorExecution } from "./coordinator-state"
import { readTaskContextCapsule } from "./coordinator-context"

const Parameters = Schema.Struct({
  requests: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      offset: Schema.optional(Schema.Number),
      limit: Schema.optional(Schema.Number),
    }),
  ).annotate({ description: "Up to eight capsule-approved project files or line ranges to fetch in one call." }),
})

export const CoordinatorContextFetchTool = Tool.define(
  "coordinator_context_fetch",
  Effect.succeed({
    description:
      "Fetch several capsule-approved project files or line ranges in one bounded call. The capsule file index is a bounded preview; its saved context_scope also permits declared current-task and direct-upstream outputs. Use only when the TaskContextCapsule omitted details required to finish the task.",
    parameters: Parameters,
    execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) =>
      Effect.gen(function* () {
        const instance = yield* InstanceState.context
        const scope = coordinatorSessionScope(instance.directory, ctx.sessionID)
        if (!scope?.task_id || (scope.role !== "worker" && scope.role !== "reviewer")) {
          throw new Error("coordinator_context_fetch requires an active worker or reviewer dispatch")
        }
        const execution = getCoordinatorExecution(instance.directory, scope.execution_id)
        if (!execution || execution.context_protocol !== "capsule_v1") {
          throw new Error("coordinator_context_fetch is unavailable for legacy executions")
        }
        const role = scope.role
        const capsule = readTaskContextCapsule(execution, scope.task_id, role)
        const allowed = new Set(capsule.allowed_paths.map(normalize))
        const declarations = capsule.context_scope ? readDeclarations(execution.directory, execution.id, capsule) : []
        let remaining = 24_000
        const output = params.requests.slice(0, 8).map((request) => {
          const relative = normalize(request.path)
          if (
            !allowed.has(relative) &&
            !declarations.some((declaration) => {
              const normalized = declaration.replaceAll("\\", "/").replace(/^\.\//, "")
              return (
                normalized === relative ||
                Glob.match(normalized.endsWith("/") ? `${normalized}**/*` : normalized, relative)
              )
            })
          )
            throw new Error(`Path is outside the task capsule: ${request.path}`)
          const absolute = path.resolve(execution.project_directory, relative)
          const project = path.resolve(execution.project_directory)
          const artifactRelative = path.relative(path.join(execution.directory, "artifacts"), absolute).replaceAll("\\", "/")
          const internalReport = /^[A-Za-z0-9][A-Za-z0-9._-]*\/deliverables\/.+/.test(artifactRelative) && !artifactRelative.split("/").includes("..")
          if (
            !absolute.startsWith(project + path.sep) ||
            /^(?:\/|[a-z]:)/i.test(relative) ||
            relative.split("/").some((part) => part === "..") ||
            (relative.split("/")[0]?.toLowerCase() === ".stodex" && !internalReport)
          )
            throw new Error("Capsule path escaped the project output scope")
          const segments = path.relative(project, absolute).split(path.sep)
          if (
            segments.some((_part, index) =>
              fs
                .lstatSync(path.join(project, ...segments.slice(0, index + 1)), { throwIfNoEntry: false })
                ?.isSymbolicLink(),
            )
          )
            throw new Error("Capsule context refuses symbolic links")
          const buffer = fs.readFileSync(absolute)
          const lines = buffer.toString("utf-8").split(/\r?\n/)
          const offset = Math.max(1, Math.floor(request.offset ?? 1))
          const limit = Math.max(1, Math.min(500, Math.floor(request.limit ?? 200)))
          const content = lines
            .slice(offset - 1, offset - 1 + limit)
            .join("\n")
            .slice(0, remaining)
          remaining -= content.length
          return {
            path: relative,
            sha256: createHash("sha256").update(buffer).digest("hex"),
            offset,
            lines: content.split(/\r?\n/).length,
            content,
          }
        })
        return {
          title: `批量读取 ${output.length} 个上下文片段`,
          metadata: { files: output.length, chars: 24_000 - remaining },
          output: JSON.stringify(output, null, 2),
        }
      }),
  } satisfies Tool.DefWithoutID<typeof Parameters>),
)

function normalize(value: string) {
  return value.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "")
}

function readDeclarations(directory: string, executionID: string, capsule: ReturnType<typeof readTaskContextCapsule>) {
  const reference = capsule.context_scope!
  if (
    !/^[a-f0-9]{64}$/.test(reference.sha256) ||
    reference.path !== path.join(directory, "artifacts", capsule.task_id, `context-scope-${reference.sha256}.json`)
  )
    throw new Error("Task context scope reference mismatch")
  const content = fs.readFileSync(reference.path, "utf-8")
  if (createHash("sha256").update(content).digest("hex") !== reference.sha256) {
    throw new Error("Task context scope digest mismatch")
  }
  const manifest = Schema.decodeUnknownSync(
    Schema.Struct({
      execution_id: Schema.String,
      task_id: Schema.String,
      role: Schema.String,
      spec_hash: Schema.String,
      declarations: Schema.Array(Schema.String),
    }),
  )(JSON.parse(content))
  if (
    manifest.execution_id !== executionID ||
    manifest.task_id !== capsule.task_id ||
    manifest.role !== capsule.role ||
    manifest.spec_hash !== capsule.spec_hash
  )
    throw new Error("Task context scope identity mismatch")
  return manifest.declarations
}
