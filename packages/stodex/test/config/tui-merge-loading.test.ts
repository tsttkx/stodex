import { expect, test } from "bun:test"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { tmpdir } from "../fixture/fixture"

test.each(["missing", "empty", "invalid", "layered", "migrated"] as const)(
  "uses the real TUI config merge only for applied settings in the %s case",
  async (mode) => {
    await using temp = await tmpdir()
    const home = path.join(temp.path, "home")
    const config = path.join(home, "config", "stodex")
    const project = path.join(temp.path, "project")
    await Bun.write(path.join(project, "stodex.json"), JSON.stringify(mode === "migrated"
      ? { theme: "migrated", tui: { scroll_speed: 3 }, model: "test/original" }
      : { model: "test/original" }))
    if (mode === "empty") await Bun.write(path.join(project, "tui.json"), "{}")
    if (mode === "invalid") await Bun.write(path.join(project, "tui.json"), '{"theme": 99}')
    if (mode === "layered") {
      await Bun.write(path.join(config, "tui.json"), JSON.stringify({
        theme: "global", keybinds: { ctrl: ["a"], inherited: "b" }, attention: { notifications: false, volume: 0.1 },
      }))
      await Bun.write(path.join(project, "tui.jsonc"), '{"theme":"project","keybinds":{"ctrl":[]},"attention":{"volume":0.2}}')
    }
    const module = pathToFileURL(path.resolve(import.meta.dir, "../../src/config/tui.ts")).href
    const child = Bun.spawn([process.execPath, "--conditions=browser", "-e", String.raw`
      import { readFileSync } from "node:fs"
      let merged = false
      Bun.plugin({name:"observe-real-remeda-import", setup(build) {
        build.onLoad({filter:/[\\/]node_modules[\\/]remeda[\\/]/}, args => {
          if (!${JSON.stringify(mode === "layered" || mode === "migrated")}) throw new Error("EMPTY_TUI_IMPORTED_REMEDA")
          merged = true
          return {loader:"js", contents:readFileSync(args.path, "utf8")}
        })
      }})
      const { TuiConfig } = await import(${JSON.stringify(module)})
      const value = await TuiConfig.get()
      process.stdout.write("RESULT " + JSON.stringify({value, merged}) + "\n", () => process.exit(0))
    `], {
      cwd: project,
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
        HOME: home, USERPROFILE: home, TEMP: temp.path, TMP: temp.path, STODEX_TEST_HOME: home,
        XDG_CONFIG_HOME: path.join(home, "config"), XDG_DATA_HOME: path.join(home, "data"),
        XDG_CACHE_HOME: path.join(home, "cache"), XDG_STATE_HOME: path.join(home, "state"),
      },
      stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(20_000),
    })
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    if (code !== 0) throw new Error(stderr || stdout)
    const line = stdout.split("\n").find(row => row.startsWith("RESULT "))
    expect(line).toBeDefined()
    const result = JSON.parse(line!.slice(7))
    expect(result.merged).toBe(mode === "layered" || mode === "migrated")
    if (mode === "layered") {
      expect(result.value).toMatchObject({ theme: "project", keybinds: { ctrl: [], inherited: "b" }, attention: { notifications: false, volume: 0.2 } })
    } else if (mode === "migrated") {
      expect(result.value).toMatchObject({ theme: "migrated", scroll_speed: 3 })
      expect(await Bun.file(path.join(project, "stodex.json")).json()).toEqual({ model: "test/original" })
    } else {
      expect(result.value.theme).toBeUndefined()
      expect(result.value.keybinds).toEqual({})
      expect(result.value.attention.volume).toBe(0.4)
    }
  }, 25_000,
)
