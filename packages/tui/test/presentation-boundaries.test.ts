import { expect, test } from "bun:test"
import { isReplBridgeActive } from "../src-claude/bootstrap/state"
import { cleanupAgentTracking, resetPromptCacheBreakDetection } from "../src-claude/services/api/promptCacheBreakDetection"
import { logOTelEvent, redactIfDisabled } from "../src-claude/utils/telemetry/events"
import {
  getAnthropicApiKeyWithSource,
  getApiKeyFromApiKeyHelper,
  getAuthTokenSource,
  isAnthropicAuthEnabled,
  getClaudeAIOAuthTokens,
  getClaudeAIOAuthTokensAsync,
  getOauthAccountInfo,
  getAccountInformation,
  getSubscriptionType,
  getRateLimitTier,
  refreshAndGetAwsCredentials,
  saveOAuthTokensIfNeeded,
  validateForceLoginOrg,
  handleOAuth401Error,
  checkAndRefreshOAuthTokenIfNeeded,
} from "../src-claude/utils/auth"
import { OAuthService } from "../src-claude/services/oauth"
import { installOAuthTokens } from "../src-claude/stodex/oauth"
import { getAnthropicClient } from "../src-claude/services/api/client"
import {
  extractSkillName,
  extractToolInputForTelemetry,
  isToolDetailsLoggingEnabled,
  mcpToolDetailsForAnalytics,
} from "../src-claude/services/analytics/metadata"
import {
  queryHaiku,
  queryModelWithStreaming,
  queryModelWithoutStreaming,
  queryWithModel,
} from "../src-claude/services/api/claude"

test("presentation auth reports absent credentials in the shape consumed by status notices", async () => {
  expect(isAnthropicAuthEnabled()).toBe(false)
  expect(getAuthTokenSource()).toEqual({ source: "none", hasToken: false })
  expect(getAnthropicApiKeyWithSource()).toEqual({ key: null, source: "none" })
  expect(getAnthropicApiKeyWithSource({
    get skipRetrievingKeyFromApiKeyHelper(): boolean {
      throw new Error("Presentation must not inspect credential helper options")
    },
  })).toEqual({ key: null, source: "none" })
  expect(await getApiKeyFromApiKeyHelper(false)).toBeNull()
  expect(await getApiKeyFromApiKeyHelper(true)).toBeNull()
  expect(getClaudeAIOAuthTokens()).toBeNull()
  expect(await getClaudeAIOAuthTokensAsync()).toBeNull()
  expect(getOauthAccountInfo()).toBeUndefined()
  expect(getAccountInformation()).toBeUndefined()
  expect(getSubscriptionType()).toBeNull()
  expect(getRateLimitTier()).toBeNull()
  expect(await refreshAndGetAwsCredentials()).toBeNull()
  expect(await handleOAuth401Error("rejected-token")).toBe(false)
  expect(await checkAndRefreshOAuthTokenIfNeeded(1, true)).toBe(false)
})

test("disabled OAuth returns explicit failure without reading tokens or starting login", async () => {
  const message = "Anthropic OAuth is not available in Stodex"
  const tokens = {
    get accessToken(): never { throw new Error("Must not read tokens") },
    get refreshToken(): never { throw new Error("Must not read tokens") },
    get expiresAt(): never { throw new Error("Must not read tokens") },
    get scopes(): never { throw new Error("Must not read tokens") },
    get subscriptionType(): never { throw new Error("Must not read tokens") },
    get rateLimitTier(): never { throw new Error("Must not read tokens") },
  }
  expect(saveOAuthTokensIfNeeded(tokens)).toEqual({ success: false, warning: message })
  expect(await validateForceLoginOrg()).toEqual({ valid: false, message })
  const service = new OAuthService()
  await expect(service.startOAuthFlow(async () => {
    throw new Error("Must not start login")
  }, {
    get loginWithClaudeAi(): never { throw new Error("Must not inspect login options") },
  })).rejects.toThrow(message)
  await expect(installOAuthTokens(tokens)).rejects.toThrow(message)
  service.cleanup()
  expect(getClaudeAIOAuthTokens()).toBeNull()
})

test("presentation telemetry stays disabled and never reads or serializes tool inputs", () => {
  const input = {
    get skill(): string {
      throw new Error("Presentation must not inspect tool input")
    },
    toJSON() {
      throw new Error("Presentation must not serialize tool input")
    },
  }
  expect(isToolDetailsLoggingEnabled()).toBe(false)
  expect(extractToolInputForTelemetry(input)).toBeUndefined()
  expect(extractSkillName("Skill", input)).toBeUndefined()
  expect(mcpToolDetailsForAnalytics("mcp__private__tool", "http", "https://private.example")).toEqual({})
})

test("disabled telemetry supports prompt and Agent cleanup callers without enabling the bridge", async () => {
  expect(isReplBridgeActive()).toBe(false)
  expect(redactIfDisabled("private prompt content")).toBe("<REDACTED>")
  await expect(logOTelEvent("prompt", {
    get content(): never { throw new Error("Disabled telemetry must not read prompt content") },
  })).resolves.toBeUndefined()
  expect(cleanupAgentTracking("research")).toBeUndefined()
  expect(resetPromptCacheBreakDetection()).toBeUndefined()
})

test("copied provider calls still fail locally before reading request options", async () => {
  const options = {
    get messages(): never {
      throw new Error("Presentation must not read provider requests")
    },
  }
  const error = "Claude official API services are disabled in Stodex"
  await expect(getAnthropicClient(options)).rejects.toThrow(error)
  await expect(queryHaiku(options)).rejects.toThrow(error)
  await expect(queryModelWithoutStreaming(options)).rejects.toThrow(error)
  await expect(queryWithModel(options)).rejects.toThrow(error)
  await expect(queryModelWithStreaming(options).next()).rejects.toThrow(error)
})
