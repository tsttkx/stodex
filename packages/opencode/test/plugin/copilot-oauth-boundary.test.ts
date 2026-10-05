import { expect } from "bun:test"
import { Effect } from "effect"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { tmpdirScoped } from "../fixture/fixture"
import { isolatedEnv } from "../lib/cli-process"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([CrossSpawnSpawner.node, FSUtil.node])))

for (const mode of [
  "delayed callback",
  "slow down",
  "stalled headers",
  "stalled body",
  "success",
  "denied",
  "pending expiry",
  "zero lifetime",
  "repeated slow down",
  "missing interval",
  "enterprise URL casing",
] as const) {
  it.live(
    `Copilot device flow handles ${mode}`,
    () =>
      Effect.gen(function* () {
        const home = yield* tmpdirScoped()
        const fs = yield* FSUtil.Service
        const polls: number[] = []
        const release = Promise.withResolvers<Response>()
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              hostname: "127.0.0.1",
              port: 0,
              fetch(request) {
                if (new URL(request.url).pathname === "/login/device/code")
                  return Response.json({
                    device_code: "fixture-device-code",
                    user_code: "TEST-CODE",
                    verification_uri: "https://example.invalid/device",
                    expires_in:
                      mode === "zero lifetime"
                        ? 0
                        : mode === "pending expiry" || mode === "delayed callback" || mode.startsWith("stalled")
                          ? 1
                          : 60,
                    interval: mode === "missing interval" ? undefined : 1,
                  })
                polls.push(Date.now())
                if (mode === "stalled headers") return release.promise
                if (mode === "stalled body")
                  return new Response(
                    new ReadableStream({
                      start(controller) {
                        controller.enqueue(new TextEncoder().encode('{"access_token":'))
                      },
                    }),
                    { headers: { "Content-Type": "application/json" } },
                  )
                if (mode === "slow down" && polls.length === 1)
                  return Response.json({ error: "slow_down", interval: 6 })
                if (mode === "slow down" && polls.length === 2) return Response.json({ error: "authorization_pending" })
                if (mode === "denied") return Response.json({ error: "access_denied" })
                if (mode === "pending expiry" || (mode === "missing interval" && polls.length === 1))
                  return Response.json({ error: "authorization_pending" })
                if (mode === "repeated slow down" && polls.length <= 2) return Response.json({ error: "slow_down" })
                return Response.json({ access_token: "fixture-access-token" })
              },
            }),
          ),
          (server) =>
            Effect.promise(async () => {
              release.resolve(new Response(null, { status: 500 }))
              await server.stop(true)
            }),
        )
        const script = path.join(home, "copilot-device.ts")
        yield* fs.writeFileString(
          script,
          `
const transport = fetch
// Fixed public OAuth endpoints have no injection seam. Only this isolated child
// redirects their transport to the real loopback server; all other egress fails.
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  if (url.origin !== "https://github.com" || !["/login/device/code", "/login/oauth/access_token"].includes(url.pathname))
    throw new Error("Unexpected test egress: " + url.origin + url.pathname)
  return transport(new URL(url.pathname, ${JSON.stringify(server.url.href)}), init)
}
const { CopilotAuthPlugin } = await import(${JSON.stringify(pathToFileURL(path.resolve(import.meta.dir, "../../src/plugin/github-copilot/copilot.ts")).href)})
const hooks = await CopilotAuthPlugin({})
const method = hooks.auth.methods.find(method => method.type === "oauth")
const attempt = await method.authorize(${JSON.stringify(mode)} === "enterprise URL casing" ? {deploymentType:"enterprise", enterpriseUrl:"HTTPS://GITHUB.COM/"} : {})
if (${JSON.stringify(mode)} === "delayed callback") await Bun.sleep(1100)
const watchdog = setTimeout(() => { console.log(JSON.stringify({type:"still-waiting"})); process.exit(0) }, ${mode.includes("slow down") ? 35_000 : mode === "missing interval" ? 15_000 : 3_000})
const result = await attempt.callback().catch(() => ({type:"error"}))
clearTimeout(watchdog)
console.log(JSON.stringify({type:result.type, ...(result.enterpriseUrl ? {enterpriseUrl:result.enterpriseUrl} : {})}))
process.exit(0)
`,
        )
        const child = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.spawn([process.execPath, "run", "--conditions=browser", script], {
              cwd: home,
              env: { ...process.env, ...isolatedEnv(home, "{}"), USERPROFILE: home },
              stdout: "pipe",
              stderr: "pipe",
              stdin: "ignore",
              timeout: 40_000,
            }),
          ),
          (child) =>
            Effect.promise(async () => {
              child.kill()
              await child.exited
            }),
        )
        const result = yield* Effect.promise(() =>
          Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]),
        )
        expect(result[0], result[1] + result[2]).toBe(0)
        expect(JSON.parse(result[1])).toEqual({
          type:
            mode.includes("slow down") ||
            mode === "success" ||
            mode === "missing interval" ||
            mode === "enterprise URL casing"
              ? "success"
              : "failed",
          ...(mode === "enterprise URL casing" ? { enterpriseUrl: "github.com" } : {}),
        })
        if (mode === "delayed callback" || mode === "zero lifetime") expect(polls).toHaveLength(0)
        if (
          mode.startsWith("stalled") ||
          mode === "pending expiry" ||
          mode === "success" ||
          mode === "denied" ||
          mode === "enterprise URL casing"
        )
          expect(polls).toHaveLength(1)
        if (mode === "slow down") {
          expect(polls).toHaveLength(3)
          expect(polls[1] - polls[0]).toBeGreaterThanOrEqual(6000)
          expect(polls[2] - polls[1]).toBeGreaterThanOrEqual(6000)
        }
        if (mode === "repeated slow down") {
          expect(polls).toHaveLength(3)
          expect(polls[1] - polls[0]).toBeGreaterThanOrEqual(6000)
          expect(polls[2] - polls[1]).toBeGreaterThanOrEqual(11_000)
        }
        if (mode === "missing interval") {
          expect(polls).toHaveLength(2)
          expect(polls[1] - polls[0]).toBeGreaterThanOrEqual(5000)
        }
      }),
    60_000,
  )
}
