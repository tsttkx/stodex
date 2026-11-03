import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "../fixture/tmpdir"
import { startupEnvironment } from "../fixture/startup-environment"

test("a non-Git Location loads the native watcher only when a session actually subscribes", async () => {
  await using temp = await tmpdir()
  const root = path.resolve(import.meta.dir, "../..")
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
    import path from "node:path";
    const { Watcher } = require(${JSON.stringify(path.join(root, "src/filesystem/watcher.ts"))});
    const { Config } = require(${JSON.stringify(path.join(root, "src/config.ts"))});
    const { Location } = require(${JSON.stringify(path.join(root, "src/location.ts"))});
    const { Project } = require(${JSON.stringify(path.join(root, "src/project.ts"))});
    const { SessionSchema } = require(${JSON.stringify(path.join(root, "src/session/schema.ts"))});
    const { AbsolutePath } = require(${JSON.stringify(path.join(root, "src/schema.ts"))});
    const { LayerNode } = require(${JSON.stringify(path.join(root, "src/effect/layer-node.ts"))});
    const { ConfigProvider, Effect, Layer } = require(${JSON.stringify(import.meta.resolve("effect"))});
    const loaded = () => Object.keys(require.cache).filter(file => /[\\\\/]@parcel[\\\\/]watcher-[^\\\\/]+[\\\\/]/.test(file));
    const before = loaded();
    const directory = AbsolutePath.make(${JSON.stringify(temp.path)});
    const result = await Effect.runPromise(Effect.gen(function* () {
      const service = yield* Watcher.Service;
      const acquired = loaded();
      yield* service.initialize({ sessionID: SessionSchema.ID.make("ses_unwatched"), cwd: directory });
      const initialized = loaded();
      yield* service.initialize({
        sessionID: SessionSchema.ID.make("ses_watched"), cwd: directory,
        watchPaths: [path.join(directory, "watched.txt")],
      });
      return { acquired, initialized, subscribed: loaded() };
    }).pipe(Effect.provide(LayerNode.compile(Watcher.node, [
      [Config.node, Layer.succeed(Config.Service, { entries: () => Effect.succeed([]) })],
      [Location.node, Layer.succeed(Location.Service, {
        directory, project: { id: Project.ID.global, directory }, vcs: undefined,
      })],
    ]).pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({
      STODEX_EXPERIMENTAL_DISABLE_FILEWATCHER: "false",
      STODEX_EXPERIMENTAL_FILEWATCHER: "true",
    }))))), Effect.scoped));
    console.log("WATCHER_STARTUP_RESULT " + JSON.stringify({ before, available: Watcher.hasNativeBinding(), ...result }));
  `,
    ],
    {
      cwd: root,
      env: await startupEnvironment(temp.path),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
      signal: AbortSignal.timeout(25_000),
    },
  )
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
  const output = stdout.split(/\r?\n/).find((line) => line.startsWith("WATCHER_STARTUP_RESULT "))
  expect(output).toBeDefined()
  const result = JSON.parse(output!.slice("WATCHER_STARTUP_RESULT ".length))
  expect(result).toMatchObject({ before: [], acquired: [], initialized: [] })
  if (result.available) expect(result.subscribed.length).toBeGreaterThan(0)
}, 30_000)
