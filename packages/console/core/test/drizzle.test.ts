import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test"
import { createPool } from "mysql2/promise"
import { drizzle } from "drizzle-orm/mysql2"
import { sql } from "drizzle-orm"
import { Context } from "../src/context"

const mysqlURL = process.env.STODEX_TEST_MYSQL_URL

describe.skipIf(!mysqlURL)("Database transaction boundaries", () => {
  const name = `stodex_transactions_${crypto.randomUUID().replaceAll("-", "")}`
  const connection = new URL(mysqlURL ?? "mysql://root@127.0.0.1:43316")
  if (!["127.0.0.1", "localhost", "[::1]"].includes(connection.hostname)) {
    throw new Error("Transaction tests require a local MySQL instance")
  }
  const admin = createPool(connection.toString())
  connection.pathname = `/${name}`
  const pool = createPool({ uri: connection.toString(), connectionLimit: 8 })
  const database = drizzle({ client: pool })
  let Database: typeof import("../src/drizzle").Database

  beforeAll(async () => {
    await admin.query("CREATE DATABASE ??", [name])
    await pool.query("CREATE TABLE entries (id int PRIMARY KEY) ENGINE=InnoDB")
    // Exercise the real wrapper against MySQL; replace only the remote driver/resource boundary.
    await mock.module("@opencode-ai/console-resource", () => ({
      Resource: { Database: { host: "unused.invalid", username: "fixture", password: "fixture" } },
    }))
    await mock.module("drizzle-orm/planetscale-serverless", () => ({ drizzle: () => database }))
    Database = (await import("../src/drizzle")).Database
  })

  beforeEach(async () => {
    await pool.query("DELETE FROM entries")
  })

  afterAll(async () => {
    await pool.end()
    await admin.query("DROP DATABASE IF EXISTS ??", [name])
    await admin.end()
    mock.restore()
  })

  const rows = async (): Promise<unknown> => (await pool.query("SELECT id FROM entries ORDER BY id"))[0]

  test("an explicit transaction inside use rolls back all writes", async () => {
    await expect(
      Database.use(() =>
        Database.transaction(async (tx) => {
          await tx.execute(sql`INSERT INTO entries VALUES (1)`)
          await Database.use((db) => db.execute(sql`INSERT INTO entries VALUES (2)`))
          throw new Error("abort transaction")
        }),
      ),
    ).rejects.toThrow("abort transaction")
    expect(await rows()).toEqual([])
  })

  test("use shares the active connection without adding a transaction", async () => {
    await Database.use(async (outer) => {
      await Database.use(async (inner) => {
        expect(inner).toBe(outer)
      })
    })
    await Database.transaction(async (outer) => {
      await Database.use(async (inner) => {
        expect(inner).toBe(outer)
      })
    })
  })

  test("a caught failed transaction never releases its deferred effects", async () => {
    const effects: string[] = []
    await Database.use(async () => {
      await Database.effect(() => {
        effects.push("outer")
      })
      await expect(
        Database.transaction(async (tx) => {
          await tx.execute(sql`INSERT INTO entries VALUES (1)`)
          await Database.effect(() => {
            effects.push("failed")
          })
          throw new Error("abort transaction")
        }),
      ).rejects.toThrow("abort transaction")
    })
    expect(await rows()).toEqual([])
    expect(effects).toEqual(["outer"])
  })

  test("effects run once after a successful commit and can observe committed data", async () => {
    const effects: unknown[] = []
    await Database.transaction(async (tx) => {
      await tx.execute(sql`INSERT INTO entries VALUES (1)`)
      await Database.use(async () => {
        await Database.effect(async () => {
          effects.push(await rows())
        })
      })
      expect(effects).toEqual([])
    })
    expect(effects).toEqual([[{ id: 1 }]])
  })

  test("a callback's Context.NotFound is not retried as missing database context", async () => {
    let calls = 0
    const error = new Context.NotFound("unrelated context")
    await Database.use(async () => {
      await expect(
        Database.transaction(() => {
          calls++
          throw error
        }),
      ).rejects.toBe(error)
    })
    expect(calls).toBe(1)
  })

  test("independent concurrent transactions keep effects and rollbacks separate", async () => {
    const effects: number[] = []
    const results = await Promise.allSettled(
      [1, 2].map((id) =>
        Database.transaction(async (tx) => {
          await tx.execute(sql`INSERT INTO entries VALUES (${id})`)
          await Database.effect(() => {
            effects.push(id)
          })
          if (id === 1) throw new Error("abort first")
        }),
      ),
    )
    expect(results.map((result) => result.status)).toEqual(["rejected", "fulfilled"])
    expect(await rows()).toEqual([{ id: 2 }])
    expect(effects).toEqual([2])
  })
})
