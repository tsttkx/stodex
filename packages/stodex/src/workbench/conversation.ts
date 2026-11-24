import path from "node:path"
import { Effect } from "effect"
import { Database } from "@stodex-ai/core/database/database"
import { SessionAgentTask } from "@stodex-ai/core/session/agent-task"
import { SessionSchema } from "@stodex-ai/core/session/schema"
import { SessionStore } from "@stodex-ai/core/session/store"
import { TeamStore } from "@stodex-ai/core/team-store"

/** Attribute shared work to the conversation without borrowing its permissions. */
export const workbenchConversations = Effect.gen(function* () {
  const sessions = yield* SessionStore.Service
  const database = yield* Database.Service
  const teams = yield* TeamStore.Service
  return Effect.fn("Workbench.conversation")(function* (id: SessionSchema.ID, directory: string) {
    const caller = yield* sessions.get(id)
    if (!caller?.parentID || caller.metadata?.staticWorkflow || caller.metadata?.dynamicWorkflow) return id
    const rootID = yield* SessionAgentTask.ordinaryRoot(database.db, id).pipe(Effect.orElseSucceed(() => id))
    const root = rootID === id ? caller : yield* sessions.get(rootID)
    if (!root || path.relative(directory, root.location.directory)) return id
    if (!root.parentID || !root.metadata?.teamTaskBinding) return root.id
    const team = yield* teams.findBySession(root.id)
    if (team?.leadSessionID !== root.parentID) return root.id
    const lead = yield* sessions.get(root.parentID)
    return lead && !path.relative(directory, lead.location.directory) ? lead.id : root.id
  })
})
