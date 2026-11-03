import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import path from "node:path"
import { plugin } from "bun"
import { commands } from "./gitlab-browser.mjs"

const scenario = process.argv[2]
const loaded = []
await plugin({
  name: "gitlab-oauth-boundary",
  setup(build) {
    build.onLoad({ filter: /[\\/]opencode-gitlab-auth[\\/]dist[\\/]callback-server\.js$/ }, async (args) => {
      if (scenario === "loaders") throw new Error("GITLAB_CALLBACK_LOADED_BEFORE_AUTHORIZATION")
      loaded.push(args.path)
      return { contents: await Bun.file(args.path).text(), loader: "js" }
    })
    if (scenario === "loaders") return
    build.onLoad({ filter: /[\\/]opencode-gitlab-auth[\\/]dist[\\/]index\.js$/ }, async (args) => {
      const source = await Bun.file(args.path).text()
      const browser = "import('child_process')"
      const port = "port: 8080, // Fixed port matching OAuth app registration"
      const timeout = "timeout: 120000, // 2 minutes"
      for (const needle of [browser, port, timeout]) assert.equal(source.split(needle).length, 2)
      // Isolate browser/port/time boundaries; all authorization, callbacks, token
      // exchange and persistence below remain the installed implementation.
      return {
        contents: source
          .replace(browser, `import(${JSON.stringify(new URL("./gitlab-browser.mjs", import.meta.url).href)})`)
          .replace(port, "port: 0,")
          .replace(timeout, `timeout: ${scenario === "timeout" ? 80 : 5000},`),
        loader: "js",
      }
    })
  },
})

const requests = []
const provider = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    assert.equal(new URL(request.url).pathname, "/oauth/token")
    assert.equal(request.method, "POST")
    assert.equal(request.headers.get("content-type"), "application/x-www-form-urlencoded")
    requests.push(new URLSearchParams(await request.text()))
    if (scenario === "token-error") return new Response("rejected", { status: 500 })
    return Response.json({ access_token: "local-access", refresh_token: "local-refresh", expires_in: 3600 })
  },
})

try {
  const { gitlabAuthPlugin } = await import("opencode-gitlab-auth")
  const hooks = await gitlabAuthPlugin({})
  assert.equal(hooks.auth.provider, "gitlab")
  assert.equal(loaded.length, 0, "Plugin discovery must not load an OAuth callback server")
  const stored = Bun.file(path.join(process.env.XDG_DATA_HOME, "opencode", "auth.json"))

  if (scenario === "loaders") {
    assert.deepEqual(await hooks.auth.loader(async () => undefined), {})
    assert.deepEqual(await hooks.auth.loader(async () => ({
      type: "api", key: "pat", metadata: { instanceUrl: provider.url.origin },
    })), { apiKey: "pat", instanceUrl: provider.url.origin })
    assert.deepEqual(await hooks.auth.loader(async () => ({
      type: "oauth", access: "valid", refresh: "unused", expires: Date.now() + 3_600_000,
      enterpriseUrl: provider.url.origin,
    })), { apiKey: "valid", instanceUrl: provider.url.origin, clientId: "local-client" })
    await Bun.write(stored, JSON.stringify({ gitlab: {
      type: "oauth", access: "expired", refresh: "expired-refresh", expires: 0,
      enterpriseUrl: provider.url.origin,
    } }))
    assert.deepEqual(await hooks.auth.loader(async () => (await stored.json()).gitlab), {
      apiKey: "local-access", instanceUrl: provider.url.origin, clientId: "local-client",
    })
    assert.equal(requests.length, 1)
    assert.equal(requests[0].get("grant_type"), "refresh_token")
    assert.equal(requests[0].get("refresh_token"), "expired-refresh")
    assert.equal(requests[0].get("client_id"), "local-client")
    assert.equal((await stored.json()).gitlab.refresh, "local-refresh")
    assert.equal(loaded.length, 0)
    assert.equal(commands.length, 0)
  } else {
    const method = hooks.auth.methods[0]
    assert.equal(method.type, "oauth")
    if (scenario === "invalid-url") {
      await assert.rejects(method.authorize({ instanceUrl: "invalid URL" }))
      assert.equal(loaded.length, 0)
      assert.equal(commands.length, 0)
    } else {
      const authorization = await method.authorize({ instanceUrl: provider.url.origin })
      assert.equal(loaded.length, 1)
      assert.equal(authorization.method, "auto")
      const url = new URL(authorization.url)
      assert.equal(url.origin, provider.url.origin)
      assert.equal(url.pathname, "/oauth/authorize")
      assert.equal(url.searchParams.get("client_id"), "local-client")
      assert.equal(url.searchParams.get("scope"), "api")
      assert.equal(url.searchParams.get("code_challenge_method"), "S256")
      assert.ok(url.searchParams.get("state"))
      assert.equal(commands.length, 1)
      assert.ok(commands[0].endsWith(`"${authorization.url}"`))
      const callback = new URL(url.searchParams.get("redirect_uri"))
      assert.equal(callback.hostname, "127.0.0.1")
      assert.notEqual(callback.port, "0")
      const pending = authorization.callback()
      if (scenario !== "timeout") {
        if (scenario === "cancel") callback.search = "?error=access_denied&error_description=Login%20cancelled"
        else if (scenario === "missing-code") callback.searchParams.set("state", url.searchParams.get("state"))
        else {
          callback.searchParams.set("code", "local-code")
          callback.searchParams.set("state", scenario === "wrong-state" ? "wrong" : url.searchParams.get("state"))
        }
        const response = await fetch(callback)
        assert.equal(response.status, 200)
        const html = await response.text()
        assert.ok(html.includes(scenario === "cancel" || scenario === "missing-code" ? "Authentication Failed" : "Authentication Successful"))
      }
      const result = await pending
      if (scenario === "success") {
        assert.equal(result.type, "success")
        assert.equal(result.access, "local-access")
        assert.equal(result.refresh, "local-refresh")
        assert.equal(result.enterpriseUrl, provider.url.origin)
        assert.equal(requests.length, 1)
        assert.equal(requests[0].get("grant_type"), "authorization_code")
        assert.equal(requests[0].get("code"), "local-code")
        assert.equal(requests[0].get("redirect_uri"), url.searchParams.get("redirect_uri"))
        assert.equal(createHash("sha256").update(requests[0].get("code_verifier")).digest("base64url"), url.searchParams.get("code_challenge"))
        assert.equal((await stored.json()).gitlab.access, "local-access")
        assert.equal((await stored.json()).gitlab.enterpriseUrl, provider.url.origin)
      } else {
        assert.deepEqual(result, { type: "failed" })
        assert.equal(requests.length, scenario === "token-error" ? 1 : 0)
        assert.equal(await stored.exists(), false)
      }
      await assert.rejects(fetch(callback), "Callback listener must close after settlement")
    }
  }
  console.log("GITLAB_OAUTH_BOUNDARY_OK " + scenario)
} finally {
  await provider.stop(true)
}
