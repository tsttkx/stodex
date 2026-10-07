import type { Database } from "@stodex-ai/core/database/database"
import type { SessionAgentTask } from "@stodex-ai/core/session/agent-task"
import type { SessionSchema } from "@stodex-ai/core/session/schema"
import { SessionAgentTaskTable, SessionTable } from "@stodex-ai/core/session/sql"
import { desc, sql } from "drizzle-orm"
import { Effect } from "effect"

/** Public read projection; execution consumers retain Core's complete Task ledger. */
export const members = Effect.fn("SessionAgentTasks.members")(function* (
  db: Database.Interface["db"],
  rootID: SessionSchema.ID,
) {
  const rows = yield* db
    .select({
      taskID: SessionAgentTaskTable.task_id,
      childID: SessionAgentTaskTable.child_id,
      parentID: SessionAgentTaskTable.parent_session_id,
      state: SessionAgentTaskTable.state,
      name: sql<string>`json_extract(${SessionAgentTaskTable.data}, '$.name')`,
      description: sql<string>`json_extract(${SessionAgentTaskTable.data}, '$.description')`,
      agent: sql<string>`json_extract(${SessionAgentTaskTable.data}, '$.agent')`,
      background: sql<number | null>`json_extract(${SessionAgentTaskTable.data}, '$.query.background')`,
      contextMode: sql<
        SessionAgentTask.Task["query"]["contextMode"] | null
      >`json_extract(${SessionAgentTaskTable.data}, '$.query.contextMode')`,
      timeCreated: sql<number>`json_extract(${SessionAgentTaskTable.data}, '$.timeCreated')`,
      timeUpdated: sql<number>`json_extract(${SessionAgentTaskTable.data}, '$.timeUpdated')`,
      outcomeStatus: sql<
        SessionAgentTask.Outcome["status"] | null
      >`json_extract(${SessionAgentTaskTable.data}, '$.outcome.status')`,
      outcomeReason: sql<string | null>`json_extract(${SessionAgentTaskTable.data}, '$.outcome.reason')`,
      resultMessageID: sql<
        SessionAgentTask.Outcome["resultMessageID"] | null
      >`json_extract(${SessionAgentTaskTable.data}, '$.outcome.resultMessageID')`,
      cancellationSource: sql<
        SessionAgentTask.Outcome["cancellationSource"] | null
      >`json_extract(${SessionAgentTaskTable.data}, '$.outcome.cancellationSource')`,
      durationMs: sql<number | null>`json_extract(${SessionAgentTaskTable.data}, '$.outcome.usage.durationMs')`,
    })
    .from(SessionAgentTaskTable)
    .where(
      sql`${SessionAgentTaskTable}.rowid in (
      with recursive ordinary(id) as (
        select ${SessionTable.id} from ${SessionTable} where ${SessionTable.id} = ${rootID}
        union
        select child.id from session child join ordinary on child.parent_id = ordinary.id
        where json_type(child.metadata, '$.staticWorkflow') is null
          and json_type(child.metadata, '$.dynamicWorkflow') is null
          and exists (select 1 from session_agent_task task where task.child_id = child.id and task.parent_session_id = child.parent_id)
      )
      select max(task.rowid) from session_agent_task task
      where task.parent_session_id in (select id from ordinary)
        and not exists (select 1 from session child where child.id = task.child_id
          and (json_type(child.metadata, '$.staticWorkflow') is not null or json_type(child.metadata, '$.dynamicWorkflow') is not null))
      group by task.child_id
    )`,
    )
    .orderBy(desc(sql`${SessionAgentTaskTable}.rowid`))
    .all()
    .pipe(Effect.orDie)
  // Match Core members' ancestry and newest-row semantics, but deduplicate before
  // JSON extraction so large historical results never cross the database boundary.
  return rows.map((row) => ({
    taskID: row.taskID,
    childID: row.childID,
    parentID: row.parentID,
    name: row.name,
    description: row.description,
    agent: row.agent,
    state: row.state,
    background: row.background === null ? undefined : row.background !== 0,
    contextMode: row.contextMode ?? undefined,
    timeCreated: row.timeCreated,
    timeUpdated: row.timeUpdated,
    ...(row.outcomeStatus !== null
      ? {
          outcome: {
            status: row.outcomeStatus,
            reason: row.outcomeReason ?? "",
            resultMessageID: row.resultMessageID ?? undefined,
            cancellationSource: row.cancellationSource ?? undefined,
            durationMs: row.durationMs ?? undefined,
          },
        }
      : {}),
  }))
})
