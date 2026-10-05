import path from "node:path"
import { Database } from "bun:sqlite"
import { expect } from "bun:test"
import { Effect, Schema } from "effect"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Session } from "../../src/session/session"
import { cliIt } from "../lib/cli-process"

function exported() {
  const id = "ses_import_storage"
  const messageID = "msg_import_storage"
  return {
    info: {
      id,
      slug: "import-storage",
      projectID: "global",
      directory: "/exported",
      title: "Import storage",
      version: "test",
      time: { created: 1, updated: 1 },
    },
    messages: [
      {
        info: {
          id: messageID,
          sessionID: id,
          role: "user",
          agent: "general",
          model: { providerID: "test", modelID: "test-model" },
          time: { created: 1 },
        },
        parts: [{ id: "prt_import_storage", sessionID: id, messageID, type: "text", text: "Imported text" }],
      },
    ],
  }
}

for (const invalid of ["later-message", "part-owner"]) {
  cliIt.live(
    `invalid import leaves no partial transcript: ${invalid}`,
    ({ home, opencode }) =>
      Effect.gen(function* () {
        const data = exported()
        if (invalid === "later-message")
          data.messages.push({
            ...data.messages[0]!,
            info: { ...data.messages[0]!.info, id: "msg_invalid", role: "invalid" },
          })
        if (invalid === "part-owner") data.messages[0]!.parts[0]!.messageID = "msg_missing"
        const file = path.join(home, "invalid.json")
        yield* Effect.promise(() => Bun.write(file, JSON.stringify(data)))
        const result = yield* opencode.spawn(["import", file])
        expect(result.exitCode).not.toBe(0)
        using db = new Database(path.join(home, "stodex-test.db"), { readonly: true })
        expect(db.query("SELECT id FROM session WHERE id = ?").all(data.info.id)).toEqual([])
        expect(db.query("SELECT id FROM message WHERE session_id = ?").all(data.info.id)).toEqual([])
        expect(db.query("SELECT id FROM part WHERE session_id = ?").all(data.info.id)).toEqual([])
      }),
    60_000,
  )
}

cliIt.live(
  "valid imports remain idempotent",
  ({ home, opencode }) =>
    Effect.gen(function* () {
      const data = exported()
      const file = path.join(home, "valid.json")
      yield* Effect.promise(() => Bun.write(file, JSON.stringify(data)))
      for (const attempt of [1, 2]) {
        const result = yield* opencode.spawn(["import", file])
        opencode.expectExit(result, 0, `import ${attempt}`)
        expect(result.stdout).toContain(`Imported session: ${data.info.id}`)
      }
      using db = new Database(path.join(home, "stodex-test.db"), { readonly: true })
      expect(db.query("SELECT id FROM session WHERE id = ?").all(data.info.id)).toHaveLength(1)
      expect(db.query("SELECT id FROM message WHERE session_id = ?").all(data.info.id)).toHaveLength(1)
      expect(db.query("SELECT id FROM part WHERE session_id = ?").all(data.info.id)).toHaveLength(1)
    }),
  60_000,
)

cliIt.live(
  "an empty session list is valid JSON",
  ({ opencode }) =>
    Effect.gen(function* () {
      const result = yield* opencode.spawn(["session", "list", "--format", "json"])
      opencode.expectExit(result, 0)
      expect(result.stdout.trim()).toBe("[]")
    }),
  60_000,
)

for (const collision of ["message", "part"]) {
  cliIt.live(
    `import cannot reuse another session's ${collision} ID`,
    ({ home, opencode }) =>
      Effect.gen(function* () {
        const first = exported()
        const second = exported()
        second.info.id = "ses_import_other"
        second.messages[0]!.info.sessionID = second.info.id
        second.messages[0]!.parts[0]!.sessionID = second.info.id
        if (collision === "message") second.messages[0]!.parts[0]!.id = "prt_import_other"
        if (collision === "part") {
          second.messages[0]!.info.id = "msg_import_other"
          second.messages[0]!.parts[0]!.messageID = "msg_import_other"
        }
        const file = path.join(home, "collision.json")
        yield* Effect.promise(() => Bun.write(file, JSON.stringify(first)))
        opencode.expectExit(yield* opencode.spawn(["import", file]), 0)
        yield* Effect.promise(() => Bun.write(file, JSON.stringify(second)))
        const result = yield* opencode.spawn(["import", file])
        expect(result.exitCode).not.toBe(0)
        using db = new Database(path.join(home, "stodex-test.db"), { readonly: true })
        expect(db.query("SELECT id FROM session WHERE id = ?").all(second.info.id)).toEqual([])
        expect(db.query("SELECT id FROM part WHERE session_id = ?").all(first.info.id)).toHaveLength(1)
        expect(db.query("SELECT id FROM part WHERE session_id = ?").all(second.info.id)).toEqual([])
      }),
    60_000,
  )
}

cliIt.live(
  "sanitized exports redact error details and structured metadata",
  ({ home, opencode }) =>
    Effect.gen(function* () {
      const base = exported()
      const messageID = "msg_export_assistant"
      const error = {
        name: "APIError",
        data: {
          message: "secret-error-message",
          isRetryable: false,
          responseHeaders: { authorization: "secret-error-header" },
          responseBody: "secret-error-body",
          metadata: { token: "secret-error-metadata" },
        },
      }
      const data = {
        info: { ...base.info, metadata: { token: "secret-session-metadata" } },
        messages: [
          ...base.messages,
          {
            info: {
              id: messageID,
              sessionID: base.info.id,
              role: "assistant",
              parentID: base.messages[0]!.info.id,
              modelID: "test-model",
              providerID: "test",
              mode: "general",
              agent: "general",
              path: { cwd: home, root: home },
              cost: 0,
              time: { created: 2, completed: 3 },
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              error,
              structured: { token: "secret-structured-result" },
            },
            parts: [
              {
                id: "prt_export_error",
                sessionID: base.info.id,
                messageID,
                type: "tool",
                tool: "bash",
                callID: "error-call",
                state: { status: "error", input: {}, error: "secret-tool-error", time: { start: 2, end: 3 } },
              },
              {
                id: "prt_export_retry",
                sessionID: base.info.id,
                messageID,
                type: "retry",
                attempt: 1,
                error,
                time: { created: 2 },
              },
            ],
          },
        ],
      }
      const file = path.join(home, "sensitive.json")
      yield* Effect.promise(() => Bun.write(file, JSON.stringify(data)))
      opencode.expectExit(yield* opencode.spawn(["import", file]), 0)
      const raw = yield* opencode.spawn(["export", data.info.id])
      opencode.expectExit(raw, 0)
      expect(raw.stdout).toContain("secret-tool-error")
      const sanitized = yield* opencode.spawn(["export", data.info.id, "--sanitize"])
      opencode.expectExit(sanitized, 0)
      expect(sanitized.stdout).not.toContain("secret-")
      const decoded = Schema.decodeUnknownSync(
        Schema.Struct({ info: Session.Info, messages: Schema.Array(SessionV1.WithParts) }),
      )(JSON.parse(sanitized.stdout))
      expect(decoded.messages).toHaveLength(2)
      expect(decoded.messages[1]?.info).toMatchObject({ error: { name: "APIError", data: { isRetryable: false } } })
    }),
  90_000,
)
