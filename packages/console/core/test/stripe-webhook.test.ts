import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test"
import { createPool, type RowDataPacket } from "mysql2/promise"
import { drizzle } from "drizzle-orm/mysql2"
import { and, eq, or, sql } from "drizzle-orm"
import Stripe from "stripe"
import { Actor } from "../src/actor"
import { BillingTable, PaymentTable } from "../src/schema/billing.sql"
import { centsToMicroCents } from "../src/util/price"

const mysqlURL = process.env.STODEX_TEST_MYSQL_URL

// Run against an isolated MySQL instance, e.g. mysql://root@127.0.0.1:43316.
// Each suite creates and drops its own database; no production credentials are used.
describe.skipIf(!mysqlURL)("Stripe webhook payment idempotency", () => {
  const name = `stodex_review_${crypto.randomUUID().replaceAll("-", "")}`
  const workspaceID = "wrk_webhook_test"
  const customerID = "cus_webhook_test"
  const secret = "whsec_stodex_local_test"
  const stripe = new Stripe("sk_test_stodex_local")
  const connection = new URL(mysqlURL ?? "mysql://root@127.0.0.1:43316")
  if (!["127.0.0.1", "localhost", "[::1]"].includes(connection.hostname)) {
    throw new Error("Webhook tests require a local MySQL instance")
  }
  const admin = createPool(connection.toString())
  connection.pathname = `/${name}`
  const pool = createPool({ uri: connection.toString(), connectionLimit: 12 })
  const database = drizzle({ client: pool })
  const subscription = (id = "sub_lite") => ({
    id,
    status: "active" as Stripe.Subscription.Status,
    customer: customerID,
    latest_invoice: "in_lite",
    default_payment_method: "pm_test" as string | null,
    metadata: { type: "lite", workspaceID, userID: "usr_lite" },
  })
  const subscriptions = new Map<string, ReturnType<typeof subscription>>()
  const customer = () => ({
    id: customerID,
    deleted: false,
    invoice_settings: {
      default_payment_method: null as string | null | { id: string; type: string; card?: { last4: string } },
    },
  })
  const customers = new Map<string, ReturnType<typeof customer>>()
  const customerReads: string[] = []
  const referralCalls: string[] = []
  let post: typeof import("../../app/src/routes/stripe/webhook").POST

  beforeAll(async () => {
    await admin.query("CREATE DATABASE ??", [name])
    await pool.query(`CREATE TABLE billing (
      id varchar(30) NOT NULL, workspace_id varchar(30) NOT NULL,
      customer_id varchar(255), balance bigint NOT NULL,
      payment_method_id varchar(255), payment_method_type varchar(32), payment_method_last4 varchar(4),
      reload boolean NOT NULL DEFAULT 1, reload_error varchar(255), time_reload_error timestamp(3) NULL,
      lite_subscription_id varchar(255), lite json,
      PRIMARY KEY (workspace_id, id), UNIQUE KEY customer_id (customer_id)
    ) ENGINE=InnoDB`)
    await pool.query(`CREATE TABLE lite (
      id varchar(30) NOT NULL, workspace_id varchar(30) NOT NULL, user_id varchar(30) NOT NULL,
      time_created timestamp(3) DEFAULT CURRENT_TIMESTAMP(3), time_updated timestamp(3) DEFAULT CURRENT_TIMESTAMP(3), time_deleted timestamp(3) NULL,
      rolling_usage bigint, weekly_usage bigint, monthly_usage bigint,
      time_rolling_updated timestamp(3) NULL, time_weekly_updated timestamp(3) NULL, time_monthly_updated timestamp(3) NULL,
      PRIMARY KEY (workspace_id, id), UNIQUE KEY workspace_user_id (workspace_id, user_id)
    ) ENGINE=InnoDB`)
    await pool.query(`CREATE TABLE payment (
      id varchar(30) NOT NULL, workspace_id varchar(30) NOT NULL,
      customer_id varchar(255), invoice_id varchar(255), payment_id varchar(255), amount bigint NOT NULL,
      time_refunded timestamp(3) NULL, enrichment json,
      time_created timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      time_updated timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), time_deleted timestamp(3) NULL,
      PRIMARY KEY (workspace_id, id)
    ) ENGINE=InnoDB`)
    mock.module("@opencode-ai/console-core/drizzle/index.js", () => ({
      and,
      eq,
      or,
      sql,
      Database: {
        use: (callback: (tx: typeof database) => Promise<unknown>) => callback(database),
        transaction: (callback: Parameters<typeof database.transaction>[0]) => database.transaction(callback),
      },
    }))
    mock.module("@opencode-ai/console-resource", () => ({ Resource: { STRIPE_WEBHOOK_SECRET: { value: secret } } }))
    mock.module("@opencode-ai/console-core/lite.js", () => ({ LiteData: { productID: () => "prod_lite" } }))
    mock.module("@opencode-ai/console-core/black.js", () => ({ BlackData: { productID: () => "prod_black" } }))
    mock.module("@opencode-ai/console-core/referral.js", () => ({
      Referral: {
        completeFromLiteSubscription: async (input: { workspaceID: string }) => referralCalls.push(input.workspaceID),
      },
    }))
    mock.module("@opencode-ai/console-core/billing.js", () => ({
      Billing: {
        get: () =>
          database
            .select({ customerID: BillingTable.customerID, liteSubscriptionID: BillingTable.liteSubscriptionID })
            .from(BillingTable)
            .where(eq(BillingTable.workspaceID, Actor.workspace()))
            .then((rows) => rows[0]),
        stripe: () => ({
          webhooks: stripe.webhooks,
          customers: {
            retrieve: async (id: string) => {
              customerReads.push(id)
              const current = customers.get(id)
              if (!current) throw new Error("Customer fixture unavailable")
              return structuredClone(current)
            },
          },
          paymentMethods: { retrieve: async (id: string) => ({ id, type: "card", card: { last4: "4242" } }) },
          subscriptions: {
            retrieve: async (id: string) => {
              const current = subscriptions.get(id)
              if (!current) throw new Error("Subscription fixture not found")
              return structuredClone(current)
            },
          },
          paymentIntents: {
            retrieve: async (id: string) => {
              if (!id.startsWith("pi_")) throw new Error("Expected PaymentIntent ID")
              return {
                payment_method: { id: "pm_test", type: "card", card: { last4: "4242" } },
                last_payment_error: { message: "fixture declined" },
              }
            },
          },
          invoices: {
            retrieve: async (id: string) => ({
              customer: customerID,
              payments: { data: id === "in_no_intent" ? [] : [{ payment: { payment_intent: `pi_${id}` } }] },
              discounts: [],
            }),
          },
        }),
      },
    }))
    post = (await import("../../app/src/routes/stripe/webhook")).POST
  })

  beforeEach(async () => {
    customers.clear()
    customers.set(customerID, customer())
    customerReads.length = 0
    subscriptions.clear()
    subscriptions.set("sub_lite", subscription())
    referralCalls.length = 0
    await pool.query("DELETE FROM lite")
    await pool.query("DELETE FROM payment")
    await pool.query("DELETE FROM billing")
    await pool.query("INSERT INTO billing (id, workspace_id, customer_id, balance) VALUES (?, ?, ?, 0)", [
      "bil_webhook_test",
      workspaceID,
      customerID,
    ])
  })

  afterAll(async () => {
    await pool.end()
    await admin.query("DROP DATABASE IF EXISTS ??", [name])
    await admin.end()
    mock.restore()
  })

  const checkout = (invoiceID: string) => ({
    type: "checkout.session.completed",
    object: {
      id: `cs_${invoiceID}`,
      mode: "payment",
      payment_status: "paid",
      customer: customerID,
      invoice: invoiceID,
      payment_intent: `pi_${invoiceID}`,
      metadata: { workspaceID, amount: "1000" },
    },
  })
  const invoice = (invoiceID: string, billingReason = "manual") => ({
    type: "invoice.payment_succeeded",
    object: {
      id: invoiceID,
      billing_reason: billingReason,
      customer: customerID,
      amount_paid: 1000,
      currency: "usd",
      metadata: { workspaceID, amount: "1000" },
      parent: { subscription_details: { subscription: "sub_test" } },
      lines: { data: [{ pricing: { price_details: { product: "prod_lite" } } }] },
    },
  })
  const refund = (invoiceID: string) => ({
    type: "charge.refunded",
    object: { id: `ch_${invoiceID}`, customer: customerID, payment_intent: `pi_${invoiceID}` },
  })
  const deliver = async (event: { type: string; object: object; previous?: object }, id = "evt_retry") => {
    const payload = JSON.stringify({
      id,
      object: "event",
      type: event.type,
      created: Math.floor(Date.now() / 1000),
      livemode: false,
      data: { object: event.object, previous_attributes: event.previous },
    })
    return post({
      request: new Request("http://localhost/stripe/webhook", {
        method: "POST",
        body: payload,
        headers: { "stripe-signature": await stripe.webhooks.generateTestHeaderStringAsync({ payload, secret }) },
      }),
    } as Parameters<typeof post>[0])
  }
  const balance = () =>
    database
      .select({ balance: BillingTable.balance })
      .from(BillingTable)
      .where(eq(BillingTable.workspaceID, workspaceID))
      .then((rows) => rows[0]!.balance)
  const payments = () => database.select().from(PaymentTable)
  const paymentState = () =>
    database
      .select({
        id: BillingTable.paymentMethodID,
        type: BillingTable.paymentMethodType,
        last4: BillingTable.paymentMethodLast4,
      })
      .from(BillingTable)
      .where(eq(BillingTable.workspaceID, workspaceID))
      .then((rows) => rows[0]!)
  const customerUpdate = (method: string | null, id = customerID) => ({
    type: "customer.updated",
    object: { id, invoice_settings: { default_payment_method: method } },
    previous: { invoice_settings: { default_payment_method: "pm_previous" } },
  })

  test("credits a checkout once across concurrent duplicate deliveries", async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, index) => deliver(checkout("in_checkout"), `evt_${index}`)),
    )
    expect(results.map((result) => result.status)).toEqual(Array(10).fill(200))
    expect(await balance()).toBe(centsToMicroCents(1000))
    expect(await payments()).toHaveLength(1)
    expect((await deliver(checkout("in_checkout"))).status).toBe(200)
    expect(await balance()).toBe(centsToMicroCents(1000))
  })

  test("deduplicates manual invoice retries and the same payment across event types", async () => {
    const results = await Promise.all([
      deliver(checkout("in_manual")),
      ...Array.from({ length: 6 }, () => deliver(invoice("in_manual"))),
    ])
    expect(results.every((result) => result.status === 200)).toBeTrue()
    expect(await balance()).toBe(centsToMicroCents(1000))
    expect(await payments()).toHaveLength(1)
  })

  test("different payments are both credited", async () => {
    const results = await Promise.all([deliver(checkout("in_one")), deliver(invoice("in_two"))])
    expect(results.every((result) => result.status === 200)).toBeTrue()
    expect(await balance()).toBe(centsToMicroCents(2000))
    expect(await payments()).toHaveLength(2)
  })

  test("a failed ledger insert rolls back the credit and permits a retry", async () => {
    await pool.query(
      "CREATE TRIGGER fail_payment BEFORE INSERT ON payment FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fixture ledger failure'",
    )
    try {
      expect((await deliver(checkout("in_rollback"))).status).toBe(500)
      expect(await balance()).toBe(0)
      expect(await payments()).toHaveLength(0)
    } finally {
      await pool.query("DROP TRIGGER fail_payment")
    }
    expect((await deliver(checkout("in_rollback"))).status).toBe(200)
    expect(await balance()).toBe(centsToMicroCents(1000))
  })

  test("refunds a top up once under parallel and repeated delivery", async () => {
    expect((await deliver(checkout("in_refund"))).status).toBe(200)
    const results = await Promise.all(Array.from({ length: 8 }, () => deliver(refund("in_refund"))))
    expect(results.every((result) => result.status === 200)).toBeTrue()
    expect(await balance()).toBe(0)
    expect((await payments())[0]!.timeRefunded).not.toBeNull()
    expect((await deliver(refund("in_refund"))).status).toBe(200)
    expect(await balance()).toBe(0)
  })

  test("deduplicates subscription ledger entries and refunds without changing top-up balance", async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, () => deliver(invoice("in_subscription", "subscription_cycle"))),
    )
    expect(results.every((result) => result.status === 200)).toBeTrue()
    expect(await payments()).toHaveLength(1)
    expect(await balance()).toBe(0)
    expect((await deliver(refund("in_subscription"))).status).toBe(200)
    expect((await deliver(refund("in_subscription"))).status).toBe(200)
    expect(await balance()).toBe(0)
  })

  test("rejects unsigned events with an HTTP response", async () => {
    const result = await post({
      request: new Request("http://localhost/stripe/webhook", { method: "POST", body: "{}" }),
    } as Parameters<typeof post>[0]).catch((error: unknown) => error)
    expect(result).toBeInstanceOf(Response)
    expect((result as Response).status).toBe(400)
  })
  test("rejects an invalid signature without persisting anything", async () => {
    const payload = JSON.stringify({
      type: "checkout.session.completed",
      data: { object: checkout("in_forged").object },
    })
    const response = await post({
      request: new Request("http://localhost/stripe/webhook", {
        method: "POST",
        body: payload,
        headers: {
          "stripe-signature": await stripe.webhooks.generateTestHeaderStringAsync({ payload, secret: "whsec_wrong" }),
        },
      }),
    } as Parameters<typeof post>[0])
    expect(response.status).toBe(400)
    expect(await balance()).toBe(0)
    expect(await payments()).toEqual([])
  })
  test("does not credit an unpaid checkout and credits the later asynchronous success once", async () => {
    const event = checkout("in_delayed")
    event.object.payment_status = "unpaid"
    expect((await deliver(event)).status).toBe(200)
    expect(await balance()).toBe(0)
    event.type = "checkout.session.async_payment_succeeded"
    event.object.payment_status = "paid"
    expect((await deliver(event)).status).toBe(200)
    expect((await deliver(event)).status).toBe(200)
    expect(await balance()).toBe(centsToMicroCents(1000))
    expect(await payments()).toHaveLength(1)
  })
  test.each(["-10", "10.5", "10junk", "Infinity"])(
    "invalid metadata amount %s cannot change balance",
    async (amount) => {
      const event = checkout("in_invalid")
      event.object.metadata.amount = amount
      expect((await deliver(event)).status).toBe(500)
      expect(await balance()).toBe(0)
      expect(await payments()).toHaveLength(0)
    },
  )
  test.each(["invoice.payment_failed", "invoice.payment_action_required"])(
    "%s resolves its actual PaymentIntent and disables reload",
    async (type) => {
      const event = invoice("in_failure")
      event.type = type
      expect((await deliver(event)).status).toBe(200)
      const [rows] = await pool.query("SELECT reload, reload_error FROM billing")
      expect(rows).toEqual([expect.objectContaining({ reload: 0, reload_error: "fixture declined" })])
    },
  )
  test("failure without a PaymentIntent still records the fallback error", async () => {
    const event = invoice("in_no_intent")
    event.type = "invoice.payment_failed"
    expect((await deliver(event)).status).toBe(200)
    const [rows] = await pool.query("SELECT reload, reload_error FROM billing")
    expect(rows).toEqual([expect.objectContaining({ reload: 0, reload_error: "workspace.reload.error.paymentFailed" })])
  })
  test("a late failure cannot disable reload after the invoice was credited", async () => {
    const event = invoice("in_late_failure")
    expect((await deliver(event)).status).toBe(200)
    event.type = "invoice.payment_failed"
    expect((await deliver(event)).status).toBe(200)
    const [rows] = await pool.query("SELECT reload FROM billing")
    expect(rows).toEqual([expect.objectContaining({ reload: 1 })])
  })
  test("removing the default payment method clears the stored method", async () => {
    await pool.query(
      "UPDATE billing SET payment_method_id='pm_old', payment_method_type='card', payment_method_last4='4242'",
    )
    expect(
      (
        await deliver({
          type: "customer.updated",
          object: { id: customerID, invoice_settings: { default_payment_method: null } },
          previous: { invoice_settings: { default_payment_method: "pm_old" } },
        })
      ).status,
    ).toBe(200)
    const [rows] = await pool.query("SELECT payment_method_id, payment_method_type, payment_method_last4 FROM billing")
    expect(rows).toEqual([
      expect.objectContaining({ payment_method_id: null, payment_method_type: null, payment_method_last4: null }),
    ])
  })
  test.each(["pm_old", null])("customer reconciliation ignores an old %s snapshot", async (method) => {
    customers.set(customerID, { ...customer(), invoice_settings: { default_payment_method: "pm_current" } })
    expect((await deliver(customerUpdate(method))).status).toBe(200)
    expect(await paymentState()).toEqual({ id: "pm_current", type: "card", last4: "4242" })
    expect(customerReads).toEqual([customerID])
  })

  test("customer reconciliation does not restore a removed payment method", async () => {
    await pool.query(
      "UPDATE billing SET payment_method_id='pm_old', payment_method_type='card', payment_method_last4='4242'",
    )
    expect((await deliver(customerUpdate("pm_old"))).status).toBe(200)
    expect(await paymentState()).toEqual({ id: null, type: null, last4: null })
  })

  test("customer reconciliation accepts the current expanded payment method", async () => {
    customers.set(customerID, {
      ...customer(),
      invoice_settings: { default_payment_method: { id: "pm_expanded", type: "card", card: { last4: "1234" } } },
    })
    expect((await deliver(customerUpdate("pm_old"))).status).toBe(200)
    expect(await paymentState()).toEqual({ id: "pm_expanded", type: "card", last4: "1234" })
  })

  test("customer reconciliation clears a deleted customer's payment method", async () => {
    await pool.query(
      "UPDATE billing SET payment_method_id='pm_old', payment_method_type='card', payment_method_last4='4242'",
    )
    customers.set(customerID, { ...customer(), deleted: true })
    expect((await deliver(customerUpdate("pm_old"))).status).toBe(200)
    expect(await paymentState()).toEqual({ id: null, type: null, last4: null })
  })

  test("customer reconciliation lookup failure retains the method and supports retry", async () => {
    await pool.query(
      "UPDATE billing SET payment_method_id='pm_saved', payment_method_type='card', payment_method_last4='4242'",
    )
    customers.clear()
    expect((await deliver(customerUpdate("pm_old"))).status).toBe(500)
    expect(await paymentState()).toEqual({ id: "pm_saved", type: "card", last4: "4242" })
    customers.set(customerID, { ...customer(), invoice_settings: { default_payment_method: "pm_current" } })
    expect((await deliver(customerUpdate("pm_old"))).status).toBe(200)
    expect(await paymentState()).toEqual({ id: "pm_current", type: "card", last4: "4242" })
  })

  test("customer reconciliation skips unknown customers and unrelated updates", async () => {
    expect((await deliver(customerUpdate("pm_foreign", "cus_foreign"))).status).toBe(200)
    expect((await deliver({ ...customerUpdate("pm_old"), previous: { name: "old name" } })).status).toBe(200)
    expect(customerReads).toEqual([])
    expect(await paymentState()).toEqual({ id: null, type: null, last4: null })
  })

  test("customer reconciliation converges after concurrent stale deliveries", async () => {
    customers.set(customerID, { ...customer(), invoice_settings: { default_payment_method: "pm_current" } })
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        deliver(customerUpdate(index % 2 ? "pm_old" : null), `evt_customer_${index}`),
      ),
    )
    expect(results.map((result) => result.status)).toEqual(Array(8).fill(200))
    expect(await paymentState()).toEqual({ id: "pm_current", type: "card", last4: "4242" })
  })

  test("customer reconciliation reads live state after waiting for the billing lock", async () => {
    customers.set(customerID, { ...customer(), invoice_settings: { default_payment_method: "pm_old" } })
    const lock = await pool.getConnection()
    await lock.beginTransaction()
    await lock.query("SELECT id FROM billing WHERE workspace_id=? FOR UPDATE", [workspaceID])
    const pending = deliver(customerUpdate("pm_old"))
    try {
      const deadline = Date.now() + 10_000
      while (true) {
        const [rows] = await admin.query<RowDataPacket[]>(
          "SELECT COUNT(*) AS count FROM performance_schema.data_lock_waits w JOIN performance_schema.data_locks l ON l.ENGINE_LOCK_ID=w.REQUESTING_ENGINE_LOCK_ID AND l.ENGINE=w.ENGINE WHERE l.OBJECT_SCHEMA=? AND l.OBJECT_NAME='billing'",
          [name],
        )
        if (Number(rows[0]?.count) > 0) break
        if (Date.now() >= deadline) throw new Error("Customer webhook did not reach the locked billing row")
        await Bun.sleep(25)
      }
      expect(customerReads).toEqual([])
      customers.set(customerID, { ...customer(), invoice_settings: { default_payment_method: "pm_current" } })
    } finally {
      await lock.commit()
      lock.release()
      await pending
    }
    expect((await pending).status).toBe(200)
    expect(await paymentState()).toEqual({ id: "pm_current", type: "card", last4: "4242" })
  }, 20_000)

  test("duplicate subscription creation preserves existing preferences and a single seat", async () => {
    const event = {
      type: "customer.subscription.created",
      object: {
        id: "sub_lite",
        customer: customerID,
        latest_invoice: "in_lite",
        default_payment_method: "pm_test",
        metadata: { type: "lite", workspaceID, userID: "usr_lite" },
      },
    }
    expect((await deliver(event)).status).toBe(200)
    await pool.query("UPDATE billing SET lite = JSON_OBJECT('useBalance', true)")
    const results = await Promise.all(Array.from({ length: 5 }, () => deliver(event)))
    expect(results.map((result) => result.status)).toEqual(Array(5).fill(200))
    const [seats] = await pool.query("SELECT user_id FROM lite")
    const [settings] = await pool.query("SELECT lite FROM billing")
    expect(seats).toHaveLength(1)
    expect(settings).toEqual([expect.objectContaining({ lite: { useBalance: true } })])
  })
  test("a manual invoice cannot credit a mismatched customer", async () => {
    const event = invoice("in_wrong_customer")
    event.object.customer = "cus_foreign"
    expect((await deliver(event)).status).toBe(500)
    expect(await balance()).toBe(0)
  })

  const liteState = async () => {
    const [billing] = await pool.query<RowDataPacket[]>(
      "SELECT lite_subscription_id AS id, lite, payment_method_id AS method FROM billing",
    )
    const [seats] = await pool.query<RowDataPacket[]>("SELECT user_id FROM lite ORDER BY user_id")
    return {
      id: billing[0]?.id as string | null,
      lite: billing[0]?.lite as unknown,
      method: billing[0]?.method as string | null,
      seats: seats.map((row) => row.user_id as string),
    }
  }

  test.each(["canceled", "incomplete_expired", "incomplete", "unpaid", "past_due", "paused"] as const)(
    "a stale creation cannot grant Lite access when its current status is %s",
    async (status) => {
      subscriptions.set("sub_lite", { ...subscription(), status })
      expect((await deliver({ type: "customer.subscription.created", object: subscription() })).status).toBe(200)
      expect(await liteState()).toEqual({ id: null, lite: null, method: null, seats: [] })
      expect(referralCalls).toEqual([])
    },
  )

  test("an incomplete creation without a payment method is acknowledged and activated by the later update", async () => {
    const object = { ...subscription(), status: "incomplete" as const, default_payment_method: null }
    subscriptions.set(object.id, object)
    expect((await deliver({ type: "customer.subscription.created", object })).status).toBe(200)
    expect(await liteState()).toEqual({ id: null, lite: null, method: null, seats: [] })
    subscriptions.set(object.id, subscription())
    expect((await deliver({ type: "customer.subscription.updated", object: subscription() })).status).toBe(200)
    expect(await liteState()).toEqual({ id: object.id, lite: {}, method: "pm_test", seats: ["usr_lite"] })
  })

  test("an active update can arrive before creation and uses the current payment method", async () => {
    subscriptions.set("sub_lite", { ...subscription(), default_payment_method: "pm_current" })
    expect((await deliver({ type: "customer.subscription.updated", object: subscription() })).status).toBe(200)
    await pool.query("UPDATE billing SET lite=JSON_OBJECT('useBalance', true)")
    expect((await deliver({ type: "customer.subscription.created", object: subscription() })).status).toBe(200)
    expect(await liteState()).toEqual({
      id: "sub_lite",
      lite: { useBalance: true },
      method: "pm_current",
      seats: ["usr_lite"],
    })
  })

  test.each(["active", "trialing"] as const)(
    "%s Lite access does not require a saved payment method",
    async (status) => {
      const object = { ...subscription(), status, default_payment_method: null }
      subscriptions.set(object.id, object)
      await pool.query("UPDATE billing SET payment_method_id='pm_existing'")
      expect((await deliver({ type: "customer.subscription.created", object })).status).toBe(200)
      expect(await liteState()).toEqual({ id: object.id, lite: {}, method: "pm_existing", seats: ["usr_lite"] })
    },
  )

  test("a late canceled creation cannot replace an active subscription", async () => {
    subscriptions.set("sub_old", { ...subscription("sub_old"), status: "canceled" })
    expect((await deliver({ type: "customer.subscription.created", object: subscription() })).status).toBe(200)
    await pool.query("UPDATE billing SET lite=JSON_OBJECT('useBalance', true)")
    expect((await deliver({ type: "customer.subscription.created", object: subscription("sub_old") })).status).toBe(200)
    expect(await liteState()).toEqual({
      id: "sub_lite",
      lite: { useBalance: true },
      method: "pm_test",
      seats: ["usr_lite"],
    })
  })

  test("replacement activation removes expired seats before an old cancellation arrives", async () => {
    await pool.query("UPDATE billing SET lite_subscription_id='sub_old', lite=JSON_OBJECT()")
    await pool.query("INSERT INTO lite (id, workspace_id, user_id) VALUES ('lite_old', ?, 'usr_old')", [workspaceID])
    subscriptions.set("sub_old", { ...subscription("sub_old"), status: "canceled" })
    expect((await deliver({ type: "customer.subscription.created", object: subscription() })).status).toBe(200)
    expect(await liteState()).toEqual({ id: "sub_lite", lite: {}, method: "pm_test", seats: ["usr_lite"] })
  })

  test("another active subscription cannot displace the workspace subscription", async () => {
    expect((await deliver({ type: "customer.subscription.created", object: subscription() })).status).toBe(200)
    subscriptions.set("sub_other", {
      ...subscription("sub_other"),
      metadata: { ...subscription().metadata, userID: "usr_other" },
    })
    expect(
      (await deliver({ type: "customer.subscription.created", object: subscriptions.get("sub_other")! })).status,
    ).toBe(500)
    expect(await liteState()).toEqual({ id: "sub_lite", lite: {}, method: "pm_test", seats: ["usr_lite"] })
  })

  test("subscription status is checked after waiting for the billing lock", async () => {
    const lock = await pool.getConnection()
    await lock.beginTransaction()
    await lock.query("SELECT id FROM billing FOR UPDATE")
    const pending = deliver({ type: "customer.subscription.created", object: subscription() })
    try {
      const deadline = Date.now() + 10_000
      for (;;) {
        const [rows] = await admin.query<RowDataPacket[]>(
          "SELECT COUNT(*) AS count FROM performance_schema.data_lock_waits waits JOIN performance_schema.data_locks locks ON waits.REQUESTING_ENGINE_LOCK_ID=locks.ENGINE_LOCK_ID AND waits.ENGINE=locks.ENGINE WHERE locks.OBJECT_SCHEMA=? AND locks.OBJECT_NAME='billing'",
          [name],
        )
        if (Number(rows[0]?.count) > 0) break
        if (Date.now() >= deadline) throw new Error("Webhook did not reach the locked billing row")
        await Bun.sleep(25)
      }
      subscriptions.set("sub_lite", { ...subscription(), status: "canceled" })
    } finally {
      await lock.commit()
      lock.release()
      await pending
    }
    expect((await pending).status).toBe(200)
    expect(await liteState()).toEqual({ id: null, lite: null, method: null, seats: [] })
  }, 20_000)

  test("concurrent creation and activation updates admit one seat", async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        deliver({
          type: index % 2 ? "customer.subscription.updated" : "customer.subscription.created",
          object: subscription(),
        }),
      ),
    )
    expect(results.map((result) => result.status)).toEqual(Array(8).fill(200))
    expect(await liteState()).toEqual({ id: "sub_lite", lite: {}, method: "pm_test", seats: ["usr_lite"] })
  })

  test("a subscription lookup failure preserves billing and can be retried", async () => {
    subscriptions.clear()
    expect((await deliver({ type: "customer.subscription.created", object: subscription() })).status).toBe(500)
    expect(await liteState()).toEqual({ id: null, lite: null, method: null, seats: [] })
    expect(referralCalls).toEqual([])
    subscriptions.set("sub_lite", subscription())
    expect((await deliver({ type: "customer.subscription.created", object: subscription() })).status).toBe(200)
    expect(await liteState()).toEqual({ id: "sub_lite", lite: {}, method: "pm_test", seats: ["usr_lite"] })
  })

  test.each(["customer", "workspace", "user"])(
    "a current subscription with a mismatched %s cannot grant access",
    async (field) => {
      const current = subscription()
      if (field === "customer") current.customer = "cus_foreign"
      if (field === "workspace") current.metadata.workspaceID = "wrk_foreign"
      if (field === "user") current.metadata.userID = "usr_foreign"
      subscriptions.set(current.id, current)
      expect((await deliver({ type: "customer.subscription.created", object: subscription() })).status).toBe(500)
      expect(await liteState()).toEqual({ id: null, lite: null, method: null, seats: [] })
      expect(referralCalls).toEqual([])
    },
  )

  test("failed replacement seat insertion rolls back the old subscription and its seats", async () => {
    await pool.query("UPDATE billing SET lite_subscription_id='sub_old', lite=JSON_OBJECT('useBalance', true)")
    await pool.query("INSERT INTO lite (id, workspace_id, user_id) VALUES ('lite_old', ?, 'usr_old')", [workspaceID])
    subscriptions.set("sub_old", { ...subscription("sub_old"), status: "canceled" })
    await pool.query(
      "CREATE TRIGGER fail_seat BEFORE INSERT ON lite FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='fixture seat failure'",
    )
    try {
      expect((await deliver({ type: "customer.subscription.created", object: subscription() })).status).toBe(500)
      expect(await liteState()).toEqual({ id: "sub_old", lite: { useBalance: true }, method: null, seats: ["usr_old"] })
      expect(referralCalls).toEqual([])
    } finally {
      await pool.query("DROP TRIGGER fail_seat")
    }
    expect((await deliver({ type: "customer.subscription.created", object: subscription() })).status).toBe(200)
    expect(await liteState()).toEqual({ id: "sub_lite", lite: {}, method: "pm_test", seats: ["usr_lite"] })
  })
})
