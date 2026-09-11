import { beforeEach, expect, mock, test } from "bun:test"

// Execute the real Hono handlers and Durable Object methods; replace cloud host services only.
mock.module("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      public ctx: unknown,
      public env: unknown,
    ) {}
  },
}))
mock.module("sst", () => ({
  Resource: { GITHUB_APP_ID: { value: "fixture" }, GITHUB_APP_PRIVATE_KEY: { value: "fixture" } },
}))
const tokenRequests: { type: string; installationId?: number; repositoryIds?: number[]; repositoryNames?: string[] }[] =
  []
let writable = true
let subject = "repo:fixture/allowed:ref:refs/heads/main"
mock.module("@octokit/auth-app", () => ({
  createAppAuth: () => async (input: (typeof tokenRequests)[number]) => {
    tokenRequests.push(input)
    return { token: "fixture-token" }
  },
}))
mock.module("@octokit/rest", () => ({
  Octokit: class {
    repos = { get: async () => ({ data: { id: 77, permissions: { push: writable } } }) }
    apps = { getRepoInstallation: async () => ({ data: { id: 42 } }) }
  },
}))
mock.module("jose", () => ({
  createRemoteJWKSet: () => ({}),
  jwtVerify: async () => ({ payload: { sub: subject } }),
}))
const { default: app, SyncServer } = await import("../src/api")

beforeEach(() => {
  tokenRequests.length = 0
  writable = true
  subject = "repo:fixture/allowed:ref:refs/heads/main"
})

function fixture() {
  const records = new Map<string, unknown>()
  const objects = new Map<string, string>()
  const pages: { prefix: string; cursor?: string }[] = []
  let transaction = Promise.resolve()
  let failDelete = false
  const storage = {
    async get(key: string) {
      return records.get(key)
    },
    async put(key: string | Record<string, unknown>, value?: unknown) {
      if (typeof key === "string") records.set(key, value)
      else Object.entries(key).forEach(([name, item]) => records.set(name, item))
    },
    async list() {
      return new Map(records)
    },
    async deleteAll() {
      records.clear()
    },
    transaction<T>(
      callback: (storage: {
        get(key: string): Promise<unknown>
        put(key: string | Record<string, unknown>, value?: unknown): Promise<void>
      }) => Promise<T>,
    ): Promise<T> {
      const result = transaction.then(() => callback(storage))
      transaction = result.then(
        () => undefined,
        () => undefined,
      )
      return result
    },
  }
  const instance = new SyncServer(
    { storage, getWebSockets: () => [] } as unknown as DurableObjectState,
    {
      Bucket: {
        async put(key: string, value: string) {
          objects.set(key, value)
        },
        async list(input: { prefix: string; limit: number; cursor?: string }) {
          pages.push(input)
          const all = [...objects.keys()]
            .filter((key) => key.startsWith(input.prefix) && (!input.cursor || key > input.cursor))
            .sort()
          const keys = all.slice(0, input.limit)
          return { objects: keys.map((key) => ({ key })), truncated: all.length > keys.length, cursor: keys.at(-1) }
        },
        async delete(input: string | string[]) {
          if (failDelete) throw new Error("R2 unavailable")
          for (const key of typeof input === "string" ? [input] : input) objects.delete(key)
        },
      },
    } as unknown as ConstructorParameters<typeof SyncServer>[1],
  )
  const env = {
    SYNC_SERVER: { idFromName: (name: string) => name, get: () => instance },
    WEB_DOMAIN: "fixture.invalid",
  } as unknown as ConstructorParameters<typeof SyncServer>[1]
  return {
    records,
    objects,
    pages,
    instance,
    get(route: string) {
      return app.request(route, undefined, env)
    },
    failDelete(value: boolean) {
      failDelete = value
    },
    request(route: string, body: unknown) {
      return app.request(
        route,
        {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer fixture" },
          body: JSON.stringify(body),
        },
        env,
      )
    },
  }
}

test("first create owns the secret; anonymous repeats and suffix collisions never retrieve it", async () => {
  const cloud = fixture()
  const sessionID = "ses_owner_12345678"
  const owner = (await (await cloud.request("/share_create", { sessionID })).json()) as { secret: string; url: string }
  expect(owner.secret).toBeString()
  expect(owner.url).toBe("https://fixture.invalid/s/12345678")
  for (const body of [{ sessionID }, { sessionID: "ses_attacker_12345678" }, { sessionID, secret: "wrong" }]) {
    const response = await cloud.request("/share_create", body)
    expect(response.status).toBe(409)
    expect(await response.text()).not.toContain(owner.secret)
  }
  const retry = await cloud.request("/share_create", { sessionID, secret: owner.secret })
  expect(await retry.json() as { secret: string; url: string }).toEqual(owner)
  expect((await cloud.request("/share_create", { sessionID: "ses_other_12345678", secret: owner.secret })).status).toBe(
    409,
  )
})

