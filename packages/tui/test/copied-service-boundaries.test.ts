import { expect, test } from "bun:test"
import { feature } from "bun:bundle"
import { mkdtemp, rm } from "node:fs/promises"
import { join, resolve, sep } from "node:path"
import {
  checkRecordingAvailability,
  checkVoiceDependencies,
  requestMicrophonePermission,
  startRecording,
  stopRecording,
} from "../src-ccb/services/voice"
import {
  checkStsCallerIdentity,
  clearAwsIniCache,
  isAwsCredentialsProviderError,
  isValidAwsStsOutput,
} from "../src-ccb/utils/aws"
import { requireComputerUseSwift } from "../src-ccb/utils/computerUse/swiftLoader"

test("disabled voice and private Swift services never start device operations", async () => {
  expect(feature("VOICE_MODE") ? true : false).toBe(false)
  expect(feature("CHICAGO_MCP") ? true : false).toBe(false)
  expect(await checkVoiceDependencies()).toEqual({
    available: false,
    missing: ["Voice recording is disabled in Stodex"],
    installCommand: null,
  })
  expect(await checkRecordingAvailability()).toEqual({
    available: false,
    reason: "Voice recording is disabled in Stodex",
  })
  expect(await requestMicrophonePermission()).toBe(false)
  const callbacks: string[] = []
  for (const silenceDetection of [undefined, true, false]) {
    expect(
      await startRecording(
        () => callbacks.push("data"),
        () => callbacks.push("end"),
        { silenceDetection },
      ),
    ).toBe(false)
    stopRecording()
  }
  expect(callbacks).toEqual([])
  expect(requireComputerUseSwift).toThrow("Private Swift computer-use services are disabled in Stodex")
})

test("copied AWS helpers retain parsing and reject official requests without network access", async () => {
  const calls: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      calls.push(request.url)
      return new Response("unexpected request", { status: 500 })
    },
  })
  const previous = process.env.AWS_ENDPOINT_URL_STS
  process.env.AWS_ENDPOINT_URL_STS = `http://127.0.0.1:${server.port}`
  try {
    await expect(checkStsCallerIdentity()).rejects.toThrow("Claude AWS API services are disabled in Stodex")
    await clearAwsIniCache()
    expect(calls).toEqual([])
    expect(isAwsCredentialsProviderError({ name: "CredentialsProviderError" })).toBe(true)
    expect(isAwsCredentialsProviderError(null)).toBe(false)
    expect(
      isValidAwsStsOutput({
        Credentials: { AccessKeyId: "fixture", SecretAccessKey: "fixture", SessionToken: "fixture" },
      }),
    ).toBe(true)
    for (const value of [
      null,
      [],
      {},
      { Credentials: null },
      { Credentials: { AccessKeyId: "", SecretAccessKey: "fixture", SessionToken: "fixture" } },
    ]) {
      expect(isValidAwsStsOutput(value)).toBe(false)
    }
  } finally {
    if (previous === undefined) delete process.env.AWS_ENDPOINT_URL_STS
    else process.env.AWS_ENDPOINT_URL_STS = previous
    await server.stop(true)
  }
})

test.each([
  ["copied-local-vault.ts", "COPIED_LOCAL_VAULT_BOUNDARY_OK"],
  ["copied-mcp-auth.ts", "COPIED_MCP_AUTH_BOUNDARY_OK"],
])(
  "%s preserves the actual service boundary in an isolated profile",
  async (fixture, marker) => {
    const directory = await mkdtemp(join(resolve(import.meta.dir, "../.tmp"), "copied-vault-"))
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures", fixture)], {
      cwd: resolve(import.meta.dir, ".."),
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, CLAUDE_CONFIG_DIR: directory },
    })
    const timeout = setTimeout(() => child.kill(), 40000)
    try {
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      expect({ code, stderr, completed: stdout.includes(marker), outputOnFailure: code === 0 ? "" : stdout }).toEqual({
        code: 0,
        stderr: "",
        completed: true,
        outputOnFailure: "",
      })
      expect(stdout).toContain(marker)
    } finally {
      clearTimeout(timeout)
      if (!resolve(directory).startsWith(resolve(import.meta.dir, "../.tmp") + sep))
        throw new Error("Unexpected fixture directory")
      await rm(directory, { recursive: true, force: true })
    }
  },
  45000,
)
