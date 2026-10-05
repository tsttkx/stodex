import type { Hooks, PluginInput } from "@opencode-ai/plugin"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { OAUTH_DUMMY_KEY, oauthFingerprint } from "../../auth"
import os from "os"
import { setTimeout as sleep } from "node:timers/promises"
import { createServer } from "http"
import { OpenAIWebSocketPool } from "./ws-pool"
import { OauthCallbackPage } from "@opencode-ai/core/oauth/page"

const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"
const ISSUER = "https://auth.openai.com"
const CODEX_API_ENDPOINT = "https://chatgpt.com/backend-api/codex/responses"
const OAUTH_PORT = 1455
const OAUTH_POLLING_SAFETY_MARGIN_MS = 3000
const ALLOWED_MODELS = new Set(["gpt-5.5", "gpt-5.3-codex-spark", "gpt-5.4", "gpt-5.4-mini"])
const DISALLOWED_MODELS = new Set(["gpt-5.5-pro"])

interface PkceCodes {
  verifier: string
  challenge: string
}

async function generatePKCE(): Promise<PkceCodes> {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"
  const verifier = Array.from(crypto.getRandomValues(new Uint8Array(43)))
    .map((b) => chars[b % chars.length])
    .join("")
  const challenge = base64UrlEncode(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)))
  return { verifier, challenge }
}

function base64UrlEncode(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  const binary = String.fromCharCode(...bytes)
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

export interface IdTokenClaims {
  chatgpt_account_id?: string
  organizations?: Array<{ id: string }>
  email?: string
  "https://api.openai.com/auth"?: {
    chatgpt_account_id?: string
  }
}

export function parseJwtClaims(token: string): IdTokenClaims | undefined {
  const parts = token.split(".")
  if (parts.length !== 3) return undefined
  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString())
  } catch {
    return undefined
  }
}

export function extractAccountIdFromClaims(claims: IdTokenClaims): string | undefined {
  return (
    claims.chatgpt_account_id ||
    claims["https://api.openai.com/auth"]?.chatgpt_account_id ||
    claims.organizations?.[0]?.id
  )
}

export function extractAccountId(tokens: TokenResponse): string | undefined {
  if (tokens.id_token) {
    const claims = parseJwtClaims(tokens.id_token)
    const accountId = claims && extractAccountIdFromClaims(claims)
    if (accountId) return accountId
  }
  if (tokens.access_token) {
    const claims = parseJwtClaims(tokens.access_token)
    return claims ? extractAccountIdFromClaims(claims) : undefined
  }
  return undefined
}

function buildAuthorizeUrl(redirectUri: string, pkce: PkceCodes, state: string): string {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: redirectUri,
    scope: "openid profile email offline_access",
    code_challenge: pkce.challenge,
    code_challenge_method: "S256",
    id_token_add_organizations: "true",
    codex_cli_simplified_flow: "true",
    state,
    originator: "opencode",
  })
  return `${ISSUER}/oauth/authorize?${params.toString()}`
}

interface TokenResponse {
  id_token: string
  access_token: string
  refresh_token: string
  expires_in?: number
}

interface CodexAuthPluginOptions {
  issuer?: string
  codexApiEndpoint?: string
  experimentalWebSockets?: boolean
}

async function exchangeCodeForTokens(
  code: string,
  redirectUri: string,
  pkce: PkceCodes,
  signal: AbortSignal,
): Promise<TokenResponse> {
  const response = await fetch(`${ISSUER}/oauth/token`, {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: CLIENT_ID,
      code_verifier: pkce.verifier,
    }).toString(),
  })
  if (!response.ok) {
    throw new Error(`Token exchange failed: ${response.status}`)
  }
  const tokens: TokenResponse = await response.json()
  if (typeof tokens?.access_token !== "string" || !tokens.access_token.trim())
    throw new Error("Token response did not include a valid access_token")
  if (typeof tokens.refresh_token !== "string" || !tokens.refresh_token.trim())
    throw new Error("Token response did not include a valid refresh_token")
  return tokens
}

