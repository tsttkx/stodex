import { createConnection } from "net"
import { createServer } from "http"
import { OauthCallbackPage } from "@opencode-ai/core/oauth/page"
import { OAUTH_CALLBACK_PORT, OAUTH_CALLBACK_PATH, parseRedirectUri } from "./oauth-provider"

const OAUTH_CALLBACK_HOST = "127.0.0.1"

// Current callback server configuration (may differ from defaults if custom redirectUri is used)
let currentPort = OAUTH_CALLBACK_PORT
let currentPath = OAUTH_CALLBACK_PATH

interface PendingAuth {
  resolve: (code: string) => void
  reject: (error: Error) => void
  timeout: ReturnType<typeof setTimeout>
}

let server: ReturnType<typeof createServer> | undefined
let lifecycle = Promise.resolve()
const pendingAuths = new Map<string, PendingAuth>()
// Reverse index: mcpName → oauthState, so cancelPending(mcpName) can
// find the right entry in pendingAuths (which is keyed by oauthState).
const mcpNameToState = new Map<string, string>()

const CALLBACK_TIMEOUT_MS = 5 * 60 * 1000 // 5 minutes

function cleanupStateIndex(oauthState: string) {
  for (const [name, state] of mcpNameToState) {
    if (state === oauthState) {
      mcpNameToState.delete(name)
      break
    }
  }
}

function stopIfIdle() {
  if (pendingAuths.size > 0 || !server) return
  void serializeLifecycle(async () => {
    if (pendingAuths.size === 0) await stopServer()
  })
}

function handleRequest(req: import("http").IncomingMessage, res: import("http").ServerResponse) {
  const url = new URL(req.url || "/", `http://localhost:${currentPort}`)

  if (url.pathname !== currentPath) {
    res.writeHead(404)
    res.end("Not found")
    return
  }

  const code = url.searchParams.get("code")
  const state = url.searchParams.get("state")
  const error = url.searchParams.get("error")
  const errorDescription = url.searchParams.get("error_description")

  // Enforce state parameter presence
  if (!state) {
    const errorMsg = "Missing required state parameter - potential CSRF attack"
    res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" })
    res.end(OauthCallbackPage.error(errorMsg, { provider: "MCP" }))
    return
  }

  if (error) {
    const errorMsg = errorDescription || error
    const pending = pendingAuths.get(state)
    if (pending) {
      clearTimeout(pending.timeout)
      pendingAuths.delete(state)
      cleanupStateIndex(state)
      pending.reject(new Error(errorMsg))
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
    res.end(OauthCallbackPage.error(errorMsg, { provider: "MCP" }))
    if (pending) stopIfIdle()
    return
  }

  if (!code) {
    res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" })
    res.end(OauthCallbackPage.error("No authorization code provided", { provider: "MCP" }))
    return
  }

  // Validate state parameter
  if (!pendingAuths.has(state)) {
    const errorMsg = "Invalid or expired state parameter - potential CSRF attack"
    res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" })
    res.end(OauthCallbackPage.error(errorMsg, { provider: "MCP" }))
    return
  }

  const pending = pendingAuths.get(state)!

  clearTimeout(pending.timeout)
  pendingAuths.delete(state)
  cleanupStateIndex(state)
  pending.resolve(code)

  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
  res.end(OauthCallbackPage.success({ provider: "MCP" }))
  stopIfIdle()
}

export function ensureRunning(redirectUri?: string): Promise<void> {
  return serializeLifecycle(() => startServer(redirectUri))
}

export function prepareCallback(oauthState: string, redirectUri?: string) {
  return serializeLifecycle(async () => {
    await startServer(redirectUri)
    if (pendingAuths.has(oauthState)) throw new Error("Authorization is already pending")
    const code = waitForCallback(oauthState)
    // The callback can reject while the browser is still starting.
    void code.catch(() => {})
    return { code }
  })
}

async function startServer(redirectUri?: string) {
  const config = parseRedirectUri(redirectUri)
  if (server && (currentPort !== config.port || currentPath !== config.path)) {
    if (pendingAuths.size > 0) throw new Error("Another OAuth callback configuration is still in use")
    await stopServer()
  }
  if (server) return

  currentPort = config.port
  currentPath = config.path
  const listener = createServer(handleRequest)
  server = listener
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      if (server === listener) server = undefined
      reject(error)
    }
    listener.once("error", onError)
    listener.listen(currentPort, OAUTH_CALLBACK_HOST, () => {
      listener.removeListener("error", onError)
      resolve()
    })
  })
}

export function waitForCallback(oauthState: string, mcpName?: string): Promise<string> {
  if (pendingAuths.has(oauthState) || (mcpName && mcpNameToState.has(mcpName))) {
    return Promise.reject(new Error("Authorization is already pending"))
  }
  if (mcpName) mcpNameToState.set(mcpName, oauthState)
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      if (pendingAuths.has(oauthState)) {
        pendingAuths.delete(oauthState)
        cleanupStateIndex(oauthState)
        reject(new Error("OAuth callback timeout - authorization took too long"))
        stopIfIdle()
      }
    }, CALLBACK_TIMEOUT_MS)

    pendingAuths.set(oauthState, { resolve, reject, timeout })
  })
}

export function cancelPending(mcpName: string): void {
  // Look up the oauthState for this mcpName via the reverse index
  const oauthState = mcpNameToState.get(mcpName)
  const key = oauthState ?? mcpName
  const pending = pendingAuths.get(key)
  if (pending) {
    clearTimeout(pending.timeout)
    pendingAuths.delete(key)
    cleanupStateIndex(key)
    pending.reject(new Error("Authorization cancelled"))
    stopIfIdle()
  }
}

export async function isPortInUse(port: number = OAUTH_CALLBACK_PORT): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(port, "127.0.0.1")
    socket.on("connect", () => {
      socket.destroy()
      resolve(true)
    })
    socket.on("error", () => {
      resolve(false)
    })
  })
}

async function stopServer(): Promise<void> {
  const listener = server
  server = undefined
  for (const [_name, pending] of pendingAuths) {
    clearTimeout(pending.timeout)
    pending.reject(new Error("OAuth callback server stopped"))
  }
  pendingAuths.clear()
  mcpNameToState.clear()
  if (listener) await new Promise<void>((resolve) => listener.close(() => resolve()))
}

function serializeLifecycle<A>(run: () => Promise<A>) {
  const next = lifecycle.then(run)
  lifecycle = next.then(
    () => {},
    () => {},
  )
  return next
}

export function stop(): Promise<void> {
  return serializeLifecycle(stopServer)
}

export function isRunning(): boolean {
  return server?.listening === true
}

export * as McpOAuthCallback from "./oauth-callback"
