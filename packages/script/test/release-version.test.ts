import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

for (const mode of ["release", "preview", "local"]) {
  for (const status of [" M user-file.ts\n", "?? user-notes.txt\n", ""]) {
    test(`release preparation preserves a ${status ? "dirty" : "clean"} checkout in ${mode} mode (${status.slice(0, 2).trim() || "clean"})`, async () => {
      const source = (await Bun.file(path.resolve(import.meta.dir, "../../../script/publish.ts")).text()).replace(
        /\r\n/g,
        "\n",
      )
      const start = source.indexOf("const tag =")
      const end = source.indexOf('\nconsole.log("\\n=== cli ===\\n")')
      expect(start).toBeGreaterThan(-1)
      expect(end).toBeGreaterThan(start)
      const commands: string[] = []
      const shell = (strings: TemplateStringsArray, ...values: unknown[]) => {
        const command = strings.reduce(
          (text, part, index) => text + part + (index < values.length ? String(values[index]) : ""),
          "",
        )
        commands.push(command)
        const result = Promise.resolve(command === "git status --porcelain" ? status : "")
        return Object.assign(result, { text: () => result })
      }
      // Run the real startup and preparation code with inert shell and file boundaries.
      // No install, build, Git operation, or package publication may run in this fixture.
      const run = new Function("Script", "$", "Bun", `return (async () => {${source.slice(start, end)}})()`)
      const error = await run({ version: "9.8.7", release: mode !== "local", preview: mode === "preview" }, shell, {
        Glob: class {
          async *scan() {}
        },
        file: () => {
          throw new Error("Unexpected file access")
        },
      }).then(
        () => undefined,
        (error: unknown) => error,
      )
      if (status) {
        expect(error).toBeInstanceOf(Error)
        expect(commands).toEqual(["git status --porcelain"])
        return
      }
      expect(error).toBeUndefined()
      expect(commands).toEqual([
        "git status --porcelain",
        ...(mode === "release" ? ["git fetch origin --tags", "git switch --detach"] : []),
        "bun install",
        "./packages/sdk/js/script/build.ts",
      ])
    })
  }
}

test("release preparation changes only the package's own version", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "stodex-release-version-"))
  try {
    const packages = [
      { name: "fixture", version: "1.2.3", custom: { version: "preserved" }, dependencies: { version: "^4.0.0" } },
      { name: "fixture-no-version", custom: { version: "preserved" } },
      { name: "fixture-compact", version: "1.2.3" },
    ]
    const files = await Promise.all(
      packages.map(async (data, index) => {
        const file = path.join(root, String(index), "package.json")
        await Bun.write(file, index === 2 ? JSON.stringify(data) : JSON.stringify(data, null, 2) + "\n")
        return file
      }),
    )
    const source = (await Bun.file(path.resolve(import.meta.dir, "../../../script/publish.ts")).text()).replace(
      /\r\n/g,
      "\n",
    )
    const start = source.indexOf("async function prepareReleaseFiles()")
    const end = source.indexOf("\n}\n", start) + 2
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    // Run the exact preparation function with only disposable manifest paths and an
    // inert command boundary. The publishing entrypoint must never execute here.
    const commands: string[] = []
    const prepare = new Function(
      "pkgjsons",
      "Script",
      "$",
      "Bun",
      source.slice(start, end) + "\nreturn prepareReleaseFiles()",
    )
    await prepare(
      files,
      { version: "9.8.7" },
      async (strings: TemplateStringsArray) => commands.push(strings.join("")),
      Bun,
    )
    expect(await Bun.file(files[0]!).json()).toEqual({ ...packages[0], version: "9.8.7" })
    expect(await Bun.file(files[1]!).json()).toEqual(packages[1])
    expect(await Bun.file(files[2]!).json()).toEqual({ ...packages[2], version: "9.8.7" })
    expect(commands).toEqual(["bun install", "./packages/sdk/js/script/build.ts"])
  } finally {
    if (path.dirname(root) !== path.resolve(tmpdir()) || !path.basename(root).startsWith("stodex-release-version-"))
      throw new Error(`Unexpected fixture path: ${root}`)
    await rm(root, { recursive: true, force: true })
  }
})
