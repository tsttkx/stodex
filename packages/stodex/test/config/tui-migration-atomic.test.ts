import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "node:os"

for (const mode of ["ordinary", "source-visible", "target-visible", "target-race", "source-edit", "existing-target", "existing-backup", "backup-race", "backup-failure", "rename-failure", "junction", "symlink"]) {
  // Windows requires a file-symlink privilege unavailable to the test account;
  // the real directory-junction path remains covered on Windows.
  test.skipIf(mode === "symlink" && process.platform === "win32")(`TUI migration publishes complete configuration: ${mode}`, async () => {
    const directory = await fs.mkdtemp(path.join(tmpdir(), "stodex-atomic-migration-"))
    try {
      const child = Bun.spawn({
        cmd: [process.execPath, "test/fixture/tui-migration-atomic.ts", mode, directory],
        cwd: path.resolve(import.meta.dir, "../.."),
        env: {
          ...process.env,
          STODEX_TEST_HOME: directory,
          STODEX_CONFIG_DIR: path.join(directory, "user"),
          STODEX_CONFIG: undefined,
        },
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.timeout(30_000),
      })
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      if (code !== 0) throw new Error(stderr || stdout)
      expect(stdout).toContain(`TUI_MIGRATION_ATOMIC_OK ${mode}`)
    } finally {
      await fs.rm(directory, { recursive: true, force: true })
    }
  }, 35_000)
}
