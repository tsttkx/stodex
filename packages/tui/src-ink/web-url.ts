import type { TuiInput } from "./types"

export function webUrl(input: Pick<TuiInput, "url" | "headers">) {
  if (!URL.canParse(input.url)) return
  const url = new URL(input.url)
  if (url.protocol !== "http:" && url.protocol !== "https:") return
  if (url.hostname === "0.0.0.0") url.hostname = "127.0.0.1"
  if (url.hostname === "[::]") url.hostname = "[::1]"
  const authorization = new Headers(input.headers).get("authorization")
  const token = /^Basic\s+(.+)$/i.exec(authorization ?? "")?.[1]
  if (token) url.searchParams.set("auth_token", token)
  return url.toString()
}
