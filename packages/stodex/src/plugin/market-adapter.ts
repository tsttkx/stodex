import { createHash } from "node:crypto"
export function marketServerName(origin: string, name: string) {
  const suffix = createHash("sha256").update(origin + "/" + name).digest("hex").slice(0, 8)
  return name.slice(0, 24) + "-" + suffix
}
