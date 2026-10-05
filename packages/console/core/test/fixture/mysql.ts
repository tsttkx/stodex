import { readMigrationFiles } from "drizzle-orm/migrator"
import { fileURLToPath } from "node:url"

export { createPool, type Pool, type PoolConnection, type RowDataPacket } from "mysql2/promise"

export function readMigrations() {
  return readMigrationFiles({ migrationsFolder: fileURLToPath(new URL("../../migrations", import.meta.url)) })
}
