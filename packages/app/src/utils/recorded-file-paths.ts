import { createMemo, mapArray, type Accessor } from "solid-js"
import type { Part } from "@stodex-ai/sdk/v2"
import { recordedFilePaths } from "@/utils/web-file-link"
import { same } from "@/utils/same"

export function createRecordedFilePaths(
  messages: Accessor<readonly { id: string }[]>,
  parts: (messageID: string) => readonly Part[],
) {
  // Streaming text and pending tool arguments cannot change another message's
  // file references. Keep each message's dependencies and lifetime independent.
  const paths = mapArray(messages, (message) =>
    createMemo(() => recordedFilePaths(parts(message.id)), [], { equals: same }),
  )
  return createMemo(() => paths().flatMap((paths) => paths()), [], { equals: same })
}
