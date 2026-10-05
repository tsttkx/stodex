import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

for (const scenario of [
  "success",
  "http-error",
  "invalid-archive",
  "missing-binary",
  "existing-temp",
  "special-temp",
  "progress-success",
  "progress-http-error",
  "progress-special-temp",
  "progress-fallback",
]) {
  test.skipIf(process.platform === "win32")(
    `installer download keeps temporary files isolated: ${scenario}`,
    async () => {
      const root = await mkdtemp(path.join(tmpdir(), "stodex-installer-download-"))
      try {
        const temporary = path.join(
          root,
          scenario.endsWith("special-temp") ? "tmp $(touch injected) 'quote' \"double\"" : "tmp",
        )
        const installed = path.join(root, "installed")
        const archive = path.join(root, "fixture.tar.gz")
        await mkdir(temporary)
        await mkdir(installed)
        await Bun.write(path.join(installed, "opencode"), "existing binary")
        await Bun.write(
          path.join(root, "archive", scenario === "missing-binary" ? "unexpected" : "opencode"),
          "new fixture binary",
        )
        const packed = Bun.spawn(["tar", "-czf", archive, "-C", path.join(root, "archive"), "."], {
          stdout: "pipe",
          stderr: "pipe",
        })
        expect(await packed.exited, await new Response(packed.stderr).text()).toBe(0)
        const bytes =
          scenario === "invalid-archive" ? new TextEncoder().encode("invalid archive") : await Bun.file(archive).bytes()
        const requests: string[] = []
        const server = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          fetch(request) {
            requests.push(request.url)
            return new Response(bytes, {
              status:
                scenario.endsWith("http-error") || (scenario === "progress-fallback" && requests.length === 1)
                  ? 404
                  : 200,
            })
          },
        })
        try {
          const source = await Bun.file(path.resolve(import.meta.dir, "../../../install")).text()
          const start = source.indexOf("unbuffered_sed()")
          const end = source.indexOf("install_from_binary()", start)
          expect(start).toBeGreaterThan(0)
          expect(end).toBeGreaterThan(start)
          const harness = path.join(root, "fixture.sh")
          await Bun.write(
            harness,
            [
              "set -euo pipefail",
              "TMPDIR=$1",
              "INSTALL_DIR=$2",
              "url=$3",
              "filename=fixture.tar.gz",
              "os=linux",
              "specific_version=fixture",
              "MUTED= NC=",
              "print_message() { :; }",
              scenario === "existing-temp"
                ? 'mkdir -p "$TMPDIR/opencode_install_$$"; printf sentinel > "$TMPDIR/opencode_install_$$/sentinel"'
                : "",
              source.slice(start, end),
              "download_and_install",
            ].join("\n"),
          )
          // Only the production download function executes; all URLs and writes are
          // local fixture paths, and no shell configuration or installed app is used.
          const child = Bun.spawn(
            scenario.startsWith("progress-")
              ? [
                  "script",
                  "-q",
                  "-e",
                  "-c",
                  'bash "$STODEX_INSTALLER_SCRIPT" "$STODEX_INSTALLER_TEMP" "$STODEX_INSTALLER_TARGET" "$STODEX_INSTALLER_URL"',
                  "/dev/null",
                ]
              : ["bash", harness, temporary, installed, `${server.url}fixture`],
            {
              cwd: root,
              stdout: "pipe",
              stderr: "pipe",
              env: {
                ...process.env,
                SHELL: "/bin/bash",
                STODEX_INSTALLER_SCRIPT: harness,
                STODEX_INSTALLER_TEMP: temporary,
                STODEX_INSTALLER_TARGET: installed,
                STODEX_INSTALLER_URL: `${server.url}fixture`,
              },
            },
          )
          const [code, stdout, stderr] = await Promise.all([
            child.exited,
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
          ])
          expect(requests).toEqual(
            Array(scenario === "progress-http-error" || scenario === "progress-fallback" ? 2 : 1).fill(
              `${server.url}fixture`,
            ),
          )
          if (["http-error", "invalid-archive", "missing-binary", "progress-http-error"].includes(scenario)) {
            expect(code, stdout + stderr).not.toBe(0)
            expect(await Bun.file(path.join(installed, "opencode")).text()).toBe("existing binary")
          }
          if (
            [
              "success",
              "existing-temp",
              "special-temp",
              "progress-success",
              "progress-special-temp",
              "progress-fallback",
            ].includes(scenario)
          ) {
            expect(code, stdout + stderr).toBe(0)
            expect(await Bun.file(path.join(installed, "opencode")).text()).toBe("new fixture binary")
          }
          const remaining = await readdir(temporary)
          if (scenario === "existing-temp") {
            expect(remaining).toHaveLength(1)
            expect(await Bun.file(path.join(temporary, remaining[0]!, "sentinel")).text()).toBe("sentinel")
          }
          if (scenario !== "existing-temp") expect(remaining).toEqual([])
          expect(await Bun.file(path.join(root, "injected")).exists()).toBe(false)
        } finally {
          server.stop(true)
        }
      } finally {
        if (
          path.dirname(root) !== path.resolve(tmpdir()) ||
          !path.basename(root).startsWith("stodex-installer-download-")
        )
          throw new Error(`Unexpected fixture path: ${root}`)
        await rm(root, { recursive: true, force: true })
      }
    },
  )
}
