import { Effect, Layer, Option, Schema } from "effect"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { MoveSession } from "@opencode-ai/core/control-plane/move-session"
import { PermissionV2 } from "@opencode-ai/core/permission"
import { SessionStore } from "@opencode-ai/core/session/store"
import { Tool } from "@opencode-ai/core/tool/tool"
import { Tools } from "@opencode-ai/core/tool/tools"
import { ToolRegistry } from "@opencode-ai/core/tool/registry"
import { makeLocationNode } from "@opencode-ai/core/effect/app-node"
import { Location } from "@opencode-ai/core/location"
import { WorkspaceV2 } from "@opencode-ai/core/workspace"
import { Worktree } from "@/worktree"

const EnterInput = Schema.Struct({
  name: Schema.String.pipe(Schema.optional),
})

const EnterOutput = Schema.Struct({
  success: Schema.Boolean,
  worktreePath: Schema.String.pipe(Schema.optional),
  worktreeBranch: Schema.String.pipe(Schema.optional),
  message: Schema.String,
})

const ExitInput = Schema.Struct({
  action: Schema.Literals(["keep", "remove"]),
  discard_changes: Schema.Boolean.pipe(Schema.optional),
})

const ExitOutput = Schema.Struct({
  success: Schema.Boolean,
  action: Schema.Literals(["keep", "remove"]).pipe(Schema.optional),
  originalCwd: Schema.String.pipe(Schema.optional),
  worktreePath: Schema.String.pipe(Schema.optional),
  worktreeBranch: Schema.String.pipe(Schema.optional),
  discardedFiles: Schema.Number.pipe(Schema.optional),
  discardedCommits: Schema.Number.pipe(Schema.optional),
  message: Schema.String,
})

const WorktreeState = Schema.Struct({
  originalDirectory: Schema.String,
  originalWorkspaceID: Schema.String.pipe(Schema.optional),
  worktreeDirectory: Schema.String,
  worktreeBranch: Schema.String.pipe(Schema.optional),
  baseCommit: Schema.String.pipe(Schema.optional),
})

type WorktreeState = typeof WorktreeState.Type

const readState = (metadata: Record<string, unknown> | undefined) => {
  const value = metadata?.worktree
  if (value === undefined) return undefined
  return Option.getOrUndefined(Schema.decodeUnknownOption(WorktreeState)(value))
}

const withState = (metadata: Record<string, unknown> | undefined, state: WorktreeState) => ({
  ...(metadata ?? {}),
  worktree: state,
})

const withoutState = (metadata: Record<string, unknown> | undefined) => {
  if (!metadata) return null
  const { worktree: _, ...rest } = metadata
  return Object.keys(rest).length > 0 ? rest : null
}

