import path from "node:path"
import { Database } from "bun:sqlite"
import { expect } from "bun:test"
import { Effect, Schema } from "effect"
import { SessionV1 } from "@stodex-ai/core/v1/session"
import { Session } from "../../src/session/session"
import { cliIt } from "../lib/cli-process"

for (const mixed of [false, true]) {
  cliIt.live(
    `exports ${mixed ? "mixed legacy and V2" : "pure V2"} visible history without losing local commands or tool results`,
    ({ home, stodex }) =>
      Effect.gen(function* () {
        const sessionID = "ses_export_v2"
        const legacy = (id: string, text: string) => ({
          info: {
            id,
            sessionID,
            role: "user",
            agent: "general",
            model: { providerID: "test", modelID: "test-model" },
            time: { created: 1 },
          },
          parts: [{ id: `prt_${id}`, messageID: id, sessionID, type: "text", text }],
        })
        const file = path.join(home, "input.json")
        yield* Effect.promise(() =>
          Bun.write(
            file,
            JSON.stringify({
              info: {
                id: sessionID,
                slug: "export-v2",
                projectID: "global",
                directory: home,
                title: "secret-title",
                version: "test",
                time: { created: 1, updated: 1 },
              },
              messages: mixed ? [legacy("msg_legacy", "secret-legacy"), legacy("msg_user", "stale-duplicate")] : [],
            }),
          ),
        )
        stodex.expectExit(yield* stodex.spawn(["import", file]), 0)
        const messages = [
          { id: "msg_user", type: "user", text: "secret-question", time: { created: 2 } },
          {
            id: "msg_answer",
            type: "assistant",
            agent: "general",
            model: { providerID: "test", id: "test-model" },
            time: { created: 3, completed: 4 },
            finish: "stop",
            content: [
              {
                id: "call_mcp",
                type: "tool",
                name: "codeforces_get_user_info",
                time: { created: 3, completed: 4 },
                state: {
                  status: "completed",
                  input: { handles: "secret-handle" },
                  structured: { private: "secret-metadata" },
                  content: [{ type: "text", text: "secret-tool-result" }],
                },
              },
              { id: "txt_answer", type: "text", text: "secret-answer" },
            ],
          },
          {
            id: "msg_command",
            sessionID,
            type: "synthetic",
            text: "/skills",
            time: { created: 5 },
            metadata: {
              modelVisible: false,
              localCommandOutput: true,
              memoryCommandOutput: true,
              displayRole: "user",
              parentID: "msg_command",
            },
          },
          {
            id: "msg_result",
            sessionID,
            type: "synthetic",
            text: "secret-skills",
            time: { created: 5 },
            metadata: {
              modelVisible: false,
              localCommandOutput: true,
              memoryCommandOutput: true,
              displayRole: "assistant",
              parentID: "msg_command",
            },
          },
          {
            id: "msg_shell",
            type: "shell",
            callID: "call_shell",
            command: "echo secret-command",
            output: "secret-stdout",
            stderr: "secret-stderr",
            exitCode: 0,
            time: { created: 6, completed: 7 },
          },
          {
            id: "msg_compaction",
            type: "compaction",
            reason: "manual",
            summary: "secret-summary",
            recent: "secret-recent",
            tokenEstimate: { before: 100, after: 10 },
            time: { created: 8 },
          },
          { id: "msg_hidden", type: "system", text: "model-only-system-instruction", time: { created: 9 } },
        ]
        yield* Effect.sync(() => {
          const database = new Database(path.join(home, "stodex-test.db"))
          try {
            const insert = database.query(
              "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
            )
            messages.forEach((message, index) => {
              const { id, type, ...data } = message
              insert.run(
                id,
                sessionID,
                type,
                index + 1,
                message.time.created,
                message.time.created,
                JSON.stringify(data),
              )
            })
          } finally {
            database.close()
          }
        })
        const raw = yield* stodex.spawn(["export", sessionID])
        stodex.expectExit(raw, 0)
        const output: unknown = JSON.parse(raw.stdout)
        const decoded = Schema.decodeUnknownSync(
          Schema.Struct({ info: Session.Info, messages: Schema.Array(SessionV1.WithParts) }),
        )(output)
        expect(decoded.messages.map((message) => String(message.info.id))).toEqual([
          ...(mixed ? ["msg_legacy"] : []),
          "msg_user",
          "msg_answer",
          "msg_command",
          "msg_result",
          "msg_shell",
          "msg_compaction",
        ])
        expect(raw.stdout).not.toContain("stale-duplicate")
        expect(raw.stdout).not.toContain("model-only-system-instruction")
        expect(decoded.messages.find((message) => message.info.id === "msg_answer")?.parts[0]).toMatchObject({
          tool: "codeforces_get_user_info",
          state: { output: "secret-tool-result" },
        })
        expect(decoded.messages.find((message) => message.info.id === "msg_result")?.info).toMatchObject({
          role: "assistant",
          parentID: "msg_command",
        })
        expect(decoded.messages.find((message) => message.info.id === "msg_result")?.parts[0]).toMatchObject({
          text: "secret-skills",
          synthetic: false,
        })
        const sanitized = yield* stodex.spawn(["export", sessionID, "--sanitize"])
        stodex.expectExit(sanitized, 0)
        for (const secret of [
          "secret-title",
          "secret-question",
          "secret-handle",
          "secret-metadata",
          "secret-tool-result",
          "secret-answer",
          "secret-skills",
          "secret-command",
          "secret-stdout",
          "secret-stderr",
          "secret-summary",
          "secret-recent",
          ...(mixed ? ["secret-legacy"] : []),
        ]) {
          expect(raw.stdout).toContain(secret)
          expect(sanitized.stdout).not.toContain(secret)
        }
        expect(
          Schema.decodeUnknownSync(Schema.Struct({ info: Session.Info, messages: Schema.Array(SessionV1.WithParts) }))(
            JSON.parse(sanitized.stdout),
          ).messages,
        ).toHaveLength(decoded.messages.length)
      }),
    120_000,
  )
}
