import { mock } from "bun:test"
import { drizzle } from "drizzle-orm/mysql2"
import { createPool } from "mysql2/promise"

const connection = new URL(process.env.STODEX_TEST_MYSQL_URL!)
if (
  !["127.0.0.1", "localhost", "[::1]"].includes(connection.hostname) ||
  !connection.pathname.startsWith("/stodex_maintenance_")
) {
  throw new Error("Dedicated local maintenance database required")
}
const script = process.argv[2]
if (script !== "freeze-workspace.ts" && script !== "credit-workspace.ts")
  throw new Error("Unexpected maintenance script")
const pool = createPool({ uri: connection.toString() })
const database = drizzle({ client: pool })
mock.module("@opencode-ai/console-resource", () => ({
  Resource: {
    Database: { host: "unused.invalid", username: "fixture", password: "fixture" },
    STRIPE_SECRET_KEY: { value: "sk_test_fixture" },
    ZEN_LITE_PRICE: { price: "price_fixture", product: "prod_fixture" },
  },
}))
mock.module("drizzle-orm/planetscale-serverless", () => ({ drizzle: () => database }))
process.argv = [process.execPath, script, ...process.argv.slice(3)]
try {
  await import(new URL(`../../script/${script}`, import.meta.url).href)
} finally {
  await pool.end()
}
