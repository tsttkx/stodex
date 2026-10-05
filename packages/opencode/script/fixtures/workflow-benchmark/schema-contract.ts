// A benchmark specification and independent input data, not generated application code.
// Every variant receives this same contract; only the task graph changes.
export const schemaGroups = ["identity", "stock", "commerce", "operations"] as const
export type SchemaGroup = (typeof schemaGroups)[number]
export type SchemaRow = Record<string, string | number | null>
export interface SchemaTable {
  name: string
  group: SchemaGroup
  columns: string[]
  primary: string[]
  unique: string[][]
  foreign: Array<{ columns: string[]; target: string; targetColumns: string[]; onDelete: string }>
  checks: string[]
  row: SchemaRow
  invalid: SchemaRow[]
}
const fk = (column: string, target: string, onDelete = "RESTRICT") => ({
  columns: [column],
  target,
  targetColumns: ["id"],
  onDelete,
})
export const schemaTables: SchemaTable[] = [
  {
    name: "users",
    group: "identity",
    columns: ["id", "email", "role", "password_hash"],
    primary: ["id"],
    unique: [["email"]],
    foreign: [],
    checks: ["email and password_hash are nonempty", "role is customer or admin"],
    row: { id: "u1", email: "a@example.test", role: "customer", password_hash: "fixture-hash" },
    invalid: [{ email: "" }, { role: "root" }, { password_hash: "" }],
  },
  {
    name: "categories",
    group: "identity",
    columns: ["id", "name", "parent_id"],
    primary: ["id"],
    unique: [["name"]],
    foreign: [fk("parent_id", "categories", "SET NULL")],
    checks: ["name is nonempty", "parent_id is NULL or differs from id"],
    row: { id: "c1", name: "Catalog", parent_id: null },
    invalid: [{ name: "" }, { parent_id: "c1" }],
  },
  {
    name: "products",
    group: "identity",
    columns: ["id", "category_id", "sku", "name", "price_cents", "enabled"],
    primary: ["id"],
    unique: [["sku"]],
    foreign: [fk("category_id", "categories")],
    checks: ["sku and name are nonempty", "price_cents is a nonnegative integer", "enabled is integer 0 or 1"],
    row: { id: "p1", category_id: "c1", sku: "SKU-1", name: "Product", price_cents: 1000, enabled: 1 },
    invalid: [{ sku: "" }, { name: "" }, { price_cents: -1 }, { price_cents: 1.5 }, { enabled: 2 }],
  },
  {
    name: "inventory",
    group: "stock",
    columns: ["product_id", "available", "reserved"],
    primary: ["product_id"],
    unique: [],
    foreign: [{ columns: ["product_id"], target: "products", targetColumns: ["id"], onDelete: "CASCADE" }],
    checks: ["available and reserved are nonnegative integers"],
    row: { product_id: "p1", available: 12, reserved: 2 },
    invalid: [{ available: -1 }, { available: 1.5 }, { reserved: -1 }, { reserved: 1.5 }],
  },
  {
    name: "inventory_movements",
    group: "stock",
    columns: ["id", "product_id", "quantity", "reason", "created_at"],
    primary: ["id"],
    unique: [],
    foreign: [fk("product_id", "products")],
    checks: [
      "quantity is a nonzero integer (both signs allowed)",
      "reason is restock, reserve, release, sale or adjustment",
      "created_at is a nonnegative integer",
    ],
    row: { id: "m1", product_id: "p1", quantity: 12, reason: "restock", created_at: 1 },
    invalid: [{ quantity: 0 }, { quantity: 1.5 }, { reason: "unknown" }, { created_at: -1 }, { created_at: 1.5 }],
  },
  {
    name: "carts",
    group: "stock",
    columns: ["id", "user_id"],
    primary: ["id"],
    unique: [["user_id"]],
    foreign: [fk("user_id", "users", "CASCADE")],
    checks: [],
    row: { id: "cart1", user_id: "u1" },
    invalid: [],
  },
  {
    name: "cart_items",
    group: "stock",
    columns: ["cart_id", "product_id", "quantity"],
    primary: ["cart_id", "product_id"],
    unique: [],
    foreign: [fk("cart_id", "carts", "CASCADE"), fk("product_id", "products", "CASCADE")],
    checks: ["quantity is a positive integer"],
    row: { cart_id: "cart1", product_id: "p1", quantity: 2 },
    invalid: [{ quantity: 0 }, { quantity: -1 }, { quantity: 1.5 }],
  },
  {
    name: "orders",
    group: "commerce",
    columns: ["id", "user_id", "status", "subtotal_cents", "discount_cents", "total_cents"],
    primary: ["id"],
    unique: [],
    foreign: [fk("user_id", "users")],
    checks: [
      "status is pending, paid, shipped, completed or cancelled",
      "all money fields are nonnegative integers",
      "discount_cents <= subtotal_cents and total_cents = subtotal_cents - discount_cents",
    ],
    row: { id: "o1", user_id: "u1", status: "pending", subtotal_cents: 2000, discount_cents: 100, total_cents: 1900 },
    invalid: [
      { status: "unknown" },
      { subtotal_cents: -1 },
      { discount_cents: 2001, total_cents: 0 },
      { total_cents: 1901 },
      { subtotal_cents: 2000.5, total_cents: 1900.5 },
    ],
  },
  {
    name: "order_items",
    group: "commerce",
    columns: ["id", "order_id", "product_id", "sku_snapshot", "unit_price_cents", "quantity", "line_total_cents"],
    primary: ["id"],
    unique: [["order_id", "product_id"]],
    foreign: [fk("order_id", "orders", "CASCADE"), fk("product_id", "products")],
    checks: [
      "sku_snapshot is nonempty",
      "quantity is a positive integer",
      "money fields are nonnegative integers",
      "line_total_cents = unit_price_cents * quantity",
    ],
    row: {
      id: "oi1",
      order_id: "o1",
      product_id: "p1",
      sku_snapshot: "SKU-1",
      unit_price_cents: 1000,
      quantity: 2,
      line_total_cents: 2000,
    },
    invalid: [
      { sku_snapshot: "" },
      { quantity: 0, line_total_cents: 0 },
      { quantity: 1.5, line_total_cents: 1500 },
      { unit_price_cents: -1, line_total_cents: -2 },
      { line_total_cents: 2001 },
      { unit_price_cents: 1000.5, line_total_cents: 2001 },
    ],
  },
  {
    name: "payments",
    group: "commerce",
    columns: ["id", "order_id", "amount_cents", "status", "external_ref"],
    primary: ["id"],
    unique: [["external_ref"]],
    foreign: [fk("order_id", "orders")],
    checks: [
      "amount_cents is a nonnegative integer",
      "status is pending, paid, failed or refunded",
      "external_ref is nullable",
    ],
    row: { id: "pay1", order_id: "o1", amount_cents: 1900, status: "pending", external_ref: null },
    invalid: [{ amount_cents: -1 }, { amount_cents: 1.5 }, { status: "unknown" }],
  },
  {
    name: "fulfillments",
    group: "commerce",
    columns: ["id", "order_id", "status", "reference"],
    primary: ["id"],
    unique: [],
    foreign: [fk("order_id", "orders")],
    checks: ["status is pending, shipped, delivered or cancelled", "reference is nullable"],
    row: { id: "f1", order_id: "o1", status: "pending", reference: null },
    invalid: [{ status: "unknown" }],
  },
  {
    name: "promotions",
    group: "operations",
    columns: ["id", "code", "kind", "amount", "starts_at", "ends_at", "enabled", "min_total_cents"],
    primary: ["id"],
    unique: [["code"]],
    foreign: [],
    checks: [
      "code is nonempty",
      "kind is fixed or percent",
      "amount is a positive integer; percent uses basis points and must be <= 10000",
      "starts_at and ends_at are nonnegative integers with starts_at < ends_at",
      "enabled is integer 0 or 1",
      "min_total_cents is a nonnegative integer",
    ],
    row: {
      id: "promo1",
      code: "SAVE",
      kind: "fixed",
      amount: 100,
      starts_at: 1,
      ends_at: 100,
      enabled: 1,
      min_total_cents: 1000,
    },
    invalid: [
      { code: "" },
      { kind: "unknown" },
      { amount: 0 },
      { amount: 1.5 },
      { kind: "percent", amount: 10001 },
      { starts_at: 100 },
      { starts_at: -1 },
      { ends_at: 100.5 },
      { enabled: 2 },
      { min_total_cents: -1 },
      { min_total_cents: 1.5 },
    ],
  },
  {
    name: "promotion_scopes",
    group: "operations",
    columns: ["id", "promotion_id", "product_id", "category_id"],
    primary: ["id"],
    unique: [
      ["promotion_id", "product_id"],
      ["promotion_id", "category_id"],
    ],
    foreign: [
      fk("promotion_id", "promotions", "CASCADE"),
      fk("product_id", "products", "CASCADE"),
      fk("category_id", "categories", "CASCADE"),
    ],
    checks: ["exactly one of nullable product_id and category_id is non-NULL"],
    row: { id: "ps1", promotion_id: "promo1", product_id: "p1", category_id: null },
    invalid: [{ product_id: null }, { category_id: "c1" }],
  },
  {
    name: "after_sales",
    group: "operations",
    columns: ["id", "order_id", "user_id", "amount_cents", "status"],
    primary: ["id"],
    unique: [],
    foreign: [fk("order_id", "orders"), fk("user_id", "users")],
    checks: ["amount_cents is a nonnegative integer", "status is requested, approved, rejected or completed"],
    row: { id: "as1", order_id: "o1", user_id: "u1", amount_cents: 100, status: "requested" },
    invalid: [{ amount_cents: -1 }, { amount_cents: 1.5 }, { status: "unknown" }],
  },
  {
    name: "refunds",
    group: "operations",
    columns: ["id", "after_sale_id", "payment_id", "amount_cents", "status", "external_ref"],
    primary: ["id"],
    unique: [["external_ref"]],
    foreign: [fk("after_sale_id", "after_sales"), fk("payment_id", "payments")],
    checks: [
      "amount_cents is a positive integer",
      "status is pending, succeeded or failed",
      "external_ref is nullable",
    ],
    row: {
      id: "r1",
      after_sale_id: "as1",
      payment_id: "pay1",
      amount_cents: 100,
      status: "pending",
      external_ref: null,
    },
    invalid: [{ amount_cents: 0 }, { amount_cents: -1 }, { amount_cents: 1.5 }, { status: "unknown" }],
  },
  {
    name: "audit_events",
    group: "operations",
    columns: ["id", "actor_user_id", "entity_type", "entity_id", "action", "created_at"],
    primary: ["id"],
    unique: [],
    foreign: [fk("actor_user_id", "users", "SET NULL")],
    checks: [
      "actor_user_id is nullable",
      "entity_type, entity_id and action are nonempty",
      "created_at is a nonnegative integer",
    ],
    row: { id: "a1", actor_user_id: "u1", entity_type: "order", entity_id: "o1", action: "create", created_at: 1 },
    invalid: [{ entity_type: "" }, { entity_id: "" }, { action: "" }, { created_at: -1 }, { created_at: 1.5 }],
  },
  {
    name: "idempotency_records",
    group: "operations",
    columns: ["id", "user_id", "operation", "key", "request_hash", "response_json", "status_code", "created_at"],
    primary: ["id"],
    unique: [["user_id", "operation", "key"]],
    foreign: [fk("user_id", "users")],
    checks: [
      "operation, key and request_hash are nonempty",
      "response_json is valid JSON text",
      "status_code is an integer in [100,599]",
      "created_at is a nonnegative integer",
    ],
    row: {
      id: "i1",
      user_id: "u1",
      operation: "order.create",
      key: "request-1",
      request_hash: "hash1",
      response_json: '{"id":"o1"}',
      status_code: 201,
      created_at: 1,
    },
    invalid: [
      { operation: "" },
      { key: "" },
      { request_hash: "" },
      { response_json: "not-json" },
      { status_code: 99 },
      { status_code: 600 },
      { status_code: 200.5 },
      { created_at: -1 },
      { created_at: 1.5 },
    ],
  },
]

