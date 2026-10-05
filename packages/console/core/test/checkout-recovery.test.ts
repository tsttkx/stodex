import { afterAll, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test"
import { Stripe } from "stripe"
import { drizzle } from "drizzle-orm/mysql2"
import { Actor } from "../src/actor"
import { createPool, readMigrations } from "./fixture/mysql"

const mysqlURL = process.env.STODEX_TEST_MYSQL_URL
describe.skipIf(!mysqlURL)("Checkout currency recovery with local Stripe HTTP and MySQL", () => {
  const name = `stodex_checkout_${crypto.randomUUID().replaceAll("-", "")}`
  const connection = new URL(mysqlURL ?? "mysql://root@127.0.0.1:43316")
  if (!["127.0.0.1", "localhost", "[::1]"].includes(connection.hostname)) throw new Error("Local MySQL required")
  const admin = createPool(connection.toString())
  connection.pathname = `/${name}`
  const pool = createPool({ uri: connection.toString(), multipleStatements: true })
  const database = drizzle({ client: pool })
  const currencyError = "You cannot combine currencies on a single customer"
  const calls: { path: string; query: Record<string, string> }[] = []
  const expired: string[] = []
  let intents: { id: string; status: string }[] = []
  let sessions: Record<string, { id: string; status: string }[]> = {}
  let createCount = 0
  let createError = currencyError
  let retryError = ""
  let Billing: typeof import("../src/billing").Billing
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const url = new URL(request.url)
      calls.push({ path: url.pathname, query: Object.fromEntries(url.searchParams) })
      if (url.pathname === "/v1/checkout/sessions" && request.method === "POST") {
        const error = createCount++ === 0 ? createError : retryError
        return error
          ? Response.json({ error: { type: "invalid_request_error", message: error } }, { status: 400 })
          : Response.json({ id: "cs_new", object: "checkout.session", url: `${url.origin}/complete` })
      }
      if (url.pathname === "/v1/payment_intents/search") {
        const matches = url.searchParams.get("query")?.includes("customer:'cus_fixture'")
          ? intents.filter((intent) => !["canceled", "processing", "succeeded"].includes(intent.status))
          : []
        return Response.json({
          object: "search_result",
          data: matches.slice(0, 1),
          has_more: matches.length > 1,
          next_page: "next",
        })
      }
      if (url.pathname === "/v1/payment_intents") {
        const offset = url.searchParams.has("starting_after")
          ? intents.findIndex((item) => item.id === url.searchParams.get("starting_after")) + 1
          : 0
        return Response.json({
          object: "list",
          url: url.pathname,
          data: intents.slice(offset, offset + 1),
          has_more: offset + 1 < intents.length,
        })
      }
      if (url.pathname === "/v1/checkout/sessions") {
        const items = (sessions[url.searchParams.get("payment_intent") ?? ""] ?? []).filter(
          (item) => !url.searchParams.has("status") || item.status === url.searchParams.get("status"),
        )
        const offset = url.searchParams.has("starting_after")
          ? items.findIndex((item) => item.id === url.searchParams.get("starting_after")) + 1
          : 0
        return Response.json({
          object: "list",
          url: url.pathname,
          data: items.slice(offset, offset + 1),
          has_more: offset + 1 < items.length,
        })
      }
      const match = /^\/v1\/checkout\/sessions\/([^/]+)\/expire$/.exec(url.pathname)
      if (match) {
        const session = Object.values(sessions)
          .flat()
          .find((item) => item.id === match[1])
        if (session?.status !== "open")
          return Response.json(
            { error: { type: "invalid_request_error", message: "Session is not open" } },
            { status: 400 },
          )
        expired.push(match[1])
        return Response.json({ id: match[1], object: "checkout.session", status: "expired" })
      }
      return Response.json(
        { error: { type: "invalid_request_error", message: `Unexpected fixture path ${url.pathname}` } },
        { status: 400 },
      )
    },
  })

  beforeAll(async () => {
    await admin.query("CREATE DATABASE ??", [name])
    for (const migration of readMigrations()) await pool.query(migration.sql.join("\n"))
    await pool.query(
      "INSERT INTO workspace (id, name) VALUES ('wrk_fixture', 'Fixture'); INSERT INTO account (id) VALUES ('acc_fixture'); INSERT INTO auth (id, provider, subject, account_id) VALUES ('aut_fixture', 'email', 'fixture@example.test', 'acc_fixture'); INSERT INTO user (id, workspace_id, account_id, name, role) VALUES ('usr_fixture', 'wrk_fixture', 'acc_fixture', 'Fixture', 'admin')",
    )
    mock.module("@opencode-ai/console-resource", () => ({
      Resource: {
        Database: { host: "unused.invalid", username: "fixture", password: "fixture" },
        STRIPE_SECRET_KEY: { value: "sk_test_fixture" },
        ZEN_LITE_PRICE: { price: "price_fixture", product: "prod_fixture" },
      },
    }))
    mock.module("drizzle-orm/planetscale-serverless", () => ({ drizzle: () => database }))
    Billing = (await import("../src/billing")).Billing
    const stripe = new Stripe("sk_test_fixture", {
      host: "127.0.0.1",
      port: server.port,
      protocol: "http",
      httpClient: Stripe.createFetchHttpClient(),
      maxNetworkRetries: 0,
    })
    spyOn(Billing, "stripe").mockReturnValue(stripe)
  }, 120_000)
  beforeEach(async () => {
    calls.length = 0
    expired.length = 0
    intents = [{ id: "pi_pending", status: "requires_payment_method" }]
    sessions = { pi_pending: [{ id: "cs_pending", status: "open" }] }
    createCount = 0
    createError = currencyError
    retryError = ""
    await pool.query(
      "DELETE FROM billing; INSERT INTO billing (id, workspace_id, customer_id, balance) VALUES ('bil_fixture', 'wrk_fixture', 'cus_fixture', 0)",
    )
  })
  afterAll(async () => {
    await server.stop(true)
    await pool.end()
    await admin.query("DROP DATABASE IF EXISTS ??", [name])
    await admin.end()
    mock.restore()
  })
  const checkout = () =>
    Actor.provide(
      "user",
      { workspaceID: "wrk_fixture", userID: "usr_fixture", accountID: "acc_fixture", role: "admin" },
      () => Billing.generateLiteCheckoutUrl({ successUrl: `${server.url}success`, cancelUrl: `${server.url}cancel` }),
    )

  test("successful checkout does not inspect or expire existing sessions", async () => {
    createError = ""
    expect(await checkout()).toBe(`${server.url}complete`)
    expect(calls).toHaveLength(1)
  })
  test("unrelated Stripe errors are propagated without recovery", async () => {
    createError = "Fixture customer is unavailable"
    const error = await checkout().catch((error: unknown) => error)
    expect(error).toMatchObject({ type: "StripeInvalidRequestError", message: createError })
    expect(calls).toHaveLength(1)
  })
  test.each(["missing", "completed", "expired"])(
    "an intent with %s checkout preserves the original error",
    async (state) => {
      sessions =
        state === "missing"
          ? {}
          : { pi_pending: [{ id: "cs_pending", status: state === "completed" ? "complete" : "expired" }] }
      const error = await checkout().catch((error: unknown) => error)
      expect(error).toMatchObject({ type: "StripeInvalidRequestError", message: currencyError })
      expect(expired).toEqual([])
      expect(createCount).toBe(1)
    },
  )
  test("recovery reads all intent and session pages and skips settled intents", async () => {
    intents = ["succeeded", "processing", "canceled", "requires_payment_method", "requires_action"].map(
      (status, index) => ({ id: `pi_${index}`, status }),
    )
    sessions = Object.fromEntries(
      intents.map((intent) => [
        intent.id,
        [
          { id: `cs_${intent.id}_first`, status: "open" },
          { id: `cs_${intent.id}_second`, status: "open" },
        ],
      ]),
    )
    expect(await checkout()).toBe(`${server.url}complete`)
    expect(expired).toEqual(["cs_pi_3_first", "cs_pi_3_second", "cs_pi_4_first", "cs_pi_4_second"])
    expect(calls.filter((call) => call.path === "/v1/payment_intents")).toHaveLength(5)
    expect(
      calls
        .filter((call) => call.path === "/v1/checkout/sessions" && call.query.payment_intent)
        .every((call) => call.query.customer === "cus_fixture" && call.query.status === "open"),
    ).toBe(true)
    expect(createCount).toBe(2)
  })
  test("recovery without a known customer cannot inspect another customer's payments", async () => {
    await pool.query("UPDATE billing SET customer_id = NULL")
    const error = await checkout().catch((error: unknown) => error)
    expect(error).toMatchObject({ message: currencyError })
    expect(calls).toHaveLength(1)
  })
  test("a failed retry is surfaced once without another expiration pass", async () => {
    retryError = "Fixture retry refused"
    const error = await checkout().catch((error: unknown) => error)
    expect(error).toMatchObject({ message: retryError })
    expect(createCount).toBe(2)
    expect(expired).toEqual(["cs_pending"])
  })
})
