import assert from "node:assert/strict"
import path from "node:path"
import fs from "node:fs"
import { mkdir, unlink } from "node:fs/promises"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { parse } from "jsonc-parser"
import { Effect, Schema } from "effect"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionHost } from "../../../src/cli/session-host"
import { prepareBenchmarkTemp } from "./headless-environment"

// V2 reads the isolated config file; legacy subagents read the same environment
// configuration. The private file is removed on shutdown and excluded from reports.
export async function startPlanningBenchmarkHost(
  root: string,
  executable: string,
  variant: "high" | "medium",
  relay?: { baseURL: string; sessionID?: SessionSchema.ID },
  roleVariants?: Partial<Record<"worker" | "reviewer", "high" | "medium">>,
  completionPlan?: string,
  inlineContract = false,
  referenceArtifacts = false,
  projectLocalTemp = false,
) {
  const home = path.join(root, "home")
  const workspace = path.join(root, "workspace")
  const configured = parse(await Bun.file("C:/Users/PC/.config/stodex/stodex.jsonc").text()) as {
    models: Array<{ providerName: string; model: string }>
  }
  const selected = configured.models.find(
    (model) => model.providerName.toLowerCase() === "tiaohe" && model.model === "gpt-5.6-luna",
  )
  assert.ok(selected, "Configured tiaohe/gpt-5.6-luna was not found")
  const content = JSON.stringify({
    models: [relay ? { ...selected, baseUrl: relay.baseURL, apiKey: "benchmark-relay" } : selected],
    model: "tiaohe/gpt-5.6-luna",
    autoMemoryEnabled: false,
    autoDreamEnabled: false,
    showRecaps: false,
    ...(roleVariants
      ? {
          agent: Object.fromEntries(
            Object.entries(roleVariants).map(([name, variant]) => [
              name,
              { model: "tiaohe/gpt-5.6-luna", variant },
            ]),
          ),
        }
      : {}),
  })
  const config = path.join(home, "config/stodex.json")
  await mkdir(path.dirname(config), { recursive: true })
  await Bun.write(config, content, { mode: 0o600 })
  const env = {
    ...(projectLocalTemp ? await prepareBenchmarkTemp(workspace) : {}),
    OPENCODE_TEST_HOME: home,
    HOME: home,
    USERPROFILE: home,
    STODEX_DB: path.join(home, "test.db"),
    OPENCODE_DB: path.join(home, "test.db"),
    XDG_CONFIG_HOME: path.join(home, "config"),
    XDG_DATA_HOME: path.join(home, "data"),
    XDG_STATE_HOME: path.join(home, "state"),
    XDG_CACHE_HOME: path.join(home, "cache"),
    STODEX_CONFIG_DIR: path.join(home, "config"),
    OPENCODE_CONFIG_DIR: path.join(home, "config"),
    STODEX_CONFIG_CONTENT: content,
    OPENCODE_CONFIG_CONTENT: content,
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_PURE: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_AUTOCOMPACT: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_AUTH_CONTENT: "{}",
    STODEX_EXPERIMENTAL_WORKER_COMPLETION_PLAN: completionPlan ?? "",
    // Explicit on both sides: never inherit a parent shell's experimental policy.
    STODEX_EXPERIMENTAL_INLINE_TASK_CONTRACT: inlineContract ? "1" : "",
    STODEX_EXPERIMENTAL_REFERENCE_ARTIFACTS: referenceArtifacts ? "1" : "",
    // Historical pinned binaries may still recognize these removed policies.
    STODEX_EXPERIMENTAL_ADAPTIVE_WORKER_EFFORT: "false",
    STODEX_EXPERIMENTAL_ADAPTIVE_REVIEWER_EFFORT: "false",
  }
  const id = relay?.sessionID ?? SessionSchema.ID.create()
  const hosts = SessionHost.manager({ stateDirectory: path.join(home, "hosts"), env })
  const state = path.join(home, "hosts/agent-hosts")
  await mkdir(state, { recursive: true })
  const hostID = randomUUID()
  await SessionHost.write(path.join(state, `${id}.secret`), { hostID, password: randomUUID() + randomUUID() })
  const log = fs.openSync(path.join(state, `${id}.log`), "a")
  const child = spawn(
    path.resolve(executable),
    ["session-host", "--session", id, "--directory", workspace, "--host-id", hostID],
    {
      cwd: workspace,
      windowsHide: true,
      stdio: ["ignore", log, log],
      env: { ...process.env, ...env, STODEX_AGENT_HOST_STATE: path.join(home, "hosts") },
    },
  )
  fs.closeSync(log)
  const failure: { message?: string } = {}
  child.on("error", (error) => {
    failure.message = error.message
  })
  const ready = await (async () => {
    for (let attempt = 0; attempt < 600; attempt++) {
      const host = (await Effect.runPromise(hosts.list())).find((host) => host.sessionID === id)
      if (host) return host
      if (failure.message) throw new Error(failure.message)
      if (child.exitCode !== null) throw new Error(`Pinned host exited: ${child.exitCode}`)
      await Bun.sleep(100)
    }
    child.kill()
    throw new Error("Pinned host did not become ready")
  })().catch(async (error) => {
    child.kill()
    await unlink(config)
    throw error
  })
  const request = async (route: string, body?: unknown): Promise<unknown> => {
    const response = await fetch(ready.url + route, {
      method: body === undefined ? "GET" : "POST",
      headers: { ...ready.headers, "Content-Type": "application/json", "x-opencode-directory": workspace },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok) throw new Error(`HTTP ${response.status} ${route}: ${(await response.text()).slice(0, 500)}`)
    return response.status === 204 ? undefined : response.json()
  }
  const stop = async () => {
    try {
      await Effect.runPromise(hosts.stop(id))
      return (await Effect.runPromise(hosts.list())).length
    } finally {
      if (await Bun.file(config).exists()) await unlink(config)
    }
  }
  try {
    // The pinned v4 /api/model response fails serialization on an undefined
    // compatibility property. Check provider loading here; an actual separate
    // model probe must establish model/effort execution before a timed trial.
    const providers = Schema.decodeUnknownSync(
      Schema.Struct({
        data: Schema.Array(
          Schema.Struct({
            id: Schema.String,
          }),
        ),
      }),
    )(await request("/api/provider"))
    assert.ok(
      providers.data.some((provider) => provider.id === "tiaohe"),
      "V2 must load the configured provider",
    )
    await request("/api/session", {
      id,
      agent: "general",
      model: { providerID: "tiaohe", id: "gpt-5.6-luna", variant },
      location: { directory: workspace },
    })
    await request(`/api/session/${id}/runtime/open`, {})
    return {
      id,
      request,
      stop,
      executable: path.resolve(executable),
      executableSHA256: new Bun.CryptoHasher("sha256").update(await Bun.file(executable).arrayBuffer()).digest("hex"),
    }
  } catch (error) {
    await stop().catch(() => child.kill())
    throw error
  }
}
