import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  fetchReferralEligibility,
  fetchReferralRedemptions,
  getCachedOrFetchPassesEligibility,
  formatCreditAmount,
} from "../src-claude/services/api/referral"
import {
  buildPluginTelemetryFields,
  buildPluginCommandTelemetryFields,
} from "../src-claude/utils/telemetry/pluginTelemetry"
import { validateSessionRepository } from "../src-claude/utils/teleport"
import { uploadBriefAttachment } from "../src-claude/tools/BriefTool/upload"

test("disabled plugin telemetry does not fabricate identifiers or read plugin metadata", () => {
  expect(buildPluginTelemetryFields("private-plugin", "private-market")).toEqual({})
  expect(
    buildPluginCommandTelemetryFields({
      get pluginManifest(): never {
        throw new Error("Plugin metadata was read")
      },
      get repository(): never {
        throw new Error("Plugin repository was read")
      },
    }),
  ).toEqual({})
})

test("referral boundary remains unavailable and cached eligibility remains absent", async () => {
  await expect(fetchReferralEligibility()).rejects.toThrow("unavailable in Stodex")
  await expect(fetchReferralRedemptions()).rejects.toThrow("unavailable in Stodex")
  expect(await getCachedOrFetchPassesEligibility()).toBeNull()
  expect(formatCreditAmount({ amount_minor_units: 150, currency: "USD" })).toBe("$1.50")
})

test("brief attachments never upload through the unavailable Claude bridge", async () => {
  expect(
    await uploadBriefAttachment("does-not-exist.txt", 10, {
      get replBridgeEnabled(): never {
        throw new Error("Disabled bridge was inspected")
      },
    }),
  ).toBeUndefined()
})

test.each(
  [null, {}, { sources: null }, { sources: [null] }, { sources: [{ type: "git_repository", url: 42 }] }].map(
    (context) => ({ context }),
  ),
)("invalid remote repository metadata is an error: %j", async ({ context }) => {
  expect(await validateSessionRepository({ session_context: context })).toEqual({
    status: "error",
    errorMessage: "Invalid session repository metadata",
  })
})

test("disabled remote persistence preserves local files and stamps undated messages", async () => {
  const directory = await mkdtemp(join(tmpdir(), "stodex-session-boundary-"))
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        "--define",
        'MACRO.VERSION:"1.0.0"',
        "--define",
        'MACRO.VERSION_CHANGELOG:""',
        fileURLToPath(new URL("./fixtures/native-session-storage.ts", import.meta.url)),
      ],
      {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        env: {
          ...process.env,
          CLAUDE_CONFIG_DIR: directory,
          USER_TYPE: "external",
          ENABLE_SESSION_PERSISTENCE: "1",
          TEST_ENABLE_SESSION_PERSISTENCE: "1",
          CLAUDE_CODE_SKIP_PROMPT_HISTORY: "",
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        },
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.timeout(30000),
      },
    )
    const [status, output, error] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect({ status, error }).toEqual({ status: 0, error: "" })
    expect(output).toContain("SESSION_STORAGE_BOUNDARY_OK")
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 35000)
