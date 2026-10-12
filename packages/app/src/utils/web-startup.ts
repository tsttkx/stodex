import { base64Encode } from "@stodex-ai/core/util/encode"

// A CLI link selects its own server and working context before persisted tabs
// can redirect the initial route. Authentication is read separately, then removed.
export function webStartupLocation(href: string, server: string) {
  const url = new URL(href)
  const directory = url.searchParams.get("directory")
  const session = url.searchParams.get("session")
  const target =
    session && /^ses_[\w-]+$/.test(session)
      ? `/server/${base64Encode(server)}/session/${session}`
      : directory
        ? `/${base64Encode(directory)}/session`
        : undefined
  const explicit = !!target || url.searchParams.has("auth_token")
  url.searchParams.delete("auth_token")
  if (target) {
    url.pathname = target
    url.searchParams.delete("directory")
    url.searchParams.delete("session")
  }
  return { href: `${url.pathname}${url.search}${url.hash}`, explicit }
}