test("concurrent first creates return only one management secret", async () => {
  const cloud = fixture()
  const responses = await Promise.all(
    Array.from({ length: 12 }, () => cloud.request("/share_create", { sessionID: "ses_parallel_12345678" })),
  )
  expect(responses.filter((response) => response.status === 200)).toHaveLength(1)
  expect(responses.filter((response) => response.status === 409)).toHaveLength(11)
  expect(cloud.records.get("secret")).toBeString()
})

test("delete removes actual published info, messages and parts across all R2 pages", async () => {
  const cloud = fixture()
  const sessionID = "ses_cleanup_12345678"
  const owner = (await (await cloud.request("/share_create", { sessionID })).json()) as { secret: string; url: string }
  for (const key of [
    `session/info/${sessionID}`,
    `session/message/${sessionID}/message`,
    `session/part/${sessionID}/message/part`,
  ]) {
    expect(
      (await cloud.request("/share_sync", { sessionID, secret: owner.secret, key, content: { id: "fixture" } })).status,
    ).toBe(200)
    expect(cloud.objects.has(`share/${key}.json`)).toBeTrue()
  }
  for (const type of ["message", "part"]) {
    for (let index = 0; index < 1005; index++)
      cloud.objects.set(`share/session/${type}/${sessionID}/${String(index).padStart(5, "0")}.json`, "{}")
  }
  const other = `share/session/message/${sessionID}_different/keep.json`
  cloud.objects.set(other, "{}")
  cloud.failDelete(true)
  expect((await cloud.request("/share_delete", { sessionID, secret: owner.secret })).status).toBe(500)
  expect(cloud.records.get("secret")).toBe(owner.secret)
  cloud.failDelete(false)
  expect((await cloud.request("/share_delete", { sessionID, secret: owner.secret })).status).toBe(200)
  expect([...cloud.objects.keys()]).toEqual([other])
  expect(cloud.records.size).toBe(0)
  expect(cloud.pages.filter((page) => page.cursor).length).toBeGreaterThanOrEqual(2)
})

test("GitHub PAT token is restricted to the repository whose write permission was checked", async () => {
  const cloud = fixture()
  expect(
    (await cloud.request("/exchange_github_app_token_with_pat", { owner: "fixture", repo: "allowed" })).status,
  ).toBe(200)
  expect(tokenRequests.at(-1)).toEqual({ type: "installation", installationId: 42, repositoryIds: [77] })
  tokenRequests.length = 0
  writable = false
  expect(
    (await cloud.request("/exchange_github_app_token_with_pat", { owner: "fixture", repo: "allowed" })).status,
  ).toBe(401)
  expect(tokenRequests).toHaveLength(0)
})

test("GitHub OIDC token is restricted to the verified subject repository", async () => {
  const cloud = fixture()
  expect((await cloud.request("/exchange_github_app_token", { owner: "untrusted", repo: "different" })).status).toBe(
    200,
  )
  expect(tokenRequests.at(-1)).toEqual({ type: "installation", installationId: 42, repositoryNames: ["allowed"] })
  tokenRequests.length = 0
  subject = "repo:fixture/:ref:refs/heads/main"
  expect((await cloud.request("/exchange_github_app_token", {})).status).toBe(403)
  expect(tokenRequests).toHaveLength(0)
})

test.each(["", "?owner=fixture", "?repo=allowed", "?owner=&repo=allowed", "?owner=fixture&repo="])(
  "GitHub installation lookup rejects incomplete repository query %s before authentication",
  async (query) => {
    const response = await fixture().get(`/get_github_app_installation${query}`)
    expect(response.status).toBe(400)
    expect<unknown>(await response.json()).toEqual({ error: "Repository owner and name are required" })
    expect(tokenRequests).toHaveLength(0)
  },
)

test("GitHub installation lookup still returns the installation for a complete repository query", async () => {
  const response = await fixture().get("/get_github_app_installation?owner=fixture&repo=allowed")
  expect(response.status).toBe(200)
  expect<unknown>(await response.json()).toEqual({ installation: { id: 42 } })
  expect(tokenRequests).toEqual([{ type: "app" }])
})

test("share data preserves stored message fields and parts while excluding management records", async () => {
  const cloud = fixture()
  const sessionID = "ses_data_12345678"
  const info = { id: sessionID, title: "Shared session" }
  const message = { id: "msg_1", role: "assistant", tokens: { input: 21, output: 8 } }
  const part = { id: "part_1", messageID: message.id, type: "text", text: "Shared result" }
  cloud.records.set("secret", "private-management-secret")
  cloud.records.set("sessionID", sessionID)
  cloud.records.set(`session/info/${sessionID}`, info)
  cloud.records.set(`session/message/${sessionID}/${message.id}`, message)
  cloud.records.set(`session/part/${sessionID}/${message.id}/${part.id}`, part)

  const response = await cloud.get("/share_data?id=12345678")
  expect(response.status).toBe(200)
  expect<unknown>(await response.json()).toEqual({ info, messages: { [message.id]: { ...message, parts: [part] } } })
})
