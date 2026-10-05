import path from "node:path"
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { transformShareData, type ShareData } from "../../src/cli/cmd/import"
import { cliIt } from "../lib/cli-process"

function fixture() {
  return {
    session: {
      id: "ses_share_boundary",
      slug: "share-boundary",
      projectID: "global",
      directory: "/exported",
      title: "Share boundary",
      version: "test",
      time: { created: 1, updated: 1 },
    },
    message: {
      id: "msg_share_boundary",
      sessionID: "ses_share_boundary",
      role: "user" as const,
      agent: "general",
      model: { providerID: "test", modelID: "test-model" },
      time: { created: 1 },
    },
    part: {
      id: "prt_share_boundary",
      sessionID: "ses_share_boundary",
      messageID: "msg_share_boundary",
      type: "text" as const,
      text: "Complete imported text",
    },
  }
}

function payload() {
  const data = fixture()
  return [
    { type: "part", data: data.part },
    { type: "message", data: data.message },
    { type: "session", data: data.session },
    { type: "model", data: {} },
    { type: "session_diff", data: [] },
  ] satisfies ShareData[]
}

const invalid = [
  { name: "object instead of array", value: () => ({}) },
  { name: "null record", value: () => [...payload(), null] },
  { name: "malformed message", value: () => [...payload(), { type: "message", data: { id: "msg_invalid" } }] },
  { name: "unknown record", value: () => [...payload(), { type: "unknown", data: {} }] },
  {
    name: "duplicate session",
    value: () => [...payload(), { type: "session", data: { ...fixture().session, id: "ses_foreign" } }],
  },
  {
    name: "duplicate message",
    value: () => [...payload(), { type: "message", data: { ...fixture().message, agent: "different" } }],
  },
  {
    name: "duplicate part",
    value: () => [...payload(), { type: "part", data: { ...fixture().part, text: "Conflicting text" } }],
  },
  {
    name: "orphan part",
    value: () => [
      ...payload(),
      { type: "part", data: { ...fixture().part, id: "prt_orphan", messageID: "msg_missing" } },
    ],
  },
  {
    name: "foreign message",
    value: () => [
      ...payload(),
      { type: "message", data: { ...fixture().message, id: "msg_foreign", sessionID: "ses_foreign" } },
    ],
  },
  {
    name: "foreign part",
    value: () => [
      ...payload(),
      { type: "part", data: { ...fixture().part, id: "prt_foreign", sessionID: "ses_foreign" } },
    ],
  },
] as const

test.each([...invalid])("share conversion rejects $name without discarding data", (scenario) => {
  expect(transformShareData(scenario.value())).toBeNull()
})

test("share conversion preserves out-of-order records and optional annotations", () => {
  const data = fixture()
  expect(transformShareData(payload())).toEqual({
    info: data.session,
    messages: [{ info: data.message, parts: [data.part] }],
  })
})

for (const scenario of invalid.filter(
  (scenario) => scenario.name.startsWith("duplicate") || scenario.name === "orphan part",
)) {
  cliIt.live(
    `remote ${scenario.name} fails without persisting a partial transcript`,
    ({ home, opencode }) =>
      Effect.gen(function* () {
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json(scenario.value()) }),
          ),
          (server) =>
            Effect.promise(async () => {
              await server.stop(true)
            }),
        )
        const result = yield* opencode.spawn(["import", `${server.url.origin}/share/fixture`])
        expect(result.exitCode, `stdout=${result.stdout}\nstderr=${result.stderr}`).not.toBe(0)
        expect(result.stdout).not.toContain("Imported session:")
        using db = new Database(path.join(home, "stodex-test.db"), { readonly: true })
        expect(db.query("SELECT id FROM session WHERE id = ?").all(fixture().session.id)).toEqual([])
        expect(db.query("SELECT id FROM message WHERE session_id = ?").all(fixture().session.id)).toEqual([])
        expect(db.query("SELECT id FROM part WHERE session_id = ?").all(fixture().session.id)).toEqual([])
      }),
    60_000,
  )
}
