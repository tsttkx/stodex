import { test, expect, describe, afterEach } from "bun:test"
import { createConnection, createServer as createNetServer } from "net"
import { McpOAuthCallback } from "../../src/mcp/oauth-callback"
import { parseRedirectUri } from "../../src/mcp/oauth-provider"

async function getFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createNetServer()
    probe.once("error", reject)
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address()
      probe.close(() => {
        if (typeof address === "object" && address) {
          resolve(address.port)
          return
        }
        reject(new Error("Could not allocate a loopback port"))
      })
    })
  })
}

async function canConnect(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port })
    const done = (ok: boolean) => {
      socket.removeAllListeners()
      socket.destroy()
      resolve(ok)
    }

    socket.setTimeout(500)
    socket.once("connect", () => done(true))
    socket.once("error", () => done(false))
    socket.once("timeout", () => done(false))
  })
}

describe("parseRedirectUri", () => {
  test("returns defaults when no URI provided", () => {
    const result = parseRedirectUri()
    expect(result.port).toBe(19876)
    expect(result.path).toBe("/mcp/oauth/callback")
  })

  test("parses port and path from URI", () => {
    const result = parseRedirectUri("http://127.0.0.1:8080/oauth/callback")
    expect(result.port).toBe(8080)
    expect(result.path).toBe("/oauth/callback")
  })

  test("returns defaults for invalid URI", () => {
    const result = parseRedirectUri("not-a-valid-url")
    expect(result.port).toBe(19876)
    expect(result.path).toBe("/mcp/oauth/callback")
  })
})

