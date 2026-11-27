import type { ComponentProps } from "solid-js"
import type { InterfaceIcon } from "@stodex-ai/ui/interface-icon"

import type { Source } from "@stodex-ai/core/plugin/market-source"

export type MarketGroup = Source | "personal" | "development"
export type MarketItem = {
  id: string
  name: string
  description: string
  group: MarketGroup
  icon: ComponentProps<typeof InterfaceIcon>["name"]
  color: "blue" | "green" | "orange" | "purple" | "slate" | "teal" | "red"
  letters?: string
  image?: string
  remote?: { source: Source; community?: boolean; name: string; url: string; category?: string; requirements?: readonly string[] }
  spec?: string
  publisher?: string
  version?: string
  skill?: string
  builtin?: "computer-control" | "browser-control"
}

export function pluginMark(name: string): Pick<MarketItem, "color" | "icon" | "letters"> {
  if (name === "brainstorming") return { icon: "lightbulb", color: "orange" }
  if (name === "typesafe-ai") return { icon: "code-xml", color: "teal" }
  const words = name.match(/[\p{L}\p{N}]+/gu) ?? [name]
  const letters = (words.length > 1 ? words.slice(0, 2).map(word => [...word][0]).join("") : [...words[0]].slice(0, 2).join("")).toLocaleUpperCase()
  const colors = ["blue", "purple", "green", "orange", "slate", "teal", "red"] as const
  return { icon: "package", letters, color: colors[[...name].reduce((hash, char) => (hash * 31 + char.codePointAt(0)!) >>> 0, 0) % colors.length] }
}

export function localPackageDirectory(spec?: string) {
  if (!spec) return
  let folder = spec
  if (spec.startsWith("file://")) {
    const url = URL.parse(spec)
    if (!url) return
    try {
      folder = (url.hostname ? "//" + url.hostname : "") + decodeURIComponent(url.pathname)
    } catch {
      return
    }
  }
  folder = folder.replaceAll("\\", "/").replace(/^\/([a-z]:\/)/i, "$1").replace(/\/+$/, "")
  // A standalone plugin script does not own the files in its parent directory.
  if (/^(?:[a-z]:\/|\/)/i.test(folder) && !/\.[cm]?[jt]sx?$/i.test(folder)) return folder
}

// Match config entries such as @scope/pkg@1.0.0 and paths canonicalized by
// the installer to file URLs, while keeping distinct config origins for removal.
export function marketSpecKey(spec: string) {
  const value = spec.trim()
  const file = value.startsWith("file://") ? URL.parse(value) : null
  let path = value
  if (file) {
    try {
      path = (file.hostname ? "//" + file.hostname : "") + decodeURIComponent(file.pathname)
    } catch {
      return value
    }
  }
  path = path.replaceAll("\\", "/").replace(/^\/([a-z]:\/)/i, "$1")
  if (/^(?:[a-z]:\/|\/\/)/i.test(path)) return path.replace(/\/$/, "").toLowerCase()
  if (path.startsWith("/")) return path.replace(/\/$/, "")
  return /^(@[^/]+\/[^@/]+|[^@/]+)(?:@[^/]+)?$/.exec(value)?.[1] ?? value
}
