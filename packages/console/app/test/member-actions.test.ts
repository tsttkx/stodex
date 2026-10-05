import { afterAll, beforeAll, expect, mock, test } from "bun:test"

const actions = new Map<string, (form: FormData) => Promise<unknown>>()
const writes: unknown[] = []
beforeAll(async () => {
  await mock.module("@opencode-ai/console-core/user.js", () => ({
    User: {
      invite: async (input: unknown) => {
        writes.push(input)
      },
      update: async (input: unknown) => {
        writes.push(input)
      },
    },
  }))
  await mock.module("../src/context/auth.withActor", () => ({ withActor: (fn: () => unknown) => fn() }))
  await mock.module("@solidjs/router", () => ({
    action: (fn: (form: FormData) => Promise<unknown>, name: string) => {
      actions.set(name, fn)
      return fn
    },
    query: (fn: unknown) => fn,
    json: (value: unknown) => new Response(JSON.stringify(value)),
    useParams: () => ({}),
    createAsync: () => undefined,
    useSubmission: () => ({}),
  }))
  await import("../src/routes/workspace/[id]/members/member-section")
})
afterAll(() => mock.restore())

function form(limit: string) {
  const input = new FormData()
  for (const [key, value] of Object.entries({
    limit,
    workspaceID: "wrk_fixture",
    id: "usr_fixture",
    role: "member",
    email: "test@example.test",
  }))
    input.set(key, value)
  return input
}
test.each(["NaN", "Infinity", "15junk", "15.5", "-1", "2147483648"])(
  "member limit rejects %s without modifying users",
  async (value) => {
    writes.length = 0
    for (const action of ["member.create", "member.update"]) {
      expect(await actions.get(action)!(form(value))).toEqual({ error: "error.monthlyLimitInvalid" })
    }
    expect(writes).toEqual([])
  },
)
test.each(["", " ", "0", "25"])("member limit accepts %s and preserves unlimited semantics", async (value) => {
  writes.length = 0
  for (const action of ["member.create", "member.update"]) await actions.get(action)!(form(value))
  expect(writes).toHaveLength(2)
  expect(
    writes.every((input) => Reflect.get(input as object, "monthlyLimit") === (value.trim() ? Number(value) : null)),
  ).toBe(true)
})
