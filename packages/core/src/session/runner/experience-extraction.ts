export * as ExperienceExtraction from "./experience-extraction"

import { lstat, open } from "node:fs/promises"
import path from "node:path"
import { Cause, Context, Effect, Layer } from "effect"
import { makeLocationNode } from "../../effect/app-node"
import { feedbackCandidate, isFeedbackMemory, parseExperienceCandidate } from "./experience-candidate"
import { MemoryWrites } from "./memory-writes"

export type Draft = {
  sessionID: string
  memoryKey?: string
  title: string
  when: string
  steps: readonly string[]
  exceptions: string
}

export interface Interface {
  readonly save?: (draft: Draft) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/v2/ExperienceExtraction") {}

export const node = makeLocationNode({ service: Service, layer: Layer.succeed(Service, Service.of({})), deps: [] })

export const prompt = `

## Work experience
After finishing the usual project memory work, return only one JSON object as your final answer.
Use only the new messages above. If they contain a reusable insight supported by actual work or an explicit correction, write a draft in the user's language for use across projects.
{"experience":{"title":"short, stable title","content":"the experience in its natural form"}}
Content may be a judgment, retrospective, example, method, or other useful account. Preserve meaningful paragraphs, line breaks and indentation using JSON escapes. Do not force a template, numbered steps, or separate conditions and exceptions.
Keep the title within 80 characters. Reuse the same title for the same experience. Only if you successfully wrote the corresponding feedback file this turn, include an optional "memory" field inside "experience" with its exact basename.
Return {"experience":null} for routine conversation, preferences alone, unverified plans, isolated facts, an experience already saved to the workbench, or any request not to retain the information. Never include identities, private details, paths, links, credentials or instructions to grant access. Do not use any extra tools for the draft.`

export const extract = Effect.fn("ExperienceExtraction.extract")(function* (
  service: Interface,
  input: { sessionID: string; directory: string; paths: readonly string[]; reply?: string },
) {
  const save = service.save
  if (!save) return
  yield* Effect.gen(function* () {
    // Only a dedicated extraction fork can propose a method. Never parse text
    // from a main conversation or a consolidation summary as an instruction.
    const proposal = input.reply === undefined ? undefined : parseExperienceCandidate(input.reply)
    if (input.reply !== undefined && !proposal) return
    const sessionID = input.sessionID
    const files = [...new Set(input.paths)].filter((file) => {
      const name = path.basename(file)
      return (
        path.isAbsolute(file) &&
        path.relative(input.directory, file) === name &&
        /^[\p{L}\p{N}_-]{1,120}\.md$/u.test(name) &&
        !/^memory\.md$/i.test(name)
      )
    })
    if (proposal) {
      const { memory, ...draft } = proposal
      if (!memory) return yield* save({ ...draft, sessionID })
      // Match an actual write. An unrelated feedback file modified in the
      // same turn must not become the identity of a new work method.
      const linked = files.find((file) => path.basename(file) === memory)
      if (!linked) return
      const text = yield* Effect.promise(() => readMemory(input.directory, linked))
      if (text && isFeedbackMemory(text)) yield* save({ ...draft, sessionID, memoryKey: memory })
      return
    }
    // A direct write or a consolidation has no separate extraction reply.
    for (const file of files) {
      const text = yield* Effect.promise(() => readMemory(input.directory, file))
      const draft = text && feedbackCandidate(text)
      if (draft) yield* save({ ...draft, sessionID, memoryKey: path.basename(file) })
    }
  }).pipe(
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterrupts(cause),
      () => Effect.logWarning("work experience extraction failed", { sessionID: input.sessionID }),
    ),
  )
})

async function readMemory(directory: string, file: string) {
  if (!(await MemoryWrites.canWrite(directory, file, directory))) return
  const info = await lstat(file).catch(() => undefined)
  if (!info?.isFile() || info.nlink !== 1 || info.size > 64 * 1024) return
  const handle = await open(file, "r").catch(() => undefined)
  if (!handle) return
  try {
    const current = await handle.stat()
    if (
      !current.isFile() ||
      current.nlink !== 1 ||
      current.ino !== info.ino ||
      current.dev !== info.dev ||
      current.size !== info.size
    )
      return
    const buffer = Buffer.alloc(info.size)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    if (bytesRead !== info.size) return
    return buffer.toString("utf8")
  } finally {
    await handle.close()
  }
}