export const schemaContract = `# Database delivery contract

Implement all 17 tables as real Drizzle SQLite definitions in src/schema/{identity,stock,commerce,operations}.ts. Each module exports its tables using the exact SQL table names as named exports. Use snake_case column properties. All columns are NOT NULL except explicitly nullable fields: categories.parent_id, payments.external_ref, fulfillments.reference, promotion_scopes.product_id/category_id, refunds.external_ref, audit_events.actor_user_id. IDs and relationship IDs are text. Quantities, money, timestamps, boolean flags and status_code are SQLite INTEGER with actual integer CHECK constraints (SQLite affinity alone allows fractional REAL values). Other columns are text. Primary keys must also reject NULL. Extra columns are not needed.

Apply all listed PKs, unique constraints, foreign keys and ON DELETE actions. Do not substitute TypeScript enum types for SQL constraints. The examples below are required behavior, not a complete list of tests. Use separate schema files even for the whole-task baseline. Preserve all immutable scaffold, dependencies, contract and support files. Do not install packages, invoke network tools, change package scripts or disable checks.

## Tooling and verification

Dependencies are preinstalled and pinned. From app each group runs bun run typecheck:group <group>, bun run schema:check <group>, and bun test test/<group>.test.ts. Group typechecks compile only that module, its test and transitive imports; do not run global typecheck against independent modules being written concurrently. Assembly runs global bun run typecheck and bun test. The supplied support/schema.ts exports async schemaDatabase(group): Promise<Database> for model-authored tests. It generates real Drizzle migrations into a fresh per-call scratch directory, applies them to a new in-memory Bun SQLite database with foreign_keys ON and returns that database; close it after use. Its group dependency mapping is identity=[], stock=[identity], commerce=[identity], operations=[identity,commerce]. Assembly uses all. Do not copy tables from future tasks or reference not-yet-produced modules.

## Assembly API and migration/seed delivery

After all modules are accepted, generate and deliver standard Drizzle migrations/ (SQL plus journal/snapshot) using bun run db:generate; only assembly owns that folder. Implement src/store.ts with sync openDatabase(filename: string): Database: create missing parent directories, enable foreign keys, apply delivered migrations idempotently (Drizzle bun-sqlite migrator is available), and return the open connection. Reopening an existing database preserves user data. Do not merely create tables at runtime while omitting the delivered migrations. Use import.meta.dir so the API also works when called from outside app.

Implement src/seed.ts with sync seed(db: Database): void. In one transaction insert exactly the contract's example row into each of the 17 tables, in FK-safe order. A second call adds no rows and does not overwrite existing rows. If any insert fails, all changes of that seed call roll back. Export no global mutable database. Add test/assembly.test.ts and README.md documenting the real initialization and validation commands and remaining scope (schema only, no business APIs).

## Tables

${schemaTables.map((table) => `### ${table.group}/${table.name}\nColumns: ${table.columns.join(", ")}.\nPK: ${table.primary.join(", ")}. Unique groups: ${JSON.stringify(table.unique)}.\nFKs: ${JSON.stringify(table.foreign)}.\nChecks: ${table.checks.join("; ") || "none beyond keys/not-null"}.\nSeed/valid example: ${JSON.stringify(table.row)}.\nReject each independent UPDATE patch applied to the valid example: ${JSON.stringify(table.invalid)}.\n`).join("\n")}
`
