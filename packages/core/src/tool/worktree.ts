export * as WorktreeTool from "./worktree"

import path from "node:path"
import { Effect, Layer, Option, Schema } from "effect"
import { BackgroundJob } from "../background-job"
import { Database } from "../database/database"
import { makeLocationNode } from "../effect/app-node"
import { EventV2 } from "../event"
import { FSUtil } from "../fs-util"
import { Git } from "../git"
import { Global } from "../global"
import { PermissionV2 } from "../permission"
import { AppProcess } from "../process"
import { ProjectCopy } from "../project/copy"
import { ProjectDirectories } from "../project/directories"
import { SessionCwd } from "../session/cwd"
import { SessionStore } from "../session/store"
import { TaskIsolation } from "../session/task-isolation"
import { SessionWorktree } from "../session/worktree"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const sessions = yield* SessionStore.Service
    const permission = yield* PermissionV2.Service
    const git = yield* Git.Service
    const worktree = yield* SessionWorktree.make
    yield* tools
      .register({
        EnterWorktree: Tool.make({
          description:
            "Create an isolated Git worktree and switch this session into it. Supply name for a new worktree or path for an existing one. Finish active children and commands before switching. Workflow sessions cannot use this tool.",
          input: SessionWorktree.Enter,
          output: SessionWorktree.Result,
          toModelOutput: ({ output }) => [{ type: "text", text: output.message }],
          execute: (input, context) =>
            Effect.gen(function* () {
              const session = yield* sessions.get(context.sessionID)
              if (
                !session ||
                session.metadata?.staticWorkflow !== undefined ||
                session.metadata?.dynamicWorkflow !== undefined
              )
                return yield* new Tool.Failure({ message: "Worktree switching requires an ordinary session" })
              const state = Option.getOrUndefined(
                Schema.decodeUnknownOption(TaskIsolation.State)(session.metadata?.taskIsolation),
              )
              const source = state?.origin.directory ?? session.location.directory
              const repository = yield* git.repo.discover(source)
              const destination = input.path ? path.resolve(session.location.directory, input.path) : undefined
              const relative = destination
                ? path.relative(path.join(repository?.worktree ?? source, ".claude", "worktrees"), destination)
                : undefined
              const external =
                relative !== undefined &&
                (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
              yield* permission.assert({
                sessionID: session.id,
                agent: context.agent,
                action: "EnterWorktree",
                resources: [destination ?? input.name ?? "*"],
                save: [],
                forcePrompt: external && session.metadata?.permissionMode !== "bypassPermissions",
                source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
              })
              return yield* worktree.enter(session.id, input)
            }).pipe(Effect.mapError((error) => Tool.executionFailure(error, "Could not enter worktree"))),
        }),
        ExitWorktree: Tool.make({
          description:
            "Return to the original directory. Clean worktrees are removed unless keep is true; worktrees with changes are always preserved. Unavailable to subagents pinned to their own working directory.",
          input: SessionWorktree.Exit,
          output: SessionWorktree.Result,
          toModelOutput: ({ output }) => [{ type: "text", text: output.message }],
          execute: (input, context) =>
            worktree
              .exit(context.sessionID, input)
              .pipe(Effect.mapError((error) => Tool.executionFailure(error, "Could not exit worktree"))),
        }),
      })
      .pipe(Effect.orDie)
  }),
)

export const node = makeLocationNode({
  name: "tool/worktree",
  layer,
  deps: [
    ToolRegistry.node,
    PermissionV2.node,
    Database.node,
    EventV2.node,
    SessionStore.node,
    BackgroundJob.node,
    SessionCwd.node,
    ProjectCopy.node,
    ProjectDirectories.node,
    Git.node,
    FSUtil.node,
    AppProcess.node,
    Global.node,
  ],
})
