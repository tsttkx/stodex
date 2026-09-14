export * as GitLock from "./git-lock"

import path from "node:path"
import { KeyedMutex } from "./effect/keyed-mutex"

// Snapshot implementations share an index even when their service layers differ.
// Hold this non-reentrant lock across the whole index transaction, not each Git command.
const mutex = KeyedMutex.makeUnsafe<string>()

export function withLock(gitDirectory: string) {
  const resolved = path.resolve(gitDirectory)
  return mutex.withLock(process.platform === "win32" ? resolved.toLowerCase() : resolved)
}
