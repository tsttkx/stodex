import { afterAll, afterEach, beforeEach, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import type { AssistantMessage, UserMessage } from "../src-claude/types/message.js"
import { createFallbackStorage } from "../src-claude/utils/secureStorage/fallbackStorage.js"
import { plainTextStorage } from "../src-claude/utils/secureStorage/plainTextStorage.js"
import type { SecureStorage, SecureStorageData } from "../src-claude/utils/secureStorage/types.js"
import { getProjectDir } from "../src-claude/utils/sessionStorage.js"
import {
  createContentReplacementState,
  enforceToolResultBudget,
  getToolResultPath,
  persistToolResult,
  PERSISTED_OUTPUT_TAG,
} from "../src-claude/utils/toolResultStorage.js"

const directory = mkdtempSync(join(tmpdir(), "stodex-claude-storage-"))
const originalConfigDir = process.env.CLAUDE_CONFIG_DIR

beforeEach(() => {
  process.env.CLAUDE_CONFIG_DIR = join(directory, randomUUID())
  getProjectDir.cache.clear()
})

afterEach(() => {
  if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = originalConfigDir
  getProjectDir.cache.clear()
})

afterAll(() => {
  expect(dirname(directory)).toBe(tmpdir())
  expect(basename(directory).startsWith("stodex-claude-storage-")).toBe(true)
  rmSync(directory, { recursive: true, force: true })
})

const credentials: SecureStorageData = {
  mcpOAuth: {
    server: {
      serverName: "test-server",
      serverUrl: "https://example.test/mcp",
      accessToken: "test-access-token",
      refreshToken: "test-refresh-token",
      expiresAt: 123456,
      scope: "read",
      clientId: "test-client",
      clientSecret: "test-client-secret",
      stepUpScope: "write",
      discoveryState: {
        authorizationServerUrl: "https://example.test/oauth",
        resourceMetadataUrl: "https://example.test/.well-known/oauth-protected-resource",
      },
    },
  },
  mcpOAuthClientConfig: { server: { clientSecret: "configured-secret" } },
  mcpXaaIdp: { issuer: { idToken: "test-id-token", expiresAt: 123456 } },
  mcpXaaIdpConfig: { issuer: { clientSecret: "test-idp-secret" } },
  pluginSecrets: { plugin: { token: "plugin-secret", count: 2, enabled: true, hosts: ["example.test"] } },
}

test("plaintext storage round trips the credential contract and deletes missing files", async () => {
  expect(plainTextStorage.read()).toBeNull()
  expect(await plainTextStorage.readAsync()).toBeNull()
  expect(plainTextStorage.update(credentials)).toEqual({
    success: true,
    warning: "Warning: Storing credentials in plaintext.",
  })
  expect(plainTextStorage.read()).toEqual(credentials)
  expect(await plainTextStorage.readAsync()).toEqual(credentials)
  expect(plainTextStorage.delete()).toBe(true)
  expect(plainTextStorage.delete()).toBe(true)
  expect(await plainTextStorage.readAsync()).toBeNull()
})

test("plaintext storage reports malformed files and failed writes through its existing contract", async () => {
  expect(plainTextStorage.update(credentials).success).toBe(true)
  const configDir = process.env.CLAUDE_CONFIG_DIR
  if (!configDir) throw new Error("Missing isolated test config directory")
  writeFileSync(join(configDir, ".credentials.json"), "{malformed")
  expect(plainTextStorage.read()).toBeNull()
  expect(await plainTextStorage.readAsync()).toBeNull()
  const blocked = join(directory, randomUUID())
  writeFileSync(blocked, "occupied")
  process.env.CLAUDE_CONFIG_DIR = blocked
  expect(plainTextStorage.update(credentials)).toEqual({ success: false })
})

// A controllable backend represents keychain availability without touching the
// host keychain. The fallback orchestration and secondary filesystem are real.
function keychain(data: SecureStorageData | null) {
  const state = { data, writable: true, removable: true, deletes: 0 }
  const storage: SecureStorage = {
    name: "test-keychain",
    read: () => state.data,
    readAsync: async () => state.data,
    update(value) {
      if (!state.writable) return { success: false }
      state.data = value
      return { success: true }
    },
    delete() {
      state.deletes++
      if (!state.removable) return false
      state.data = null
      return true
    },
  }
  return { state, storage }
}

test("fallback storage migrates plaintext credentials only on the first successful primary write", async () => {
  const primary = keychain(null)
  const fallback = createFallbackStorage(primary.storage, plainTextStorage)
  expect(fallback.read()).toEqual({})
  expect(await fallback.readAsync()).toEqual({})
  expect(plainTextStorage.update(credentials).success).toBe(true)
  expect(await fallback.readAsync()).toEqual(credentials)
  expect(fallback.update(credentials)).toEqual({ success: true })
  expect(plainTextStorage.read()).toBeNull()
  expect(plainTextStorage.update({}).success).toBe(true)
  expect(fallback.update(credentials)).toEqual({ success: true })
  expect(plainTextStorage.read()).toEqual({})
  expect(fallback.read()).toEqual(credentials)
})

test("fallback storage removes stale primary credentials after a successful secondary write", async () => {
  const primary = keychain({})
  primary.state.writable = false
  const fallback = createFallbackStorage(primary.storage, plainTextStorage)
  expect(fallback.update(credentials)).toEqual({
    success: true,
    warning: "Warning: Storing credentials in plaintext.",
  })
  expect(primary.state.deletes).toBe(1)
  expect(primary.state.data).toBeNull()
  expect(fallback.read()).toEqual(credentials)
  expect(await fallback.readAsync()).toEqual(credentials)
})

test("fallback storage preserves the primary when both writes fail and deletes both backends", () => {
  const primary = keychain(credentials)
  primary.state.writable = false
  const fallback = createFallbackStorage(primary.storage, plainTextStorage)
  const blocked = join(directory, randomUUID())
  writeFileSync(blocked, "occupied")
  process.env.CLAUDE_CONFIG_DIR = blocked
  expect(fallback.update({})).toEqual({ success: false })
  expect(primary.state.deletes).toBe(0)
  expect(fallback.read()).toEqual(credentials)
  process.env.CLAUDE_CONFIG_DIR = join(directory, randomUUID())
  expect(plainTextStorage.update(credentials).success).toBe(true)
  primary.state.removable = false
  expect(fallback.delete()).toBe(true)
  expect(primary.state.deletes).toBe(1)
  expect(plainTextStorage.read()).toBeNull()
})

test("tool result persistence writes text and JSON and preserves an existing invocation file", async () => {
  const textID = randomUUID()
  const textResult = await persistToolResult("original text", textID)
  expect(textResult).toMatchObject({ filepath: getToolResultPath(textID, false), isJson: false })
  expect(await Bun.file(getToolResultPath(textID, false)).text()).toBe("original text")
  expect(await persistToolResult("replayed text", textID)).not.toHaveProperty("error")
  expect(await Bun.file(getToolResultPath(textID, false)).text()).toBe("original text")
  const jsonID = randomUUID()
  const content = [{ type: "text", text: "structured text" } satisfies { type: "text"; text: string }]
  expect(await persistToolResult(content, jsonID)).toMatchObject({
    filepath: getToolResultPath(jsonID, true),
    isJson: true,
  })
  expect(await Bun.file(getToolResultPath(jsonID, true)).json()).toEqual(content)
})

function assistant(id: string | undefined): AssistantMessage {
  return { type: "assistant", uuid: randomUUID(), message: { id, content: [] } }
}

function toolResult(id: string, content: string): UserMessage {
  return {
    type: "user",
    uuid: randomUUID(),
    message: { content: [{ type: "tool_result", tool_use_id: id, content }] },
  }
}

test.each([
  { label: "anonymous fragments", first: undefined, second: undefined, replaced: 1 },
  { label: "missing and empty IDs", first: undefined, second: "", replaced: 0 },
  { label: "same provider ID", first: "same", second: "same", replaced: 1 },
  { label: "distinct provider IDs", first: "first", second: "second", replaced: 0 },
])("tool result budget preserves grouping for $label", async ({ first, second, replaced }) => {
  const firstID = randomUUID()
  const secondID = randomUUID()
  const content = "result".repeat(20_000)
  const messages = [assistant(first), toolResult(firstID, content), assistant(second), toolResult(secondID, content)]
  const state = createContentReplacementState()
  const result = await enforceToolResultBudget(messages, state)
  expect(result.newlyReplaced).toHaveLength(replaced)
  expect(state.seenIds).toEqual(new Set([firstID, secondID]))
  expect(state.replacements.size).toBe(replaced)
  if (replaced) {
    expect(state.replacements.get(firstID)).toStartWith(PERSISTED_OUTPUT_TAG)
    expect(await Bun.file(getToolResultPath(firstID, false)).text()).toBe(content)
  }
  const replay = await enforceToolResultBudget(messages, state)
  expect(replay.newlyReplaced).toEqual([])
  expect(replay.messages).toEqual(result.messages)
  expect(messages[1].message.content).toEqual([{ type: "tool_result", tool_use_id: firstID, content }])
})
