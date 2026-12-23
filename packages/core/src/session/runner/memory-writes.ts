export * as MemoryWrites from "./memory-writes"

import { lstat, realpath } from "node:fs/promises"
import { dirname, isAbsolute, relative, resolve, sep } from "node:path"
import { PathContainment } from "../../util/path-containment"
import type { SessionMessage } from "../message"

export async function canWrite(directory: string, file: string | undefined, cwd: string) {
  if (!file) return false
  const root = resolve(directory)
  const target = resolve(cwd, file)
  if (!PathContainment.contains(root, target)) return false
  return Promise.all([canonical(root), canonical(target)]).then(
    ([root, target]) => root !== undefined && target !== undefined && PathContainment.contains(root, target),
    () => false,
  )
}

async function canonical(input: string) {
  let candidate = input
  while (true) {
    const info = await lstat(candidate).catch((cause: unknown) => {
      if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return undefined
      throw cause
    })
    // Resolve links even when their target is missing: a dangling link is not
    // a new directory under its lexical parent and must fail closed.
    if (info) return resolve(await realpath(candidate), relative(candidate, input))
    const parent = dirname(candidate)
    if (parent === candidate) return
    candidate = parent
  }
}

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
                    : typeof input.filePath === "string"
                      ? input.filePath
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
