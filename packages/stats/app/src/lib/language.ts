import { route as localeRoute, strip as localeStrip } from "../../../../console/app/src/lib/language"
import type { Locale } from "../../../../console/app/src/lib/language"

export {
  LOCALES,
  LOCALE_COOKIE,
  LOCALE_HEADER,
  clearCookie,
  cookie,
  detectFromAcceptLanguage,
  detectFromLanguages,
  dir,
  fromPathname,
  label,
  localeFromCookieHeader,
  localeFromRequest,
  parseLocale,
  tag,
} from "../../../../console/app/src/lib/language"

export type { Locale } from "../../../../console/app/src/lib/language"

export const basePath = "/data"
export const baseUrl = "https://opencode.ai"

function normalizeDataPathname(pathname: string) {
  const next = localeStrip(pathname)
  const suffixIndex = next.search(/[?#]/)
  const path = suffixIndex < 0 ? next : next.slice(0, suffixIndex)
  const suffix = suffixIndex < 0 ? "" : next.slice(suffixIndex)
  const trailing = path.endsWith("/")
  const segments = path.split("/").filter(Boolean)
  const rest = segments[0] === basePath.slice(1) ? segments.slice(1) : segments
  const normalized = `${basePath}${rest.length ? `/${rest.join("/")}` : "/"}`
  if (trailing && !normalized.endsWith("/")) return `${normalized}/${suffix}`
  return `${normalized}${suffix}`
}

export function strip(pathname: string) {
  return normalizeDataPathname(pathname)
}

export function route(locale: Locale, pathname: string) {
  return localeRoute(locale, normalizeDataPathname(pathname))
}

export function localizedUrl(locale: Locale, pathname: string) {
  return `${baseUrl}${route(locale, pathname)}`
}
