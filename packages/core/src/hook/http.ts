export * as HookHttp from "./http"

import axios from "axios"
import { HttpsProxyAgent } from "https-proxy-agent"
import { ConfigHook } from "../config/hook"
import { isBlockedAddress, ssrfGuardedLookup } from "./ssrf-guard"

export const DEFAULT_TIMEOUT_MS = 10 * 60 * 1_000

export type Policy = {
  readonly allowedUrls?: ReadonlyArray<string>
  readonly allowedEnvVars?: ReadonlyArray<string>
}

export type Result = {
  readonly ok: boolean
  readonly statusCode?: number
  readonly body: string
  readonly error?: string
  readonly aborted?: boolean
}

const getProxyUrl = () =>
  process.env.https_proxy ?? process.env.HTTPS_PROXY ?? process.env.http_proxy ?? process.env.HTTP_PROXY

const shouldBypassProxy = (urlString: string) => {
  const value = process.env.no_proxy ?? process.env.NO_PROXY
  if (!value) return false
  if (value === "*") return true
  const url = URL.parse(urlString)
  if (!url) return false
  const hostname = url.hostname.toLowerCase()
  const port = url.port || (url.protocol === "https:" ? "443" : "80")
  return value
    .split(/[,\s]+/)
    .filter(Boolean)
    .some((entry) => {
      const pattern = entry.toLowerCase().trim()
      if (pattern.includes(":")) return `${hostname}:${port}` === pattern
      if (pattern.startsWith(".")) return hostname === pattern.slice(1) || hostname.endsWith(pattern)
      return hostname === pattern
    })
}

const urlMatchesPattern = (url: string, pattern: string) => {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(`^${escaped.replace(/\*/g, ".*")}$`).test(url)
}

const interpolateEnvVars = (value: string, allowed: ReadonlySet<string>) =>
  value
    .replace(/\$\{([A-Z_][A-Z0-9_]*)\}|\$([A-Z_][A-Z0-9_]*)/g, (_match, braced, unbraced) => {
      const name = braced ?? unbraced
      return allowed.has(name) ? (process.env[name] ?? "") : ""
    })
    .replace(/[\r\n\x00]/g, "")

export async function execute(
  hook: ConfigHook.Http,
  jsonInput: string,
  policy: Policy,
  signal?: AbortSignal,
): Promise<Result> {
  if (policy.allowedUrls !== undefined && !policy.allowedUrls.some((pattern) => urlMatchesPattern(hook.url, pattern)))
    return {
      ok: false,
      body: "",
      error: `HTTP hook blocked: ${hook.url} does not match any pattern in allowedHttpHookUrls`,
    }

  // IP literals bypass DNS lookup, including alternative IPv4 spellings.
  const hostname = URL.parse(hook.url)?.hostname.replace(/^\[|\]$/g, "")
  if (hostname && isBlockedAddress(hostname))
    return {
      ok: false,
      body: "",
      error: `HTTP hook blocked: ${hostname} is a private/link-local address. Loopback is allowed for local dev.`,
    }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), (hook.timeout ?? DEFAULT_TIMEOUT_MS / 1_000) * 1_000)
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  const hookVars = hook.allowedEnvVars ?? []
  const effectiveVars = policy.allowedEnvVars
    ? hookVars.filter((name) => policy.allowedEnvVars!.includes(name))
    : hookVars
  const headers = Object.assign(
    { "Content-Type": "application/json" },
    Object.fromEntries(
      Object.entries(hook.headers ?? {}).map(([name, value]) => [
        name,
        interpolateEnvVars(value, new Set(effectiveVars)),
      ]),
    ),
  )
  return Promise.resolve()
    .then(() => {
      const proxyUrl = getProxyUrl()
      const useProxy = proxyUrl !== undefined && !shouldBypassProxy(hook.url)
      const proxyAgent = useProxy ? new HttpsProxyAgent(proxyUrl) : undefined
      return axios.post<string>(hook.url, jsonInput, {
        headers,
        signal: combined,
        responseType: "text",
        validateStatus: () => true,
        maxRedirects: 0,
        proxy: false,
        httpAgent: proxyAgent,
        httpsAgent: proxyAgent,
        lookup: useProxy ? undefined : ssrfGuardedLookup,
      })
    })
    .then(
      (response): Result => ({
        ok: response.status >= 200 && response.status < 300,
        statusCode: response.status,
        body: response.data ?? "",
      }),
      (error: unknown): Result => ({
        ok: false,
        body: "",
        ...(combined.aborted ? { aborted: true } : { error: error instanceof Error ? error.message : String(error) }),
      }),
    )
    .finally(() => clearTimeout(timeout))
}
