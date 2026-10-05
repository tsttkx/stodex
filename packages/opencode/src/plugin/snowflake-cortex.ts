import { transformSnowflakeResponse } from "./snowflake-cortex-response"
import type { Hooks, PluginInput } from "@opencode-ai/plugin"
import { OAUTH_DUMMY_KEY } from "../auth"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { OauthCallbackPage } from "@opencode-ai/core/oauth/page"
import { createServer } from "http"
import open from "open"

const OAUTH_CLIENT_ID = "LOCAL_APPLICATION"
const OAUTH_CALLBACK_HOST = "127.0.0.1"
const OAUTH_CALLBACK_PATH = "/"
const OAUTH_TIMEOUT_MS = 5 * 60 * 1000
const ACCESS_TOKEN_REFRESH_SKEW_MS = 120_000

interface PkceCodes {
  verifier: string
  challenge: string
}

interface TokenResponse {
  access_token: string
  refresh_token?: string
  expires_in?: number
  token_type?: string
}

interface PendingOAuth {
  owner: symbol
  account: string
  state: string
  pkce: PkceCodes
  exchanging: boolean
  signal: AbortSignal
  result: Promise<TokenResponse>
  resolve: (tokens: TokenResponse) => void
  reject: (error: Error, closeServer?: boolean) => void
}

let oauthServer: ReturnType<typeof createServer> | undefined
let oauthServerReady: Promise<void> | undefined
let rejectOAuthServerReady: ((error: Error) => void) | undefined
let oauthOwner: symbol | undefined
let oauthAttempt: symbol | undefined
let pendingOAuth: PendingOAuth | undefined
let oauthServerPort: number | undefined

function normalizeAccount(input: string) {
  return input
    .trim()
    .replace(/^https?:\/\//, "")
    .replace(/\.snowflakecomputing\.com\/?$/, "")
    .replace(/\/+$/, "")
}

function generateRandomString(length: number) {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"
  return Array.from(crypto.getRandomValues(new Uint8Array(length)))
    .map((b) => chars[b % chars.length])
    .join("")
}

function base64UrlEncode(buffer: ArrayBuffer) {
  const binary = String.fromCharCode(...new Uint8Array(buffer))
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

async function generatePKCE(): Promise<PkceCodes> {
  const verifier = generateRandomString(64)
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))
  return {
    verifier,
    challenge: base64UrlEncode(hash),
  }
}

function callbackUrl() {
  if (!oauthServerPort) throw new Error("Snowflake OAuth callback server is not running")
  return `http://${OAUTH_CALLBACK_HOST}:${oauthServerPort}${OAUTH_CALLBACK_PATH}`
}

export function oauthScope(role: string | undefined) {
  if (!role) return "refresh_token"
  return /^[-_A-Za-z0-9]+$/.test(role)
    ? `refresh_token session:role:${role}`
    : `refresh_token session:role-encoded:${encodeURIComponent(role)}`
}

function authHeaders() {
  return {
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
    "User-Agent": `opencode/${InstallationVersion}`,
  }
}

function authBasicHeader() {
  return `Basic ${Buffer.from(`${OAUTH_CLIENT_ID}:${OAUTH_CLIENT_ID}`).toString("base64")}`
}

function buildAuthorizeUrl(account: string, role: string | undefined, state: string, pkce: PkceCodes) {
  const scope = oauthScope(role)
  const params = new URLSearchParams({
    client_id: OAUTH_CLIENT_ID,
    response_type: "code",
    redirect_uri: callbackUrl(),
    scope,
    state,
    code_challenge: pkce.challenge,
    code_challenge_method: "S256",
  })
  return `https://${account}.snowflakecomputing.com/oauth/authorize?${params.toString()}`
}

async function exchangeCodeForToken(account: string, code: string, pkce: PkceCodes, signal: AbortSignal) {
  const response = await fetch(`https://${account}.snowflakecomputing.com/oauth/token-request`, {
    method: "POST",
    signal,
    headers: {
      ...authHeaders(),
      Authorization: authBasicHeader(),
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: callbackUrl(),
      client_id: OAUTH_CLIENT_ID,
      code_verifier: pkce.verifier,
    }).toString(),
  })

  if (!response.ok) {
    const detail = await response.text().catch(() => "")
    throw new Error(`Snowflake token exchange failed (${response.status})${detail ? `: ${detail}` : ""}`)
  }

  const token = (await response.json()) as TokenResponse
  if (typeof token?.access_token !== "string" || !token.access_token.trim())
    throw new Error("Snowflake token response did not include a valid access_token")
  if (typeof token.refresh_token !== "string" || !token.refresh_token.trim()) {
    throw new Error(
      "Snowflake token response did not include refresh_token. Ensure integration issues refresh tokens and scope includes refresh_token.",
    )
  }
  return token
}