async function refreshAccessToken(refreshToken: string, issuer = ISSUER): Promise<TokenResponse> {
  const response = await fetch(`${issuer}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: CLIENT_ID,
    }).toString(),
  })
  if (!response.ok) {
    throw new Error(`Token refresh failed: ${response.status}`)
  }
  return response.json()
}

// Kept as a named export for plugin.codex tests; delegates to the shared branded page.
export const renderOAuthError = (error: string) => OauthCallbackPage.error(error, { provider: "ChatGPT" })

interface PendingOAuth {
  owner: symbol
  pkce: PkceCodes
  state: string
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

async function startOAuthServer(owner: symbol): Promise<{ port: number; redirectUri: string }> {
  if (oauthServer) {
    oauthOwner = owner
    pendingOAuth?.reject(new Error("Superseded by a newer authorization request"), false)
    await oauthServerReady
    return { port: OAUTH_PORT, redirectUri: `http://localhost:${OAUTH_PORT}/auth/callback` }
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url || "/", `http://localhost:${OAUTH_PORT}`)

    if (url.pathname === "/auth/callback") {
      const code = url.searchParams.get("code")
      const state = url.searchParams.get("state")
      const error = url.searchParams.get("error")
      const errorDescription = url.searchParams.get("error_description")

      if (!pendingOAuth || pendingOAuth.exchanging || state !== pendingOAuth.state) {
        const errorMsg = "Invalid state - potential CSRF attack"
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" })
        res.end(renderOAuthError(errorMsg))
        return
      }

      if (error) {
        const errorMsg = errorDescription || error
        pendingOAuth?.reject(new Error(errorMsg))
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
        res.end(renderOAuthError(errorMsg))
        return
      }

      if (!code) {
        const errorMsg = "Missing authorization code"
        pendingOAuth?.reject(new Error(errorMsg))
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" })
        res.end(renderOAuthError(errorMsg))
        return
      }

      const current = pendingOAuth
      current.exchanging = true
      const disconnect = () => {
        if (!res.writableEnded) current.reject(new Error("OAuth callback client disconnected"))
      }
      req.once("aborted", disconnect)
      res.once("close", disconnect)
      void current.result.then(
        () => {
          if (req.aborted || res.destroyed || res.writableEnded) return
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
          res.end(OauthCallbackPage.success({ provider: "ChatGPT" }))
        },
        () => {
          if (req.aborted || res.destroyed || res.writableEnded) return
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" })
          res.end(renderOAuthError("Sign-in could not be completed. Please try again from OpenCode."))
        },
      )
      exchangeCodeForTokens(code, `http://localhost:${OAUTH_PORT}/auth/callback`, current.pkce, current.signal)
        .then((tokens) => current.resolve(tokens))
        .catch((err) => current.reject(err))
      return
    }

    if (url.pathname === "/cancel") {
      if (!pendingOAuth || url.searchParams.get("state") !== pendingOAuth.state) {
        res.writeHead(400)
        res.end("Invalid authorization state")
        return
      }
      pendingOAuth?.reject(new Error("Login cancelled"))
      res.writeHead(200)
      res.end("Login cancelled")
      return
    }

    res.writeHead(404)
    res.end("Not found")
  })

  oauthServer = server
  oauthOwner = owner
  oauthServerReady = new Promise<void>((resolve, reject) => {
    rejectOAuthServerReady = reject
    server.on("error", reject)
    server.listen(OAUTH_PORT, "127.0.0.1", () => {
      if (oauthServer === server) rejectOAuthServerReady = undefined
      resolve()
    })
  })
  await oauthServerReady.catch((error) => {
    if (oauthServer === server) {
      oauthServer = undefined
      oauthServerReady = undefined
      rejectOAuthServerReady = undefined
      oauthOwner = undefined
    }
    throw error
  })

  return { port: OAUTH_PORT, redirectUri: `http://localhost:${OAUTH_PORT}/auth/callback` }
}

function stopOAuthServer() {
  if (oauthServer) {
    oauthServer.close(() => {})
    rejectOAuthServerReady?.(new Error("Authentication provider disposed"))
    rejectOAuthServerReady = undefined
    oauthServer = undefined
    oauthServerReady = undefined
    oauthOwner = undefined
    oauthAttempt = undefined
  }
}

