import { describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import {
  captureOutputBaseline,
  expandOutputs,
  outputsChangedSinceBaseline,
  outputsOverlap,
  verifyDeclaredOutputs,
} from "../../src/tool/coordinator-workspace"

function workspace() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "coordinator-output-glob-"))
  return {
    path: directory,
    write(relative: string, content = "output") {
      const target = path.join(directory, relative)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, content)
    },
    [Symbol.dispose]() {
      if (!path.resolve(directory).startsWith(path.join(path.resolve(os.tmpdir()), "coordinator-output-glob-"))) {
        throw new Error("Unexpected test workspace")
      }
      fs.rmSync(directory, { recursive: true, force: true })
    },
  }
}

describe("coordinator glob output contracts", () => {
  test("bounded glob traversal stops before reading the remaining directory tree", () => {
    using directory = workspace()
    for (let i = 0; i < 80; i++) directory.write(`src/branch-${i}/deep/file.ts`)
    // Instrument real filesystem calls before glob captures its fs bindings.
    // A separate process keeps this observation out of other tests' imports.
    const result = Bun.spawnSync(
      [
        process.execPath,
        "--eval",
        `
      import fs from "fs"
      import { mock } from "bun:test"
      const original = fs.readdirSync
      let reads = 0
      mock.module("fs", () => ({ ...fs, readdirSync: (...args) => { reads++; return original(...args) } }))
      const { expandOutputs } = await import(${JSON.stringify(import.meta.resolve("../../src/tool/coordinator-workspace"))})
      const root = ${JSON.stringify(directory.path)}
      const bounded = expandOutputs(root, ["src/**/*.ts"], { limit: 2, existingOnly: true })
      const boundedReads = reads
      reads = 0
      const complete = expandOutputs(root, ["src/**/*.ts"])
      console.log(JSON.stringify({ bounded: bounded.length, complete: complete.length, boundedReads, completeReads: reads }))
    `,
      ],
      { stdout: "pipe", stderr: "pipe" },
    )
    expect(result.exitCode).toBe(0)
    const observed = JSON.parse(result.stdout.toString())
    expect(observed.bounded).toBe(2)
    expect(observed.complete).toBe(80)
    expect(observed.boundedReads).toBeGreaterThan(0)
    expect(observed.boundedReads).toBeLessThan(12)
    expect(observed.completeReads).toBeGreaterThan(160)
  })

  test("bounded globs preserve brace, extglob, hidden-file and overlap semantics", () => {
    using directory = workspace()
    directory.write("packages/api/src/a.ts")
    directory.write("packages/api/src/deep/b.ts")
    directory.write("packages/web/src/a.js")
    directory.write("packages/web/src/.hidden.ts")
    directory.write("packages/web/src/ignored.md")
    directory.write(".stodex/internal.ts")
    const pattern = "packages/{api,web}/src/**/@(*.ts|*.js)"
    const complete = expandOutputs(directory.path, [pattern])
    expect(complete).toHaveLength(4)
    expect(expandOutputs(directory.path, [pattern, "packages/*/src/"], { limit: 3 })).toHaveLength(3)
    expect(expandOutputs(directory.path, [pattern], { limit: 10 })).toEqual(complete)
    expect(expandOutputs(directory.path, ["**/*.ts"], { limit: 10 })).not.toContain(".stodex/internal.ts")
    expect(Object.keys(captureOutputBaseline(directory.path, [pattern]))).toEqual(complete)
    expect(verifyDeclaredOutputs(directory.path, [pattern])).toEqual({ ok: true })
  })

  test("wildcards reserve shared output files before workers create them", () => {
    expect(outputsOverlap(["data/seed.*"], ["data/seed.sql"])).toEqual(["data/seed.sql"])
    expect(outputsOverlap(["data/seed.sql"], ["data/seed.*"])).toEqual(["data/seed.*"])
    expect(outputsOverlap(["packages/*/src/*.ts"], ["packages/api/src/"])).not.toEqual([])
    expect(outputsOverlap(["packages/api/src/"], ["packages/*/src/*.ts"])).not.toEqual([])
    expect(outputsOverlap(["src/*.ts"], ["src/api.*"])).not.toEqual([])
    expect(outputsOverlap(["src/*.ts"], ["tests/*.ts"])).toEqual([])
    expect(outputsOverlap(["src/*.ts"], ["src/*.js"])).toEqual([])
    expect(outputsOverlap(["src/*.ts"], ["src/app.js"])).toEqual([])
    expect(outputsOverlap(["reports/"], ["reports-old/*.md"])).toEqual([])
    expect(outputsOverlap(["a/x.py"], ["a/y.py"])).toEqual([])
    expect(outputsOverlap(["reports/"], ["reports/r.md"])).toEqual(["reports/r.md"])
  })

  test("real seed and API filenames satisfy wildcard declarations and share concrete fingerprints", () => {
    using directory = workspace()
    const outputs = ["task-manager-app/data/seed.*", "task-manager-app/tests/api.*"]
    expect(verifyDeclaredOutputs(directory.path, outputs)).toEqual({ ok: false, missing: outputs })
    expect(expandOutputs(directory.path, outputs)).toEqual([])
    directory.write("task-manager-app/data/seed.sql", "select 1;")
    directory.write("task-manager-app/tests/api.test.js", "test('api')")
    expect(verifyDeclaredOutputs(directory.path, outputs)).toEqual({ ok: true })
    const files = ["task-manager-app/data/seed.sql", "task-manager-app/tests/api.test.js"]
    expect(expandOutputs(directory.path, outputs)).toEqual(files)
    const baseline = captureOutputBaseline(directory.path, outputs)
    expect(baseline).toEqual(captureOutputBaseline(directory.path, files))
    expect(outputsChangedSinceBaseline(directory.path, outputs, baseline)).toEqual({ changed: false, unchanged: files })
    directory.write("task-manager-app/tests/api.test.js", "test('api changed')")
    expect(outputsChangedSinceBaseline(directory.path, outputs, baseline)).toEqual({ changed: true })
    fs.unlinkSync(path.join(directory.path, "task-manager-app/data/seed.sql"))
    expect(verifyDeclaredOutputs(directory.path, outputs)).toEqual({ ok: false, missing: [outputs[0]] })
  })

  test("wildcard directories, braces and recursive patterns expand multiple files without duplicates", () => {
    using directory = workspace()
    directory.write("packages/api/src/a.ts")
    directory.write("packages/api/src/deep/b.ts")
    directory.write("packages/web/src/a.js")
    directory.write("packages/web/src/.hidden.ts")
    const files = [
      "packages/api/src/a.ts",
      "packages/api/src/deep/b.ts",
      "packages/web/src/.hidden.ts",
      "packages/web/src/a.js",
    ]
    expect(expandOutputs(directory.path, ["packages/*/src/", "packages/**/*.ts"])).toEqual(files)
    expect(expandOutputs(directory.path, ["packages/{api,web}/src/**/*.{ts,js}"])).toEqual(files)
    expect(verifyDeclaredOutputs(directory.path, ["packages/*/src/"])).toEqual({ ok: true })
    expect(verifyDeclaredOutputs(directory.path, ["packages/missing*/src/"])).toEqual({
      ok: false,
      missing: ["packages/missing*/src/"],
    })
    expect(verifyDeclaredOutputs(directory.path, ["packages/*/absent.*"])).toEqual({
      ok: false,
      missing: ["packages/*/absent.*"],
    })
  })

  test("new wildcard matches count as changed while directories and missing literal files preserve semantics", () => {
    using directory = workspace()
    directory.write("reports/a.md")
    const baseline = captureOutputBaseline(directory.path, ["reports/*.md"])
    directory.write("reports/b.md")
    expect(outputsChangedSinceBaseline(directory.path, ["reports/*.md"], baseline)).toEqual({ changed: true })
    expect(expandOutputs(directory.path, ["reports/", "missing.txt"])).toEqual([
      "missing.txt",
      "reports/a.md",
      "reports/b.md",
    ])
    expect(verifyDeclaredOutputs(directory.path, ["reports"])).toEqual({ ok: false, missing: ["reports"] })
    expect(verifyDeclaredOutputs(directory.path, ["reports/a.md/"])).toEqual({ ok: false, missing: ["reports/a.md/"] })
    fs.mkdirSync(path.join(directory.path, "empty"))
    expect(verifyDeclaredOutputs(directory.path, ["empty/"])).toEqual({ ok: false, missing: ["empty/"] })
    expect(verifyDeclaredOutputs(directory.path, [])).toEqual({ ok: true })
  })

  test("glob and literal declarations cannot escape or explicitly target coordinator state", () => {
    using directory = workspace()
    const paths = [
      "../outside.*",
      "src/../../*.ts",
      "{../outside,src}/*.ts",
      "C:/outside/*",
      "C:outside/*",
      "/outside/*",
      "\\\\server\\share\\*",
      ".stodex/*",
      ".stodex/state.json",
    ]
    for (const output of paths) {
      expect(() => expandOutputs(directory.path, [output])).toThrow()
      expect(() => verifyDeclaredOutputs(directory.path, [output])).toThrow()
      expect(() => captureOutputBaseline(directory.path, [output])).toThrow()
    }
    directory.write(".stodex/state.json")
    directory.write("src/app.ts")
    expect(expandOutputs(directory.path, ["**/*"])).toEqual(["src/app.ts"])
    expect(expandOutputs(directory.path, ["./"])).toEqual(["src/app.ts"])
    expect(verifyDeclaredOutputs(directory.path, [".stode[x]/*"])).toEqual({ ok: false, missing: [".stode[x]/*"] })
  })

  test("a directory link cannot expose files outside the project through literal or wildcard declarations", () => {
    using directory = workspace()
    using external = workspace()
    external.write("secret.txt")
    fs.symlinkSync(external.path, path.join(directory.path, "linked"), "junction")
    expect(() => expandOutputs(directory.path, ["linked/secret.txt"])).toThrow("symbolic links")
    expect(() => expandOutputs(directory.path, ["linked/*.txt"])).toThrow("symbolic links")
    expect(() => verifyDeclaredOutputs(directory.path, ["linked/"])).toThrow("symbolic links")
    expect(expandOutputs(directory.path, ["**/*.txt"])).toEqual([])
  })
})