async function refreshAccessToken(account: string, refreshToken: string) {
  const response = await fetch(`https://${account}.snowflakecomputing.com/oauth/token-request`, {
    method: "POST",
    headers: {
      ...authHeaders(),
      Authorization: authBasicHeader(),
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: OAUTH_CLIENT_ID,
    }).toString(),
  })

  if (!response.ok) {
    const detail = await response.text().catch(() => "")
    throw new Error(`Snowflake token refresh failed (${response.status})${detail ? `: ${detail}` : ""}`)
  }

  const token = (await response.json()) as TokenResponse
  if (!token.access_token) throw new Error("Snowflake refresh response did not include access_token")
  return token
}

async function startOAuthServer(owner: symbol) {
  if (oauthServer) {
    // Transfer ownership before waiting so an older plugin cannot dispose this request.
    oauthOwner = owner
    pendingOAuth?.reject(new Error("Superseded by a newer Snowflake authorize request"), false)
    return oauthServerReady
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url || "/", `http://${OAUTH_CALLBACK_HOST}`)

    if (url.pathname !== OAUTH_CALLBACK_PATH) {
      res.writeHead(404)
      res.end("Not found")
      return
    }

    const state = url.searchParams.get("state")
    const code = url.searchParams.get("code")
    const error = url.searchParams.get("error")
    const errorDescription = url.searchParams.get("error_description")

    // CSRF guard: validate state before processing any callback
    if (!pendingOAuth || pendingOAuth.exchanging || state !== pendingOAuth.state) {
      const message = "Invalid state - potential CSRF attack"
      res.writeHead(400, { "Content-Type": "text/html" })
      res.end(OauthCallbackPage.error(message, { provider: "Snowflake" }))
      return
    }

    const current = pendingOAuth

    if (error) {
      const message = errorDescription || error
      current.reject(new Error(message))
      res.writeHead(200, { "Content-Type": "text/html" })
      res.end(OauthCallbackPage.error(message, { provider: "Snowflake" }))
      return
    }

    if (!code) {
      const message = "Missing authorization code"
      current.reject(new Error(message))
      res.writeHead(400, { "Content-Type": "text/html" })
      res.end(OauthCallbackPage.error(message, { provider: "Snowflake" }))
      return
    }

    current.exchanging = true
    const disconnect = () => {
      if (!res.writableEnded) current.reject(new Error("OAuth callback client disconnected"))
    }
    req.once("aborted", disconnect)
    res.once("close", disconnect)
    void current.result.then(
      () => {
        if (req.aborted || res.destroyed || res.writableEnded) return
        res.writeHead(200, { "Content-Type": "text/html" })
        res.end(OauthCallbackPage.success({ provider: "Snowflake" }))
      },
      () => {
        if (req.aborted || res.destroyed || res.writableEnded) return
        res.writeHead(400, { "Content-Type": "text/html" })
        res.end(
          OauthCallbackPage.error("Sign-in could not be completed. Please try again from OpenCode.", {
            provider: "Snowflake",
          }),
        )
      },
    )
    exchangeCodeForToken(current.account, code, current.pkce, current.signal)
      .then((tokens) => current.resolve(tokens))
      .catch((err) => current.reject(err instanceof Error ? err : new Error(String(err))))
  })

  oauthServer = server
  oauthOwner = owner
  oauthServerReady = new Promise<void>((resolve, reject) => {
    rejectOAuthServerReady = reject
    server.on("error", reject)
    server.listen(0, OAUTH_CALLBACK_HOST, () => {
      if (oauthServer !== server) {
        server.close(() => {})
        return
      }
      const address = server.address()
      if (!address || typeof address === "string") {
        reject(new Error("Unable to resolve Snowflake OAuth callback port"))
        return
      }
      oauthServerPort = address.port
      rejectOAuthServerReady = undefined
      resolve()
    })
  })
  await oauthServerReady.catch((error) => {
    if (oauthServer === server) {
      stopOAuthServer()
    }
    throw error
  })
}