const layer = (input: { readonly worktree: Worktree.Interface }) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const tools = yield* Tools.Service
      const permission = yield* PermissionV2.Service
      const location = yield* Location.Service
      const sessions = yield* SessionStore.Service
      const worktree = input.worktree
      const moveSession = yield* MoveSession.Service

      yield* tools
        .register({
          EnterWorktree: Tool.make({
            description: "Create an isolated git worktree and switch the current session into it.",
            searchHint: "create an isolated git worktree and switch into it",
            shouldDefer: true,
            input: EnterInput,
            output: EnterOutput,
            execute: (input, context) =>
              Effect.gen(function* () {
                const session = yield* sessions.get(context.sessionID)
                if (!session) return yield* new Tool.Failure({ message: "Session not found" })
                if (readState(session.metadata))
                  return yield* new Tool.Failure({ message: "Already in a worktree session" })

                yield* permission.assert({
                  sessionID: context.sessionID,
                  agent: context.agent,
                  action: "worktree",
                  resources: [input.name ?? "*"],
                  save: ["*"],
                  source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
                  metadata: { name: input.name },
                })

                const info = yield* worktree.create(input.name ? { name: input.name } : undefined)
                const state = {
                  originalDirectory: session.location.directory,
                  ...(session.location.workspaceID ? { originalWorkspaceID: session.location.workspaceID } : {}),
                  worktreeDirectory: info.directory,
                  ...(info.branch ? { worktreeBranch: info.branch } : {}),
                  ...(info.baseCommit ? { baseCommit: info.baseCommit } : {}),
                } satisfies WorktreeState
                const metadata = withState(session.metadata, state)

                yield* moveSession
                  .moveSession({
                    sessionID: context.sessionID,
                    destination: {
                      directory: AbsolutePath.make(info.directory),
                      ...(session.location.workspaceID
                        ? { workspaceID: WorkspaceV2.ID.make(session.location.workspaceID) }
                        : {}),
                    },
                    metadata,
                  })
                  .pipe(
                    Effect.onError(() =>
                      Effect.gen(function* () {
                        // Publication may be interrupted after committing the session's new location.
                        const current = yield* sessions.get(context.sessionID)
                        if (current?.location.directory === AbsolutePath.make(info.directory)) return
                        yield* worktree.remove({ directory: info.directory }).pipe(Effect.ignore)
                      }),
                    ),
                  )

                const branchInfo = info.branch ? ` on branch ${info.branch}` : ""
                return {
                  success: true,
                  worktreePath: info.directory,
                  ...(info.branch ? { worktreeBranch: info.branch } : {}),
                  message: `Created worktree at ${info.directory}${branchInfo}. The session is now working in the worktree.`,
                }
              }).pipe(
                Effect.mapError((error) =>
                  error instanceof Tool.Failure ? error : new Tool.Failure({ message: String(error) }),
                ),
              ),
          }),
          ExitWorktree: Tool.make({
            description: "Exit the current Claude worktree session, preserving or removing its worktree.",
            searchHint: "exit a worktree session and return to the original directory",
            shouldDefer: true,
            input: ExitInput,
            output: ExitOutput,
            execute: (input, context) =>
              Effect.gen(function* () {
                const session = yield* sessions.get(context.sessionID)
                if (!session) return yield* new Tool.Failure({ message: "Session not found" })
                const state = readState(session.metadata)
                if (!state)
                  return yield* new Tool.Failure({
                    message: "No active EnterWorktree session exists for this session",
                  })

                yield* permission.assert({
                  sessionID: context.sessionID,
                  agent: context.agent,
                  action: "worktree",
                  resources: [state.worktreeDirectory],
                  save: ["*"],
                  source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
                  metadata: { action: input.action, discard_changes: input.discard_changes === true },
                })

                const counts = yield* worktree
                  .changes({
                    directory: state.worktreeDirectory,
                    baseCommit: state.baseCommit,
                  })
                  .pipe(Effect.mapError((error) => new Tool.Failure({ message: error.message })))
                if (
                  input.action === "remove" &&
                  !input.discard_changes &&
                  (counts.changedFiles > 0 || counts.commits > 0)
                ) {
                  const parts = [
                    counts.changedFiles > 0
                      ? `${counts.changedFiles} uncommitted ${counts.changedFiles === 1 ? "file" : "files"}`
                      : undefined,
                    counts.commits > 0 ? `${counts.commits} ${counts.commits === 1 ? "commit" : "commits"}` : undefined,
                  ].filter((part): part is string => part !== undefined)
                  return yield* new Tool.Failure({
                    message: `Worktree has ${parts.join(" and ")}. Re-invoke with discard_changes: true to remove it, or use action: "keep".`,
                  })
                }

                const metadata = withoutState(session.metadata)
                yield* moveSession
                  .moveSession({
                    sessionID: context.sessionID,
                    destination: {
                      directory: AbsolutePath.make(state.originalDirectory),
                      ...(state.originalWorkspaceID
                        ? { workspaceID: WorkspaceV2.ID.make(state.originalWorkspaceID) }
                        : {}),
                    },
                    metadata,
                  })
                  .pipe(Effect.mapError((error) => new Tool.Failure({ message: String(error) })))

                // A failed move must leave the current session's working directory intact.
                if (input.action === "remove") {
                  yield* worktree.remove({ directory: state.worktreeDirectory }).pipe(
                    Effect.mapError(
                      (error) =>
                        new Tool.Failure({
                          message: `Session returned to ${state.originalDirectory}, but worktree cleanup failed: ${error.message}`,
                        }),
                    ),
                  )
                }

                const discarded = input.action === "remove" ? counts : undefined
                return {
                  success: true,
                  action: input.action,
                  originalCwd: state.originalDirectory,
                  worktreePath: state.worktreeDirectory,
                  ...(state.worktreeBranch ? { worktreeBranch: state.worktreeBranch } : {}),
                  ...(discarded ? { discardedFiles: discarded.changedFiles, discardedCommits: discarded.commits } : {}),
                  message:
                    input.action === "remove"
                      ? `Exited and removed worktree at ${state.worktreeDirectory}. Session is now back in ${state.originalDirectory}.`
                      : `Exited worktree. Work is preserved at ${state.worktreeDirectory}. Session is now back in ${state.originalDirectory}.`,
                }
              }).pipe(
                Effect.mapError((error) =>
                  error instanceof Tool.Failure ? error : new Tool.Failure({ message: String(error) }),
                ),
              ),
          }),
        })
        .pipe(Effect.orDie)
    }),
  )

export const node = (input: { readonly worktree: Worktree.Interface }) =>
  makeLocationNode({
    name: "tool/worktree-v2",
    layer: layer(input),
    deps: [ToolRegistry.toolsNode, PermissionV2.node, Location.node, SessionStore.node, MoveSession.node],
  })

export * as WorktreeV2Tools from "./worktree-v2"
