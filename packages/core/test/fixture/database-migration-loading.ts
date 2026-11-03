// Each invocation gets a new module cache; observe which inputs actual database admission opens.
const mode = process.argv[2]
const loaded = { schema: 0, registry: 0, implementations: 0 }
Bun.plugin({ name: "database-migration-inputs", setup(build) {
  build.onLoad({ filter: /[\\/]database[\\/](?:schema\.gen\.ts|migration\.gen\.ts|migration[\\/][^\\/]+\.ts)$/ }, async (args) => {
    const kind = args.path.endsWith("schema.gen.ts") ? "schema"
      : args.path.endsWith("migration.gen.ts") ? "registry" : "implementations"
    loaded[kind]++
    if (kind === "schema" ? mode !== "empty" : mode !== "pending" && mode !== "rollback") {
      throw new Error("UNEXPECTED_DATABASE_MIGRATION_INPUT: " + args.path)
    }
    return { loader: "ts", contents: await Bun.file(args.path).text() }
  })
} })
const { Database } = await import("../../src/database/database")
const { Effect } = await import("effect")
const { sql } = await import("drizzle-orm")
const result = await Effect.runPromise(Effect.gen(function* () {
  const database = yield* Database.Service
  const journal = yield* database.db.all<{ id: string }>(sql.raw("SELECT id FROM migration ORDER BY id"))
  return journal.map((row) => row.id)
}).pipe(Effect.provide(Database.layerFromPath(process.argv[3]!)), Effect.scoped))
  .then((ids) => ({ ids }), (error: unknown) => ({ error: String(error) }))
console.log(JSON.stringify({ ...result, loaded }))