function stopOAuthServer() {
  if (!oauthServer) return
  oauthServer.close(() => {})
  rejectOAuthServerReady?.(new Error("Authentication provider disposed"))
  rejectOAuthServerReady = undefined
  oauthServer = undefined
  oauthServerReady = undefined
  oauthOwner = undefined
  oauthAttempt = undefined
  oauthServerPort = undefined
}

function waitForOAuthCallback(account: string, pkce: PkceCodes, state: string, owner: symbol): Promise<TokenResponse> {
  const result = Promise.withResolvers<TokenResponse>()
  const controller = new AbortController()
  const timeout = setTimeout(
    () => attempt.reject(new Error("Snowflake OAuth callback timeout - authorization took too long")),
    OAUTH_TIMEOUT_MS,
  )
  const finish = (closeServer = true) => {
    clearTimeout(timeout)
    controller.abort()
    if (pendingOAuth !== attempt) return
    pendingOAuth = undefined
    if (closeServer && oauthOwner === owner) stopOAuthServer()
  }
  const attempt: PendingOAuth = {
    owner,
    account,
    state,
    pkce,
    exchanging: false,
    signal: controller.signal,
    result: result.promise,
    resolve: (tokens) => {
      finish()
      result.resolve(tokens)
    },
    reject: (error, closeServer) => {
      finish(closeServer)
      result.reject(error)
    },
  }
  pendingOAuth = attempt
  return result.promise
}

