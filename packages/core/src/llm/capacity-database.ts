export type Value = string | number | null

export interface CapacityDatabase {
  exec(sql: string): void
  get<T>(sql: string, ...values: Value[]): T | undefined
  all<T>(sql: string, ...values: Value[]): T[]
  run(sql: string, ...values: Value[]): void
  close(): void
}
