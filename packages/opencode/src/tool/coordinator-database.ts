export type CoordinatorDatabaseValue = string | number | bigint | Uint8Array | null

export interface CoordinatorStatement {
  get<T>(...params: CoordinatorDatabaseValue[]): T | undefined
  all<T>(...params: CoordinatorDatabaseValue[]): T[]
  run(...params: CoordinatorDatabaseValue[]): { changes: number }
}

export interface CoordinatorDatabase {
  exec(sql: string): void
  statement(sql: string): CoordinatorStatement
  close(): void
}
