import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test"
import { drizzle } from "../../core/node_modules/drizzle-orm/mysql2"
import { createPool, readMigrations, type RowDataPacket } from "../../core/test/fixture/mysql"
import type { Actor } from "@opencode-ai/console-core/actor.js"

const mysqlURL = process.env.STODEX_TEST_MYSQL_URL
describe.skipIf(!mysqlURL)("Black subscription admission", () => {
  const name = `stodex_black_${crypto.randomUUID().replaceAll("-", "")}`
  const connection = new URL(mysqlURL ?? "mysql://root@127.0.0.1:43316")
  if (!["127.0.0.1", "localhost", "[::1]"].includes(connection.hostname)) throw new Error("Local MySQL required")
  const admin = createPool(connection.toString())
  connection.pathname = `/${name}`
  const pool = createPool({ uri: connection.toString(), connectionLimit: 8 })
  const database = drizzle({ client: pool })
  const app = { stage: "development" }
  let identity: "admin" | "member" | "foreign" | "anonymous" = "admin"
  const calls: string[] = []
  let paymentCustomer: string | { id: string } | null = "cus_first"
  let actions: {
    createSetupIntent: (input: { workspaceID: string; plan: string }) => Promise<unknown>
    bookSubscription: (input: {
      workspaceID: string
      plan: string
      paymentMethodID: string
      paymentMethodType: string
      paymentMethodLast4: string
    }) => Promise<unknown>
    getWorkspaces: (plan: string) => Promise<{ id: string }[]>
  }
  beforeAll(async () => {
    await admin.query("CREATE DATABASE ??", [name])
    for (const migration of readMigrations()) for (const statement of migration.sql) await pool.query(statement)
    mock.module("@opencode-ai/console-resource", () => ({
      Resource: {
        App: app,
        Database: { host: "unused.invalid", username: "fixture", password: "fixture" },
        ZEN_LITE_PRICE: {},
      },
    }))
    mock.module("drizzle-orm/planetscale-serverless", () => ({ drizzle: () => database }))
    mock.module("../src/context/auth", () => ({
      getActor: async (workspaceID?: string): Promise<Actor.Info> => {
        if (identity === "anonymous") throw new Error("Login required")
        if (!workspaceID)
          return { type: "account", properties: { accountID: "acc_first", email: "first@example.test" } }
        if (identity === "foreign" || workspaceID !== "wrk_first") throw new Error("Workspace access denied")
        return {
          type: "user",
          properties: { workspaceID, userID: "usr_first", accountID: "acc_first", role: identity },
        }
      },
      useAuthSession: async () => ({
        data: { current: "acc_first", account: { acc_first: { email: "first@example.test" } } },
      }),
    }))
    mock.module("@opencode-ai/console-core/billing.js", () => ({
      Billing: {
        stripe: () => ({
          customers: {
            create: async () => {
              calls.push("customer.create")
              return { id: "cus_created" }
            },
          },
          setupIntents: {
            create: async () => {
              calls.push("setup.create")
              return { client_secret: "fixture_secret" }
            },
          },
          paymentMethods: {
            retrieve: async (id: string) => {
              calls.push("payment.retrieve")
              return { id, customer: paymentCustomer, type: "card", card: { last4: "4242" } }
            },
          },
        }),
      },
    }))
    mock.module("@stripe/stripe-js", () => ({ loadStripe: async () => null }))
    mock.module("solid-stripe", () => ({
      Elements: () => null,
      PaymentElement: () => null,
      AddressElement: () => null,
      useStripe: () => undefined,
      useElements: () => undefined,
    }))
    mock.module("@solidjs/router", () => ({
      query: (callback: unknown) => callback,
      redirect: (location: string) => new Response(null, { status: 302, headers: { location } }),
      A: () => null,
      createAsync: () => undefined,
      useParams: () => ({}),
    }))
    // Test-only exports expose the actual private RPC implementations without changing product exports.
    Bun.plugin({
      name: "black-private-actions",
      setup(builder) {
        builder.onLoad({ filter: /[\\/]black[\\/]subscribe[\\/]\[plan\]\.tsx$/ }, async (args) => ({
          loader: "tsx",
          contents:
            (await Bun.file(args.path).text()) + "\nexport { createSetupIntent, bookSubscription, getWorkspaces }\n",
        }))
      },
    })
    actions = (await import("../src/routes/black/subscribe/[plan]")) as unknown as typeof actions
  }, 60_000)
  beforeEach(async () => {
    app.stage = "development"
    identity = "admin"
    calls.length = 0
    paymentCustomer = "cus_first"
    for (const table of ["billing", "user", "workspace"]) await pool.query("DELETE FROM ??", [table])
    await pool.query("INSERT INTO workspace (id, name) VALUES ('wrk_first', 'First'), ('wrk_member', 'Member')")
    await pool.query(
      "INSERT INTO user (id, workspace_id, account_id, role, name) VALUES ('usr_first', 'wrk_first', 'acc_first', 'admin', ''), ('usr_member', 'wrk_member', 'acc_first', 'member', '')",
    )
    await pool.query(
      "INSERT INTO billing (id, workspace_id, customer_id, balance) VALUES ('bil_first', 'wrk_first', 'cus_first', 0), ('bil_member', 'wrk_member', 'cus_member', 0)",
    )
  })
  afterAll(async () => {
    await pool.end()
    await admin.query("DROP DATABASE IF EXISTS ??", [name])
    await admin.end()
    mock.restore()
  })
  const booking = (plan = "20") => ({
    workspaceID: "wrk_first",
    plan,
    paymentMethodID: "pm_first",
    paymentMethodType: "forged",
    paymentMethodLast4: "9999",
  })
  const state = async () =>
    (
      await pool.query<RowDataPacket[]>(
        "SELECT customer_id, payment_method_id, payment_method_type, payment_method_last4, subscription_plan, time_subscription_booked FROM billing WHERE workspace_id = 'wrk_first'",
      )
    )[0][0]
  test.each(["production", "anonymous", "foreign", "member"])(
    "%s cannot create or book subscriptions",
    async (mode) => {
      if (mode === "production") app.stage = mode
      else identity = mode as typeof identity
      const before = await state()
      const setup = await actions
        .createSetupIntent({ workspaceID: "wrk_first", plan: "20" })
        .catch((error: unknown) => error)
      const book = await actions.bookSubscription(booking()).catch((error: unknown) => error)
      expect(setup).toBeInstanceOf(Error)
      expect(book).toBeInstanceOf(Error)
      expect(calls).toEqual([])
      expect(await state()).toEqual(before)
    },
  )
  test.each([null, "cus_foreign", { id: "cus_foreign" }])(
    "payment ownership %j cannot be supplied by the browser",
    async (customer) => {
      paymentCustomer = customer
      const before = await state()
      const error = await actions.bookSubscription(booking()).catch((error: unknown) => error)
      expect(error).toBeInstanceOf(Error)
      expect(await state()).toEqual(before)
    },
  )
  test.each(["0", "__proto__", "invalid"])("invalid plan %s is rejected without billing changes", async (plan) => {
    const before = await state()
    const result = await actions.bookSubscription(booking(plan)).catch((error: unknown) => error)
    expect(result).toBeInstanceOf(Error)
    expect(calls).toEqual([])
    expect(await state()).toEqual(before)
  })
  test("stored card details come from Stripe and a replay preserves the booking time", async () => {
    paymentCustomer = { id: "cus_first" }
    await actions.bookSubscription(booking())
    const first = await state()
    expect(first).toMatchObject({
      payment_method_id: "pm_first",
      payment_method_type: "card",
      payment_method_last4: "4242",
      subscription_plan: "20",
    })
    await actions.bookSubscription(booking())
    expect(await state()).toEqual(first)
  })
  test("an active subscription cannot be overwritten", async () => {
    await pool.query("UPDATE billing SET subscription_id = 'sub_existing' WHERE workspace_id = 'wrk_first'")
    const before = await state()
    const error = await actions.bookSubscription(booking()).catch((error: unknown) => error)
    expect(error).toBeInstanceOf(Error)
    expect(await state()).toEqual(before)
  })
  test("workspace picker only returns live administrator workspaces", async () => {
    expect((await actions.getWorkspaces("20")).map((row) => row.id)).toEqual(["wrk_first"])
    app.stage = "production"
    expect(await actions.getWorkspaces("20")).toEqual([])
  })
  test("parallel setup requests create one customer for an administrator workspace", async () => {
    await pool.query("UPDATE billing SET customer_id = NULL WHERE workspace_id = 'wrk_first'")
    const results = await Promise.all(
      [1, 2, 3].map(() => actions.createSetupIntent({ workspaceID: "wrk_first", plan: "20" })),
    )
    expect(results).toEqual([
      { clientSecret: "fixture_secret" },
      { clientSecret: "fixture_secret" },
      { clientSecret: "fixture_secret" },
    ])
    expect(calls.filter((call) => call === "customer.create")).toHaveLength(1)
  })
})
