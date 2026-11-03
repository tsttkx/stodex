import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "../fixture/fixture"

test("file, compatibility and V2 routes share configuration, invalidate together, and never start legacy model execution", async () => {
  await using directory = await tmpdir({
    config: {
      formatter: false,
      lsp: false,
      provider: {
        "startup-test": {
          npm: "@ai-sdk/openai-compatible",
          models: {
            "test-model": { name: "Before", limit: { context: 32000, output: 1024 } },
          },
        },
      },
    },
  })
  await using other = await tmpdir({
    config: {
      formatter: false,
      lsp: false,
      provider: {
        "startup-test": {
          npm: "@ai-sdk/openai-compatible",
          models: {
            "test-model": { name: "Other directory", limit: { context: 16000, output: 2048 } },
          },
        },
      },
    },
  })
  const script = `
    import { readFileSync } from "node:fs"
    Bun.plugin({ name: "count-real-startup-services", setup(build) {
      build.onLoad({ filter: /[\\\\/]core[\\\\/]src[\\\\/]config\\.ts$/ }, args => ({
        loader: "ts", contents: readFileSync(args.path, "utf8").replace(
          "const configs = yield* load()", "const configs = yield* load(); process.stdout.write('CORE_CONFIG_LOADED\\\\n')"),
      }))
      build.onLoad({ filter: /[\\\\/]provider-runtime\\.ts$/ }, () => {
        throw new Error('LEGACY_PROVIDER_LOADED')
      })
      build.onLoad({ filter: /[\\\\/]tool[\\\\/]coordinator\\.ts$/ }, () => {
        throw new Error('STATIC_WORKFLOW_EXECUTION_LOADED_FOR_CONFIG')
      })
      build.onLoad({ filter: /[\\\\/]lsp-runtime\\.ts$/ }, () => {
        throw new Error('DISABLED_LSP_RUNTIME_LOADED_FOR_CONFIG')
      })
      build.onLoad({ filter: /[\\\\/]core[\\\\/]src[\\\\/]tool[\\\\/](?:bash-ast[\\\\/]|(?:bash|powershell)-read-only)/ }, () => {
        throw new Error('SHELL_SECURITY_PARSER_LOADED_FOR_CONFIG')
      })
      build.onLoad({ filter: /[\\\\/]core[\\\\/]src[\\\\/]session[\\\\/]runner[\\\\/]llm\\.ts$/ }, () => {
        throw new Error('SESSION_EXECUTION_LOADED_FOR_CONFIG')
      })
      build.onLoad({ filter: /[\\\\/]stodex[\\\\/]src[\\\\/]config[\\\\/]config\\.ts$/ }, args => ({
        loader: "ts", contents: readFileSync(args.path, "utf8").replace(
          "const fs = yield* FSUtil.Service", "const fs = yield* FSUtil.Service; process.stdout.write('LEGACY_CONFIG_OWNER\\\\n')").replace(
          "return yield* loadInstanceState(ctx)", "process.stdout.write('LEGACY_CONFIG_LOADED ' + ctx.directory + '\\\\n'); return yield* loadInstanceState(ctx)"),
      }))
      build.onLoad({ filter: /[\\\\/]core[\\\\/]src[\\\\/](?:models-dev|model-discovery)\\.ts$/ }, args => ({
        loader: "ts", contents: readFileSync(args.path, "utf8").replace(
          "const fs = yield* FSUtil.Service", "const fs = yield* FSUtil.Service; process.stdout.write('MODEL_GLOBAL_OWNER\\\\n')"),
      }))
    } })
    const { Server } = await import("./src/server/server.ts")
    const server = await Server.listen({ hostname: "127.0.0.1", port: 0, preferDefaultPort: false })
    const headers = { "x-stodex-directory": ${JSON.stringify(directory.path)}, "content-type": "application/json" }
    const request = async (route, options = {}) => {
      const response = await fetch(new URL(route, server.url), { ...options, headers: { ...headers, ...options.headers } })
      if (!response.ok) throw new Error(route + ': ' + response.status + ' ' + await response.text())
      return response.json()
    }
    await request('/file?path=.')
    await request('/config/providers')
    const session = await request('/api/session', { method: 'POST', body: JSON.stringify({
      location: { directory: ${JSON.stringify(directory.path)} }
    }) })
    const shells = await request('/api/session/' + session.data.id + '/shell')
    if (shells.data.length !== 0) throw new Error('New session inherited background shells')
    const first = await request('/api/model')
    if (first.data.find(model => model.providerID === 'startup-test' && model.id === 'test-model')?.name !== 'Before')
      throw new Error('Initial model missing')
    await request('/config', { method: 'PATCH', body: JSON.stringify({ provider: {
      'startup-test': { models: { 'test-model': { name: 'After' } } }
    } }) })
    const next = await request('/api/model')
    if (next.data.find(model => model.providerID === 'startup-test' && model.id === 'test-model')?.name !== 'After')
      throw new Error('Configuration was stale after update')
    await request('/config/providers')
    await request('/file?path=.')
    await request('/api/session/' + session.data.id + '/shell')
    const other = await request('/config/providers', { headers: { 'x-stodex-directory': ${JSON.stringify(other.path)} } })
    if (other.providers.find(provider => provider.id === 'startup-test')?.models['test-model']?.name !== 'Other directory')
      throw new Error('Configuration crossed directory boundaries')
    const unchanged = await request('/api/model')
    if (unchanged.data.find(model => model.providerID === 'startup-test' && model.id === 'test-model')?.name !== 'After')
      throw new Error('Second directory replaced the first directory configuration')
    process.stdout.write('STARTUP_CHECKS_COMPLETE\\n')
    await server.stop(true)
    process.exit(0)
  `
  const child = Bun.spawn([process.execPath, "--conditions=browser", "-e", script], {
    cwd: path.resolve(import.meta.dir, "../.."),
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.timeout(60_000),
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  if (code !== 0) throw new Error(stderr || stdout)
  // Count acquisition through the last request, before legacy shutdown hooks dispose their caches.
  const initialized = stdout.split("STARTUP_CHECKS_COMPLETE")[0]
  expect(stdout).toContain("STARTUP_CHECKS_COMPLETE")
  expect(initialized.match(/CORE_CONFIG_LOADED/g)?.length).toBe(3)
  expect(initialized.match(/LEGACY_CONFIG_OWNER/g)?.length).toBe(1)
  expect(initialized.match(/LEGACY_CONFIG_LOADED/g)?.length).toBe(3)
  expect(initialized.match(/MODEL_GLOBAL_OWNER/g)?.length).toBe(2)
  expect(stdout).not.toContain("LEGACY_PROVIDER_LOADED")
}, 65_000)
