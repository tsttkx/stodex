import { afterAll, beforeAll, expect, test } from "bun:test"
import { readMigrationFiles } from "drizzle-orm/migrator"
import { getTableConfig } from "drizzle-orm/mysql-core"
import { fileURLToPath } from "node:url"
import { geoStat, modelStat, providerStat } from "./schema"

const enabled = process.env.STODEX_TEST_MYSQL === "1"
const container = `stodex-review-migrations-${crypto.randomUUID()}`
const migrations = readMigrationFiles({ migrationsFolder: fileURLToPath(new URL("../../migrations", import.meta.url)) })

beforeAll(async () => {
  if (!enabled) return
  await command([
    "docker",
    "run",
    "--detach",
    "--rm",
    "--network",
    "none",
    "--cpus",
    "1",
    "--memory",
    "1g",
    "--name",
    container,
    "--label",
    "stodex.review=migrations-test",
    "-e",
    "MYSQL_ALLOW_EMPTY_PASSWORD=yes",
    "mysql:8.4",
    "--skip-log-bin",
  ])
  const deadline = Date.now() + 120_000
  while (true) {
    const process = Bun.spawn(
      ["docker", "exec", container, "mysqladmin", "ping", "-uroot", "--protocol=tcp", "-h127.0.0.1", "--silent"],
      { stdout: "ignore", stderr: "ignore" },
    )
    if ((await process.exited) === 0) break
    if (Date.now() > deadline) throw new Error("Isolated MySQL did not become ready")
    await Bun.sleep(500)
  }
}, 130_000)

afterAll(async () => {
  if (enabled) await command(["docker", "rm", "--force", container])
})

test.skipIf(!enabled)(
  "fresh migrations preserve distinct periods and match declared indexes",
  async () => {
    await sql("CREATE DATABASE fresh")
    await sql(migrations.flatMap((migration) => migration.sql).join("\n"), "fresh")
    for (const table of [modelStat, providerStat, geoStat]) {
      const schema = getTableConfig(table)
      const dimension = schema.name === "geo_stat" ? "country" : "provider"
      const extra = schema.name === "model_stat" ? ", model" : ""
      const values = schema.name === "model_stat" ? ", 'test-model'" : ""
      await sql(
        `INSERT INTO ${schema.name} (grain, period_key, ${dimension}${extra}) VALUES ('day', '2026-10-01', 'US'${values}), ('day', '2026-10-02', 'US'${values})`,
        "fresh",
      )
      expect(await sql(`SELECT COUNT(*) FROM ${schema.name}`, "fresh")).toBe("2")
      for (const index of schema.indexes) {
        const columns = await sql(
          `SELECT COLUMN_NAME FROM information_schema.statistics WHERE TABLE_SCHEMA='fresh' AND TABLE_NAME='${schema.name}' AND INDEX_NAME='${index.config.name}' ORDER BY SEQ_IN_INDEX`,
        )
        expect(columns.split("\n")).toEqual(
          index.config.columns.map((column) => ("name" in column ? column.name : "expression")),
        )
      }
    }
  },
  60_000,
)

test.skipIf(!enabled).each([false, true])(
  "period-key migration preserves populated daily and ISO week history: added=%s",
  async (added) => {
    const database = added ? "partial" : "populated"
    await sql(`CREATE DATABASE ${database}`)
    await sql(
      migrations
        .slice(0, 3)
        .flatMap((migration) => migration.sql)
        .join("\n"),
      database,
    )
    for (const table of ["model_stat", "provider_stat", "geo_stat"]) {
      const dimension = table === "geo_stat" ? "country" : "provider"
      const extra = table === "model_stat" ? ", model" : ""
      const values = table === "model_stat" ? ", 'test-model'" : ""
      await sql(
        `INSERT INTO ${table} (grain, period_start, period_end, ${dimension}${extra}) VALUES
      ('day', '2020-12-31', '2021-01-01', 'US'${values}),
      ('day', '2021-01-01', '2021-01-02', 'US'${values}),
      ('week', '2020-12-28', '2021-01-04', 'US'${values}),
      ('week', '2021-01-04', '2021-01-11', 'US'${values})`,
        database,
      )
    }
    if (added) await sql(migrations[3].sql.join("\n"), database)
    await sql(
      migrations
        .slice(added ? 4 : 3)
        .flatMap((migration) => migration.sql)
        .join("\n"),
      database,
    )
    for (const table of ["model_stat", "provider_stat", "geo_stat"]) {
      expect((await sql(`SELECT period_key FROM ${table} ORDER BY period_key`, database)).split("\n")).toEqual([
        "2020-12-31",
        "2020-W53",
        "2021-01-01",
        "2021-W01",
      ])
    }
  },
  60_000,
)

test.skipIf(!enabled)(
  "forward repair upgrades already deployed indexes without losing existing records",
  async () => {
    await sql("CREATE DATABASE deployed")
    const repairIndex = migrations.findIndex((migration) => migration.name === "20261003000000_period_indexes")
    expect(repairIndex).toBeGreaterThan(0)
    await sql(
      migrations
        .slice(0, repairIndex)
        .flatMap((migration) => migration.sql)
        .join("\n"),
      "deployed",
    )
    for (const table of [modelStat, providerStat, geoStat]) {
      const schema = getTableConfig(table)
      const dimension = schema.name === "geo_stat" ? "country" : "provider"
      const extra = schema.name === "model_stat" ? ", model" : ""
      const values = schema.name === "model_stat" ? ", 'test-model'" : ""
      const indexes = schema.indexes.map(
        (index) =>
          `DROP INDEX ${index.config.name}, ADD ${index.config.unique ? "UNIQUE " : ""}INDEX ${index.config.name} (${index.config.columns
            .filter((column) => "name" in column && column.name !== "period_key")
            .map((column) => ("name" in column ? column.name : ""))
            .join(",")})`,
      )
      await sql(
        `ALTER TABLE ${schema.name} ${indexes.join(",")}; INSERT INTO ${schema.name} (grain, period_key, ${dimension}${extra}) VALUES ('day', '2026-10-01', 'US'${values});`,
        "deployed",
      )
    }
    const repair = migrations.find((migration) => migration.name === "20261003000000_period_indexes")
    expect(repair).toBeDefined()
    await sql(repair!.sql.join("\n"), "deployed")
    for (const table of ["model_stat", "provider_stat", "geo_stat"]) {
      const dimension = table === "geo_stat" ? "country" : "provider"
      const extra = table === "model_stat" ? ", model" : ""
      const values = table === "model_stat" ? ", 'test-model'" : ""
      await sql(
        `INSERT INTO ${table} (grain, period_key, ${dimension}${extra}) VALUES ('day', '2026-10-02', 'US'${values})`,
        "deployed",
      )
      expect((await sql(`SELECT period_key FROM ${table} ORDER BY period_key`, "deployed")).split("\n")).toEqual([
        "2026-10-01",
        "2026-10-02",
      ])
    }
  },
  60_000,
)

async function sql(statement: string, database?: string) {
  return command(
    [
      "docker",
      "exec",
      "-i",
      container,
      "mysql",
      "-uroot",
      "--batch",
      "--skip-column-names",
      ...(database ? [database] : []),
    ],
    statement,
  )
}

async function command(cmd: string[], input?: string) {
  const process = Bun.spawn(cmd, {
    stdin: input === undefined ? "ignore" : new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exit] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ])
  if (exit !== 0) throw new Error(stderr || stdout || `Command failed: ${cmd[0]}`)
  return stdout.trim()
}