function waitForOAuthCallback(pkce: PkceCodes, state: string, owner: symbol): Promise<TokenResponse> {
  pendingOAuth?.reject(new Error("Superseded by a newer authorization request"), false)
  oauthOwner = owner
  const result = Promise.withResolvers<TokenResponse>()
  const controller = new AbortController()
  const timeout = setTimeout(
    () => attempt.reject(new Error("OAuth callback timeout - authorization took too long")),
    5 * 60 * 1000,
  ) // 5 minute timeout

  const finish = (closeServer = true) => {
    clearTimeout(timeout)
    controller.abort()
    if (pendingOAuth !== attempt) return
    pendingOAuth = undefined
    if (closeServer && oauthOwner === owner) stopOAuthServer()
  }
  const attempt: PendingOAuth = {
    owner,
    pkce,
    state,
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

export async function CodexAuthPlugin(input: PluginInput, options: CodexAuthPluginOptions = {}): Promise<Hooks> {
  const issuer = options.issuer ?? ISSUER
  const codexApiEndpoint = options.codexApiEndpoint ?? CODEX_API_ENDPOINT
  let websocketFetchInstalled = false
  const websocketFetches: Array<ReturnType<typeof OpenAIWebSocketPool.createWebSocketFetch>> = []
  const owner = Symbol("Codex OAuth owner")
  const deviceLifetime = new AbortController()
  let disposed = false

  return {
    async dispose() {
      disposed = true
      deviceLifetime.abort(new Error("Authentication provider disposed"))
      if (pendingOAuth?.owner === owner) pendingOAuth.reject(new Error("Authentication provider disposed"))
      if (oauthOwner === owner) stopOAuthServer()
      for (const websocketFetch of websocketFetches) websocketFetch.close()
      websocketFetches.length = 0
    },
    async event(input) {
      if (input.event.type !== "session.deleted") return
      for (const websocketFetch of websocketFetches) websocketFetch.remove(input.event.properties.info.id)
    },
    provider: {
      id: "openai",
      async models(provider, ctx) {
        if (ctx.auth?.type !== "oauth") return provider.models

        return Object.fromEntries(
          Object.entries(provider.models)
            .filter(([, model]) => {
              if (ALLOWED_MODELS.has(model.api.id)) return true
              if (DISALLOWED_MODELS.has(model.api.id)) return false
              const match = model.api.id.match(/^gpt-(\d+\.\d+)/)
              return match ? parseFloat(match[1]) > 5.4 : false
            })
            .map(([modelID, model]) => [
              modelID,
              {
                ...model,
                cost: {
                  input: 0,
                  output: 0,
                  cache: { read: 0, write: 0 },
                },
                limit: model.id.includes("gpt-5.5")
                  ? {
                      context: 400_000,
                      input: 272_000,
                      output: 128_000,
                    }
                  : model.limit,
              },
            ]),
        )
      },
    },
    auth: {
      provider: "openai",
      async loader(getAuth) {
        const auth = await getAuth()
        const websocketFetch = options.experimentalWebSockets
          ? OpenAIWebSocketPool.createWebSocketFetch({ httpFetch: fetch })
          : undefined
        if (websocketFetch) {
          websocketFetches.push(websocketFetch)
          websocketFetchInstalled = true
        }
        if (auth.type !== "oauth") return websocketFetch ? { fetch: websocketFetch } : {}

        const refreshes = new Map<
          string,
          Promise<{
            access: string
            accountId: string | undefined
            fingerprint: string
          }>
        >()

        return {
          apiKey: OAUTH_DUMMY_KEY,
          async fetch(requestInput: RequestInfo | URL, init?: RequestInit) {
            const currentAuth = await getAuth()
            if (currentAuth.type !== "oauth")
              return websocketFetch ? websocketFetch(requestInput, init) : fetch(requestInput, init)

            const authWithAccount = currentAuth as typeof currentAuth & { accountId?: string }

            if (!currentAuth.access || currentAuth.expires < Date.now()) {
              const fingerprint = oauthFingerprint(currentAuth)
              if (!refreshes.has(fingerprint)) {
                const refreshing = refreshAccessToken(currentAuth.refresh, issuer)
                  .then(async (tokens) => {
                    const accountId = extractAccountId(tokens) || authWithAccount.accountId
                    const replacement = {
                      type: "oauth" as const,
                      refresh: tokens.refresh_token,
                      access: tokens.access_token,
                      expires: Date.now() + (tokens.expires_in ?? 3600) * 1000,
                      ...(accountId && { accountId }),
                    }
                    const stored = await input.client.auth.set({
                      path: { id: "openai" },
                      headers: { "If-Match": fingerprint },
                      throwOnError: true,
                      body: replacement,
                    })
                    if (!stored.data)
                      throw new Error("Authentication changed while refreshing; retry with the current account")
                    return {
                      access: tokens.access_token,
                      accountId,
                      fingerprint: oauthFingerprint(replacement),
                    }
                  })
                  .finally(() => {
                    refreshes.delete(fingerprint)
                  })
                refreshes.set(fingerprint, refreshing)
              }

              const refreshed = await refreshes.get(fingerprint)!
              const latest = await getAuth()
              if (latest.type !== "oauth" || oauthFingerprint(latest) !== refreshed.fingerprint)
                throw new Error("Authentication changed while refreshing; retry with the current account")
              currentAuth.access = refreshed.access
              authWithAccount.accountId = refreshed.accountId
            }

            const headers = new Headers(requestInput instanceof Request ? requestInput.headers : undefined)
            if (init?.headers) {
              if (init.headers instanceof Headers) {
                init.headers.forEach((value, key) => headers.set(key, value))
              } else if (Array.isArray(init.headers)) {
                for (const [key, value] of init.headers) {
                  if (value !== undefined) headers.set(key, String(value))
                }
              } else {
                for (const [key, value] of Object.entries(init.headers)) {
                  if (value !== undefined) headers.set(key, String(value))
                }
              }
            }
            headers.set("authorization", `Bearer ${currentAuth.access}`)
            if (authWithAccount.accountId) {
              headers.set("ChatGPT-Account-Id", authWithAccount.accountId)
            }

            const parsed =
              requestInput instanceof URL
                ? requestInput
                : new URL(typeof requestInput === "string" ? requestInput : requestInput.url)
            const url =
              parsed.pathname.includes("/v1/responses") || parsed.pathname.includes("/chat/completions")
                ? new URL(codexApiEndpoint)
                : parsed

            const requestInit = {
              ...init,
              headers,
            }
            const request = requestInput instanceof Request ? new Request(url, requestInput) : url
            if (websocketFetch && parsed.pathname.endsWith("/responses")) return websocketFetch(request, requestInit)
            return fetch(request, OpenAIWebSocketPool.withoutInternalHeaders(requestInit))
          },
        }
      },
      methods: [
        {
          label: "ChatGPT Pro/Plus (browser)",
          type: "oauth",
          authorize: async () => {
            if (disposed) throw new Error("Authentication provider disposed")
            const attempt = Symbol("Codex OAuth attempt")
            oauthAttempt = attempt
            const { redirectUri } = await startOAuthServer(owner)
            const pkce = await generatePKCE()
            if (disposed) {
              if (oauthOwner === owner) stopOAuthServer()
              throw new Error("Authentication provider disposed")
            }
            if (oauthAttempt !== attempt) throw new Error("Superseded by a newer authorization request")
            const state = base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)).buffer)
            const authUrl = buildAuthorizeUrl(redirectUri, pkce, state)

            const callbackPromise = waitForOAuthCallback(pkce, state, owner)
            // The UI may request a replacement before invoking this attempt's callback.
            void callbackPromise.catch(() => {})

            return {
              url: authUrl,
              instructions: "Complete authorization in your browser. This window will close automatically.",
              method: "auto" as const,
              callback: async () => {
                const tokens = await callbackPromise
                if (disposed) throw new Error("Authentication provider disposed")
                const accountId = extractAccountId(tokens)
                return {
                  type: "success" as const,
                  refresh: tokens.refresh_token,
                  access: tokens.access_token,
                  expires: Date.now() + (tokens.expires_in ?? 3600) * 1000,
                  accountId,
                }
              },
            }
          },
        },
        {
          label: "ChatGPT Pro/Plus (headless)",
          type: "oauth",
          authorize: async () => {
            deviceLifetime.signal.throwIfAborted()
            const deviceResponse = await fetch(`${ISSUER}/api/accounts/deviceauth/usercode`, {
              method: "POST",
              signal: deviceLifetime.signal,
              headers: {
                "Content-Type": "application/json",
                "User-Agent": `opencode/${InstallationVersion}`,
              },
              body: JSON.stringify({ client_id: CLIENT_ID }),
            })
            deviceLifetime.signal.throwIfAborted()

            if (!deviceResponse.ok) throw new Error("Failed to initiate device authorization")

            const deviceData = (await deviceResponse.json()) as {
              device_auth_id: string
              user_code: string
              interval: string
            }
            deviceLifetime.signal.throwIfAborted()
            const interval = Math.max(parseInt(deviceData.interval) || 5, 1) * 1000

            return {
              url: `${ISSUER}/codex/device`,
              instructions: `Enter code: ${deviceData.user_code}`,
              method: "auto" as const,
              async callback(signal?: AbortSignal) {
                const abort = signal ? AbortSignal.any([signal, deviceLifetime.signal]) : deviceLifetime.signal
                while (true) {
                  abort.throwIfAborted()
                  const response = await fetch(`${ISSUER}/api/accounts/deviceauth/token`, {
                    method: "POST",
                    signal: abort,
                    headers: {
                      "Content-Type": "application/json",
                      "User-Agent": `opencode/${InstallationVersion}`,
                    },
                    body: JSON.stringify({
                      device_auth_id: deviceData.device_auth_id,
                      user_code: deviceData.user_code,
                    }),
                  })
                  abort.throwIfAborted()

                  if (response.ok) {
                    const data = (await response.json()) as {
                      authorization_code: string
                      code_verifier: string
                    }
                    abort.throwIfAborted()

                    const tokenResponse = await fetch(`${ISSUER}/oauth/token`, {
                      method: "POST",
                      signal: abort,
                      headers: { "Content-Type": "application/x-www-form-urlencoded" },
                      body: new URLSearchParams({
                        grant_type: "authorization_code",
                        code: data.authorization_code,
                        redirect_uri: `${ISSUER}/deviceauth/callback`,
                        client_id: CLIENT_ID,
                        code_verifier: data.code_verifier,
                      }).toString(),
                    })
                    abort.throwIfAborted()

                    if (!tokenResponse.ok) {
                      throw new Error(`Token exchange failed: ${tokenResponse.status}`)
                    }

                    const tokens: TokenResponse = await tokenResponse.json()
                    abort.throwIfAborted()

                    return {
                      type: "success" as const,
                      refresh: tokens.refresh_token,
                      access: tokens.access_token,
                      expires: Date.now() + (tokens.expires_in ?? 3600) * 1000,
                      accountId: extractAccountId(tokens),
                    }
                  }

                  if (response.status !== 403 && response.status !== 404) {
                    return { type: "failed" as const }
                  }

                  await sleep(interval + OAUTH_POLLING_SAFETY_MARGIN_MS, undefined, { signal: abort })
                }
              },
            }
          },
        },
        {
          label: "Manually enter API Key",
          type: "api",
        },
      ],
    },
    "chat.headers": async (input, output) => {
      if (input.model.providerID !== "openai") return
      output.headers.originator = "opencode"
      output.headers["User-Agent"] = `opencode/${InstallationVersion} (${os.platform()} ${os.release()}; ${os.arch()})`
      output.headers["session-id"] = input.sessionID
      // Temporary fetch-layer hack: title generation currently shares the conversation
      // session ID, so the OpenAI plugin marks it for HTTP fallback until transport
      // context can be passed directly instead of smuggled through headers.
      if (websocketFetchInstalled && input.agent === "title") output.headers[OpenAIWebSocketPool.TITLE_HEADER] = "true"
    },
    "chat.params": async (input, output) => {
      if (input.model.providerID !== "openai") return
      // Match codex cli
      output.maxOutputTokens = undefined
    },
  }
}