export async function SnowflakeCortexAuthPlugin(_input: PluginInput): Promise<Hooks> {
  const owner = Symbol("Snowflake OAuth owner")
  let disposed = false
  const prompts = [
    {
      type: "text" as const,
      key: "account",
      message: "Snowflake Account Identifier",
      placeholder: "myorg-myaccount",
      validate: (value: string) => (value && value.trim().length > 0 ? undefined : "Required"),
    },
    {
      type: "text" as const,
      key: "role",
      message: "Snowflake Role (optional)",
      placeholder: "PUBLIC",
    },
  ]

  return {
    async dispose() {
      disposed = true
      if (pendingOAuth?.owner === owner) pendingOAuth.reject(new Error("Authentication provider disposed"))
      if (oauthOwner === owner) stopOAuthServer()
    },
    auth: {
      provider: "snowflake-cortex",
      async loader(getAuth, _provider) {
        let auth = await getAuth()
        if (auth.type !== "oauth") return {}

        let refreshPromise:
          | Promise<{
              access: string
              refresh: string
              expires: number
            }>
          | undefined

        const oauth = auth as typeof auth & { refresh: string; access: string; expires: number; accountId?: string }

        if (oauth.accountId && oauth.refresh && oauth.expires && oauth.expires <= Date.now()) {
          try {
            const tokens = await refreshAccessToken(oauth.accountId, oauth.refresh)
            const refreshedRefresh = tokens.refresh_token || oauth.refresh
            const refreshedExpires = Date.now() + (tokens.expires_in ?? 600) * 1000
            await _input.client.auth
              .set({
                path: { id: "snowflake-cortex" },
                body: {
                  type: "oauth",
                  access: tokens.access_token,
                  refresh: refreshedRefresh,
                  expires: refreshedExpires,
                  ...(oauth.accountId && { accountId: oauth.accountId }),
                },
              })
              .catch(() => {})
          } catch {}
        }

        return {
          apiKey: OAUTH_DUMMY_KEY,
          async fetch(requestInput: RequestInfo | URL, init?: RequestInit) {
            let currentAuth = await getAuth()
            if (currentAuth.type !== "oauth") return fetch(requestInput, init)
            let currentOauth = currentAuth as typeof currentAuth & {
              refresh: string
              access: string
              expires: number
              accountId?: string
            }

            if (!currentOauth.accountId) throw new Error("Snowflake OAuth auth is missing accountId")
            const accountId = currentOauth.accountId

            const refresh = async () => {
              if (!refreshPromise) {
                const refreshToken = currentOauth.refresh
                refreshPromise = refreshAccessToken(accountId, refreshToken)
                  .then(async (tokens) => {
                    const refreshedRefresh = tokens.refresh_token || refreshToken
                    const refreshedExpires = Date.now() + (tokens.expires_in ?? 600) * 1000
                    await _input.client.auth
                      .set({
                        path: { id: "snowflake-cortex" },
                        body: {
                          type: "oauth",
                          access: tokens.access_token,
                          refresh: refreshedRefresh,
                          expires: refreshedExpires,
                          ...(accountId && { accountId }),
                        },
                      })
                      .catch(() => {})
                    return {
                      access: tokens.access_token,
                      refresh: refreshedRefresh,
                      expires: refreshedExpires,
                    }
                  })
                  .finally(() => {
                    refreshPromise = undefined
                  })
              }

              const refreshed = await refreshPromise
              currentOauth = { ...currentOauth, ...refreshed }
            }

            const prepareRequest = () => {
              const headers = new Headers(requestInput instanceof Request ? requestInput.headers : undefined)
              if (init?.headers) {
                const entries =
                  init.headers instanceof Headers
                    ? init.headers.entries()
                    : Array.isArray(init.headers)
                      ? init.headers
                      : Object.entries(init.headers as Record<string, string | undefined>)
                for (const [key, value] of entries) {
                  if (value !== undefined) headers.set(key, String(value))
                }
              }
              headers.set("authorization", `Bearer ${currentOauth.access}`)
              headers.set("User-Agent", `opencode/${InstallationVersion}`)

              let body = init?.body
              if (body && typeof body === "string") {
                try {
                  const parsed = JSON.parse(body)
                  if ("max_tokens" in parsed) {
                    parsed.max_completion_tokens = parsed.max_tokens
                    delete parsed.max_tokens
                    body = JSON.stringify(parsed)
                  }
                } catch {}
              }

              return { ...init, headers, body }
            }

            const expiresSoon =
              !currentOauth.expires ||
              !currentOauth.access ||
              currentOauth.expires - Date.now() <= ACCESS_TOKEN_REFRESH_SKEW_MS

            if (expiresSoon) await refresh()

            // Both Request bodies and explicit streams are consumed even on 401.
            const streams = init?.body instanceof ReadableStream ? init.body.tee() : undefined
            const replay = requestInput instanceof Request && init?.body == null ? requestInput.clone() : undefined
            try {
              const response = await fetch(requestInput, { ...prepareRequest(), ...(streams ? { body: streams[0] } : {}) })
              if (response.status === 401) {
                await response.body?.cancel()
                await refresh()
                return transformSnowflakeResponse(await fetch(replay ?? requestInput, {
                  ...prepareRequest(), ...(streams ? { body: streams[1] } : {}),
                }))
              }
              return transformSnowflakeResponse(response)
            } finally {
              if (replay?.body && !replay.bodyUsed) void replay.body.cancel().catch(() => {})
              for (const stream of streams ?? []) void stream.cancel().catch(() => {})
            }
          },
        }
      },
      methods: [
        {
          type: "oauth",
          label: "Login with Snowflake (External Browser)",
          prompts,
          async authorize(inputs = {}) {
            if (disposed) throw new Error("Authentication provider disposed")
            const account = normalizeAccount(inputs.account || "")
            if (!account) throw new Error("Snowflake account is required")

            const attempt = Symbol("Snowflake OAuth attempt")
            oauthAttempt = attempt
            const pkce = await startOAuthServer(owner)
              .then(generatePKCE)
              .catch((error) => {
                if (oauthAttempt === attempt && oauthOwner === owner) stopOAuthServer()
                throw error
              })
            if (disposed) throw new Error("Authentication provider disposed")
            if (oauthAttempt !== attempt) throw new Error("Superseded by a newer Snowflake authorize request")
            const state = generateRandomString(64)
            const role = (inputs.role || "").trim() || undefined
            const url = buildAuthorizeUrl(account, role, state, pkce)
            const callbackPromise = waitForOAuthCallback(account, pkce, state, owner)
            void callbackPromise.catch(() => {})
            await open(url).catch(() => undefined)

            return {
              url,
              instructions:
                "Complete Snowflake sign-in in your browser. OpenCode will capture the OAuth callback and store the bearer token automatically.",
              method: "auto" as const,
              async callback() {
                try {
                  const tokens = await callbackPromise
                  if (disposed) return { type: "failed" as const }
                  return {
                    type: "success" as const,
                    refresh: tokens.refresh_token!,
                    access: tokens.access_token,
                    expires: Date.now() + (tokens.expires_in ?? 600) * 1000,
                    accountId: account,
                  }
                } catch {
                  return { type: "failed" as const }
                }
              },
            }
          },
        },
        {
          type: "api",
          label: "Paste PAT or bearer token manually",
          prompts: prompts.filter((item) => item.key === "account"),
        },
      ],
    },
  }
}
