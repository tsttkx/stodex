export * as ConfigMcpAgentSource from "./mcp-agent-source"

import path from "node:path"
import { randomUUID } from "node:crypto"
import { Effect, Option, Schema } from "effect"
import type { AgentV2 } from "@opencode-ai/core/agent"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Global } from "@opencode-ai/core/global"
import { KeyedMutex } from "@opencode-ai/core/effect/keyed-mutex"
import { EffectFlock } from "@opencode-ai/core/util/effect-flock"
import { QuestionV2 } from "@opencode-ai/core/question"
import type { SessionSchema } from "@opencode-ai/core/session/schema"

const approvals = Schema.fromJsonString(Schema.Struct({ directories: Schema.Array(Schema.String) }))
const pending = KeyedMutex.makeUnsafe<string>()

/** Project MCP server-name approvals never grant trust to an agent source folder. */
export const authorize = Effect.fn("ConfigMcpAgentSource.authorize")(function* (input: {
  source: AgentV2.Info["definitionSource"]
  sessionID: SessionSchema.ID
  interactive: boolean
  servers: readonly string[]
}) {
  if (input.source?.kind === "plugin") return false
  if (["user", "inline", "managed"].includes(input.source?.kind ?? "")) return true
  if (input.source?.kind !== "project" || !input.source.path) return false
  const fs = yield* FSUtil.Service
  const global = yield* Global.Service
  const flock = yield* EffectFlock.Service
  const question = yield* QuestionV2.Service
  const source = yield* fs.resolve(input.source.path)
  const parents = source.split(path.sep)
  const marker = parents.findLastIndex((part) => [".claude", ".stodex", ".opencode"].includes(part))
  const directory = path.resolve(marker < 0 ? path.dirname(source) : parents.slice(0, marker).join(path.sep))
  const key = process.platform === "win32" ? directory.toLowerCase() : directory
  const file = path.join(global.config, "agent-mcp-source-trust.json")
  const read = fs.readFileString(file).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed('{"directories":[]}')),
    Effect.flatMap((text) => {
      const decoded = Schema.decodeUnknownOption(approvals)(text)
      return Option.isSome(decoded)
        ? Effect.succeed(decoded.value)
        : Effect.die(new Error(`Invalid agent MCP source trust file: ${file}`))
    }),
    Effect.orDie,
  )
  return yield* pending.withLock(key)(
    Effect.gen(function* () {
      if ((yield* read).directories.includes(key)) return true
      if (!input.interactive) return false
      const answers = yield* question
        .ask({
          sessionID: input.sessionID,
          questions: [
            {
              header: "Agent MCP source",
              question: `Trust agent MCP definitions from this folder?\n${directory}\n\nServers: ${input.servers.join(", ")}\nThese definitions can start local processes or connect to remote servers. This approval applies only to this exact folder.`,
              custom: false,
              options: [
                { label: "Trust folder", description: "Allow agent MCP definitions from this exact folder." },
                { label: "Skip servers", description: "Continue without these inline MCP servers." },
              ],
            },
          ],
        })
        .pipe(Effect.catchTag("QuestionV2.RejectedError", () => Effect.succeed([])))
      if (answers[0]?.[0] !== "Trust folder") return false
      yield* flock
        .withLock(
          Effect.gen(function* () {
            const next = { directories: [...new Set([...(yield* read).directories, key])] }
            const temporary = `${file}.${randomUUID()}.tmp`
            yield* Effect.acquireUseRelease(
              fs.writeWithDirs(temporary, JSON.stringify(next, null, 2)).pipe(Effect.orDie),
              () => fs.rename(temporary, file).pipe(Effect.orDie),
              () => fs.remove(temporary).pipe(Effect.ignore),
            )
          }),
          "agent-mcp-source-trust",
        )
        .pipe(Effect.orDie)
      return true
    }),
  )
})
