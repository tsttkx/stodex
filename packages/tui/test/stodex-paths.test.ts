import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

test.each(["home", "xdg", "stodex", "explicit", "claude", "relative-xdg"] as const)(
  "%s config root agrees with the native config loader in a fresh user environment",
  async (mode) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "stodex-config-paths-"))
    const home = path.join(directory, "new user home")
    await mkdir(home)
    const xdg = path.join(directory, "user config with spaces")
    const stodex = path.join(directory, "explicit stodex config")
    const explicit = path.join(directory, "passed config directory")
    const expected =
      mode === "explicit"
        ? explicit
        : mode === "stodex"
          ? stodex
          : mode === "xdg"
            ? path.join(xdg, "stodex")
            : mode === "relative-xdg"
              ? path.join("relative config", "stodex")
              : path.join(home, ".config", "stodex")
    const configModule = Bun.pathToFileURL(path.resolve(import.meta.dir, "../src-ink/stodex-paths.ts")).href
    const globalModule = Bun.pathToFileURL(path.resolve(import.meta.dir, "../../core/src/global.ts")).href
    try {
      const child = Bun.spawn(
        [
          process.execPath,
          "-e",
          `
        const { getStodexConfigDirectory } = await import(${JSON.stringify(configModule)})
        const { Global } = await import(${JSON.stringify(globalModule)})
        const explicit = ${JSON.stringify(mode === "explicit" ? explicit : undefined)}
        process.stdout.write(JSON.stringify({
          tui: getStodexConfigDirectory(explicit),
          native: Global.make(explicit ? { config: explicit } : {}).config,
        }))
      `,
        ],
        {
          cwd: directory,
          env: {
            ...Object.fromEntries(
              Object.entries(process.env).filter(([name]) =>
                /^(?:PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|TEMP|TMP|TMPDIR)$/i.test(name),
              ),
            ),
            HOME: home,
            USERPROFILE: home,
            STODEX_TEST_HOME: home,
            XDG_CONFIG_HOME:
              mode === "relative-xdg"
                ? "relative config"
                : ["xdg", "stodex", "explicit"].includes(mode)
                  ? xdg
                  : undefined,
            XDG_DATA_HOME: path.join(directory, "data"),
            XDG_STATE_HOME: path.join(directory, "state"),
            XDG_CACHE_HOME: path.join(directory, "cache"),
            STODEX_CONFIG_DIR: ["stodex", "explicit"].includes(mode) ? stodex : undefined,
            CLAUDE_CONFIG_DIR: mode === "claude" ? path.join(directory, "other claude user") : undefined,
          },
          stdout: "pipe",
          stderr: "pipe",
          signal: AbortSignal.timeout(15_000),
        },
      )
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      expect(code, stderr).toBe(0)
      expect(JSON.parse(stdout)).toEqual({ tui: expected, native: expected })
    } finally {
      if (
        path.dirname(path.resolve(directory)) !== path.resolve(os.tmpdir()) ||
        !path.basename(directory).startsWith("stodex-config-paths-")
      )
        throw new Error("Unexpected config fixture path")
      await rm(directory, { recursive: true, force: true })
    }
  },
)
