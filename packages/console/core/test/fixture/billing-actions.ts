import { Database } from "bun:sqlite"
import { drizzle } from "drizzle-orm/mysql-proxy"
import { getTableColumns } from "drizzle-orm"
import { BillingTable } from "../../src/schema/billing.sql"

export const sqlite = new Database(":memory:")
sqlite.exec(
  `CREATE TABLE billing (${Object.values(getTableColumns(BillingTable))
    .map((column) => `\`${column.name}\``)
    .join(",")})`,
)
export const database = drizzle(async (query, params) => {
  const statement = sqlite.query(query.replaceAll("now()", "CURRENT_TIMESTAMP"))
  if (query.startsWith("select")) return { rows: statement.values(...params) }
  const result = statement.run(...params)
  return { rows: [{ affectedRows: result.changes, insertId: "0" }] }
})
