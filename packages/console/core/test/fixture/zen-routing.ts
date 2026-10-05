import { Database } from "bun:sqlite"
import { drizzle } from "drizzle-orm/mysql-proxy"
import { getTableColumns, getTableName } from "drizzle-orm"
import { BillingTable, LiteTable, SubscriptionTable } from "../../src/schema/billing.sql"
import { KeyTable } from "../../src/schema/key.sql"
import { ModelTable } from "../../src/schema/model.sql"
import { ProviderTable } from "../../src/schema/provider.sql"
import { UserTable } from "../../src/schema/user.sql"
import { WorkspaceTable } from "../../src/schema/workspace.sql"
import { ModelStickyProviderTable } from "../../src/schema/ip.sql"

export const sqlite = new Database(":memory:")
const tables = [
  BillingTable,
  LiteTable,
  SubscriptionTable,
  KeyTable,
  ModelTable,
  ProviderTable,
  UserTable,
  WorkspaceTable,
  ModelStickyProviderTable,
]
for (const table of tables) {
  sqlite.exec(
    `CREATE TABLE \`${getTableName(table)}\` (${Object.values(getTableColumns(table))
      .map((column) => `\`${column.name}\``)
      .join(", ")})`,
  )
}
export const database = drizzle(async (query, params) => ({ rows: sqlite.query(query).values(...params) }))
export function reset() {
  for (const table of tables) sqlite.exec(`DELETE FROM \`${getTableName(table)}\``)
}
