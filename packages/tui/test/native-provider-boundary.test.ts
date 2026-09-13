import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { resetModelStringsForTestingOnly } from "../src-claude/bootstrap/state"
import { installSettingsRuntimeBoundary } from "../src-claude/stodex/settings-runtime-boundary"
import { clearCACertsCache } from "../src-claude/utils/caCerts"
import {
  applyBedrockRegionPrefix,
  createBedrockRuntimeClient,
  extractModelIdFromArn,
  findFirstMatch,
  getBedrockInferenceProfiles,
  getBedrockRegionPrefix,
  getInferenceProfileBackingModel,
  isFoundationModel,
} from "../src-claude/utils/model/bedrock"
import { ALL_MODEL_CONFIGS } from "../src-claude/utils/model/configs"
import { ensureModelStringsInitialized, getModelStrings } from "../src-claude/utils/model/modelStrings"
import { clearMTLSCache } from "../src-claude/utils/mtls"
import {
  _resetKeepAliveForTesting,
  disableKeepAlive,
  getAddressFamily,
  getAWSClientProxyConfig,
  getNoProxy,
  getProxyFetchOptions,
  getProxyUrl,
  getWebSocketProxyAgent,
  getWebSocketProxyUrl,
  shouldBypassProxy,
} from "../src-claude/utils/proxy"
import "../src-claude/stodex/runtime"

test("legacy Bedrock environment cannot invoke AWS services and local model fallback keeps overrides", async () => {
  const requests: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      requests.push(new URL(request.url).pathname)
      return new Response("Unexpected provider request", { status: 500 })
    },
  })
  const profile = "arn:aws:bedrock:eu-west-1:123:application-inference-profile/fixture"
  const restoreSettings = installSettingsRuntimeBoundary({
    getInitialSettings: () => ({ modelOverrides: { [ALL_MODEL_CONFIGS.sonnet46.firstParty]: profile } }),
    getSettingsFilePathForSource: () => undefined,
    getSettingsForSource: () => ({}),
    getSettingsSourceDescription: () => undefined,
  })
  try {
    await withEnvironment(
      {
        CLAUDE_CODE_USE_BEDROCK: "1",
        ANTHROPIC_BEDROCK_BASE_URL: `http://127.0.0.1:${server.port}`,
        AWS_CONFIG_FILE: join(import.meta.dir, "nonexistent-aws-config"),
        AWS_SHARED_CREDENTIALS_FILE: join(import.meta.dir, "nonexistent-aws-credentials"),
      },
      async () => {
        for (const skipAuth of [undefined, "1"]) {
          await withEnvironment({ CLAUDE_CODE_SKIP_BEDROCK_AUTH: skipAuth }, async () => {
            await expect(getBedrockInferenceProfiles()).rejects.toThrow(
              "Claude Bedrock API services are disabled in Stodex",
            )
            await expect(createBedrockRuntimeClient()).rejects.toThrow(
              "Claude Bedrock API services are disabled in Stodex",
            )
            await expect(getAWSClientProxyConfig()).rejects.toThrow("Claude AWS API services are disabled in Stodex")
            expect(await getInferenceProfileBackingModel(profile)).toBeNull()
            resetModelStringsForTestingOnly()
            await ensureModelStringsInitialized()
            const models = getModelStrings()
            for (const [key, config] of Object.entries(ALL_MODEL_CONFIGS)) {
              expect(Object.entries(models).find(([modelKey]) => modelKey === key)?.[1]).toBe(
                key === "sonnet46" ? profile : config.bedrock,
              )
            }
          })
        }
      },
    )
    expect(requests).toEqual([])
  } finally {
    resetModelStringsForTestingOnly()
    restoreSettings()
    await server.stop(true)
  }
})

