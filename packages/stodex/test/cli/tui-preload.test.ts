import { expect, test } from "bun:test"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { Effect } from "effect"
import { SessionSchema } from "@stodex-ai/core/session/schema"
import { SessionHost } from "../../src/cli/session-host"
import { buildWorkerCache } from "../../script/worker-build"
import { tmpdir } from "../fixture/fixture"

test("importing the real TUI command and startup leaves Effect, SDK, validation, LLM, FSUtil and MIME services unloaded", async () => {
  await using temp = await tmpdir()
  const child = Bun.spawn([process.execPath, "--conditions=browser", "-e", String.raw`
    import { plugin } from "bun";
    await plugin({ name: "reject-cli-llm-import", setup(build) {
      build.onLoad({ filter: /[\\/]node_modules[\\/]effect[\\/]/ }, (args) => {
        throw new Error("CLI imported Effect before host admission: " + args.path);
      });
      build.onLoad({ filter: /(?:[\\/]sdk[\\/]js[\\/]src[\\/]|[\\/]tui[\\/]validate-session\.ts$|[\\/]llm[\\/]src[\\/]route[\\/].*\.ts$|[\\/]core[\\/]src[\\/]fs-util\.ts$|[\\/]mime-(?:types|db)[\\/])/ }, (args) => {
        throw new Error("CLI imported an unnecessary service module: " + args.path);
      });
    }});
    const command = await import(${JSON.stringify(pathToFileURL(path.resolve(import.meta.dir, "../../src/cli/cmd/tui.ts")).href)});
    if (typeof command.TuiThreadCommand.handler !== "function") throw new Error("TUI command did not load");
    const startup = await import(${JSON.stringify(pathToFileURL(path.resolve(import.meta.dir, "../../src/cli/tui/startup.ts")).href)});
    if (typeof startup.createTuiStartup !== "function") throw new Error("TUI startup did not load");
    console.log("CLI_IMPORT_WITHOUT_LLM_OK");
    process.exit(0);
  `], {
    cwd: temp.path,
    env: {
      SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, PATH: process.env.PATH,
      HOME: temp.path, USERPROFILE: temp.path, TEMP: temp.path, TMP: temp.path,
      STODEX_TEST_HOME: temp.path,
      XDG_CONFIG_HOME: path.join(temp.path, "config"), XDG_DATA_HOME: path.join(temp.path, "data"),
      XDG_CACHE_HOME: path.join(temp.path, "cache"), XDG_STATE_HOME: path.join(temp.path, "state"),
    },
    stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(15_000),
  })
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: "CLI_IMPORT_WITHOUT_LLM_OK\n", stderr: "" })
})

test("failed child spawn does not announce UI preloading", async () => {
  await using temp = await tmpdir()
  const spawned: boolean[] = []
  const manager = SessionHost.manager({
    stateDirectory: temp.path,
    readyTimeout: 1000,
    onSpawn: () => {
      spawned.push(true)
    },
  })
  await expect(
    Effect.runPromise(
      manager.ensure({
        sessionID: SessionSchema.ID.create(),
        directory: path.join(temp.path, "missing-cwd"),
      }),
    ),
  ).rejects.toThrow()
  expect(spawned).toEqual([])
})

test("cold terminal startup loads its SDK after spawning the real Session host and retires that host", async () => {
  await using temp = await tmpdir()
  const child = Bun.spawn([
    process.execPath, "--conditions=browser", path.join(import.meta.dir, "fixtures", "tui-sdk-startup.ts"),
  ], {
    cwd: temp.path,
    env: {
      SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, PATH: process.env.PATH,
      HOME: temp.path, USERPROFILE: temp.path, TEMP: temp.path, TMP: temp.path,
      STODEX_TEST_HOME: temp.path,
      STODEX_TEST_MANAGED_CONFIG_DIR: path.join(temp.path, "managed"),
      STODEX_CONFIG_DIR: path.join(temp.path, "config", "stodex"),
      CLAUDE_CONFIG_DIR: path.join(temp.path, "config", "stodex"),
      STODEX_DB: path.join(temp.path, "stodex.db"),
      STODEX_AGENT_HOST_STATE: temp.path,
      STODEX_CONFIG_CONTENT: "{}",
      STODEX_AUTH_CONTENT: "{}",
      STODEX_DISABLE_MODELS_FETCH: "1",
      STODEX_DISABLE_AUTOUPDATE: "1",
      STODEX_EXPERIMENTAL_AGENT_TEAMS: "1",
      STODEX_MODELS_PATH: path.resolve(import.meta.dir, "../tool/fixtures/models-api.json"),
      XDG_CONFIG_HOME: path.join(temp.path, "config"), XDG_DATA_HOME: path.join(temp.path, "data"),
      XDG_CACHE_HOME: path.join(temp.path, "cache"), XDG_STATE_HOME: path.join(temp.path, "state"),
    },
    stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(50_000),
  })
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
  expect(stdout).toContain("REAL_HOST_SDK_BOUNDARY_OK")
}, 60_000)

