import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test"
import { createPool } from "mysql2/promise"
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
  let post: typeof import("../../app/src/routes/stripe/webhook").POST

  beforeAll(async () => {
    await admin.query("CREATE DATABASE ??", [name])
    await pool.query(`CREATE TABLE billing (
      id varchar(30) NOT NULL, workspace_id varchar(30) NOT NULL,
      customer_id varchar(255), balance bigint NOT NULL,
      payment_method_id varchar(255), payment_method_type varchar(32), payment_method_last4 varchar(4),
      reload_error varchar(255), time_reload_error timestamp(3) NULL,
      PRIMARY KEY (workspace_id, id), UNIQUE KEY customer_id (customer_id)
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
    mock.module("@opencode-ai/console-core/referral.js", () => ({ Referral: {} }))
    mock.module("@opencode-ai/console-core/billing.js", () => ({
      Billing: {
        get: () =>
          database
            .select({ customerID: BillingTable.customerID })
            .from(BillingTable)
            .where(eq(BillingTable.workspaceID, Actor.workspace()))
            .then((rows) => rows[0]),
        stripe: () => ({
          webhooks: stripe.webhooks,
          paymentIntents: {
            retrieve: async () => ({ payment_method: { id: "pm_test", type: "card", card: { last4: "4242" } } }),
          },
          invoices: {
            retrieve: async (id: string) => ({
              payments: { data: [{ payment: { payment_intent: `pi_${id}` } }] },
              discounts: [],
            }),
          },
        }),
      },
    }))
    post = (await import("../../app/src/routes/stripe/webhook")).POST
  })

  beforeEach(async () => {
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
  const deliver = async (event: { type: string; object: object }, id = "evt_retry") => {
    const payload = JSON.stringify({
      id,
      object: "event",
      type: event.type,
      created: Math.floor(Date.now() / 1000),
      livemode: false,
      data: { object: event.object },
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
})
