import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "../fixture/fixture"

test("fresh, closed-resume and continue CLI spawn before Effect and retain the same usable session", async () => {
  await using temp = await tmpdir()
  await Bun.write(path.join(temp.path, "stodex.json"), JSON.stringify({ theme: "tokyonight", tui: { scroll_speed: 3 } }))
  const reports: { sessionID: string }[] = []
  for (const mode of ["fresh", "resume", "continue"] as const) {
    const args = mode === "fresh" ? [] : mode === "resume" ? ["--session", reports[0]!.sessionID] : ["--continue"]
    const child = Bun.spawn([process.execPath, "--conditions=browser", path.join(import.meta.dir, "fixtures/parent-cli-startup.ts"), ...args], {
      cwd: temp.path,
      env: {
        SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, PATH: process.env.PATH,
        HOME: temp.path, USERPROFILE: temp.path, TEMP: temp.path, TMP: temp.path,
        NODE_ENV: "production",
        STODEX_TEST_HOME: temp.path, STODEX_TEST_MANAGED_CONFIG_DIR: path.join(temp.path, "managed"),
        STODEX_CONFIG_DIR: path.join(temp.path, "config", "stodex"),
        CLAUDE_CONFIG_DIR: path.join(temp.path, "config", "stodex"),
        STODEX_DB: path.join(temp.path, "stodex.db"), STODEX_AGENT_HOST_STATE: temp.path,
        STODEX_CONFIG_CONTENT: "{}", STODEX_AUTH_CONTENT: "{}",
        STODEX_DISABLE_MODELS_FETCH: "1", STODEX_DISABLE_AUTOUPDATE: "1", STODEX_EXPERIMENTAL_AGENT_TEAMS: "1",
        STODEX_MODELS_PATH: path.resolve(import.meta.dir, "../tool/fixtures/models-api.json"),
        XDG_CONFIG_HOME: path.join(temp.path, "config"), XDG_DATA_HOME: path.join(temp.path, "data"),
        XDG_CACHE_HOME: path.join(temp.path, "cache"), XDG_STATE_HOME: path.join(temp.path, "state"),
      },
      stdin: "ignore", stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(50_000),
    })
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    expect({ code, stderr, errors: stdout.includes("Error:") }).toEqual({ code: 0, stderr: "", errors: false })
    const report = await Bun.file(path.join(temp.path, "parent-startup-report.json")).json()
    if (mode !== "fresh") expect(report.sessionID).toBe(reports[0]!.sessionID)
    reports.push(report)
    expect(report.code).toBe(0)
    expect(report.events.filter((event: string) => event === "spawn")).toHaveLength(1)
    expect(report.events.indexOf("spawn")).toBeLessThan(report.events.indexOf("configuration"))
    expect(report.events.indexOf("spawn")).toBeLessThan(report.events.indexOf("preload"))
    expect(report.events.at(-1)).toBe("render")
    expect(report.pid).toBeGreaterThan(0)
    expect(await Bun.file(path.join(temp.path, "agent-hosts", report.sessionID + ".json")).exists()).toBe(false)
    expect(() => process.kill(report.pid, 0)).toThrow()
  }
  expect(await Bun.file(path.join(temp.path, "tui.json")).json()).toMatchObject({ theme: "tokyonight", scroll_speed: 3 })
  expect(await Bun.file(path.join(temp.path, "stodex.json")).json()).toEqual({})
}, 180_000)
