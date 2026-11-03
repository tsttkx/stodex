import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { tmpdir } from "../fixture/tmpdir"
import { startupEnvironment } from "../fixture/startup-environment"

const root = path.resolve(import.meta.dir, "../..")
const search = path.join(root, "src/filesystem/search.ts")

test.each([
  { name: "explicitly disabled", flag: "true" },
  ...(process.platform === "win32" ? [{ name: "the Windows default", flag: undefined }] : []),
])(
  "filesystem search stays lazy and returns complete first results when FFF is $name",
  async ({ flag }) => {
    await using temp = await tmpdir()
    const result = await probe(temp.path, flag, "search")
    expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: "" })
    expect(result.data).toMatchObject({
      disabled: true,
      loadedBefore: [],
      loadedAcquired: [],
      loadedAfter: [],
      nativeLibraries: [],
    })
    expectSearch(result.data, true)
  },
  30_000,
)

test("explicitly enabled FFF is selected lazily and retains real search behavior or its unavailable fallback", async () => {
  await using temp = await tmpdir()
  const result = await probe(temp.path, "false", "search")
  expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: "" })
  expect(result.data).toMatchObject({ disabled: false, loadedBefore: [], loadedAcquired: [] })
  expect(typeof result.data.available).toBe("boolean")
  if (process.platform === "win32" && result.data.available)
    expect(result.data.nativeLibraries.some((file: string) => /fff_c\.dll$/i.test(file))).toBe(true)
  expectSearch(result.data, false)
}, 30_000)

test("the real FFF layer preserves empty search results after native initialization fails", async () => {
  await using temp = await tmpdir()
  const result = await probe(temp.path, "false", "initialization-failure")
  expect(result.code).toBe(0)
  expect(result.data).toMatchObject({ disabled: false, loadedBefore: [], rejected: true, find: [], glob: [], grep: [] })
  expect(result.stdout + result.stderr).toContain("failed to initialize fff")
}, 30_000)

function expectSearch(
  data: {
    glob: string[]
    limited: string[]
    matches: Array<{ path: string; line: number; text: string; matches: string[] }>
    files: Array<{ path: string; type: string }>
    directories: Array<{ path: string; type: string }>
    fileMatches: string[]
    scoped: string[]
    read: string
    escaped: boolean
  },
  fileScopedGrep: boolean,
) {
  expect(data.glob).toEqual(["src/alpha.ts", "src/deep/beta.ts"])
  expect(data.limited).toHaveLength(1)
  expect(data.glob).toContain(data.limited[0])
  expect(data.matches).toEqual([
    { path: "src/alpha.ts", line: 2, text: "needle 中 needle", matches: ["needle", "needle"] },
    { path: "src/deep/beta.ts", line: 1, text: "needle beta", matches: ["needle"] },
  ])
  expect(data.files).toEqual([{ path: "src/alpha.ts", type: "file" }])
  expect(data.directories).toContainEqual({ path: "src/deep/", type: "directory" })
  if (fileScopedGrep) expect(data.fileMatches).toEqual(["src/alpha.ts"])
  expect(data.scoped).toEqual(["src/deep/beta.ts"])
  expect(data.read).toBe("first\nneedle 中 needle\nlast\n")
  expect(data.escaped).toBe(true)
}

