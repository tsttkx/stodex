import { expect, test } from "bun:test"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { tmpdir } from "../fixture/fixture"

test.each(["ordinary", "continue", "worktree", "failure"] as const)(
  "CLI configuration migration preserves the %s startup barrier and cleanup",
  async (mode) => {
    await using temp = await tmpdir()
    const legacy = { theme: "tokyonight", tui: { scroll_speed: 3 }, model: "test/unchanged" }
    await Bun.write(path.join(temp.path, "stodex.json"), JSON.stringify(legacy))
    const report = path.join(temp.path, "report.json")
    const shared = path.join(temp.path, "startup-boundary.ts")
    await Bun.write(
      shared,
      `
      import { writeFileSync } from "node:fs";
      export const events = [];
      export const started = Promise.withResolvers();
      export const release = Promise.withResolvers();
      export const requested = Promise.withResolvers();
      export function record(event) { events.push(event); }
      export function requireReady() {
        if (!events.includes("config-ready")) throw new Error("Configuration barrier was bypassed");
      }
      process.on("exit", (code) => writeFileSync(${JSON.stringify(report)}, JSON.stringify({ events, code })));
      export const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
        requireReady();
        const pathname = new URL(request.url).pathname;
        if (pathname === "/api/session/ses_isolated") return Response.json({ data: {
          id: "ses_isolated", location: { directory: ${JSON.stringify(temp.path)} }, metadata: {},
        }});
        if (pathname.endsWith("/runtime/open")) return new Response(null, { status: 204 });
        if (!pathname.endsWith("/config/providers")) throw new Error("Unexpected HTTP request");
        record("providers"); requested.resolve();
        return Response.json({ providers: [], default: {} });
      }});
    `,
    )
    const boundary = JSON.stringify(pathToFileURL(shared).href)
    const child = Bun.spawn(
      [
        process.execPath,
        "--conditions=browser",
        "-e",
        String.raw`
      import { plugin } from "bun";
      const state = await import(${boundary});
      await plugin({ name: "isolated-cli-startup-boundaries", setup(build) {
        build.onLoad({ filter: /[\\/]sdk[\\/]js[\\/]src[\\/]/ }, async (args) => {
          if (!state.events.includes("spawn")) throw new Error("SDK loaded before the Session host spawned: " + args.path);
          if (/[\\/]v2[\\/]server\.ts$/.test(args.path)) throw new Error("Interactive startup loaded SDK process-launch helpers");
          return { contents: await Bun.file(args.path).text(), loader: "ts" };
        });
        build.onLoad({ filter: /[\\/]cli[\\/]tui[\\/]session-host\.ts$/ }, () => ({ loader: "ts", contents: ${JSON.stringify(`
          import { record, requireReady, started, release, server } from ${boundary};
          export const TuiSessionHost = { async prepare(options) {
            record("prepare-start");
            if (${JSON.stringify(mode)} === "continue" && options.continue !== true) throw new Error("Continue was not forwarded");
            if (${JSON.stringify(mode)} === "worktree") requireReady();
            record("spawn"); options.onSpawn();
            await started.promise;
            record("prepare-ready"); release.resolve();
            return { url: server.url.href, sessionID: "ses_isolated", headers: {}, host: { async release() {
              record("stop"); server.stop(true);
            } }, async stop() {
              record("stop"); server.stop(true);
            }};
          }};
        `)} }));
        build.onLoad({ filter: /[\\/]cli[\\/]tui[\\/]preload\.ts$/ }, () => ({ loader: "ts", contents: ${JSON.stringify(`
          import { record } from ${boundary};
          export async function preload() { record("preload"); }
        `)} }));
        build.onLoad({ filter: /[\\/]cli[\\/]tui[\\/]layer\.ts$/ }, () => ({ loader: "ts", contents: ${JSON.stringify(`
          import { Effect } from "effect";
          import { record, requireReady, requested } from ${boundary};
          export function run(input) { return Effect.promise(async () => {
            if (input.startup) { await input.startup.connect(); await requested.promise; }
            requireReady();
            if (input.config.theme !== "tokyonight" || input.config.scroll_speed !== 3) throw new Error("Migrated configuration was not passed to run");
            input.saveTheme("light");
            input.saveSyntaxHighlightingDisabled(true);
            record("run");
          }); }
        `)} }));
        build.onLoad({ filter: /[\\/]cli[\\/]tui[\\/]validate-session\.ts$/ }, () => ({ loader: "ts", contents: ${JSON.stringify(`
          import { record, requireReady, requested } from ${boundary};
          export async function validateSession() { requireReady(); record("validate"); await requested.promise; }
        `)} }));
        build.onLoad({ filter: /[\\/]plugin[\\/]tui[\\/]runtime\.ts$/ }, () => ({ loader: "ts", contents: "export function createLegacyTuiPluginHost() { return {}; }" }));
        build.onLoad({ filter: /[\\/]terminal-win32\.ts$/ }, () => ({ loader: "ts", contents: "export function win32InstallCtrlCGuard() { return () => {}; }" }));
        build.onLoad({ filter: /[\\/]stodex[\\/]src[\\/]config[\\/]tui\.ts$/ }, async (args) => {
          const source = await Bun.file(args.path).text();
          const original = "return runPromise((svc) => svc.get())";
          if (!source.includes(original)) throw new Error("TuiConfig.get instrumentation no longer matches");
          return { loader: "ts", contents: ${JSON.stringify(`import { record, started, release } from ${boundary};\n`)} + source.replace(original, ${JSON.stringify(`
            record("config-start");
            if (${JSON.stringify(mode)} === "failure") {
              started.resolve(); await release.promise;
              record("config-failed"); throw new Error("CONFIG_READ_FAILED");
            }
            const result = await runPromise((svc) => svc.get());
            record("migration-ready"); started.resolve();
            if (${JSON.stringify(mode)} !== "worktree") await release.promise;
            record("config-ready"); return result;
          `)}) };
        });
      }});
      const { TuiThreadCommand } = await import(${JSON.stringify(pathToFileURL(path.resolve(import.meta.dir, "../../src/cli/cmd/tui.ts")).href)});
      try {
        await TuiThreadCommand.handler({ project: ${JSON.stringify(temp.path)}, continue: ${mode === "continue"}, worktree: ${mode === "worktree" ? '"test-branch"' : "undefined"} });
        throw new Error("Successful handler should exit directly");
      } catch (error) {
        state.record("main-error:" + error.message);
        state.server.stop(true);
        process.exit(1);
      }
    `,
      ],
      {
        cwd: temp.path,
        env: {
          SystemRoot: process.env.SystemRoot,
          WINDIR: process.env.WINDIR,
          PATH: process.env.PATH,
          HOME: temp.path,
          USERPROFILE: temp.path,
          TEMP: temp.path,
          TMP: temp.path,
          STODEX_TEST_HOME: temp.path,
          STODEX_CONFIG_DIR: path.join(temp.path, "user-config"),
          STODEX_DB: ":memory:",
          XDG_CONFIG_HOME: path.join(temp.path, "config"),
          XDG_DATA_HOME: path.join(temp.path, "data"),
          XDG_CACHE_HOME: path.join(temp.path, "cache"),
          XDG_STATE_HOME: path.join(temp.path, "state"),
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.timeout(25_000),
      },
    )
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect({ code, stderr, stdout: stdout.includes("error:") }).toEqual({
      code: mode === "failure" ? 1 : 0,
      stderr: "",
      stdout: false,
    })
    const result = (await Bun.file(report).json()) as { events: string[]; code: number }
    expect(result.code).toBe(code)
    expect(result.events.filter((event) => event === "config-start")).toHaveLength(1)
    expect(result.events.filter((event) => event === "stop")).toHaveLength(1)
    expect(result.events.indexOf("spawn")).toBeLessThan(result.events.indexOf("preload"))
    if (mode === "failure") {
      expect(result.events).toEqual([
        "prepare-start",
        "spawn",
        "preload",
        "config-start",
        "prepare-ready",
        "config-failed",
        "stop",
        "main-error:CONFIG_READ_FAILED",
      ])
      expect(await Bun.file(path.join(temp.path, "tui.json")).exists()).toBe(false)
      return
    }
    expect(result.events.indexOf("config-ready")).toBeLessThan(result.events.indexOf("providers"))
    if (mode === "worktree") expect(result.events.indexOf("config-ready")).toBeLessThan(result.events.indexOf("validate"))
    if (mode === "ordinary" || mode === "continue") expect(result.events).not.toContain("validate")
    expect(result.events.indexOf("config-ready")).toBeLessThan(result.events.indexOf("run"))
    expect(result.events.at(-2)).toBe("run")
    expect(result.events.at(-1)).toBe("stop")
    if (mode === "worktree") {
      expect(result.events.indexOf("config-ready")).toBeLessThan(result.events.indexOf("prepare-start"))
    } else {
      expect(result.events.indexOf("prepare-start")).toBeLessThan(result.events.indexOf("config-start"))
      expect(result.events.indexOf("config-start")).toBeLessThan(result.events.indexOf("prepare-ready"))
      expect(result.events.indexOf("migration-ready")).toBeLessThan(result.events.indexOf("prepare-ready"))
      expect(result.events.indexOf("prepare-ready")).toBeLessThan(result.events.indexOf("config-ready"))
    }
    expect(await Bun.file(path.join(temp.path, "tui.json")).json()).toMatchObject({
      theme: legacy.theme,
      scroll_speed: 3,
    })
    expect(await Bun.file(path.join(temp.path, "stodex.json")).json()).toEqual({ model: legacy.model })
    expect(await Bun.file(path.join(temp.path, "stodex.json.tui-migration.bak")).json()).toEqual(legacy)
    expect(await Bun.file(path.join(temp.path, "user-config", "tui.json")).json()).toEqual({
      theme: "light",
      syntax_highlighting_disabled: true,
    })
  },
  30_000,
)
