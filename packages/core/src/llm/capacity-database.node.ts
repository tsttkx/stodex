import { DatabaseSync } from "node:sqlite"
import type { CapacityDatabase } from "./capacity-database"

export function open(filename: string): CapacityDatabase {
  const db = new DatabaseSync(filename, { timeout: 5000 })
  return {
    exec: (sql) => db.exec(sql),
    get: <T>(sql: string, ...values: (string | number | null)[]) => db.prepare(sql).get(...values) as T | undefined,
    all: <T>(sql: string, ...values: (string | number | null)[]) => db.prepare(sql).all(...values) as T[],
    run: (sql, ...values) => {
      db.prepare(sql).run(...values)
    },
    close: () => db.close(),
  }
}
