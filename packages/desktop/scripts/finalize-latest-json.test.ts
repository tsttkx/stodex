import { expect, test } from "bun:test"

test.each([
  ["latest-yml-x86_64-pc-windows-msvc", "latest.yml"],
  ["latest-yml-aarch64-pc-windows-msvc", "latest.yml"],
  ["latest-yml-x86_64-apple-darwin", "latest-mac.yml"],
  ["latest-yml-aarch64-apple-darwin", "latest-mac.yml"],
  ["latest-yml-x86_64-unknown-linux-gnu", "latest-linux.yml"],
  ["latest-yml-aarch64-unknown-linux-gnu", "latest-linux-arm64.yml"],
])("rejects a mismatched version in %s before downloading or signing artifacts", async (directory, filename) => {
  // Isolate the script's HTTP and shell boundaries; never use a real release or signing command.
  const child = Bun.spawn(
    [
      process.execPath,
      "--eval",
      `
    import { expect, mock, spyOn } from "bun:test"
    import { mkdtemp, rm } from "node:fs/promises"
    import { tmpdir } from "node:os"
    import { join } from "node:path"
    const root = await mkdtemp(join(tmpdir(), "stodex-release-version-"))
    Object.assign(process.env, { GH_REPO: "example/stodex", OPENCODE_RELEASE: "123", OPENCODE_VERSION: "1.2.3", GH_TOKEN: "fixture-token", GITHUB_TOKEN: "fixture-token", LATEST_YML_DIR: root, RUNNER_TEMP: root })
    mock.module("bun", () => ({ $() { throw new Error("Unexpected signing or upload") } }))
    const requests = []
    spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      requests.push(String(url))
      if (String(url) !== "https://api.github.com/repos/example/stodex/releases/123") throw new Error("Unexpected artifact download")
      return Response.json({ assets: [] })
    })
    try {
      await Bun.write(join(root, "latest-yml-x86_64-pc-windows-msvc", "latest.yml"), "version: 1.2.3\\nfiles:\\n  - url: setup.exe\\n")
      await Bun.write(join(root, ${JSON.stringify(directory)}, ${JSON.stringify(filename)}), "version: 0.0.1\\nfiles:\\n  - url: setup.exe\\n")
      await expect(import(${JSON.stringify(new URL("./finalize-latest-json.ts", import.meta.url).href)})).rejects.toThrow("latest.yml version mismatch: expected 1.2.3, got 0.0.1")
      expect(requests).toEqual(["https://api.github.com/repos/example/stodex/releases/123"])
      expect(await Bun.file(join(root, "latest.json")).exists()).toBe(false)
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
  expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: "", stderr: "" })
})
