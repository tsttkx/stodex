import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test"
import { createPool, type RowDataPacket } from "mysql2/promise"
import { drizzle } from "drizzle-orm/mysql2"
import { Actor } from "../src/actor"

const mysqlURL = process.env.STODEX_TEST_MYSQL_URL

describe.skipIf(!mysqlURL)("Billing ownership and coupon admission", () => {
  const name = `stodex_billing_${crypto.randomUUID().replaceAll("-", "")}`
  const connection = new URL(mysqlURL ?? "mysql://root@127.0.0.1:43316")
  if (!["127.0.0.1", "localhost", "[::1]"].includes(connection.hostname)) throw new Error("Local MySQL required")
  const admin = createPool(connection.toString())
  connection.pathname = `/${name}`
  const pool = createPool({ uri: connection.toString(), connectionLimit: 12 })
  const database = drizzle({ client: pool })
  const stripeCalls: string[] = []
  let Billing: typeof import("../src/billing").Billing

  beforeAll(async () => {
    await admin.query("CREATE DATABASE ??", [name])
    await pool.query(
      "CREATE TABLE billing (id varchar(30), workspace_id varchar(30) PRIMARY KEY, balance bigint NOT NULL)",
    )
    await pool.query(`CREATE TABLE payment (id varchar(30), workspace_id varchar(30), customer_id varchar(255), invoice_id varchar(255), payment_id varchar(255), amount bigint NOT NULL, enrichment json, time_refunded timestamp(3) NULL,
      time_created timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), time_updated timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), time_deleted timestamp(3) NULL, PRIMARY KEY(workspace_id, id))`)
    await pool.query(
      "CREATE TABLE coupon (email varchar(255), type varchar(32), time_redeemed timestamp(3) NULL, PRIMARY KEY(email, type))",
    )
    await mock.module("@opencode-ai/console-resource", () => ({
      Resource: {
        Database: { host: "unused.invalid", username: "fixture", password: "fixture" },
        ZEN_LITE_PRICE: {},
        STRIPE_SECRET_KEY: { value: "sk_test_fixture" },
      },
    }))
    await mock.module("drizzle-orm/planetscale-serverless", () => ({ drizzle: () => database }))
    await mock.module("stripe", () => ({
      Stripe: class {
        static createFetchHttpClient() {
          return {}
        }
        paymentIntents = {
          retrieve: async (id: string) => {
            stripeCalls.push(id)
            return { latest_charge: `ch_${id}` }
          },
        }
        charges = { retrieve: async (id: string) => ({ receipt_url: `https://stripe.example.test/${id}` }) }
      },
    }))
    Billing = (await import("../src/billing")).Billing
  })
  beforeEach(async () => {
    stripeCalls.length = 0
    await pool.query("DELETE FROM payment")
    await pool.query("DELETE FROM coupon")
    await pool.query("DELETE FROM billing")
    await pool.query("INSERT INTO billing VALUES ('bil_one', 'wrk_one', 0), ('bil_other', 'wrk_other', 0)")
  })
  afterAll(async () => {
    await pool.end()
    await admin.query("DROP DATABASE IF EXISTS ??", [name])
    await admin.end()
    mock.restore()
  })
  const actor = <T>(callback: () => T, workspaceID = "wrk_one") =>
    Actor.provide(
      "user",
      {
        workspaceID,
        userID: "usr_one",
        accountID: "acc_one",
        role: "admin",
      },
      callback,
    )
  const balances = async () => {
    const [rows] = await pool.query<RowDataPacket[]>("SELECT balance FROM billing ORDER BY workspace_id")
    return rows.map((row) => Number(row.balance))
  }

  test.each(["pi_other", "pi_missing", "pi_deleted"])(
    "rejects inaccessible receipt %s before contacting Stripe",
    async (paymentID) => {
      await pool.query(
        "INSERT INTO payment (id, workspace_id, payment_id, amount, time_deleted) VALUES ('pay_other', 'wrk_other', 'pi_other', 100, NULL), ('pay_deleted', 'wrk_one', 'pi_deleted', 100, NOW())",
      )
      const error = await actor(() => Billing.generateReceiptUrl({ paymentID })).catch((error: unknown) => error)
      expect(error).toEqual(new Error("Payment not found"))
      expect(stripeCalls).toEqual([])
    },
  )
  test("allows a receipt in the active workspace", async () => {
    await pool.query(
      "INSERT INTO payment (id, workspace_id, payment_id, amount) VALUES ('pay_one', 'wrk_one', 'pi_one', 100)",
    )
    expect(await actor(() => Billing.generateReceiptUrl({ paymentID: "pi_one" }))).toBe(
      "https://stripe.example.test/ch_pi_one",
    )
    expect(stripeCalls).toEqual(["pi_one"])
  })
  test("concurrent redemptions credit a coupon once, including across workspaces", async () => {
    await pool.query("INSERT INTO coupon VALUES ('one@example.test', 'BUILDATHON', NULL)")
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, index) =>
        actor(() => Billing.redeemCoupon("one@example.test", "BUILDATHON"), index % 2 ? "wrk_one" : "wrk_other"),
      ),
    )
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1)
    expect((await balances()).reduce((sum, balance) => sum + balance, 0)).toBe(50_000_000_000)
    const [payments] = await pool.query<RowDataPacket[]>("SELECT id FROM payment")
    expect(payments).toHaveLength(1)
  })
  test("failed credit rolls back coupon redemption and can be retried", async () => {
    await pool.query("INSERT INTO coupon VALUES ('one@example.test', 'BUILDATHON', NULL)")
    await pool.query(
      "CREATE TRIGGER reject_credit BEFORE INSERT ON payment FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fixture insert rejected'",
    )
    try {
      const error = await actor(() => Billing.redeemCoupon("one@example.test", "BUILDATHON")).catch(
        (error: unknown) => error,
      )
      expect(error).toBeInstanceOf(Error)
    } finally {
      await pool.query("DROP TRIGGER reject_credit")
    }
    expect(await balances()).toEqual([0, 0])
    const [coupons] = await pool.query<RowDataPacket[]>("SELECT time_redeemed FROM coupon")
    expect(coupons[0].time_redeemed).toBeNull()
    await actor(() => Billing.redeemCoupon("one@example.test", "BUILDATHON"))
    expect(await balances()).toEqual([50_000_000_000, 0])
  }, 20_000)
  test("first-month discount records remain safe to repeat", async () => {
    await actor(() => Billing.redeemCoupon("one@example.test", "GO1MONTH50"))
    await actor(() => Billing.redeemCoupon("one@example.test", "GO1MONTH50"))
    const [coupons] = await pool.query<RowDataPacket[]>("SELECT time_redeemed FROM coupon")
    expect(coupons).toHaveLength(1)
    expect(coupons[0].time_redeemed).not.toBeNull()
    expect(await balances()).toEqual([0, 0])
  })
})
