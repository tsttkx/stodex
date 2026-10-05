import { getTableColumns, getTableName } from "drizzle-orm"
import { UserTable } from "../../src/schema/user.sql"
import { WorkspaceTable } from "../../src/schema/workspace.sql"
import { sqlite } from "./billing-actions"
export { sqlite, database } from "./billing-actions"

for (const table of [UserTable, WorkspaceTable]) {
  sqlite.exec(
    `CREATE TABLE \`${getTableName(table)}\` (${Object.values(getTableColumns(table))
      .map((column) => `\`${column.name}\``)
      .join(",")})`,
  )
}
