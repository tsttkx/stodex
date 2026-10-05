import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createPool, type RowDataPacket } from "mysql2/promise"
import { readMigrationFiles } from "drizzle-orm/migrator"
import { is } from "drizzle-orm"
import { getTableConfig, MySqlTable } from "drizzle-orm/mysql-core"
import { fileURLToPath } from "node:url"

const mysqlURL = process.env.STODEX_TEST_MYSQL_URL

describe.skipIf(!mysqlURL)("Console migrations", () => {
  const name = `stodex_migrations_${crypto.randomUUID().replaceAll("-", "")}`
  const connection = new URL(mysqlURL ?? "mysql://root@127.0.0.1:43316")
  if (!["127.0.0.1", "localhost", "[::1]"].includes(connection.hostname)) {
    throw new Error("Migration tests require a local MySQL instance")
  }
  const admin = createPool(connection.toString())
  connection.pathname = `/${name}`
  const pool = createPool({ uri: connection.toString(), multipleStatements: true })
  const migrations = readMigrationFiles({ migrationsFolder: fileURLToPath(new URL("../migrations", import.meta.url)) })

  beforeAll(async () => {
    await admin.query("CREATE DATABASE ??", [name])
  })
  afterAll(async () => {
    await pool.end()
    await admin.query("DROP DATABASE IF EXISTS ??", [name])
    await admin.end()
  })

  test("all migrations apply to a fresh database and retain existing referral codes", async () => {
    let copied = false
    for (const migration of migrations) {
      if (migration.sql.some((statement) => statement.includes("DROP INDEX `referral_invitee_account_id`"))) {
        copied = true
        await pool.query(
          "INSERT INTO workspace (id, name, referral_code) VALUES ('wrk_active', 'Active', 'ACTIVE1234'), ('wrk_empty', 'Empty', NULL), ('wrk_deleted', 'Deleted', 'DELETED123')",
        )
        await pool.query("UPDATE workspace SET time_deleted = '2026-01-01 00:00:00' WHERE id = 'wrk_deleted'")
      }
      await pool.query(migration.sql.join("\n"))
    }
    expect(copied).toBe(true)
    const [tables] = await pool.query<RowDataPacket[]>("SHOW TABLES")
    expect(tables.length).toBeGreaterThan(15)
    const [codes] = await pool.query<RowDataPacket[]>(
      "SELECT workspace_id, code, time_deleted FROM referral_code ORDER BY workspace_id",
    )
    expect(
      codes.map((row) => ({ workspace: row.workspace_id, code: row.code, deleted: row.time_deleted !== null })),
    ).toEqual([
      { workspace: "wrk_active", code: "ACTIVE1234", deleted: false },
      { workspace: "wrk_deleted", code: "DELETED123", deleted: true },
    ])
    const [columns] = await pool.query<RowDataPacket[]>("SHOW COLUMNS FROM workspace LIKE 'referral_code'")
    expect(columns).toEqual([])
    const directory = fileURLToPath(new URL("../src/schema", import.meta.url))
    for (const file of new Bun.Glob("*.sql.ts").scanSync({ cwd: directory })) {
      const module = await import(new URL(`../src/schema/${file}`, import.meta.url).href)
      for (const table of Object.values(module).filter((value) => is(value, MySqlTable))) {
        const schema = getTableConfig(table)
        const [columns] = await pool.query<RowDataPacket[]>(
          "SELECT COLUMN_NAME FROM information_schema.columns WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?",
          [name, schema.name],
        )
        expect(columns.map((column) => column.COLUMN_NAME).sort()).toEqual(
          schema.columns.map((column) => column.name).sort(),
        )
      }
    }
  }, 120_000)
})
