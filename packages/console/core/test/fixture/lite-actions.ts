import { getTableColumns } from "drizzle-orm"
import { LiteTable } from "../../src/schema/billing.sql"
import { sqlite } from "./billing-actions"
export { sqlite, database } from "./billing-actions"

sqlite.exec(
  `CREATE TABLE lite (${Object.values(getTableColumns(LiteTable))
    .map((column) => `\`${column.name}\``)
    .join(",")})`,
)
