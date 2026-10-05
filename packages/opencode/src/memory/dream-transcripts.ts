import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { MemoryValidate } from "./validate"

export async function write(
  directory: string,
  transcripts: Array<{ sessionID: string; messages: SessionV1.WithParts[] }>,
) {
  transcripts.forEach((transcript) => MemoryValidate.sessionName(transcript.sessionID))
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await Promise.all(
    transcripts.map((transcript) =>
      writeFile(
        path.join(directory, `${transcript.sessionID}.jsonl`),
        transcript.messages.map((message) => JSON.stringify(message)).join("\n") + "\n",
        { encoding: "utf8", mode: 0o600 },
      ),
    ),
  )
}

export * as MemoryDreamTranscripts from "./dream-transcripts"
