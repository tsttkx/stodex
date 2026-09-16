export * as McpSessionScope from "./session-scope"

import { Effect } from "effect"
import { InstanceRef, WorkspaceRef } from "@/effect/instance-ref"
import type { Project } from "@/project/project"
import type { Location } from "@opencode-ai/core/location"
import { SessionStore } from "@opencode-ai/core/session/store"
import type { SessionSchema } from "@opencode-ai/core/session/schema"

/** Worktree children borrow the original conversation's MCP clients. */
export const make = Effect.fn("McpSessionScope.make")(function* (
  location: Location.Interface,
  projects: Project.Interface,
) {
  const store = yield* SessionStore.Service
  const owner = Effect.fn("McpSessionScope.owner")(function* (sessionID?: SessionSchema.ID) {
    let session = sessionID ? yield* store.get(sessionID).pipe(Effect.orDie) : undefined
    if (session?.metadata?.staticWorkflow !== undefined || session?.metadata?.dynamicWorkflow !== undefined)
      return session
    const visited = new Set<string>()
    while (session?.parentID && !visited.has(session.id)) {
      visited.add(session.id)
      const parent = yield* store.get(session.parentID).pipe(Effect.orDie)
      if (!parent) break
      session = parent
    }
    return session
  })
  const provide = <A, E>(effect: Effect.Effect<A, E>, sessionID?: SessionSchema.ID) =>
    Effect.gen(function* () {
      const root = yield* owner(sessionID)
      const placement = root?.location ?? location
      const project = yield* projects.get(root?.projectID ?? location.project.id)
      if (!project) return yield* Effect.die(`Project not found for MCP session: ${sessionID}`)
      return yield* effect.pipe(
        Effect.provideService(InstanceRef, { directory: placement.directory, worktree: project.worktree, project }),
        Effect.provideService(WorkspaceRef, placement.workspaceID),
      )
    })
  return { owner, provide }
})