test("copied provider helpers and remote token counting share the native unavailable boundary", async () => {
  const bedrock = await import("../src-ccb/utils/model/bedrock")
  const proxy = await import("../src-ccb/utils/proxy")
  const counting = await import("../src-ccb/services/tokenEstimation")
  const nativeCounting = await import("../src-claude/services/tokenEstimation")
  const modelStrings = await import("../src-ccb/utils/model/modelStrings")
  const configs = await import("../src-ccb/utils/model/configs")
  expect(bedrock.getBedrockInferenceProfiles).toBe(getBedrockInferenceProfiles)
  expect(bedrock.createBedrockRuntimeClient).toBe(createBedrockRuntimeClient)
  expect(bedrock.getInferenceProfileBackingModel).toBe(getInferenceProfileBackingModel)
  expect(proxy.getAWSClientProxyConfig).toBe(getAWSClientProxyConfig)
  expect(counting.countTokensWithAPI).toBe(nativeCounting.countTokensWithAPI)
  expect(counting.countMessagesTokensWithAPI).toBe(nativeCounting.countMessagesTokensWithAPI)
  expect(counting.countTokensViaHaikuFallback).toBe(nativeCounting.countTokensViaHaikuFallback)
  const restoreSettings = installSettingsRuntimeBoundary({
    getInitialSettings: () => ({}),
    getSettingsFilePathForSource: () => undefined,
    getSettingsForSource: () => ({}),
    getSettingsSourceDescription: () => undefined,
  })
  try {
    await withEnvironment({ CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_SKIP_BEDROCK_AUTH: "1" }, async () => {
      await expect(bedrock.getBedrockInferenceProfiles()).rejects.toThrow("disabled in Stodex")
      await expect(bedrock.createBedrockRuntimeClient()).rejects.toThrow("disabled in Stodex")
      await expect(proxy.getAWSClientProxyConfig()).rejects.toThrow("disabled in Stodex")
      expect(await bedrock.getInferenceProfileBackingModel("custom-profile")).toBeNull()
      resetModelStringsForTestingOnly()
      await modelStrings.ensureModelStringsInitialized()
      const models = modelStrings.getModelStrings()
      for (const [key, config] of Object.entries(configs.ALL_MODEL_CONFIGS)) {
        expect(Object.entries(models).find(([modelKey]) => modelKey === key)?.[1]).toBe(config.bedrock)
      }
      expect(await counting.countTokensWithAPI("")).toBe(0)
      expect(await counting.countTokensWithAPI("Fixture")).toBeNull()
      expect(await counting.countMessagesTokensWithAPI([{ role: "user", content: "Fixture" }], [])).toBeNull()
      expect(await counting.countTokensViaHaikuFallback([{ role: "user", content: "Fixture" }], [])).toBeNull()
      expect(
        counting.roughTokenCountEstimationForMessages([{ type: "user", message: { content: "Fixture text" } }]),
      ).toBe(3)
      expect(
        bedrock.extractModelIdFromArn("arn:aws:bedrock:us-east-1:123:inference-profile/eu.anthropic.fixture"),
      ).toBe("eu.anthropic.fixture")
      expect(bedrock.applyBedrockRegionPrefix("eu.anthropic.fixture", "us")).toBe("us.anthropic.fixture")
      expect(proxy.getProxyUrl({ https_proxy: "https://proxy.example.test" })).toBe("https://proxy.example.test")
      expect(proxy.shouldBypassProxy("https://sub.example.test", ".example.test")).toBe(true)
    })
  } finally {
    resetModelStringsForTestingOnly()
    restoreSettings()
  }
})

test.each(["us", "eu", "apac", "global"] as const)("Bedrock %s model and ARN parsing remains local", (prefix) => {
  const model = "anthropic.claude-sonnet-4-5-v1:0"
  const id = `${prefix}.${model}`
  const arn = `arn:aws:bedrock:eu-west-1:123:inference-profile/${id}`
  expect(extractModelIdFromArn(arn)).toBe(id)
  expect(getBedrockRegionPrefix(id)).toBe(prefix)
  expect(getBedrockRegionPrefix(arn)).toBe(prefix)
  expect(applyBedrockRegionPrefix(model, prefix)).toBe(id)
  expect(applyBedrockRegionPrefix(`global.${model}`, prefix)).toBe(id)
  expect(applyBedrockRegionPrefix(arn, "eu")).toBe(`arn:aws:bedrock:eu-west-1:123:inference-profile/eu.${model}`)
  expect(isFoundationModel(model)).toBe(true)
  expect(isFoundationModel(id)).toBe(false)
})

test.each(["", "claude-sonnet-4-5", "custom-profile", "arn:aws:bedrock:malformed"])(
  "unknown model identifier %s is preserved without a guessed region",
  (model) => {
    expect(extractModelIdFromArn(model)).toBe(model)
    expect(getBedrockRegionPrefix(model)).toBeUndefined()
    expect(applyBedrockRegionPrefix(model, "us")).toBe(model)
    expect(isFoundationModel(model)).toBe(false)
  },
)

test("foundation and application profile ARNs retain their actual identifiers", () => {
  expect(extractModelIdFromArn("arn:aws:bedrock:us-east-1::foundation-model/anthropic.fixture")).toBe(
    "anthropic.fixture",
  )
  expect(extractModelIdFromArn("arn:aws:bedrock:us-east-1:123:application-inference-profile/fixture")).toBe("fixture")
  expect(findFirstMatch(["eu.anthropic.fixture", "us.anthropic.fixture"], "fixture")).toBe("eu.anthropic.fixture")
  expect(findFirstMatch(["eu.anthropic.fixture"], "missing")).toBeNull()
})

