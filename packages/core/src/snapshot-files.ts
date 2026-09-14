export * as SnapshotFiles from "./snapshot-files"

import path from "node:path"

// Each project owns these runtime files, including projects nested in a worktree.
// User SQLite databases and workflow artifacts remain ordinary snapshot inputs.
export const runtimeFiles = ["", "-wal", "-shm", "-journal"].map(
  (suffix) => `.stodex/local/coordinator.sqlite${suffix}`,
)
export const runtimePathspecs = runtimeFiles.map(
  (file) => `:(top,glob${process.platform === "win32" ? ",icase" : ""})**/${file}`,
)
export const sourcePathspecs = [
  ".",
  ...runtimeFiles.map((file) => `:(top,glob,exclude${process.platform === "win32" ? ",icase" : ""})**/${file}`),
]

export function isRuntimeFile(file: string) {
  const normalized = path.posix.normalize(
    process.platform === "win32" ? file.replaceAll("\\", "/").toLowerCase() : file,
  )
  return runtimeFiles.some((runtime) => normalized === runtime || normalized.endsWith(`/${runtime}`))
}

export const exclude = { pathspecs: runtimePathspecs, matches: isRuntimeFile }
