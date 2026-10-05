import { Database } from "bun:sqlite"
import { drizzle } from "drizzle-orm/mysql-proxy"

export const sqlite = new Database(":memory:")
sqlite.exec("CREATE TABLE benchmark (id, model, agent, result, time_created, time_updated, time_deleted)")
// These nullable timestamp defaults are NULL in the fixture; SQLite lacks DEFAULT in VALUES.
export const database = drizzle(async (query, params) => {
  const statement = sqlite.query(query.replaceAll("default", "null"))
  if (query.startsWith("select")) return { rows: statement.values(...params) }
  const result = statement.run(...params)
  return { rows: [{ insertId: result.lastInsertRowid, affectedRows: result.changes }] }
})
