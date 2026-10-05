import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { SessionTable } from "../session/sql"
import { Timestamps } from "../database/schema.sql"
import { directoryColumn } from "../database/path"

export const SessionShareTable = sqliteTable("session_share", {
  session_id: text()
    .primaryKey()
    .references(() => SessionTable.id, { onDelete: "cascade" }),
  id: text().notNull(),
  secret: text().notNull(),
  url: text().notNull(),
  destination: text({ mode: "json" }).$type<{
    base_url: string
    api: "legacy" | "console"
    account_id?: string
    org_id?: string
  }>(),
  ...Timestamps,
})

// Ownership must survive the local Session/project/event deletion until remote cleanup succeeds.
export const SessionShareDeleteTable = sqliteTable(
  "session_share_delete",
  {
    id: text().primaryKey(),
    session_id: text().$type<typeof SessionTable.$inferSelect.id>().notNull(),
    share_id: text().notNull(),
    secret: text().notNull(),
    url: text().notNull(),
    destination: text({ mode: "json" }).$type<typeof SessionShareTable.$inferSelect.destination>(),
    project_id: text().$type<typeof SessionTable.$inferSelect.project_id>().notNull(),
    directory: directoryColumn().notNull(),
    workspace_id: text().$type<typeof SessionTable.$inferSelect.workspace_id>(),
    time_created: integer()
      .notNull()
      .$default(() => Date.now()),
  },
  (table) => [
    index("session_share_delete_session_idx").on(table.session_id),
    index("session_share_delete_placement_idx").on(table.project_id, table.directory, table.workspace_id),
  ],
)
