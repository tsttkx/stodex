import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test"
import { createPool, type RowDataPacket } from "mysql2/promise"
import { drizzle } from "drizzle-orm/mysql2"

const mysqlURL = process.env.STODEX_TEST_MYSQL_URL

describe.skipIf(!mysqlURL)("Subscription cancellation ordering", () => {
  const name = `stodex_subscription_${crypto.randomUUID().replaceAll("-", "")}`
  const connection = new URL(mysqlURL ?? "mysql://root@127.0.0.1:43316")
  if (!["127.0.0.1", "localhost", "[::1]"].includes(connection.hostname)) throw new Error("Local MySQL required")
  const admin = createPool(connection.toString())
  connection.pathname = `/${name}`
  const pool = createPool({ uri: connection.toString(), connectionLimit: 12 })
  const database = drizzle({ client: pool })
  let Billing: typeof import("../src/billing").Billing

  beforeAll(async () => {
    await admin.query("CREATE DATABASE ??", [name])
    await pool.query(`CREATE TABLE billing (
      id varchar(30), workspace_id varchar(30) PRIMARY KEY,
      subscription_id varchar(255), subscription json, lite_subscription_id varchar(255), lite json
    ) ENGINE=InnoDB`)
    for (const table of ["subscription", "lite"]) {
      await pool.query(
        "CREATE TABLE ?? (id varchar(30), workspace_id varchar(30), user_id varchar(30), PRIMARY KEY(workspace_id, id)) ENGINE=InnoDB",
        [table],
      )
    }
    mock.module("@opencode-ai/console-resource", () => ({
      Resource: {
        Database: { host: "unused.invalid", username: "fixture", password: "fixture" },
        ZEN_LITE_PRICE: {},
        STRIPE_SECRET_KEY: { value: "sk_test_fixture" },
      },
    }))
    mock.module("drizzle-orm/planetscale-serverless", () => ({ drizzle: () => database }))
    Billing = (await import("../src/billing")).Billing
  })

  beforeEach(async () => {
    await pool.query("DELETE FROM subscription")
    await pool.query("DELETE FROM lite")
    await pool.query("DELETE FROM billing")
    await pool.query(`INSERT INTO billing VALUES
      ('bil_one', 'wrk_one', 'sub_black', JSON_OBJECT('useBalance', true), 'sub_lite', JSON_OBJECT('useBalance', true)),
      ('bil_other', 'wrk_other', 'sub_other_black', JSON_OBJECT(), 'sub_other_lite', JSON_OBJECT())`)
    for (const table of ["subscription", "lite"]) {
      await pool.query(
        "INSERT INTO ?? VALUES ('seat_one', 'wrk_one', 'usr_one'), ('seat_other', 'wrk_other', 'usr_other')",
        [table],
      )
    }
  })

  afterAll(async () => {
    await pool.end()
    await admin.query("DROP DATABASE IF EXISTS ??", [name])
    await admin.end()
    mock.restore()
  })

  for (const product of [
    { name: "Black", column: "subscription_id", settings: "subscription", table: "subscription", id: "sub_black" },
    { name: "Lite", column: "lite_subscription_id", settings: "lite", table: "lite", id: "sub_lite" },
  ]) {
    const cancel = (subscriptionID = product.id) =>
      product.name === "Black"
        ? Billing.unsubscribeBlack({ subscriptionID })
        : Billing.unsubscribeLite({ subscriptionID })
    const state = async () => {
      const [billing] = await pool.query<RowDataPacket[]>(
        "SELECT ?? AS id, ?? AS settings FROM billing WHERE workspace_id='wrk_one'",
        [product.column, product.settings],
      )
      const [seats] = await pool.query<RowDataPacket[]>("SELECT user_id FROM ?? WHERE workspace_id='wrk_one'", [
        product.table,
      ])
      return {
        id: billing[0]?.id as string | null,
        settings: billing[0]?.settings as unknown,
        seats: seats.map((row) => row.user_id as string),
      }
    }

    test(`${product.name}: removes only the matching subscription and its seats`, async () => {
      await cancel()
      expect(await state()).toEqual({ id: null, settings: null, seats: [] })
      const [other] = await pool.query<RowDataPacket[]>("SELECT user_id FROM ?? WHERE workspace_id='wrk_other'", [
        product.table,
      ])
      expect(other.map((row) => row.user_id)).toEqual(["usr_other"])
      const [billing] = await pool.query<RowDataPacket[]>(
        "SELECT ?? AS id FROM billing WHERE workspace_id='wrk_other'",
        [product.column],
      )
      expect(billing[0]?.id).toBe(`sub_other_${product.name.toLowerCase()}`)
    })

    test(`${product.name}: repeated and concurrent cancellation succeeds after removal`, async () => {
      await cancel()
      const results = await Promise.allSettled(Array.from({ length: 8 }, () => cancel()))
      expect(results.every((result) => result.status === "fulfilled")).toBeTrue()
      expect(await state()).toEqual({ id: null, settings: null, seats: [] })
    })

    test(`${product.name}: an unknown subscription leaves existing access intact`, async () => {
      await cancel("sub_unknown")
      expect(await state()).toEqual({ id: product.id, settings: { useBalance: true }, seats: ["usr_one"] })
    })

    test(`${product.name}: a queued old cancellation cannot delete a replacement subscription`, async () => {
      const lock = await pool.getConnection()
      await lock.beginTransaction()
      await lock.query("UPDATE billing SET ??='sub_replacement' WHERE workspace_id='wrk_one'", [product.column])
      const pending = cancel().then(
        () => ({ error: undefined }),
        (error: unknown) => ({ error }),
      )
      try {
        const deadline = Date.now() + 10_000
        for (;;) {
          const [rows] = await admin.query<RowDataPacket[]>(
            "SELECT COUNT(*) AS count FROM performance_schema.data_lock_waits waits JOIN performance_schema.data_locks locks ON waits.REQUESTING_ENGINE_LOCK_ID=locks.ENGINE_LOCK_ID AND waits.ENGINE=locks.ENGINE WHERE locks.OBJECT_SCHEMA=? AND locks.OBJECT_NAME='billing'",
            [name],
          )
          if (Number(rows[0]?.count) > 0) break
          if (Date.now() >= deadline) throw new Error("Cancellation did not reach the locked billing row")
          await Bun.sleep(25)
        }
      } finally {
        await lock.commit()
        lock.release()
        await pending
      }
      expect((await pending).error).toBeUndefined()
      expect(await state()).toEqual({ id: "sub_replacement", settings: { useBalance: true }, seats: ["usr_one"] })
    }, 20_000)

    test(`${product.name}: seat deletion failure rolls back cancellation and permits retry`, async () => {
      await pool.query(
        "CREATE TRIGGER fail_seats BEFORE DELETE ON ?? FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='fixture deletion failure'",
        [product.table],
      )
      try {
        expect(await cancel().catch((error: unknown) => error)).toBeInstanceOf(Error)
        expect(await state()).toEqual({ id: product.id, settings: { useBalance: true }, seats: ["usr_one"] })
      } finally {
        await pool.query("DROP TRIGGER fail_seats")
      }
      await cancel()
      expect(await state()).toEqual({ id: null, settings: null, seats: [] })
    })
  }
})
