export * as MemoryWrites from "./memory-writes"

import { isAbsolute, relative, resolve, sep } from "node:path"
import type { SessionMessage } from "../message"

export function paths(messages: ReadonlyArray<SessionMessage.Message>, directory: string, cwd: string) {
  return [
    ...new Set(
      messages.flatMap((message) =>
        message.type === "assistant"
          ? message.content.flatMap((part) => {
              if (
                part.type !== "tool" ||
                part.state.status !== "completed" ||
                (part.name !== "write" && part.name !== "edit")
              )
                return []
              const input = part.state.input
              const file =
                typeof input.path === "string"
                  ? input.path
                  : typeof input.file_path === "string"
                    ? input.file_path
                    : undefined
              if (!file) return []
              const target = resolve(cwd, file)
              const offset = relative(resolve(directory), target)
              return offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset) ? [target] : []
            })
          : [],
      ),
    ),
  ]
}
