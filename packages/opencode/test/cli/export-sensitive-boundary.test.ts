import path from "node:path"
import { expect } from "bun:test"
import { Effect, Schema } from "effect"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Session } from "../../src/session/session"
import { cliIt } from "../lib/cli-process"

cliIt.live(
  "sanitized exports remove share URLs, permission resources and output-schema content",
  ({ home, opencode }) =>
    Effect.gen(function* () {
      const sessionID = "ses_sensitive_export"
      const messageID = "msg_sensitive_export"
      const data = {
        info: {
          id: sessionID,
          slug: "sensitive-export",
          projectID: "global",
          directory: home,
          title: "sensitive fixture",
          version: "test",
          time: { created: 1, updated: 1 },
          share: { url: "https://example.invalid/share/secret-share-token" },
          permission: [{ permission: "read", pattern: "/secret-permission-path/**", action: "allow" }],
        },
        messages: [
          {
            info: {
              id: messageID,
              sessionID,
              role: "user",
              agent: "general",
              model: { providerID: "test", modelID: "test-model" },
              time: { created: 1 },
              format: {
                type: "json_schema",
                schema: { type: "string", enum: ["secret-output-schema"] },
                retryCount: 2,
              },
            },
            parts: [{ id: "prt_sensitive_export", messageID, sessionID, type: "text", text: "fixture" }],
          },
        ],
      }
      const file = path.join(home, "input.json")
      yield* Effect.promise(() => Bun.write(file, JSON.stringify(data)))
      opencode.expectExit(yield* opencode.spawn(["import", file]), 0)
      const raw = yield* opencode.spawn(["export", sessionID])
      opencode.expectExit(raw, 0)
      const sanitized = yield* opencode.spawn(["export", sessionID, "--sanitize"])
      opencode.expectExit(sanitized, 0)
      for (const secret of ["secret-share-token", "secret-permission-path", "secret-output-schema"]) {
        expect(raw.stdout).toContain(secret)
        expect(sanitized.stdout, `Sanitized export leaked ${secret}`).not.toContain(secret)
      }
      const decoded = Schema.decodeUnknownSync(
        Schema.Struct({ info: Session.Info, messages: Schema.Array(SessionV1.WithParts) }),
      )(JSON.parse(sanitized.stdout))
      expect(decoded.messages).toHaveLength(1)
    }),
  90_000,
)
