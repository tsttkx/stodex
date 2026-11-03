import { expect, test } from "bun:test"
import { $ } from "bun"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { Global } from "@stodex-ai/core/global"
import { tmpdir } from "../fixture/fixture"
import { markPluginDependenciesReady } from "../fixture/plugin"

test("startup placement is shared without waiting for plugins, while fresh sessions and invalidated locations resolve again", async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const state = { entries: 0 }
  const gate = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const route = new URL(request.url).pathname
      if (route === "/entered") {
        await entered.promise
        return new Response("entered")
      }
      if (route === "/release") {
        release.resolve()
        return new Response("released")
      }
      if (route === "/state") return Response.json(state)
      state.entries++
      entered.resolve()
      await release.promise
      return new Response("ready")
    },
  })
  try {
    await using directory = await tmpdir({ git: true })
    await using other = await tmpdir()
    await $`git remote add origin https://example.test/first.git`.cwd(directory.path).quiet()
    const plugin = path.join(directory.path, "placement-plugin.ts")
    await Bun.write(plugin, `export default () => ({ config: async () => { await fetch(${JSON.stringify(gate.url.href)}) } })`)
    const config = JSON.stringify({ plugin: [pathToFileURL(plugin).href], lsp: false, formatter: false })
    await Bun.write(path.join(directory.path, "stodex.json"), config)
    await Bun.write(path.join(other.path, "stodex.json"), config)
    await markPluginDependenciesReady(Global.Path.config)
    const script = `
      Bun.plugin({ name: "count-real-project-resolutions", setup(build) {
        build.onLoad({ filter: /[\\\\/]core[\\\\/]src[\\\\/]project\\.ts$/ }, async args => ({
          loader: "ts", contents: (await Bun.file(args.path).text()).replace(
            "const repo = yield* git.repo.discover(input)",
            'process.stdout.write("PROJECT_RESOLVE " + input + "\\\\n"); const repo = yield* git.repo.discover(input)'
          ),
        }))
      } })
      const { Server } = await import("./src/server/server")
      const server = await Server.listen({ hostname: "127.0.0.1", port: 0, preferDefaultPort: false })
      const directory = ${JSON.stringify(directory.path)}
      const other = ${JSON.stringify(other.path)}
      const gate = ${JSON.stringify(gate.url.href)}
      const request = async (route, body, method = body === undefined ? "GET" : "POST", cwd = directory) => {
        const response = await fetch(new URL(route, server.url), {
          method, headers: { "x-stodex-directory": cwd, "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000),
        })
        if (!response.ok) throw new Error(route + ": " + response.status + " " + await response.text())
        return response.status === 204 ? undefined : response.json()
      }
      const separate = await request("/api/model", undefined, "GET", other)
      if (separate.location.directory !== other || separate.location.project.id !== "global") throw new Error("Location isolation changed")
      if ((await (await fetch(new URL("state", gate))).json()).entries !== 0) throw new Error("V2-only request ran legacy plugin hooks")
      const legacy = request("/config/providers")
      await fetch(new URL("entered", gate))
      const first = await request("/api/model")
      if (first.location.project.directory !== directory) throw new Error("Incorrect shared project")
      console.log("SHARED_PLACEMENT_READY")
      const workspace = await request("/api/model?location[workspace]=wrk_explicit_placement")
      if (workspace.location.workspaceID !== "wrk_explicit_placement") throw new Error("Explicit workspace lost")
      console.log("EXPLICIT_WORKSPACE_READY")
      await fetch(new URL("release", gate))
      await legacy
      const change = Bun.spawn(["git", "remote", "set-url", "origin", "https://example.test/second.git"], { cwd: directory })
      if (await change.exited !== 0) throw new Error("Could not update fixture remote")
      const session = (await request("/api/session", { location: { directory } })).data
      if (session.projectID === first.location.project.id) throw new Error("New Session reused stale project identity")
      console.log("FRESH_SESSION_CREATED")
      await request("/config", { username: "placement-reloaded" }, "PATCH")
      const reloaded = await request("/api/model")
      if (reloaded.location.project.id !== session.projectID) throw new Error("Config reload retained stale Location")
      const current = await request("/api/model", undefined, "GET", other)
      if (JSON.stringify(current.location) !== JSON.stringify(separate.location)) throw new Error("Reload invalidated another directory")
      if ("repository" in reloaded.location || "resolved" in reloaded.location || "repository" in reloaded.location.project) throw new Error("Internal resolution leaked into HTTP DTO")
      console.log("PLACEMENT_BOUNDARIES_OK")
      await server.stop(true)
      process.exit(0)
    `
    const child = Bun.spawn([process.execPath, "--conditions=browser", "--eval", script], {
      cwd: path.resolve(import.meta.dir, "../.."),
      env: { ...process.env, STODEX_DB: path.join(other.path, "placement.sqlite") },
      stdout: "pipe",
      stderr: "pipe",
      signal: AbortSignal.timeout(45_000),
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    if (code !== 0) throw new Error(stderr + "\n" + stdout)
    const resolutions = (marker: string) => stdout.split(marker)[0]!.split("PROJECT_RESOLVE " + directory.path).length - 1
    expect(stdout).toContain("PLACEMENT_BOUNDARIES_OK")
    expect(resolutions("SHARED_PLACEMENT_READY")).toBe(1)
    expect(resolutions("EXPLICIT_WORKSPACE_READY")).toBe(2)
    expect(resolutions("FRESH_SESSION_CREATED")).toBe(3)
  } finally {
    release.resolve()
    await gate.stop(true)
  }
}, 50_000)
