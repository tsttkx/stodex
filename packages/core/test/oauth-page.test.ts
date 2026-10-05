import { describe, expect, test } from "bun:test"
import { OauthCallbackPage } from "../src/oauth/page"
import { runInNewContext } from "node:vm"

describe("OauthCallbackPage", () => {
  test.each([
    { hash: "#error=access_denied&state=expected", search: "" },
    { hash: "", search: "?error=access_denied&state=expected" },
    { hash: "#access_token=test&state=expected", search: "" },
  ])("bootstrap forwards callback state for %j", async (location) => {
    const html = OauthCallbackPage.bootstrap({ provider: "Test", tokenPath: "/token" })
    const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
    if (!script) throw new Error("Missing bootstrap script")
    const sent = Promise.withResolvers<{ url: string; body: string }>()
    runInNewContext(script, {
      URL,
      URLSearchParams,
      window: { location: { origin: "http://localhost", ...location } },
      document: { getElementById: () => ({ dataset: {} }) },
      setTimeout: () => {},
      fetch: (url: string, init: RequestInit) => {
        sent.resolve({ url, body: String(init.body) })
        return Promise.resolve(new Response("", { status: 200 }))
      },
    })
    const request = await sent.promise
    expect(request.url).toBe("http://localhost/token")
    expect(JSON.parse(request.body)).toMatchObject({ state: "expected" })
  })

  test("escapes bootstrap options embedded in the inline script", () => {
    const html = OauthCallbackPage.bootstrap({
      provider: `xAI</script><script>alert("provider")</script>`,
      tokenPath: `/token</script><script>alert("path")</script>`,
    })

    expect(html.match(/<\/script>/g)).toHaveLength(1)
    expect(html).toContain(`xAI\\u003c/script>\\u003cscript>alert(\\\"provider\\\")\\u003c/script>`)
    expect(html).toContain(`/token\\u003c/script>\\u003cscript>alert(\\\"path\\\")\\u003c/script>`)
  })
})
