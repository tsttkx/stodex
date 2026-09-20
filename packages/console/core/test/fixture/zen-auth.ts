import { mock } from "bun:test"
import { Database } from "bun:sqlite"
import { and, eq, getTableColumns, getTableName, inArray, isNull, lt, or, sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/mysql-proxy"
import { Actor } from "../../src/actor"
import { BillingTable, LiteTable, SubscriptionTable } from "../../src/schema/billing.sql"
import { KeyTable } from "../../src/schema/key.sql"
import { ModelTable } from "../../src/schema/model.sql"
import { ProviderTable } from "../../src/schema/provider.sql"
import { UserTable } from "../../src/schema/user.sql"
import { WorkspaceTable } from "../../src/schema/workspace.sql"

// Execute the handler's real Drizzle SELECT and revocation UPDATE locally.
// These statements use SQL shared by MySQL and SQLite; no remote service is used.
export const sqlite = new Database(":memory:")
const tables = [
  BillingTable,
  LiteTable,
  SubscriptionTable,
  KeyTable,
  ModelTable,
  ProviderTable,
  UserTable,
  WorkspaceTable,
]
for (const table of tables) {
  sqlite.exec(
    `CREATE TABLE \`${getTableName(table)}\` (${Object.values(getTableColumns(table))
      .map((column) => `\`${column.name}\``)
      .join(", ")})`,
  )
}
const database = drizzle(async (query, params) => {
  const statement = sqlite.query(query.replaceAll("now()", "CURRENT_TIMESTAMP"))
  if (query.startsWith("select")) return { rows: statement.values(...params) }
  const result = statement.run(...params)
  return { rows: [{ affectedRows: result.changes, insertId: Number(result.lastInsertRowid) }] }
})
let user: typeof import("../../src/user").User

export async function setup() {
  mock.module("@opencode-ai/console-resource", () => ({
    Resource: { App: { stage: "test" }, ZEN_LITE_PRICE: {} },
  }))
  mock.module("@opencode-ai/console-core/drizzle/index.js", () => ({
    and,
    eq,
    inArray,
    isNull,
    lt,
    or,
    sql,
    Database: { use: <T>(fn: (tx: typeof database) => Promise<T>) => fn(database) },
  }))
  mock.module("@opencode-ai/console-core/billing.js", () => ({ Billing: {} }))
  mock.module("@opencode-ai/console-core/workspace.js", () => ({ Workspace: {} }))
  mock.module("@opencode-ai/console-core/model.js", () => ({
    ZenData: { list: () => ({ models: { fixture: { providers: [] } }, providers: {} }) },
  }))
  mock.module("../../../app/src/routes/zen/util/redis", () => ({
    buildRateLimitKey: () => "fixture",
    getRedis: () => ({ mget: async () => [0] }),
  }))
  user = (await import("../../src/user")).User
}

export function reset() {
  for (const table of tables) sqlite.exec(`DELETE FROM \`${getTableName(table)}\``)
  sqlite.exec("INSERT INTO workspace (id, region) VALUES ('wrk_one', '[\"us\"]')")
  sqlite.exec("INSERT INTO billing (id, workspace_id, balance) VALUES ('bil_one', 'wrk_one', 0)")
  sqlite.exec("INSERT INTO user (id, workspace_id, role) VALUES ('usr_one', 'wrk_one', 'member')")
  sqlite.exec(
    "INSERT INTO `key` (id, workspace_id, user_id, `key`) VALUES ('key_one', 'wrk_one', 'usr_one', 'sk-fixture')",
  )
}

export function removeMember() {
  return Actor.provide(
    "user",
    {
      workspaceID: "wrk_one",
      userID: "usr_admin",
      accountID: "acc_admin",
      role: "admin",
    },
    () => user.remove("usr_one"),
  )
}
