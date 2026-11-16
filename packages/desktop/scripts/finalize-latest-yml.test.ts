import { expect, test } from "bun:test"
import { fileURLToPath } from "node:url"

const manifests = [
  ["latest-yml-x86_64-pc-windows-msvc", "latest.yml"],
  ["latest-yml-aarch64-pc-windows-msvc", "latest.yml"],
  ["latest-yml-x86_64-apple-darwin", "latest-mac.yml"],
  ["latest-yml-aarch64-apple-darwin", "latest-mac.yml"],
  ["latest-yml-x86_64-unknown-linux-gnu", "latest-linux.yml"],
  ["latest-yml-aarch64-unknown-linux-gnu", "latest-linux-arm64.yml"],
] as const

test.each([...manifests.map((_, index) => index), -1])(
  "validates every updater manifest before uploading (mismatch %s)",
  async (mismatch) => {
    // Execute the actual script in an isolated process with only the upload command replaced.
    const child = Bun.spawn(
      [
        process.execPath,
        "--eval",
        `
        import { expect } from "bun:test"
        import { mkdtemp, realpath, rm } from "node:fs/promises"
        import { tmpdir } from "node:os"
        import { join } from "node:path"
        import { pathToFileURL } from "node:url"
        const root = await realpath(await mkdtemp(join(tmpdir(), "stodex-release-yml-")))
        Object.assign(process.env, { GH_REPO: "example/stodex", STODEX_VERSION: "1.2.3", LATEST_YML_DIR: root, RUNNER_TEMP: root })
        try {
          await Bun.write(join(root, "upload.ts"), "export const uploads = []; export const $ = (strings, ...values) => { uploads.push(values); return Promise.resolve() }")
          const { uploads } = await import(pathToFileURL(join(root, "upload.ts")).href)
          const source = await Bun.file(${JSON.stringify(fileURLToPath(new URL("./finalize-latest-yml.ts", import.meta.url)))}).text()
          await Bun.write(join(root, "script.ts"), source.replace('from "bun"', 'from "./upload.ts"'))
          const manifests = ${JSON.stringify(manifests)}
          for (const [index, [directory, filename]] of manifests.entries()) {
            const version = index === ${mismatch} ? "0.0.1" : "1.2.3"
            await Bun.write(join(root, directory, filename), "version: " + version + "\\nfiles:\\n  - url: artifact-" + index + ".zip\\n    sha512: abc\\n    size: 100\\nreleaseDate: '2026-10-03T00:00:00Z'\\n")
          }
          const loading = import(pathToFileURL(join(root, "script.ts")).href)
          if (${mismatch} >= 0) {
            await expect(loading).rejects.toThrow("latest.yml version mismatch: expected 1.2.3, got 0.0.1")
            expect(uploads).toEqual([])
            for (const file of ["latest.yml", "latest-mac.yml", "latest-linux.yml", "latest-linux-arm64.yml"]) {
              expect(await Bun.file(join(root, file)).exists()).toBe(false)
            }
          } else {
            await loading
            expect(uploads).toHaveLength(4)
            for (const [file, indices] of [["latest.yml", [1, 0]], ["latest-mac.yml", [3, 2]], ["latest-linux.yml", [4]], ["latest-linux-arm64.yml", [5]]]) {
              const output = await Bun.file(join(root, file)).text()
              expect(output).toContain("version: 1.2.3")
              expect([...output.matchAll(/- url: artifact-(\\d+).zip/g)].map((match) => Number(match[1]))).toEqual(indices)
            }
          }
        } finally {
          await rm(root, { recursive: true, force: true })
        }
        `,
      ],
      { stdout: "pipe", stderr: "pipe" },
    )
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect({ code, stderr }, stdout).toEqual({ code: 0, stderr: "" })
  },
)
