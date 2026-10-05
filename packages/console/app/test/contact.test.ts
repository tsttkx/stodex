import { afterAll, beforeAll, beforeEach, expect, mock, spyOn, test } from "bun:test"

let signup: (data: FormData) => Promise<boolean>
let enterprise: typeof import("../src/routes/api/enterprise").POST
let upstreamStatus = 200
const emails: { body: string }[] = []
const leads: unknown[] = []
const outgoing: unknown[] = []
// The signup action has a fixed external URL; intercept its fetch boundary so these tests never send mail.
const fetch = spyOn(globalThis, "fetch").mockImplementation(
  Object.assign(
    async (input: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1]) => {
      const url = input instanceof Request ? input.url : input.toString()
      if (!url.startsWith("https://api.emailoctopus.com/lists/") || typeof init?.body !== "string") {
        throw new Error("Unexpected fetch")
      }
      outgoing.push(JSON.parse(init.body))
      return Response.json({}, { status: upstreamStatus })
    },
    { preconnect() {} },
  ),
)

beforeAll(async () => {
  await mock.module("@opencode-ai/console-resource", () => ({
    Resource: { EMAILOCTOPUS_API_KEY: { value: "fixture-key" } },
  }))
  await mock.module("@solidjs/router", () => ({
    action: (callback: typeof signup) => {
      signup = callback
      return callback
    },
    useSubmission: () => ({}),
  }))
  await mock.module("@opencode-ai/console-core/aws.js", () => ({
    AWS: {
      sendEmail: async (input: { body: string }) => {
        emails.push(input)
      },
    },
  }))
  await mock.module("../src/lib/salesforce", () => ({
    createLead: async (input: unknown) => {
      leads.push(input)
      return true
    },
  }))
  await import("../src/component/email-signup")
  enterprise = (await import("../src/routes/api/enterprise")).POST
})
beforeEach(() => {
  upstreamStatus = 200
  emails.length = 0
  leads.length = 0
  outgoing.length = 0
})
afterAll(() => {
  fetch.mockRestore()
  mock.restore()
})

function form(email: string) {
  const data = new FormData()
  data.set("email", email)
  return data
}

function submit(value: unknown, raw = false) {
  return enterprise({
    request: new Request("https://console.example.test/api/enterprise", {
      method: "POST",
      body: raw ? String(value) : JSON.stringify(value),
    }),
  } as Parameters<typeof enterprise>[0])
}

test("signup succeeds only when the subscription service accepts it", async () => {
  expect(await signup(form("fixture@example.test"))).toBe(true)
  expect(outgoing).toEqual([{ email_address: "fixture@example.test" }])
})
test.each([400, 429, 500])("signup does not report success for upstream HTTP %s", async (status) => {
  upstreamStatus = status
  const result = await signup(form("fixture@example.test")).catch((error: unknown) => error)
  expect(result).toBeInstanceOf(Error)
})
test.each(["", "invalid", "fixture@example.test\r\nother@example.test"])(
  "signup rejects invalid input before contacting the service: %s",
  async (email) => {
    const result = await signup(form(email)).catch((error: unknown) => error)
    expect(result).toBeInstanceOf(Error)
    expect(outgoing).toEqual([])
  },
)

test.each([
  null,
  [],
  {},
  { name: 1, role: "role", email: "a@example.test", message: "hello" },
  { name: " ", role: "role", email: "a@example.test", message: "hello" },
])("enterprise form rejects malformed fields without contacting integrations: %j", async (value) => {
  expect((await submit(value)).status).toBe(400)
  expect([emails, leads, outgoing]).toEqual([[], [], []])
})
test("enterprise form rejects invalid JSON before contacting integrations", async () => {
  expect((await submit("{", true)).status).toBe(400)
  expect([emails, leads, outgoing]).toEqual([[], [], []])
})
test("enterprise email preserves submitted markup as text", async () => {
  const response = await submit({
    name: "<b>Sender</b>",
    role: "R&D",
    email: "a@example.test",
    company: "<company>",
    phone: "<phone>",
    message: '<a href="https://outside.example">click</a>',
  })
  expect(response.status).toBe(200)
  expect(emails).toHaveLength(1)
  expect(emails[0].body).toContain("&lt;b&gt;Sender&lt;/b&gt;")
  expect(emails[0].body).toContain("R&amp;D")
  expect(emails[0].body).toContain("&lt;company&gt;")
  expect(emails[0].body).toContain("&lt;phone&gt;")
  expect(emails[0].body).not.toContain("<a ")
  expect(leads).toHaveLength(1)
  expect(outgoing).toHaveLength(1)
})
test("honeypot submissions remain ignored", async () => {
  expect((await submit({ alias: "bot" })).status).toBe(200)
  expect([emails, leads, outgoing]).toEqual([[], [], []])
})
