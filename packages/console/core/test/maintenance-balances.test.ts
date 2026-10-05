import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { createPool, readMigrations, type RowDataPacket } from "./fixture/mysql"

const mysqlURL = process.env.STODEX_TEST_MYSQL_URL
describe.skipIf(!mysqlURL)("Maintenance scripts with real MySQL transactions", () => {
  const name = `stodex_maintenance_${crypto.randomUUID().replaceAll("-", "")}`
  const connection = new URL(mysqlURL ?? "mysql://root@127.0.0.1:43316")
  if (!["127.0.0.1", "localhost", "[::1]"].includes(connection.hostname)) throw new Error("Local MySQL required")
  const admin = createPool(connection.toString())
  connection.pathname = `/${name}`
  const pool = createPool({ uri: connection.toString(), multipleStatements: true, connectionLimit: 8 })
  const children = new Set<ReturnType<typeof Bun.spawn>>()
  beforeAll(async () => {
    await admin.query("CREATE DATABASE ??", [name])
    for (const migration of readMigrations()) await pool.query(migration.sql.join("\n"))
    await pool.query("INSERT INTO workspace (id, name) VALUES ('wrk_fixture', 'Fixture')")
  }, 120_000)
  beforeEach(async () => {
    await pool.query(
      "DELETE FROM payment; DELETE FROM billing; INSERT INTO billing (id, workspace_id, balance) VALUES ('bil_fixture', 'wrk_fixture', 123456789)",
    )
  })
  afterAll(async () => {
    children.forEach((child) => child.kill())
    await Promise.all([...children].map((child) => child.exited))
    await pool.end()
    await admin.query("DROP DATABASE IF EXISTS ??", [name])
    await admin.end()
  })
  function run(script = "freeze-workspace.ts", workspace = "wrk_fixture", amount?: string) {
    const child = Bun.spawn(
      [
        process.execPath,
        `${import.meta.dir}/fixture/maintenance-runner.ts`,
        script,
        workspace,
        ...(amount ? [amount] : []),
      ],
      {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, RECORD: "false", STODEX_TEST_MYSQL_URL: connection.toString() },
      },
    )
    children.add(child)
    return Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]).then(
      ([code, output, error]) => {
        children.delete(child)
        return { code, output, error }
      },
    )
  }
  async function result() {
    const [billing] = await pool.query<RowDataPacket[]>("SELECT balance FROM billing WHERE workspace_id='wrk_fixture'")
    const [payments] = await pool.query<RowDataPacket[]>("SELECT amount FROM payment WHERE workspace_id='wrk_fixture'")
    return {
      balance: billing[0] ? Number(billing[0].balance) : undefined,
      amounts: payments.map((row) => Number(row.amount)),
    }
  }

  test.each([0, 1, 123456789, 123500001, -123456789, 2_000_000_000, Number.MAX_SAFE_INTEGER])(
    "freeze removes exactly %d micro-cents",
    async (balance) => {
      await pool.query("UPDATE billing SET balance=? WHERE workspace_id='wrk_fixture'", [balance])
      const frozen = await run()
      expect(frozen.code, frozen.error).toBe(0)
      expect(await result()).toEqual({ balance: 0, amounts: [0 - balance] })
    },
    20_000,
  )

  test("failed payment insert rolls back the freeze", async () => {
    await pool.query(
      "CREATE TRIGGER reject_credit BEFORE INSERT ON payment FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fixture insert rejected'",
    )
    try {
      const frozen = await run()
      expect(frozen.code).not.toBe(0)
      expect(await result()).toEqual({ balance: 123456789, amounts: [] })
    } finally {
      await pool.query("DROP TRIGGER reject_credit")
    }
  }, 20_000)

  test("missing billing data exits without recording a payment", async () => {
    await pool.query("DELETE FROM billing")
    const frozen = await run()
    expect(frozen.code).not.toBe(0)
    expect(frozen.error).toContain("Billing not found")
    expect(await result()).toEqual({ balance: undefined, amounts: [] })
  }, 20_000)

  test("an unsafe numeric balance is rejected without changing the exact stored value", async () => {
    await pool.query("UPDATE billing SET balance='9007199254740993' WHERE workspace_id='wrk_fixture'")
    const frozen = await run()
    expect(frozen.code).not.toBe(0)
    expect(frozen.error).toContain("Invalid balance")
    const [rows] = await pool.query<RowDataPacket[]>(
      "SELECT CAST(balance AS CHAR) AS value FROM billing WHERE workspace_id='wrk_fixture'",
    )
    expect(rows[0]?.value).toBe("9007199254740993")
    expect((await result()).amounts).toEqual([])
  }, 20_000)

  for (const concurrent of [false, true])
    test(
      concurrent
        ? "concurrent freezes do not debit the same balance twice"
        : "freeze reads the balance committed before it acquires the lock",
      async () => {
        await pool.query("UPDATE billing SET balance=2000000000 WHERE workspace_id='wrk_fixture'")
        const lock = await pool.getConnection()
        await lock.beginTransaction()
        await lock.query("UPDATE billing SET balance=3000000000 WHERE workspace_id='wrk_fixture'")
        const runs = Array.from({ length: concurrent ? 2 : 1 }, () => run())
        try {
          const deadline = Date.now() + 15_000
          while (true) {
            const [rows] = await admin.query<RowDataPacket[]>(
              "SELECT COUNT(DISTINCT waits.REQUESTING_ENGINE_TRANSACTION_ID) AS count FROM performance_schema.data_lock_waits waits JOIN performance_schema.data_locks locks ON waits.REQUESTING_ENGINE_LOCK_ID=locks.ENGINE_LOCK_ID AND waits.ENGINE=locks.ENGINE WHERE locks.OBJECT_SCHEMA=? AND locks.OBJECT_NAME='billing'",
              [name],
            )
            if (Number(rows[0]?.count) === runs.length) break
            if (Date.now() >= deadline) {
              const [processes] = await admin.query<RowDataPacket[]>("SHOW FULL PROCESSLIST")
              console.error(processes.filter((item) => item.db === name))
              expect(Number(rows[0]?.count)).toBe(runs.length)
              break
            }
            await Bun.sleep(50)
          }
        } finally {
          await lock.commit()
          lock.release()
          await Promise.all(runs)
        }
        const finished = await Promise.all(runs)
        finished.forEach((item) => expect(item.code, item.error).toBe(0))
        const state = await result()
        expect(state.balance).toBe(0)
        expect(state.amounts.reduce((sum, amount) => sum + amount, 0)).toBe(-3_000_000_000)
      },
      30_000,
    )

  test("credit script records an exact decimal balance adjustment", async () => {
    const credited = await run("credit-workspace.ts", "wrk_fixture", "1.25")
    expect(credited.code, credited.error).toBe(0)
    expect(await result()).toEqual({ balance: 248456789, amounts: [125000000] })
  }, 20_000)
})
