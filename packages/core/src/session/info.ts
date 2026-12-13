import { DateTime, Effect, Schema } from "effect"
import { eq } from "drizzle-orm"
import { Database } from "../database/database"
import { EventV2 } from "../event"
import { SessionV1 } from "../v1/session"
import { AgentV2 } from "../agent"
import { Location } from "../location"
import { ModelV2 } from "../model"
import { ProjectV2 } from "../project"
import { ProviderV2 } from "../provider"
import { AbsolutePath, RelativePath } from "../schema"
import { WorkspaceV2 } from "../workspace"
import { SessionSchema } from "./schema"
import { SessionTable } from "./sql"
import { SessionMessage } from "./message"
import { Snapshot } from "../snapshot"
import type { PermissionV1 } from "../v1/permission"

/** Preserve the current row while publishing metadata through the replayable Session event. */
export function updateMetadata(
  database: Database.Interface,
  events: EventV2.Interface,
  sessionID: SessionSchema.ID,
  update: (metadata: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>>,
  display?: { readonly title?: string; readonly updated?: number },
  updatePermissions?: (permissions: PermissionV1.Ruleset, metadata: Readonly<Record<string, unknown>>) => PermissionV1.Ruleset,
) {
  return events
    .publishComputed(
      SessionV1.Event.Updated,
      Effect.gen(function* () {
        const session = yield* database.db.select().from(SessionTable).where(eq(SessionTable.id, sessionID)).get()
        if (!session) return
        const metadata = update(session.metadata ?? {})
        const permission = updatePermissions?.(session.permission ?? [], session.metadata ?? {}) ?? session.permission
        if (
          JSON.stringify(metadata) === JSON.stringify(session.metadata ?? {}) &&
          (display?.title === undefined || display.title === session.title) &&
          (display?.updated === undefined || display.updated === session.time_updated) &&
          JSON.stringify(permission) === JSON.stringify(session.permission)
        )
          return
        return {
          sessionID: session.id,
          info: Schema.decodeUnknownSync(Schema.toType(SessionV1.SessionInfo))({
            id: session.id,
            slug: session.slug,
            projectID: session.project_id,
            workspaceID: session.workspace_id ?? undefined,
            parentID: session.parent_id ?? undefined,
            directory: session.directory,
            path: session.path ?? undefined,
            title: display?.title ?? session.title,
            agent: session.agent ?? undefined,
            model: session.model ?? undefined,
            version: session.version,
            share: session.share_url ? { url: session.share_url } : undefined,
            summary:
              session.summary_additions === null
                ? undefined
                : {
                    additions: session.summary_additions,
                    deletions: session.summary_deletions ?? 0,
                    files: session.summary_files ?? 0,
                    diffs: session.summary_diffs ?? undefined,
                  },
            cost: session.cost,
            tokens: {
              input: session.tokens_input,
              output: session.tokens_output,
              reasoning: session.tokens_reasoning,
              cache: { read: session.tokens_cache_read, write: session.tokens_cache_write },
            },
            metadata,
            permission: permission ?? undefined,
            revert: session.revert ?? undefined,
            time: {
              created: session.time_created,
              updated: display?.updated ?? session.time_updated,
              archived: session.time_archived ?? undefined,
              compacting: session.time_compacting ?? undefined,
            },
          }),
        }
      }).pipe(Effect.orDie),
    )
    .pipe(Effect.asVoid)
}

export function fromRow(row: typeof SessionTable.$inferSelect): SessionSchema.Info {
  return SessionSchema.Info.make({
    id: SessionSchema.ID.make(row.id),
    projectID: ProjectV2.ID.make(row.project_id),
    title: row.title,
    parentID: row.parent_id ? SessionSchema.ID.make(row.parent_id) : undefined,
    agent: row.agent ? AgentV2.ID.make(row.agent) : undefined,
    model: row.model
      ? {
          id: ModelV2.ID.make(row.model.id),
          providerID: ProviderV2.ID.make(row.model.providerID),
          // A child without an explicit effort inherits its parent's thinking options on resume.
          ...(row.model.variant == null ? {} : { variant: ModelV2.VariantID.make(row.model.variant) }),
        }
      : undefined,
    cost: row.cost,
    tokens: {
      input: row.tokens_input,
      output: row.tokens_output,
      reasoning: row.tokens_reasoning,
      cache: {
        read: row.tokens_cache_read,
        write: row.tokens_cache_write,
      },
    },
    location: Location.Ref.make({
      directory: AbsolutePath.make(row.directory),
      workspaceID: row.workspace_id ? WorkspaceV2.ID.make(row.workspace_id) : undefined,
    }),
    subpath: row.path ? RelativePath.make(row.path) : undefined,
    metadata: row.metadata ?? undefined,
    revert: row.revert ? { ...row.revert, messageID: SessionMessage.ID.make(row.revert.messageID) } : undefined,
    time: {
      created: DateTime.makeUnsafe(row.time_created),
      updated: DateTime.makeUnsafe(row.time_updated),
      archived: row.time_archived ? DateTime.makeUnsafe(row.time_archived) : undefined,
    },
  })
}
