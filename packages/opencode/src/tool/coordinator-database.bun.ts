import { Database } from "bun:sqlite"
import type { CoordinatorDatabase, CoordinatorDatabaseValue, CoordinatorStatement } from "./coordinator-database"

export function openCoordinatorDatabase(filename: string): CoordinatorDatabase {
  const database = new Database(filename, { create: true, strict: true })
  return {
    exec: (sql) => database.exec(sql),
    statement(sql) {
      const statement = database.query(sql)
      return {
        get: <T>(...params: CoordinatorDatabaseValue[]) => statement.get(...params) as T | undefined,
        all: <T>(...params: CoordinatorDatabaseValue[]) => statement.all(...params) as T[],
        run: (...params: CoordinatorDatabaseValue[]) => {
          const result = statement.run(...params)
          return { changes: result.changes }
        },
      } satisfies CoordinatorStatement
    },
    close: () => database.close(),
  }
}
