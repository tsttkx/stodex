import { Database } from "bun:sqlite"
import type { CapacityDatabase } from "./capacity-database"

export function open(filename: string): CapacityDatabase {
  const db = new Database(filename, { create: true, strict: true })
  return {
    exec: (sql) => db.exec(sql),
    get: <T>(sql: string, ...values: (string | number | null)[]) => db.query(sql).get(...values) as T | undefined,
    all: <T>(sql: string, ...values: (string | number | null)[]) => db.query(sql).all(...values) as T[],
    run: (sql, ...values) => {
      db.query(sql).run(...values)
    },
    close: () => db.close(),
  }
}
