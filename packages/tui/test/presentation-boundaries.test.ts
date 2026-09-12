import { expect, test } from "bun:test"
import {
  getAnthropicApiKeyWithSource,
  getApiKeyFromApiKeyHelper,
  getAuthTokenSource,
  isAnthropicAuthEnabled,
} from "../src-claude/utils/auth"
import {
  extractSkillName,
  extractToolInputForTelemetry,
  isToolDetailsLoggingEnabled,
  mcpToolDetailsForAnalytics,
} from "../src-claude/services/analytics/metadata"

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