test("ordinary proxy precedence, bypass, and DNS-family handling remain available", () => {
  expect(
    getProxyUrl({
      https_proxy: "https://lower.test",
      HTTPS_PROXY: "https://upper.test",
      HTTP_PROXY: "http://fallback.test",
    }),
  ).toBe("https://lower.test")
  expect(getProxyUrl({ HTTPS_PROXY: "https://upper.test", http_proxy: "http://lower.test" })).toBe("https://upper.test")
  expect(getProxyUrl({ http_proxy: "http://lower.test", HTTP_PROXY: "http://upper.test" })).toBe("http://lower.test")
  expect(getProxyUrl({ HTTP_PROXY: "http://upper.test" })).toBe("http://upper.test")
  expect(getProxyUrl({})).toBeUndefined()
  expect(getNoProxy({ no_proxy: "local.test", NO_PROXY: "other.test" })).toBe("local.test")
  expect(shouldBypassProxy("https://sub.example.test", ".example.test")).toBe(true)
  expect(shouldBypassProxy("https://example.test", ".example.test")).toBe(true)
  expect(shouldBypassProxy("https://notexample.test", ".example.test")).toBe(false)
  expect(shouldBypassProxy("http://127.0.0.1:3000", "127.0.0.1:3000")).toBe(true)
  expect(shouldBypassProxy("http://127.0.0.1:3001", "127.0.0.1:3000")).toBe(false)
  expect(shouldBypassProxy("https://any.test", "*")).toBe(true)
  expect(shouldBypassProxy("invalid URL", ".example.test")).toBe(false)
  expect(getAddressFamily({ family: "IPv4" })).toBe(4)
  expect(getAddressFamily({ family: "IPv6" })).toBe(6)
  expect(getAddressFamily({})).toBe(4)
  expect(getAddressFamily({ family: 0 })).toBe(0)
  expect(() => getAddressFamily({ family: 9 })).toThrow()
})

test("HTTPS proxy still carries mTLS configuration and honors WebSocket bypass", async () => {
  const directory = await mkdtemp(join(import.meta.dir, ".tmp-native-proxy-"))
  const cert = join(directory, "fixture-cert.pem")
  const key = join(directory, "fixture-key.pem")
  await Bun.write(cert, "fixture certificate bytes")
  await Bun.write(key, "fixture key bytes")
  try {
    await withEnvironment(
      {
        https_proxy: "https://proxy.example.test:8443",
        no_proxy: ".bypass.example.test",
        CLAUDE_CODE_CLIENT_CERT: cert,
        CLAUDE_CODE_CLIENT_KEY: key,
        CLAUDE_CODE_CLIENT_KEY_PASSPHRASE: "fixture passphrase",
        NODE_EXTRA_CA_CERTS: undefined,
        NODE_OPTIONS: undefined,
        ANTHROPIC_UNIX_SOCKET: undefined,
      },
      async () => {
        clearMTLSCache()
        clearCACertsCache()
        _resetKeepAliveForTesting()
        const tls = { cert: "fixture certificate bytes", key: "fixture key bytes", passphrase: "fixture passphrase" }
        expect(getProxyFetchOptions()).toEqual({ proxy: "https://proxy.example.test:8443", tls })
        disableKeepAlive()
        expect(getProxyFetchOptions()).toEqual({ proxy: "https://proxy.example.test:8443", tls, keepalive: false })
        expect(getWebSocketProxyUrl("wss://target.example.test")).toBe("https://proxy.example.test:8443")
        expect(getWebSocketProxyUrl("wss://sub.bypass.example.test")).toBeUndefined()
        expect(getWebSocketProxyAgent("wss://sub.bypass.example.test")).toBeUndefined()
        const agent = getWebSocketProxyAgent("wss://target.example.test")
        expect(agent).toBeDefined()
        agent?.destroy()
        await expect(getAWSClientProxyConfig()).rejects.toThrow("Claude AWS API services are disabled in Stodex")
      },
    )
  } finally {
    clearMTLSCache()
    clearCACertsCache()
    _resetKeepAliveForTesting()
    await rm(directory, { recursive: true, force: true })
  }
})

async function withEnvironment(values: Record<string, string | undefined>, run: () => Promise<void>) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]))
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) {
      delete process.env[key]
      continue
    }
    process.env[key] = value
  }
  try {
    await run()
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key]
        continue
      }
      process.env[key] = value
    }
  }
}