async function probe(directory: string, flag: string | undefined, mode: "search" | "initialization-failure") {
  const isolated = await startupEnvironment(directory)
  const work = path.join(directory, "work")
  await mkdir(path.join(work, "src/deep"), { recursive: true })
  await Promise.all([
    Bun.write(path.join(work, "src/alpha.ts"), "first\nneedle 中 needle\nlast\n"),
    Bun.write(path.join(work, "src/deep/beta.ts"), "needle beta\n"),
    Bun.write(path.join(work, "src/skip.txt"), "needle excluded by extension\n"),
    Bun.write(path.join(work, "README.md"), "readme\n"),
  ])
  // Every process evaluates Flag afresh. Never inherit the test runner's native
  // module cache, platform override, user configuration, or storage paths.
  const env = {
    ...isolated,
    APPDATA: path.join(directory, "home/AppData/Roaming"),
    LOCALAPPDATA: path.join(directory, "home/AppData/Local"),
    ...(flag === undefined ? {} : { STODEX_DISABLE_FFF: flag }),
  }
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
    import path from "node:path";
    const { FileSystemSearch } = require(${JSON.stringify(search)});
    const loaded = () => Object.keys(require.cache).filter(file => {
      const normalized = file.replaceAll("\\\\", "/");
      return normalized.endsWith("/filesystem/fff.bun.ts") || normalized.includes("/@ff-labs/fff-bun/") || normalized.includes("fff-bun@");
    });
    const loadedBefore = loaded();
    const { Flag } = require(${JSON.stringify(path.join(root, "src/flag/flag.ts"))});
    const { FileSystem } = require(${JSON.stringify(path.join(root, "src/filesystem.ts"))});
    const { Location } = require(${JSON.stringify(path.join(root, "src/location.ts"))});
    const { LayerNode } = require(${JSON.stringify(path.join(root, "src/effect/layer-node.ts"))});
    const { AbsolutePath, RelativePath } = require(${JSON.stringify(path.join(root, "src/schema.ts"))});
    const { Effect, Exit } = require(${JSON.stringify(import.meta.resolve("effect"))});
    const work = ${JSON.stringify(work)};
    const relative = value => value.replaceAll("\\\\", "/");
    const paths = entries => entries.map(entry => relative(entry.path)).sort();
    const location = directory => [Location.node, Location.boundNode(Location.Ref.make({ directory: AbsolutePath.make(directory) }))];
    const result = ${JSON.stringify(mode)} === "initialization-failure" ? await (async () => {
      const { Fff } = await import(${JSON.stringify(pathToFileURL(path.join(root, "src/filesystem/fff.bun.ts")).href)});
      const missing = path.join(work, "does-not-exist");
      const direct = Fff.create({ basePath: missing, aiMode: true });
      if (direct.ok) {
        direct.value.destroy();
        throw new Error("Expected the real native adapter to reject a missing search root");
      }
      const results = await Effect.runPromise(Effect.gen(function* () {
        const service = yield* FileSystemSearch.Service;
        return {
          find: yield* service.find({ query: "alpha" }),
          glob: yield* service.glob({ pattern: "**/*.ts" }),
          grep: yield* service.grep({ pattern: "needle" }),
        };
      }).pipe(Effect.provide(LayerNode.compile(FileSystemSearch.node, [
        [FileSystemSearch.node, { ...FileSystemSearch.node, implementation: FileSystemSearch.fffLayer }],
        location(missing),
      ])), Effect.scoped));
      return { rejected: true, ...results };
    })() : await Effect.runPromise(Effect.gen(function* () {
      const service = yield* FileSystem.Service;
      const loadedAcquired = loaded();
      const files = yield* service.find({ query: "alpha", type: "file" });
      const directories = yield* service.find({ query: "deep", type: "directory" });
      const glob = yield* service.glob({ pattern: "**/*.ts" });
      const matches = yield* service.grep({ pattern: "needle", include: "*.ts" });
      const limited = yield* service.glob({ pattern: "**/*.ts", limit: 1 });
      const scoped = yield* service.glob({ path: RelativePath.make("src/deep"), pattern: "*.ts" });
      const fileMatches = Flag.STODEX_DISABLE_FFF
        ? yield* service.grep({ path: RelativePath.make("src/alpha.ts"), pattern: "needle" })
        : [];
      const read = yield* service.read({ path: RelativePath.make("src/alpha.ts") });
      const escaped = yield* service.glob({ path: RelativePath.make("../"), pattern: "*" }).pipe(Effect.exit);
      return {
        loadedAcquired,
        glob: paths(glob), limited: paths(limited), scoped: paths(scoped), fileMatches: paths(fileMatches.map(match => match.entry)),
        files: files.map(entry => ({ path: relative(entry.path), type: entry.type })),
        directories: directories.map(entry => ({ path: relative(entry.path), type: entry.type })),
        matches: matches.map(match => ({ path: relative(match.entry.path), line: match.line, text: match.text.trim(),
          matches: match.submatches.map(item => item.text) })).sort((left, right) => left.path.localeCompare(right.path)),
        read: new TextDecoder().decode(read.content), escaped: Exit.isFailure(escaped),
      };
    }).pipe(Effect.provide(LayerNode.compile(FileSystem.node, [location(work)])), Effect.scoped));
    const loadedAfter = loaded();
    const available = Flag.STODEX_DISABLE_FFF ? undefined : (await import(${JSON.stringify(pathToFileURL(path.join(root, "src/filesystem/fff.bun.ts")).href)})).Fff.available();
    const nativeLibraries = await (async () => {
      if (process.platform !== "win32") return [];
      const script = "(Get-Process -Id " + process.pid + ").Modules | Where-Object { $_.ModuleName -eq 'fff_c.dll' } | ForEach-Object { $_.FileName }";
      const query = Bun.spawn(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script], {
        stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true,
        signal: AbortSignal.timeout(5000),
      });
      const [code, stdout, stderr] = await Promise.all([query.exited, new Response(query.stdout).text(), new Response(query.stderr).text()]);
      if (code !== 0) throw new Error("Cannot inspect this process's native modules: " + stderr);
      return stdout.trim().split(/\\r?\\n/).filter(Boolean);
    })();
    console.log("SEARCH_STARTUP_RESULT " + JSON.stringify({ disabled: Flag.STODEX_DISABLE_FFF, loadedBefore, loadedAfter, available, nativeLibraries, ...result }));
  `,
    ],
    {
      cwd: root,
      env,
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
  const output = stdout.split(/\r?\n/).find((line) => line.startsWith("SEARCH_STARTUP_RESULT "))
  return { code, stdout, stderr, data: output ? JSON.parse(output.slice("SEARCH_STARTUP_RESULT ".length)) : undefined }
}
