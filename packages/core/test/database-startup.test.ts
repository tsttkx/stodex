import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { startupEnvironment } from "./fixture/startup-environment"
import { tmpdir } from "./fixture/tmpdir"

const directory = path.resolve(import.meta.dir, "../src/database/migration")

test("Database and every registered migration can be required synchronously in source order", async () => {
  await using temp = await tmpdir()
  const env = await startupEnvironment(temp.path)
  const expected = [...new Bun.Glob("*.ts").scanSync({ cwd: directory })]
    .map(file => path.basename(file, ".ts")).sort()
  const result = await command([process.execPath, "-e", `
    const { migrations } = require(${JSON.stringify(path.resolve(directory, "../migration.gen.ts"))});
    const { migrationIDs } = require(${JSON.stringify(path.resolve(directory, "../migration-ids.gen.ts"))});
    const { Database } = require(${JSON.stringify(path.resolve(directory, "../database.ts"))});
    const { Effect } = require(${JSON.stringify(import.meta.resolve("effect"))});
    const { sql } = require(${JSON.stringify(import.meta.resolve("drizzle-orm"))});
    const expected = ${JSON.stringify(expected)};
    const implementations = expected.map(id => require(${JSON.stringify(directory)} + "/" + id + ".ts").default);
    const registered = await Effect.runPromise(Effect.gen(function* () {
      const database = yield* Database.Service;
      return yield* database.db.all(sql.raw("SELECT id FROM migration ORDER BY id"));
    }).pipe(Effect.provide(Database.layerFromPath(":memory:")), Effect.scoped));
    console.log(JSON.stringify({
      ids: migrations.map(migration => migration.id),
      lookupIDs: migrationIDs,
      sameImplementations: implementations.every((migration, index) => migration === migrations[index]),
      executable: migrations.every(migration => typeof migration.up === "function"),
      registered: registered.map(row => row.id),
    }));
  `], env)
  expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: "" })
  expect(expected.length).toBeGreaterThan(0)
  expect(JSON.parse(result.stdout)).toEqual({
    ids: expected,
    lookupIDs: expected,
    sameImplementations: true,
    executable: true,
    registered: expected,
  })
}, 20_000)

test("the generated migration IDs match implementations without importing their runtime", async () => {
  await using temp = await tmpdir()
  const env = await startupEnvironment(temp.path)
  const entry = path.join(temp.path, "migration-ids.ts")
  await Bun.write(entry, `
    Bun.plugin({ name: "migration-ids-only", setup(build) {
      build.onLoad({ filter: /[\\\\/](effect|drizzle-orm)(@|[\\\\/])/ }, () => {
        throw new Error("Migration ID lookup loaded runtime dependencies")
      });
      build.onLoad({ filter: /[\\\\/]database[\\\\/]migration[\\\\/]/ }, () => {
        throw new Error("Migration ID lookup loaded an implementation")
      });
    } });
    const { migrationIDs } = await import(${JSON.stringify(path.resolve(directory, "../migration-ids.gen.ts"))});
    console.log(JSON.stringify(migrationIDs));
  `)
  const result = await command([process.execPath, "run", entry], env)
  expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: "" })
  const { migrations } = await import("@stodex-ai/core/database/migration.gen")
  expect(JSON.parse(result.stdout)).toEqual(migrations.map((migration) => migration.id))
})

