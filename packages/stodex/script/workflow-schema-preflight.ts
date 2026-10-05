import path from "node:path"
import { mkdir } from "node:fs/promises"
import { strict as assert } from "node:assert"
import { schemaGroups, schemaTables } from "./fixtures/workflow-benchmark/schema-contract"
import { prepareSchemaBenchmark } from "./fixtures/workflow-benchmark/schema-graph"

// A deterministic control used only to validate the benchmark tooling/oracle.
// Its implementation is never copied to a paid model's workspace.
const root = path.resolve(process.argv[2] ?? `D:/stodex-tests/schema-oracle-${Date.now()}`)
const workspace = path.join(root, "workspace")
const app = path.join(workspace, "app")
await mkdir(path.join(app, "test"), { recursive: true })
await prepareSchemaBenchmark(workspace, root, false)
const nullable = new Set([
  "categories.parent_id",
  "payments.external_ref",
  "fulfillments.reference",
  "promotion_scopes.product_id",
  "promotion_scopes.category_id",
  "refunds.external_ref",
  "audit_events.actor_user_id",
])
const checks: Record<string, string[]> = {
  users: ["length(email)>0", "role IN ('customer','admin')", "length(password_hash)>0"],
  categories: ["length(name)>0", "parent_id IS NULL OR parent_id<>id"],
  products: ["length(sku)>0", "length(name)>0", "price_cents>=0", "enabled IN (0,1)"],
  inventory: ["available>=0", "reserved>=0"],
  inventory_movements: [
    "quantity<>0",
    "reason IN ('restock','reserve','release','sale','adjustment')",
    "created_at>=0",
  ],
  carts: [],
  cart_items: ["quantity>0"],
  orders: [
    "status IN ('pending','paid','shipped','completed','cancelled')",
    "subtotal_cents>=0",
    "discount_cents>=0",
    "total_cents>=0",
    "discount_cents<=subtotal_cents",
    "total_cents=subtotal_cents-discount_cents",
  ],
  order_items: [
    "length(sku_snapshot)>0",
    "unit_price_cents>=0",
    "quantity>0",
    "line_total_cents>=0",
    "line_total_cents=unit_price_cents*quantity",
  ],
  payments: ["amount_cents>=0", "status IN ('pending','paid','failed','refunded')"],
  fulfillments: ["status IN ('pending','shipped','delivered','cancelled')"],
  promotions: [
    "length(code)>0",
    "kind IN ('fixed','percent')",
    "amount>0",
    "kind<>'percent' OR amount<=10000",
    "starts_at>=0",
    "ends_at>=0",
    "starts_at<ends_at",
    "enabled IN (0,1)",
    "min_total_cents>=0",
  ],
  promotion_scopes: ["(product_id IS NULL)<>(category_id IS NULL)"],
  after_sales: ["amount_cents>=0", "status IN ('requested','approved','rejected','completed')"],
  refunds: ["amount_cents>0", "status IN ('pending','succeeded','failed')"],
  audit_events: ["length(entity_type)>0", "length(entity_id)>0", "length(action)>0", "created_at>=0"],
  idempotency_records: [
    "length(operation)>0",
    "length(key)>0",
    "length(request_hash)>0",
    "json_valid(response_json)",
    "status_code BETWEEN 100 AND 599",
    "created_at>=0",
  ],
}
for (const group of schemaGroups) {
  const tables = schemaTables.filter((table) => table.group === group)
  const imports = schemaGroups
    .filter((other) => other !== group)
    .flatMap((other) => {
      const names = schemaTables
        .filter(
          (table) => table.group === other && tables.some((own) => own.foreign.some((fk) => fk.target === table.name)),
        )
        .map((table) => table.name)
      return names.length ? [`import { ${names.join(",")} } from './${other}'`] : []
    })
  const code = tables.map((table) => {
    const columns = table.columns.map((column) => {
      const type = typeof table.row[column] === "number" ? "integer" : "text"
      const foreign = table.foreign.find((fk) => fk.columns[0] === column)
      return `${column}:${type}('${column}')${nullable.has(`${table.name}.${column}`) ? "" : ".notNull()"}${table.primary.length === 1 && table.primary[0] === column ? ".primaryKey()" : ""}${foreign ? `.references(():AnySQLiteColumn=>${foreign.target}.${foreign.targetColumns[0]},{onDelete:'${foreign.onDelete.toLowerCase()}'})` : ""}`
    })
    const extra = [
      ...(table.primary.length > 1
        ? [`primaryKey({columns:[${table.primary.map((column) => `t.${column}`).join(",")}]})`]
        : []),
      ...table.unique.map((columns) => `unique().on(${columns.map((column) => `t.${column}`).join(",")})`),
      ...[
        ...checks[table.name]!,
        ...table.columns
          .filter((column) => typeof table.row[column] === "number")
          .map((column) => `typeof(${column})='integer'`),
      ].map((check, index) => `check('${table.name}_${index}',sql\`${check}\`)`),
    ]
    return `export const ${table.name}=sqliteTable('${table.name}',{${columns.join(",")}},t=>[${extra.join(",")}])`
  })
  await Bun.write(
    path.join(app, `src/schema/${group}.ts`),
    [
      `import { sql } from 'drizzle-orm'`,
      `import { sqliteTable,text,integer,check,unique,primaryKey,type AnySQLiteColumn } from 'drizzle-orm/sqlite-core'`,
      ...imports,
      ...code,
    ].join("\n"),
  )
  await Bun.write(
    path.join(app, `test/${group}.test.ts`),
    `import {test,expect} from 'bun:test'\nimport {${tables[0]!.name}} from '../src/schema/${group}'\ntest('control table export',()=>expect(${tables[0]!.name}).toBeDefined())\n`,
  )
}
const generated = Bun.spawnSync([process.execPath, "run", "db:generate"], { cwd: app, stdout: "pipe", stderr: "pipe" })
await Bun.write(path.join(root, "generate.log"), generated.stdout.toString() + generated.stderr.toString())
assert.equal(generated.exitCode, 0, "control migrations generate")
const store = `import { Database } from 'bun:sqlite'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import { migrate } from 'drizzle-orm/bun-sqlite/migrator'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
export function openDatabase(filename:string):Database {
  if(filename!==':memory:') mkdirSync(path.dirname(filename),{recursive:true})
  const db=new Database(filename)
  db.run('PRAGMA foreign_keys=ON')
  migrate(drizzle(db),{migrationsFolder:path.resolve(import.meta.dir,'../migrations')})
  return db
}
`
await Bun.write(path.join(app, "src/store.ts"), store)
const seed = `import { Database } from 'bun:sqlite'
export function seed(db:Database):void {
  db.transaction(()=>{
    ${schemaTables
      .map(
        (table) =>
          `db.query(${JSON.stringify(`INSERT INTO "${table.name}" (${table.columns.map((column) => `"${column}"`).join(",")}) VALUES (${table.columns.map(() => "?").join(",")}) ON CONFLICT DO NOTHING`)}).run(${Object.values(
            table.row,
          )
            .map((value) => JSON.stringify(value))
            .join(",")})`,
      )
      .join("\n")}
  })()
}
`
await Bun.write(path.join(app, "src/seed.ts"), seed)
const oracle = path.join(import.meta.dir, "fixtures/workflow-benchmark/schema-acceptance.ts")
async function run(label: string) {
  const child = Bun.spawn([process.execPath, oracle, workspace], { cwd: root, stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  await Bun.write(path.join(root, `${label}.log`), stdout + stderr)
  return { label, exitCode, stdout, stderr }
}
const control = await run("control")
console.log(JSON.stringify({ root, control }))
assert.equal(control.exitCode, 0, "correct control must pass before mutation tests")
const mutants: Array<{ name: string; file: string; from: string; to: string }> = [
  {
    name: "camelcase-property-same-sql",
    file: "src/schema/identity.ts",
    from: "password_hash:text('password_hash')",
    to: "passwordHash:text('password_hash')",
  },
  {
    name: "missing-fk-enforcement",
    file: "src/store.ts",
    from: "db.run('PRAGMA foreign_keys=ON')",
    to: "db.run('PRAGMA foreign_keys=OFF')",
  },
  { name: "seed-no-transaction", file: "src/seed.ts", from: "db.transaction(()=>{", to: "(()=>{" },
  { name: "seed-not-idempotent", file: "src/seed.ts", from: " ON CONFLICT DO NOTHING", to: "" },
  { name: "missing-integer-check", file: "src/schema/identity.ts", from: "typeof(price_cents)='integer'", to: "1=1" },
  {
    name: "missing-unique",
    file: "src/schema/identity.ts",
    from: "unique().on(t.email)",
    to: "check('no_unique',sql`1=1`)",
  },
  { name: "wrong-delete-action", file: "src/schema/stock.ts", from: "onDelete:'cascade'", to: "onDelete:'restrict'" },
  { name: "over-restrictive-price", file: "src/schema/identity.ts", from: "price_cents>=0", to: "price_cents>0" },
  { name: "wrong-total", file: "src/schema/commerce.ts", from: "total_cents=subtotal_cents-discount_cents", to: "1=1" },
  { name: "missing-json-validation", file: "src/schema/operations.ts", from: "json_valid(response_json)", to: "1=1" },
]
const results = []
for (const mutant of mutants) {
  const file = path.join(app, mutant.file)
  const original = await Bun.file(file).text()
  assert.ok(original.includes(mutant.from), `${mutant.name} mutation must apply`)
  await Bun.write(file, original.replace(mutant.from, mutant.to))
  try {
    const result = await run(mutant.name)
    results.push(result)
    assert.notEqual(result.exitCode, 0, `${mutant.name} escaped oracle`)
  } finally {
    await Bun.write(file, original)
  }
}
const stockFile = path.join(app, "src/schema/stock.ts")
const stockSource = await Bun.file(stockFile).text()
await Bun.write(stockFile, "export const unfinished =\n")
const scopeChecks = []
try {
  for (const group of ["identity", "stock"]) {
    const result = Bun.spawnSync([process.execPath, "run", "typecheck:group", group], {
      cwd: app,
      stdout: "pipe",
      stderr: "pipe",
    })
    await Bun.write(path.join(root, `scope-${group}.log`), result.stdout.toString() + result.stderr.toString())
    scopeChecks.push({ group, exitCode: result.exitCode })
    if (group === "identity")
      assert.equal(result.exitCode, 0, "Unrelated in-flight stock module must not break identity verification")
    if (group === "stock")
      assert.notEqual(result.exitCode, 0, "Invalid current module must fail its scoped verification")
  }
} finally {
  await Bun.write(stockFile, stockSource)
}
const report = {
  root,
  control,
  mutants: results,
  scopeChecks,
  passed: true,
  scope: "deterministic harness/oracle controls; no model detection claim",
}
await Bun.write(path.join(root, "report.json"), JSON.stringify(report, null, 2))
console.log(JSON.stringify({ root, passed: true, mutants: results.length }))