describe("McpOAuthCallback.ensureRunning", () => {
  afterEach(async () => {
    await McpOAuthCallback.stop()
  })

  test("starts server with custom redirectUri port and path", async () => {
    await McpOAuthCallback.ensureRunning("http://127.0.0.1:18000/custom/callback")
    expect(McpOAuthCallback.isRunning()).toBe(true)
  })

  test("prepared callbacks share one listener until both complete", async () => {
    const port = await getFreeLoopbackPort()
    const uri = `http://127.0.0.1:${port}/prepared`
    const [first, second] = await Promise.all([
      McpOAuthCallback.prepareCallback("prepared-first", uri),
      McpOAuthCallback.prepareCallback("prepared-second", uri),
    ])
    const response = await fetch(`${uri}?code=first&state=prepared-first`)
    await response.text()
    expect(await first.code).toBe("first")
    expect(McpOAuthCallback.isRunning()).toBe(true)
    const last = await fetch(`${uri}?code=second&state=prepared-second`)
    await last.text()
    expect(await second.code).toBe("second")
    expect(McpOAuthCallback.isRunning()).toBe(false)
  })

  test("preparing conflicting or duplicate callbacks preserves the current owner", async () => {
    const port = await getFreeLoopbackPort()
    const uri = `http://127.0.0.1:${port}/prepared-owner`
    const original = await McpOAuthCallback.prepareCallback("prepared-owner", uri)
    await expect(McpOAuthCallback.prepareCallback("foreign", `${uri}-other`)).rejects.toThrow("still in use")
    await expect(McpOAuthCallback.prepareCallback("prepared-owner", uri)).rejects.toThrow("already pending")
    const response = await fetch(`${uri}?code=owned&state=prepared-owner`)
    await response.text()
    expect(await original.code).toBe("owned")
  })

  test("prepared callback errors stay observable after browser startup", async () => {
    const port = await getFreeLoopbackPort()
    const uri = `http://127.0.0.1:${port}/prepared-error`
    const callback = await McpOAuthCallback.prepareCallback("prepared-error", uri)
    const response = await fetch(`${uri}?error=access_denied&state=prepared-error`)
    await response.text()
    await expect(callback.code).rejects.toThrow("access_denied")
    expect(McpOAuthCallback.isRunning()).toBe(false)
  })

  test("rejects a callback port owned by an unrelated server", async () => {
    const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("unrelated") })
    try {
      await expect(McpOAuthCallback.ensureRunning(`http://127.0.0.1:${other.port}/callback`)).rejects.toThrow()
      expect(McpOAuthCallback.isRunning()).toBe(false)
    } finally {
      other.stop(true)
    }
  })

  test("an unknown OAuth error state cannot stop the listener", async () => {
    const port = await getFreeLoopbackPort()
    const uri = `http://127.0.0.1:${port}/callback`
    await McpOAuthCallback.ensureRunning(uri)
    const response = await fetch(`${uri}?state=unrecognized&error=access_denied`)
    await response.text()
    expect(McpOAuthCallback.isRunning()).toBe(true)
    expect(await canConnect("127.0.0.1", port)).toBe(true)
  })

  test("concurrent startup shares one listening server and stop releases the port", async () => {
    const port = await getFreeLoopbackPort()
    const uri = `http://127.0.0.1:${port}/callback`
    await Promise.all(Array.from({ length: 8 }, () => McpOAuthCallback.ensureRunning(uri)))
    expect(await canConnect("127.0.0.1", port)).toBe(true)
    await McpOAuthCallback.stop()
    expect(await canConnect("127.0.0.1", port)).toBe(false)
    await McpOAuthCallback.ensureRunning(uri)
    expect(McpOAuthCallback.isRunning()).toBe(true)
  })

  test("rejects duplicate state and server names without orphaning the first callback", async () => {
    const port = await getFreeLoopbackPort()
    const uri = `http://127.0.0.1:${port}/callback`
    await McpOAuthCallback.ensureRunning(uri)
    const original = McpOAuthCallback.waitForCallback("original-state", "original-server")
    await expect(McpOAuthCallback.waitForCallback("original-state", "another-server")).rejects.toThrow(
      "already pending",
    )
    await expect(McpOAuthCallback.waitForCallback("another-state", "original-server")).rejects.toThrow(
      "already pending",
    )
    const response = await fetch(`${uri}?code=original-code&state=original-state`)
    await response.text()
    expect(await original).toBe("original-code")
  })

  test("a different callback configuration cannot cancel an active authorization", async () => {
    const port = await getFreeLoopbackPort()
    const uri = `http://127.0.0.1:${port}/callback`
    await McpOAuthCallback.ensureRunning(uri)
    const original = McpOAuthCallback.waitForCallback("active-state", "active-server")
    await expect(McpOAuthCallback.ensureRunning(`http://127.0.0.1:${port}/different`)).rejects.toThrow("still in use")
    const response = await fetch(`${uri}?code=active-code&state=active-state`)
    await response.text()
    expect(await original).toBe("active-code")
  })

  test("recovers after a port conflict", async () => {
    const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("unrelated") })
    const uri = `http://127.0.0.1:${other.port}/callback`
    try {
      await expect(McpOAuthCallback.ensureRunning(uri)).rejects.toThrow()
    } finally {
      other.stop(true)
    }
    await McpOAuthCallback.ensureRunning(uri)
    expect(McpOAuthCallback.isRunning()).toBe(true)
  })

  test("stops after the callback completes", async () => {
    const redirectUri = "http://127.0.0.1:18003/custom/callback"
    await McpOAuthCallback.ensureRunning(redirectUri)
    const callback = McpOAuthCallback.waitForCallback("success")

    const response = await fetch(`${redirectUri}?code=code&state=success`)

    expect(response.status).toBe(200)
    expect(await callback).toBe("code")
    expect(McpOAuthCallback.isRunning()).toBe(false)
  })

  test("escapes provider error markup in callback HTML", async () => {
    const redirectUri = "http://127.0.0.1:18001/custom/callback"
    await McpOAuthCallback.ensureRunning(redirectUri)

    const error = `<script>alert("xss" & 'more')</script>`
    const response = await fetch(
      `${redirectUri}?state=test&error=access_denied&error_description=${encodeURIComponent(error)}`,
    )
    const body = await response.text()

    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8")
    expect(body).toContain("&lt;script&gt;alert(&quot;xss&quot; &amp; &#39;more&#39;)&lt;/script&gt;")
    expect(body).not.toContain(error)
  })

  test("keeps normal provider errors readable", async () => {
    const redirectUri = "http://127.0.0.1:18002/custom/callback"
    await McpOAuthCallback.ensureRunning(redirectUri)

    const response = await fetch(
      `${redirectUri}?state=test&error=access_denied&error_description=${encodeURIComponent("The user denied access")}`,
    )

    expect(await response.text()).toContain('<pre class="detail" id="oc-detail">The user denied access</pre>')
  })

  test("binds the callback server to IPv4 loopback", async () => {
    const port = await getFreeLoopbackPort()
    await McpOAuthCallback.ensureRunning(`http://127.0.0.1:${port}/custom/callback`)

    expect(await canConnect("127.0.0.1", port)).toBe(true)
    expect(await canConnect("::1", port)).toBe(false)
  })
})