test("database admission loads schema only for empty databases and migrations only for a pending journal", async () => {
  await using temp = await tmpdir()
  const env = await startupEnvironment(temp.path)
  const file = path.join(temp.path, "real.sqlite")
  const { migrationIDs } = await import("@stodex-ai/core/database/migration-ids.gen")
  const inspect = async (mode: string, filename = file) => {
    const result = await command([process.execPath, "run", path.join(import.meta.dir, "fixture/database-migration-loading.ts"), mode, filename], env)
    expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: "" })
    return JSON.parse(result.stdout) as {
      ids?: readonly string[]; error?: string; loaded: { schema: number; registry: number; implementations: number }
    }
  }
  const none = { schema: 0, registry: 0, implementations: 0 }
  expect(await inspect("empty")).toEqual({ ids: migrationIDs, loaded: { ...none, schema: 1 } })
  expect(await inspect("current")).toEqual({ ids: migrationIDs, loaded: none })

  const edit = (statements: string) => {
    using database = new Database(file)
    database.exec(statements)
  }
  edit("CREATE TABLE __drizzle_migrations(name TEXT); INSERT INTO __drizzle_migrations SELECT id FROM migration; DROP TABLE migration")
  expect(await inspect("legacy")).toEqual({ ids: migrationIDs, loaded: none })

  // A real failing third statement must roll back the new table, both indexes and the journal entry.
  const id = "20261004164944_share-delete"
  edit("DROP TABLE session_share_delete; DELETE FROM migration WHERE id = '" + id + "'; " +
    "CREATE TABLE collision(value TEXT); CREATE INDEX session_share_delete_placement_idx ON collision(value)")
  const failed = await inspect("rollback")
  expect(failed.error).toBeDefined()
  expect(failed.loaded).toEqual({ schema: 0, registry: 1, implementations: migrationIDs.length })
  {
    using database = new Database(file)
    expect(database.query("SELECT id FROM migration WHERE id = ?").get(id)).toBeNull()
    expect(database.query("SELECT name FROM sqlite_master WHERE name = 'session_share_delete'").get()).toBeNull()
  }
  edit("DROP TABLE collision")
  expect(await inspect("pending")).toEqual({
    ids: migrationIDs, loaded: { schema: 0, registry: 1, implementations: migrationIDs.length },
  })
  expect(await inspect("current")).toEqual({ ids: migrationIDs, loaded: none })
  {
    using database = new Database(file)
    expect(database.query("SELECT name FROM sqlite_master WHERE name = 'session_share_delete_placement_idx'").get())
      .toEqual({ name: "session_share_delete_placement_idx" })
  }

  const invalid = path.join(temp.path, "invalid.sqlite")
  {
    using database = new Database(invalid)
    database.exec("CREATE TABLE other(value TEXT)")
  }
  expect(await inspect("invalid", invalid)).toEqual({
    error: expect.stringContaining("Database is not empty and has no session table"), loaded: none,
  })
  {
    using database = new Database(invalid)
    expect(database.query("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toEqual([{ name: "other" }])
  }
}, 60_000)

