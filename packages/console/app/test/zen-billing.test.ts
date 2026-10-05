import { afterAll, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test"
import {
  createPool,
  readMigrations,
  type Pool,
  type PoolConnection,
  type RowDataPacket,
} from "../../core/test/fixture/mysql"

const mysqlURL = process.env.STODEX_TEST_MYSQL_URL
describe.skipIf(!mysqlURL)("Zen usage billing against MySQL", () => {
  const name = `stodex_zen_${crypto.randomUUID().replaceAll("-", "")}`
  const connection = new URL(mysqlURL ?? "mysql://root@127.0.0.1:43316")
  if (!["127.0.0.1", "localhost", "[::1]"].includes(connection.hostname)) throw new Error("Local MySQL required")
  const admin = createPool(connection.toString())
  connection.pathname = `/${name}`
  const pool = createPool({
    uri: connection.toString(),
    connectionLimit: 12,
    multipleStatements: true,
    dateStrings: true,
  })
  const invoices: unknown[] = []
  const pending = new Set<Promise<unknown>>()
  let providerBarrier: { remaining: number; promise: Promise<void>; resolve: () => void } | undefined
  const hotWorkspace = "wrk_01KJ8PX5CH50Y4YNGNS9ZR8YDC"
  async function redis(command: string, ...args: string[]) {
    if (!process.env.STODEX_TEST_REDIS_CONTAINER) throw new Error("Local fixture Redis required")
    const child = Bun.spawn(
      ["docker", "exec", process.env.STODEX_TEST_REDIS_CONTAINER, "redis-cli", "--raw", command, ...args],
      {
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [output, error, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    if (code || output.startsWith("ERR")) throw new Error(error || output)
    return output.trim()
  }
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async () => {
      if (providerBarrier) {
        if (--providerBarrier.remaining === 0) providerBarrier.resolve()
        await providerBarrier.promise
      }
      return Response.json({ id: "fixture", choices: [], usage: { prompt_tokens: 1, completion_tokens: 0 } })
    },
  })
  let handler: typeof import("../src/routes/zen/util/handler").handler

  function execute(client: Pool | PoolConnection) {
    return (sql: string, params: unknown[], options: { as: string }) => {
      const query = client.query({ sql, rowsAsArray: options.as === "array" }, params).then(([result]) => {
        if (Array.isArray(result)) return { rows: result, rowsAffected: 0, insertId: "0" }
        return { rows: [], rowsAffected: result.affectedRows, insertId: String(result.insertId) }
      })
      pending.add(query)
      return query.finally(() => pending.delete(query))
    }
  }

  beforeAll(async () => {
    await admin.query("CREATE DATABASE ??", [name])
    for (const migration of readMigrations()) {
      await pool.query(migration.sql.join("\n"))
    }
    const configuration = JSON.stringify({
      zenModels: {
        fixture: { name: "Fixture", cost: { input: 0.2, output: 0 }, providers: [{ id: "fixture", model: "fixture" }] },
        free: {
          name: "Free",
          allowAnonymous: true,
          cost: { input: 0.2, output: 0 },
          providers: [{ id: "fixture", model: "fixture" }],
        },
        byok: {
          name: "BYOK",
          byokProvider: "openai",
          cost: { input: 0.2, output: 0 },
          providers: [{ id: "openai", model: "fixture" }],
        },
      },
      liteModels: {},
      providers: Object.fromEntries(
        ["fixture", "openai"].map((id) => [
          id,
          { api: `http://127.0.0.1:${provider.port}`, apiKey: "fixture", format: "oa-compat" },
        ]),
      ),
    })
    await mock.module("@opencode-ai/console-resource", () => ({
      Resource: {
        App: { stage: "production" },
        Database: { host: "unused.invalid", username: "fixture", password: "fixture" },
        STRIPE_SECRET_KEY: { value: "sk_test_fixture" },
        ZEN_LITE_PRICE: {},
        ZEN_LIMITS: {
          value: JSON.stringify({
            free: { dailyRequests: 1000, dailyRequestsFallback: 1000, promoTokens: 1000, checkHeaders: {} },
            lite: { rollingLimit: 1000, rollingWindow: 5, weeklyLimit: 1000, monthlyLimit: 1000 },
            black: Object.fromEntries(
              ["20", "100", "200"].map((plan) => [plan, { fixedLimit: 1000, rollingLimit: 1000, rollingWindow: 5 }]),
            ),
          }),
        },
        ...Object.fromEntries(
          Array.from({ length: 30 }, (_, index) => [
            `ZEN_MODELS${index + 1}`,
            { value: index === 0 ? configuration : "" },
          ]),
        ),
      },
    }))
    // Keep the actual PlanetScale Drizzle driver and Database wrapper. Replace only its remote client.
    await mock.module("@planetscale/database", () => ({
      Client: class {
        execute = execute(pool)
        async transaction<T>(callback: (client: { execute: ReturnType<typeof execute> }) => Promise<T>) {
          const client = await pool.getConnection()
          await client.beginTransaction()
          try {
            const result = await callback({ execute: execute(client) })
            await client.commit()
            return result
          } catch (error) {
            await client.rollback()
            throw error
          } finally {
            client.release()
          }
        }
      },
    }))
    await mock.module("../src/routes/zen/util/redis", () => ({
      buildRateLimitKey: () => "fixture",
      getRedis: () => ({
        mget: async () => [0],
        pipeline: () => ({ incr() {}, expire() {}, exec: async () => [] }),
        incrby: (key: string, value: number) => redis("INCRBY", key, String(value)).then(Number),
        getdel: (key: string) => redis("GETDEL", key).then(Number),
      }),
    }))
    await mock.module("stripe", () => ({
      Stripe: class {
        static createFetchHttpClient() {
          return {}
        }
        invoices = {
          create: async (input: unknown) => {
            invoices.push(input)
            return { id: "in_fixture" }
          },
          finalizeInvoice: async () => ({}),
          pay: async () => ({}),
        }
        invoiceItems = { create: async () => ({}) }
      },
    }))
    handler = (await import("../src/routes/zen/util/handler")).handler
  }, 120_000)

  beforeEach(async () => {
    await Promise.allSettled([...pending])
    invoices.length = 0
    providerBarrier = undefined
    if (process.env.STODEX_TEST_REDIS_CONTAINER) await redis("FLUSHDB")
    await pool.query("DROP TRIGGER IF EXISTS reject_usage; DROP TRIGGER IF EXISTS reject_member")
    await pool.query(
      "DELETE FROM `usage`; DELETE FROM provider; DELETE FROM `key`; DELETE FROM `user`; DELETE FROM billing; DELETE FROM workspace",
    )
    await pool.query("INSERT INTO workspace (id, name) VALUES ('wrk_fixture', 'Fixture')")
    await pool.query(
      "INSERT INTO `user` (id, workspace_id, name, role, monthly_usage) VALUES ('usr_fixture', 'wrk_fixture', 'Fixture', 'admin', 0)",
    )
    await pool.query(
      "INSERT INTO `key` (id, workspace_id, name, `key`, user_id) VALUES ('key_fixture', 'wrk_fixture', 'Fixture', 'fixture', 'usr_fixture')",
    )
    await pool.query(
      "INSERT INTO billing (id, workspace_id, balance, monthly_usage, reload, reload_trigger, customer_id, payment_method_id) VALUES ('bil_fixture', 'wrk_fixture', 510000000, 0, 1, 5, 'cus_fixture', 'pm_fixture')",
    )
  })
  afterAll(async () => {
    await provider.stop(true)
    await pool.end()
    await admin.query("DROP DATABASE IF EXISTS ??", [name])
    await admin.end()
    mock.restore()
  })

  function request(model = "fixture", key = "fixture") {
    return handler(
      {
        request: new Request("http://127.0.0.1/zen/v1/chat/completions", {
          method: "POST",
          headers: { authorization: `Bearer ${key}` },
          body: JSON.stringify({ model, messages: [] }),
        }),
      } as Parameters<typeof handler>[0],
      {
        format: "oa-compat",
        modelList: "full",
        parseApiKey: (headers) => headers.get("authorization")?.split(" ")[1],
        parseModel: () => model,
        parseVariant: () => undefined,
        parseIsStream: () => false,
      },
    )
  }
  async function totals() {
    // A rejected Promise.all can leave sibling SQL writes running after the HTTP response.
    await Promise.allSettled([...pending])
    const [rows] = await pool.query<RowDataPacket[]>(
      "SELECT balance, billing.monthly_usage AS workspaceUsage, user.monthly_usage AS userUsage, (SELECT COUNT(*) FROM `usage`) AS records FROM billing JOIN user ON user.workspace_id = billing.workspace_id",
    )
    return rows[0]
  }

  test("a request crossing the reload threshold triggers exactly one invoice", async () => {
    expect((await request()).status).toBe(200)
    expect(await totals()).toMatchObject({
      balance: 490000000,
      workspaceUsage: 20000000,
      userUsage: 20000000,
      records: 1,
    })
    expect(invoices).toHaveLength(1)
  })
  test.each([520000000, 600000000])(
    "balance %s remains at or above the threshold without a reload",
    async (balance) => {
      await pool.query("UPDATE billing SET balance = ?", [balance])
      expect((await request()).status).toBe(200)
      expect(invoices).toHaveLength(0)
    },
  )
  test.each([
    "UPDATE billing SET reload = 0",
    "UPDATE billing SET time_reload_locked_till = NOW() + INTERVAL 1 MINUTE",
  ])("disabled or locked reload stays disabled: %s", async (sql) => {
    await pool.query(sql)
    expect((await request()).status).toBe(200)
    expect(invoices).toHaveLength(0)
  })
  test.each(["usage", "member"])("a failed %s write rolls back the entire accounting operation", async (target) => {
    await pool.query(
      target === "usage"
        ? "CREATE TRIGGER reject_usage BEFORE INSERT ON `usage` FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fixture usage failure'"
        : "CREATE TRIGGER reject_member BEFORE UPDATE ON `user` FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fixture member failure'",
    )
    expect((await request()).status).toBe(500)
    expect(await totals()).toMatchObject({ balance: 510000000, workspaceUsage: 0, userUsage: 0, records: 0 })
    expect(invoices).toHaveLength(0)
  })
  test("concurrent requests charge every usage while sharing a single reload lock", async () => {
    expect((await Promise.all(Array.from({ length: 6 }, () => request()))).map((response) => response.status)).toEqual(
      Array(6).fill(200),
    )
    expect(await totals()).toMatchObject({
      balance: 390000000,
      workspaceUsage: 120000000,
      userUsage: 120000000,
      records: 6,
    })
    expect(invoices).toHaveLength(1)
  })
  test("reload uses the committed balance when concurrent requests all started above the threshold", async () => {
    await pool.query("UPDATE billing SET balance = 600000000")
    const gate = Promise.withResolvers<void>()
    providerBarrier = { remaining: 6, ...gate }
    try {
      expect(await Promise.all(Array.from({ length: 6 }, () => request()))).toHaveLength(6)
      expect(await totals()).toMatchObject({ balance: 480000000, records: 6 })
      expect(invoices).toHaveLength(1)
    } finally {
      gate.resolve()
      providerBarrier = undefined
    }
  })

  async function useHotWorkspace() {
    await pool.query(
      "UPDATE workspace SET id = ?; UPDATE billing SET workspace_id = ?, reload = 0; UPDATE user SET workspace_id = ?; UPDATE `key` SET workspace_id = ?",
      Array(4).fill(hotWorkspace),
    )
  }

  describe.skipIf(!process.env.STODEX_TEST_REDIS_CONTAINER)("hot workspace accounting", () => {
    test("the final request is charged without waiting for a random later flush", async () => {
      await useHotWorkspace()
      const random = spyOn(Math, "random").mockReturnValue(0.5)
      try {
        expect((await request()).status).toBe(200)
        expect(await totals()).toMatchObject({
          balance: 490000000,
          workspaceUsage: 20000000,
          userUsage: 20000000,
          records: 1,
        })
      } finally {
        random.mockRestore()
      }
    })
    test("a free request cannot discard an earlier paid debit or monthly usage", async () => {
      await useHotWorkspace()
      const random = spyOn(Math, "random").mockReturnValue(0.5)
      try {
        expect((await request()).status).toBe(200)
        random.mockReturnValue(0)
        expect((await request("free")).status).toBe(200)
        expect(await totals()).toMatchObject({
          balance: 490000000,
          workspaceUsage: 40000000,
          userUsage: 40000000,
          records: 2,
        })
      } finally {
        random.mockRestore()
      }
    })
    test("a failed flush cannot erase a previously accepted request", async () => {
      await useHotWorkspace()
      const random = spyOn(Math, "random").mockReturnValue(0.5)
      try {
        expect((await request()).status).toBe(200)
        random.mockReturnValue(0)
        await pool.query(
          "CREATE TRIGGER reject_member BEFORE UPDATE ON `user` FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fixture member failure'",
        )
        expect((await request()).status).toBe(500)
        await pool.query("DROP TRIGGER reject_member")
        expect((await request()).status).toBe(200)
        expect(await totals()).toMatchObject({
          balance: 470000000,
          workspaceUsage: 40000000,
          userUsage: 40000000,
          records: 2,
        })
      } finally {
        random.mockRestore()
      }
    })
    test("usage insertion rollback cannot leave a ghost charge for a later request", async () => {
      await useHotWorkspace()
      const random = spyOn(Math, "random").mockReturnValue(0.5)
      try {
        await pool.query(
          "CREATE TRIGGER reject_usage BEFORE INSERT ON `usage` FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fixture usage failure'",
        )
        expect((await request()).status).toBe(500)
        await pool.query("DROP TRIGGER reject_usage")
        random.mockReturnValue(0)
        expect((await request()).status).toBe(200)
        expect(await totals()).toMatchObject({
          balance: 490000000,
          workspaceUsage: 20000000,
          userUsage: 20000000,
          records: 1,
        })
      } finally {
        random.mockRestore()
      }
    })
    test("BYOK usage updates monthly totals without debiting the workspace", async () => {
      await useHotWorkspace()
      await pool.query(
        "INSERT INTO provider (id, workspace_id, provider, credentials) VALUES ('pro_fixture', ?, 'openai', 'fixture')",
        [hotWorkspace],
      )
      expect((await request("byok")).status).toBe(200)
      expect(await totals()).toMatchObject({
        balance: 510000000,
        workspaceUsage: 20000000,
        userUsage: 20000000,
        records: 1,
      })
    })
    test("previous-month totals are reset without affecting the debit", async () => {
      await useHotWorkspace()
      await pool.query(
        "UPDATE billing SET monthly_usage = 70000000, time_monthly_usage_updated = NOW() - INTERVAL 1 MONTH; UPDATE user SET monthly_usage = 70000000, time_monthly_usage_updated = NOW() - INTERVAL 1 MONTH",
      )
      expect((await request()).status).toBe(200)
      expect(await totals()).toMatchObject({
        balance: 490000000,
        workspaceUsage: 20000000,
        userUsage: 20000000,
        records: 1,
      })
    })
    test("legacy Redis totals remain intact for reconciliation and are not charged blindly", async () => {
      await useHotWorkspace()
      const key = `production:usage:wrk:${hotWorkspace}`
      await redis("SET", key, "75000000")
      expect((await request()).status).toBe(200)
      expect(await redis("GET", key)).toBe("75000000")
      expect(await totals()).toMatchObject({
        balance: 490000000,
        workspaceUsage: 20000000,
        userUsage: 20000000,
        records: 1,
      })
    })
    test("concurrent burst charges every accepted request exactly once", async () => {
      await useHotWorkspace()
      await pool.query("UPDATE billing SET balance = 100000000000")
      const random = spyOn(Math, "random").mockReturnValue(0.5)
      try {
        const started = performance.now()
        const responses = await Promise.all(Array.from({ length: 100 }, () => request()))
        const duration = performance.now() - started
        console.log(
          JSON.stringify({
            accountingBurst: 100,
            durationMs: Math.round(duration),
            failures: responses.filter((r) => r.status !== 200).length,
          }),
        )
        expect(responses.every((r) => r.status === 200)).toBe(true)
        expect(await totals()).toMatchObject({
          balance: 98000000000,
          workspaceUsage: 2000000000,
          userUsage: 2000000000,
          records: 100,
        })
      } finally {
        random.mockRestore()
      }
    }, 120_000)
  })
})