test("preload sets UI configuration before importing and reuses the real ESM module without rendering", async () => {
  await using temp = await tmpdir()
  const layer = pathToFileURL(path.resolve(import.meta.dir, "../../src/cli/tui/layer.ts")).href
  const directory = path.join(temp.path, "ui-config")
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
    const { preload, run } = await import(${JSON.stringify(layer)});
    run({ configDirectory: ${JSON.stringify(directory)} });
    if (process.env.STODEX_CONFIG_DIR !== ${JSON.stringify(directory)} || process.env.CLAUDE_CONFIG_DIR !== ${JSON.stringify(directory)}) throw new Error("run must configure the UI before its service layers initialize");
    const pending = preload(${JSON.stringify(directory)});
    if (process.env.STODEX_CONFIG_DIR !== ${JSON.stringify(directory)} || process.env.CLAUDE_CONFIG_DIR !== ${JSON.stringify(directory)}) throw new Error("configuration was not set before import");
    const module = await pending;
    const again = await preload(${JSON.stringify(directory)});
    if (module !== again || typeof module.run !== "function") throw new Error("UI ESM module was not reused");
    console.log("PRELOADED_WITHOUT_RENDER");
    process.exit(0);
  `,
    ],
    { cwd: path.resolve(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe" },
  )
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
    expect(stdout.trim()).toBe("PRELOADED_WITHOUT_RENDER")
    expect(await Bun.file(path.join(directory, "tui.json")).exists()).toBe(false)
  } finally {
    child.kill()
  }
}, 30_000)

test.each(["valid", "stale", "missing", "broken", "development"] as const)(
  "UI preload preserves cache behavior in the %s case",
  async (state) => {
    await using temp = await tmpdir()
    const entry = path.join(temp.path, "ui.ts")
    const outdir = path.join(temp.path, "ui cache")
    const manifest = pathToFileURL(path.join(outdir, "cache.json"))
    if (state !== "missing") {
      await Bun.write(
        entry,
        state === "broken"
          ? 'throw new Error("UI_CACHE_IMPORT_FAILED"); export function run() {}'
          : "export const configured = process.env.STODEX_CONFIG_DIR; export function run() {}",
      )
      await buildWorkerCache({ entry, outdir })
    }
    const loader = path.resolve(import.meta.dir, "../../src/cli/tui/preload.ts")
    const layer = path.resolve(import.meta.dir, "../../src/cli/tui/layer.ts")
    const directory = path.join(temp.path, "configuration")
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        String.raw`
      import { plugin } from "bun";
      import path from "node:path";
      await plugin({ name: "isolated-ui-cache-location", setup(build) {
        if (${JSON.stringify(state)} === "valid") build.onLoad({ filter: /[\\/]node_modules[\\/]effect[\\/]/ }, args => {
          throw new Error("Renderer cache selection loaded the Effect service graph: " + args.path);
        });
        build.onLoad({ filter: /[\\/]cli[\\/]tui[\\/]preload\.ts$/ }, async (args) => {
          if (path.resolve(args.path) !== ${JSON.stringify(loader)}) throw new Error("Unexpected cache test module");
          const source = await Bun.file(args.path).text();
          const needle = 'new URL("../../../../tui/dist/ink/cache.json", import.meta.url)';
          if (source.split(needle).length !== 2) throw new Error("UI cache location changed");
          return { contents: source.replace(needle, ${JSON.stringify(`new URL(${JSON.stringify(manifest.href)})`)}), loader: "ts" };
        });
      }});
      const { preload } = await import(${JSON.stringify(pathToFileURL(loader).href)});
      // A host lock can be held for an arbitrary time. A change after the
      // loader is available must still invalidate the first actual selection.
      if (${JSON.stringify(state)} === "stale")
        await Bun.write(${JSON.stringify(entry)}, 'export function run() { throw new Error("stale build") }');
      if (${JSON.stringify(state)} === "broken") {
        const failure = await preload(${JSON.stringify(directory)}).then(() => undefined, error => error);
        if (!(failure instanceof Error) || failure.message !== "UI_CACHE_IMPORT_FAILED") throw new Error("Broken UI import did not reject");
        const { run } = await import(${JSON.stringify(pathToFileURL(layer).href)});
        const { Effect } = await import("effect");
        const startup = await Effect.runPromise(run({ configDirectory: ${JSON.stringify(directory)} })).then(() => undefined, error => error);
        if (!String(startup).includes("UI_CACHE_IMPORT_FAILED")) throw new Error("Startup lost the preload failure");
        console.log("UI_CACHE_OK");
        process.exit(0);
      }
      const [ui, concurrent] = await Promise.all([preload(${JSON.stringify(directory)}), preload(${JSON.stringify(directory)})]);
      if (ui !== concurrent) throw new Error("Concurrent preload did not share the same module");
      if (${JSON.stringify(state)} === "valid") {
        if (ui.configured !== ${JSON.stringify(directory)}) throw new Error("UI cache loaded before configuration was set");
        await Bun.write(new URL(${JSON.stringify(manifest.href)}), "{}");
        if (await preload(${JSON.stringify(directory)}) !== ui) throw new Error("Live UI module was replaced after cache invalidation");
      } else {
        if (ui !== await import("@stodex-ai/tui")) throw new Error("Missing or stale cache did not use the real source UI");
      }
      console.log("UI_CACHE_OK");
      process.exit(0);
    `,
      ],
      {
        cwd: path.resolve(import.meta.dir, "../.."),
        env: {
          ...process.env,
          NODE_ENV: state === "development" ? "development" : "production",
          BUN_RUNTIME_TRANSPILER_CACHE_PATH: path.join(temp.path, "transpiler"),
          STODEX_TEST_HOME: temp.path,
          XDG_CONFIG_HOME: path.join(temp.path, "xdg-config"),
          XDG_DATA_HOME: path.join(temp.path, "xdg-data"),
          XDG_CACHE_HOME: path.join(temp.path, "xdg-cache"),
          XDG_STATE_HOME: path.join(temp.path, "xdg-state"),
        },
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.timeout(25_000),
      },
    )
    try {
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: "UI_CACHE_OK\n", stderr: "" })
    } finally {
      child.kill()
    }
  },
  30_000,
)