test("a split native entry and Worker both initialize the real Database and ModelsDev modules", async () => {
  await using temp = await tmpdir()
  const env = await startupEnvironment(temp.path)
  const expected = [...new Bun.Glob("*.ts").scanSync({ cwd: directory })]
    .map(file => path.basename(file, ".ts")).sort()
  const entry = path.join(temp.path, "database-entry.ts")
  const worker = path.join(temp.path, "database-worker.ts")
  const executable = path.join(temp.path, process.platform === "win32" ? "database-startup.exe" : "database-startup")
  const catalog = {
    startup: {
      id: "startup", name: "Startup provider", env: [],
      models: {
        "startup-model": {
          id: "startup-model", name: "Startup model", release_date: "2026-01-01",
          attachment: false, reasoning: false, tool_call: true,
          limit: { context: 1024, output: 128 },
        },
      },
    },
  }
  await Bun.write(path.join(temp.path, "database-probe.ts"), `
    import { Database } from ${JSON.stringify(path.resolve(directory, "../database.ts"))};
    import { DatabaseMigration } from ${JSON.stringify(path.resolve(directory, "../migration.ts"))};
    import { ModelsDev } from ${JSON.stringify(path.resolve(directory, "../../models-dev.ts"))};
    import { LayerNode } from ${JSON.stringify(path.resolve(directory, "../../effect/layer-node.ts"))};
    import { Effect, Schema } from ${JSON.stringify(fileURLToPath(import.meta.resolve("effect")))};
    import { sql } from ${JSON.stringify(fileURLToPath(import.meta.resolve("drizzle-orm")))};
    export async function inspect() {
      const registered = await Effect.runPromise(Effect.gen(function* () {
        const database = yield* Database.Service;
        yield* DatabaseMigration.apply(database.db);
        yield* database.db.run(sql.raw("DROP TABLE session_share_delete"));
        yield* database.db.run(sql.raw("DELETE FROM migration WHERE id = '20261004164944_share-delete'"));
        yield* DatabaseMigration.apply(database.db);
        const restored = yield* database.db.get(sql.raw("SELECT name FROM sqlite_master WHERE name = 'session_share_delete_placement_idx'"));
        if (!restored) throw new Error("Pending migration did not restore the index");
        return yield* database.db.all(sql.raw("SELECT id FROM migration ORDER BY id"));
      }).pipe(Effect.provide(Database.layerFromPath(":memory:")), Effect.scoped));
      const { migrations } = require(${JSON.stringify(path.resolve(directory, "../migration.gen.ts"))});
      const registry = await import(${JSON.stringify(path.resolve(directory, "../migration.gen.ts"))});
      const implementation = require(${JSON.stringify(path.resolve(directory, "20261004164944_share-delete.ts"))}).default;
      if (registry.migrations !== migrations || !migrations.includes(implementation)) throw new Error("Migration registry identity changed");
      const catalog = await Effect.runPromise(Effect.gen(function* () {
        const models = yield* ModelsDev.Service;
        return yield* models.get();
      }).pipe(Effect.provide(LayerNode.compile(ModelsDev.node)), Effect.scoped));
      return {
        ids: migrations.map(migration => migration.id),
        registered: registered.map(row => row.id),
        providers: Object.keys(catalog),
        model: Schema.is(ModelsDev.Model)(catalog.startup?.models["startup-model"]),
      };
    }
  `)
  await Bun.write(entry, `
    import { inspect } from "./database-probe";
    const worker = new Worker("./database-worker.ts", { type: "module" });
    const response = new Promise((resolve, reject) => {
      worker.onmessage = event => resolve(event.data);
      worker.onerror = event => reject(new Error(event.message));
    });
    try {
      const [main, child] = await Promise.all([inspect(), response]);
      console.log(JSON.stringify({ main, worker: child }));
    } finally {
      worker.terminate();
    }
  `)
  await Bun.write(worker, `
    import { inspect } from "./database-probe";
    postMessage(await inspect());
  `)
  // A fresh compiler avoids modules cached by the package test preload. The
  // shared graph and embedded Worker match the release's splitting boundary.
  const built = await command([process.execPath, "-e", `
    const result = await Bun.build({
      entrypoints: ${JSON.stringify([entry, worker])},
      target: "bun", format: "esm", conditions: ["bun", "node"],
      minify: true, splitting: true, bytecode: ${process.platform === "win32"},
      naming: { entry: "[name].[ext]" },
      external: ["node-gyp"],
      define: { STODEX_MODELS_DEV: ${JSON.stringify(JSON.stringify(catalog))} },
      compile: {
        outfile: ${JSON.stringify(executable)},
        autoloadBunfig: false, autoloadDotenv: false,
        autoloadTsconfig: false, autoloadPackageJson: false,
      },
    });
    if (!result.success) throw new AggregateError(result.logs, "Database startup build failed");
  `], env, 45_000)
  expect({ code: built.code, stdout: built.stdout, stderr: built.stderr }).toEqual({ code: 0, stdout: "", stderr: "" })
  const result = await command([executable], env, 15_000, temp.path)
  expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: "" })
  expect(JSON.parse(result.stdout)).toEqual({
    main: { ids: expected, registered: expected, providers: ["startup"], model: true },
    worker: { ids: expected, registered: expected, providers: ["startup"], model: true },
  })
}, 65_000)

async function command(args: string[], env: NodeJS.ProcessEnv, timeout = 15_000, cwd = path.resolve(import.meta.dir, "..")) {
  const child = Bun.spawn(args, {
    cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true,
    signal: AbortSignal.timeout(timeout),
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  return { code, stdout, stderr }
}
