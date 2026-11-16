import type { Path } from "@stodex-ai/sdk/v2/client"
import { pathKey } from "./path-key"

export function webDirectoryStatus(path: Path, directory: string) {
  if (!directory || directoryIdentity(path.directory) !== directoryIdentity(directory)) return
  return path.directoryStatus ?? "available"
}

export function webDirectoryAllowsChat(path: Path, directory: string) {
  const status = webDirectoryStatus(path, directory)
  return status === "available" || status === "missing"
}

function directoryIdentity(directory: string) {
  const key = pathKey(directory)
  return /^[a-z]:/i.test(key) || key.startsWith("//") ? key.toLowerCase() : key
}
