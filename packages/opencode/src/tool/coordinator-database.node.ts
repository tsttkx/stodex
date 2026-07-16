import { DatabaseSync, type SQLInputValue } from "node:sqlite"
import type { CoordinatorDatabase, CoordinatorDatabaseValue, CoordinatorStatement } from "./coordinator-database"

export function openCoordinatorDatabase(filename: string): CoordinatorDatabase {
  const database = new DatabaseSync(filename, {
    enableForeignKeyConstraints: true,
    timeout: 5_000,
  })
  return {
    exec: (sql) => database.exec(sql),
    statement(sql) {
      const statement = database.prepare(sql)
      return {
        get: <T>(...params: CoordinatorDatabaseValue[]) =>
          statement.get(...(params as SQLInputValue[])) as T | undefined,
        all: <T>(...params: CoordinatorDatabaseValue[]) => statement.all(...(params as SQLInputValue[])) as T[],
        run: (...params: CoordinatorDatabaseValue[]) => {
          const result = statement.run(...(params as SQLInputValue[]))
          return { changes: Number(result.changes) }
        },
      } satisfies CoordinatorStatement
    },
    close: () => database.close(),
  }
}
