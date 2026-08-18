import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { instances, KeybindingSetup, parseBindings, renderSync, ThemeProvider } from "@anthropic/ink"
import type { GlobalEvent } from "@opencode-ai/sdk/v2"
import chalk from "chalk"
import React from "react"
import stripAnsi from "strip-ansi"
import type { Frame } from "../../ink/src/core/frame.js"
import { cellAt } from "../../ink/src/core/screen.js"
import { TuiApp } from "../src-ink/app"
import { TuiConfig } from "../src-ink/config"
import { AppStateProvider, useAppState } from "../src-ink/state"
import type { AppState } from "../src-ink/state"
import type { PermissionMode } from "../src-ink/permission-mode"
import type { TuiInput } from "../src-ink/types"

async function waitFor(check: () => boolean, timeoutMs = 4000) {
  for (let waited = 0; waited < timeoutMs; waited += 100) {
    if (check()) return
    await Bun.sleep(100)
  }
  throw new Error(`Timed out after ${timeoutMs}ms`)
}

test("the real app tree renders the full-width CCB status line and inline slash suggestions", async () => {
  const harness = renderTestApp()
  try {
    await waitFor(() => text(harness.chunks).includes("manualmodeon"))
    expect(harness.chunks.join("")).not.toContain("\u001b[?1049h")
    const initial = text(harness.chunks)
    expect(initial).not.toContain("Main·")
    expect(initial).toContain("manualmodeon(shift+tabtocycle)")
    expect(initial).not.toContain("Tabtocycleagent")
    expect(initial).not.toContain("Ctrl+Mtomodels")
    expect(initial).not.toContain("Ctrl+Stosessions")
    expect(initial).toContain("Ctrl+Otodetails")
    expect(initial).toContain("/help")
    expect(initial).toContain("░░░░░░░░░░0%")
    expect(
      frontScreen(harness)
        .split("\n")
        .find((line) => line.includes("░░░░░░░░░░ 0%"))
        ?.endsWith("░░░░░░░░░░ 0%"),
    ).toBe(true)

    harness.stdout.columns = 180
    expect(harness.stdout.emit("resize")).toBe(true)
    await waitFor(() => {
      const resizedProgressLine = frontScreen(harness)
        .split("\n")
        .findLast((line) => line.includes("░░░░░░░░░░ 0%"))
      return (
        resizedProgressLine?.indexOf("░░░░░░░░░░ 0%") === 167 &&
        resizedProgressLine.endsWith("░░░░░░░░░░ 0%")
      )
    })
    expect(harness.chunks.join("")).not.toContain("\u001b[?1049h")

    const beforeSuggestions = harness.chunks.length
    harness.stdin.write("/")
    await waitFor(() => text(harness.chunks.slice(beforeSuggestions)).includes("/new"))
    const slash = text(harness.chunks.slice(beforeSuggestions))
    expect(slash).toContain("/new")
    expect(slash).not.toContain("Searchcommands")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("shift+tab cycles through all four CCB permission mode footers", async () => {
  const harness = renderTestApp({ trackPermissionMode: true })
  try {
    await waitFor(() => text(harness.chunks).includes("manualmodeon"))

    harness.stdin.write("\u001b[Z")
    await waitFor(() => harness.permissionMode() === "acceptEdits")

    harness.stdin.write("\u001b[Z")
    await waitFor(() => harness.permissionMode() === "plan")

    harness.stdin.write("\u001b[Z")
    await waitFor(() => harness.permissionMode() === "auto")

    harness.stdin.write("\u001b[Z")
    await waitFor(() => harness.permissionMode() === "default")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("the effort slash command opens the model effort selector", async () => {
  const harness = renderTestApp()
  try {
    await waitFor(() => text(harness.chunks).includes("manualmodeon"))
    for (const character of "/effort") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitFor(() => text(harness.chunks).includes("Seteffortlevel"))

    const output = text(harness.chunks)
    expect(output).toContain("Seteffortlevel")
    expect(output).toContain("Default")
    expect(output).not.toContain("Searcheffort")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("the connect command stores an API key, reloads providers, and opens the CCB model picker", async () => {
  const requests: Array<{ path: string; method: string; body?: unknown }> = []
  let connected = false
  const provider = testProvider("test", "Test Provider", "test-model", "Test Model")
  const harness = renderTestApp({
    trackState: true,
    fetch: async (request) => {
      const value = request instanceof Request ? request : new Request(request)
      const url = new URL(value.url)
      const content = value.method === "GET" || value.method === "HEAD" ? "" : await value.clone().text()
      const body = content ? JSON.parse(content) : undefined
      requests.push({ path: url.pathname, method: value.method, body })
      if (url.pathname === "/config/providers") {
        return Response.json({ providers: connected ? [provider] : [], default: {} })
      }
      if (url.pathname === "/provider") {
        return Response.json({ all: [provider], connected: [], default: {} })
      }
      if (url.pathname === "/provider/auth") {
        return Response.json({
          test: [
            {
              type: "api",
              label: "API key",
              prompts: [{ type: "text", key: "region", message: "Provider region", placeholder: "us-east" }],
            },
            { type: "oauth", label: "Provider account" },
          ],
        })
      }
      if (url.pathname === "/experimental/console") {
        return Response.json({ consoleManagedProviders: [], switchableOrgCount: 0 })
      }
      if (url.pathname === "/auth/test") {
        connected = true
        return Response.json(true)
      }
      if (url.pathname === "/instance/dispose") return Response.json(true)
      return Response.json([])
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("manualmodeon"))
    for (const character of "/connect") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Connectaprovider") && frame.includes("TestProvider"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Selectauthmethod") && frame.includes("Provideraccount"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Providerregion"))
    for (const character of "us-east") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("APIkey"))
    for (const character of "secret-key") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Selectmodel") && frame.includes("TestModel"))

    expect(requests.find((item) => item.path === "/auth/test")?.body).toEqual({
      type: "api",
      key: "secret-key",
      metadata: { region: "us-east" },
    })
    expect(requests.some((item) => item.path === "/instance/dispose" && item.method === "POST")).toBe(true)

    harness.stdin.write("\r")
    await waitFor(() => harness.appState()?.modelID === "test/test-model")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("the connect command preserves OpenCode auth prompts and OAuth code callback", async () => {
  const requests: Array<{ path: string; body?: unknown }> = []
  let connected = false
  const provider = testProvider("github-copilot", "GitHub Copilot", "copilot-model", "Copilot Model")
  const harness = renderTestApp({
    fetch: async (request) => {
      const value = request instanceof Request ? request : new Request(request)
      const url = new URL(value.url)
      const content = value.method === "GET" || value.method === "HEAD" ? "" : await value.clone().text()
      const body = content ? JSON.parse(content) : undefined
      requests.push({ path: url.pathname, body })
      if (url.pathname === "/config/providers") {
        return Response.json({ providers: connected ? [provider] : [], default: {} })
      }
      if (url.pathname === "/provider") {
        return Response.json({ all: [provider], connected: [], default: {} })
      }
      if (url.pathname === "/provider/auth") {
        return Response.json({
          "github-copilot": [
            {
              type: "oauth",
              label: "Sign in with GitHub",
              prompts: [
                {
                  type: "select",
                  key: "account",
                  message: "Account type",
                  options: [{ label: "Personal", value: "personal", hint: "GitHub.com" }],
                },
                {
                  type: "text",
                  key: "host",
                  message: "GitHub hostname",
                  placeholder: "github.example.com",
                  when: { key: "account", op: "eq", value: "personal" },
                },
                {
                  type: "text",
                  key: "enterprise",
                  message: "Enterprise slug",
                  when: { key: "account", op: "eq", value: "enterprise" },
                },
              ],
            },
          ],
        })
      }
      if (url.pathname === "/experimental/console") {
        return Response.json({ consoleManagedProviders: [], switchableOrgCount: 0 })
      }
      if (url.pathname === "/provider/github-copilot/oauth/authorize") {
        return Response.json({
          url: "https://github.example/authorize",
          method: "code",
          instructions: "Authorize in GitHub, then paste the code.",
        })
      }
      if (url.pathname === "/provider/github-copilot/oauth/callback") {
        connected = true
        return Response.json(true)
      }
      if (url.pathname === "/instance/dispose") return Response.json(true)
      return Response.json([])
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("manualmodeon"))
    for (const character of "/connect") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Connectaprovider"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Accounttype") && frame.includes("Personal"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("GitHubhostname"))
    for (const character of "github.example.com") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitForFrame(
      harness,
      (frame) => frame.includes("Authorizationcode") && frame.includes("https://github.example/authorize"),
    )

    expect(requests.find((item) => item.path.endsWith("/oauth/authorize"))?.body).toEqual({
      method: 0,
      inputs: { account: "personal", host: "github.example.com" },
    })

    for (const character of "CODE-1234") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Selectmodel") && frame.includes("CopilotModel"))
    expect(requests.find((item) => item.path.endsWith("/oauth/callback"))?.body).toEqual({
      method: 0,
      code: "CODE-1234",
    })
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("the connect command keeps OpenCode custom provider credential behavior", async () => {
  const requests: Array<{ path: string; body?: unknown }> = []
  const harness = renderTestApp({
    fetch: async (request) => {
      const value = request instanceof Request ? request : new Request(request)
      const url = new URL(value.url)
      const content = value.method === "GET" || value.method === "HEAD" ? "" : await value.clone().text()
      requests.push({ path: url.pathname, body: content ? JSON.parse(content) : undefined })
      if (url.pathname === "/config/providers") return Response.json({ providers: [], default: {} })
      if (url.pathname === "/provider") return Response.json({ all: [], connected: [], default: {} })
      if (url.pathname === "/provider/auth") return Response.json({})
      if (url.pathname === "/experimental/console") {
        return Response.json({ consoleManagedProviders: [], switchableOrgCount: 0 })
      }
      if (url.pathname === "/auth/custom-provider") return Response.json(true)
      if (url.pathname === "/instance/dispose") return Response.json(true)
      return Response.json([])
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("manualmodeon"))
    for (const character of "/connect") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Connectaprovider") && frame.includes("Other"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Providerid"))
    for (const character of "@ai-sdk/custom-provider") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("APIkey"))
    for (const character of "custom-secret") harness.stdin.write(character)
    harness.stdin.write("\r")
    await waitForFrame(
      harness,
      (frame) => frame.includes("Credentialsaved") && frame.includes("Configureitinopencode.jsontouseit"),
    )
    expect(requests.find((item) => item.path === "/auth/custom-provider")?.body).toEqual({
      type: "api",
      key: "custom-secret",
    })
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("the connect command waits for OpenCode automatic OAuth callback before reloading models", async () => {
  let connected = false
  let finishCallback: (() => void) | undefined
  const callback = new Promise<Response>((resolve) => {
    finishCallback = () => resolve(Response.json(true))
  })
  const requests: string[] = []
  const provider = testProvider("openai", "OpenAI", "gpt-test", "GPT Test")
  const harness = renderTestApp({
    fetch: async (request) => {
      const value = request instanceof Request ? request : new Request(request)
      const url = new URL(value.url)
      requests.push(url.pathname)
      if (url.pathname === "/config/providers") {
        return Response.json({ providers: connected ? [provider] : [], default: {} })
      }
      if (url.pathname === "/provider") {
        return Response.json({ all: [provider], connected: [], default: {} })
      }
      if (url.pathname === "/provider/auth") {
        return Response.json({ openai: [{ type: "oauth", label: "ChatGPT Plus/Pro" }] })
      }
      if (url.pathname === "/experimental/console") {
        return Response.json({ consoleManagedProviders: [], switchableOrgCount: 0 })
      }
      if (url.pathname === "/provider/openai/oauth/authorize") {
        return Response.json({
          url: "https://openai.example/device",
          method: "auto",
          instructions: "Enter code ABCD-EFGH in your browser.",
        })
      }
      if (url.pathname === "/provider/openai/oauth/callback") {
        connected = true
        return callback
      }
      if (url.pathname === "/instance/dispose") return Response.json(true)
      return Response.json([])
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("manualmodeon"))
    for (const character of "/connect") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Connectaprovider") && frame.includes("OpenAI"))
    harness.stdin.write("\r")
    await waitForFrame(
      harness,
      (frame) => frame.includes("Waitingforauthorization") && frame.includes("https://openai.example/device"),
    )
    expect(requests).toContain("/provider/openai/oauth/callback")
    expect(requests).not.toContain("/instance/dispose")

    finishCallback?.()
    await waitForFrame(harness, (frame) => frame.includes("Selectmodel") && frame.includes("GPTTest"))
    expect(requests).toContain("/instance/dispose")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("the selected effort survives repeated panel and session navigation", async () => {
  const current = {
    ...session("effort-session", "Effort session"),
    agent: "general",
    model: { providerID: "test", id: "model" },
  }
  const requested: string[] = []
  const harness = renderTestApp({
    args: { sessionID: current.id },
    fetch: (request) => {
      const url = new URL(request instanceof Request ? request.url : request.toString())
      requested.push(url.pathname)
      if (url.pathname === "/config/providers") {
        return Promise.resolve(
          Response.json({
            providers: [
              {
                id: "test",
                name: "Test provider",
                source: "custom",
                env: [],
                options: {},
                models: {
                  model: {
                    id: "model",
                    providerID: "test",
                    name: "DeepSeek V4 Flash (New)",
                    limit: { context: 128_000, output: 8_192 },
                    variants: { max: {} },
                  },
                },
              },
            ],
            default: {},
          }),
        )
      }
      if (url.pathname === "/agent") {
        return Promise.resolve(Response.json([agent("general", "all", true, "General-purpose agent")]))
      }
      if (url.pathname === "/session") return Promise.resolve(Response.json([current]))
      if (url.pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (url.pathname === `/session/${current.id}/message` || url.pathname === `/session/${current.id}/todo`) {
        return Promise.resolve(Response.json([]))
      }
      if (url.pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (url.pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("DeepSeekV4Flash(New)"))
    for (const character of "/effort") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitFor(() => text(harness.chunks).includes("Seteffortlevel"))
    harness.stdin.write("\u001b[B")
    await Bun.sleep(50)
    const selectedAt = harness.chunks.length
    harness.stdin.write("\r")
    await waitFor(() => text(harness.chunks.slice(selectedAt)).includes("DeepSeekV4Flash(New)·max"))

    for (const command of ["/workflow", "/agents"]) {
      for (const character of command) {
        harness.stdin.write(character)
        await Bun.sleep(10)
      }
      harness.stdin.write("\r")
      await Bun.sleep(100)
      harness.stdin.write("\u001b")
      await Bun.sleep(100)
    }

    for (const character of "/sessions") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitFor(() => text(harness.chunks).includes("Resumesession"))
    const sessionFrame = await currentScreen(harness)
    expect(
      sessionFrame
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => /^[▔─]+$/.test(line)),
    ).toEqual(["─".repeat(100)])
    const reopenedAt = harness.chunks.length
    harness.stdin.write("\r")
    await waitFor(() => text(harness.chunks.slice(reopenedAt)).includes("DeepSeekV4Flash(New)·max"))
    expect(requested.filter((path) => path === `/session/${current.id}/message`)).toHaveLength(1)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("switching models clears an effort variant the target model does not support", async () => {
  const current = {
    ...session("effort-switch", "Effort switch"),
    agent: "general",
    model: { providerID: "test", id: "reasoning" },
  }
  const harness = renderTestApp({
    args: { sessionID: current.id },
    trackState: true,
    fetch: (request) => {
      const url = new URL(request instanceof Request ? request.url : request.toString())
      if (url.pathname === "/config/providers") {
        return Promise.resolve(Response.json({
          providers: [{
            id: "test",
            name: "Test provider",
            source: "custom",
            env: [],
            options: {},
            models: {
              reasoning: {
                id: "reasoning",
                providerID: "test",
                name: "Reasoning model",
                limit: { context: 128_000, output: 8_192 },
                variants: { max: {} },
              },
              plain: {
                id: "plain",
                providerID: "test",
                name: "Plain model",
                limit: { context: 128_000, output: 8_192 },
              },
            },
          }],
          default: {},
        }))
      }
      if (url.pathname === "/agent") {
        return Promise.resolve(Response.json([agent("general", "all", true, "General-purpose agent")]))
      }
      if (url.pathname === "/session") return Promise.resolve(Response.json([current]))
      if (url.pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (url.pathname === `/session/${current.id}/message` || url.pathname === `/session/${current.id}/todo`) {
        return Promise.resolve(Response.json([]))
      }
      if (url.pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (url.pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() =>
      harness.appState()?.sessionID === current.id &&
      harness.appState()?.models.some((model) => model.providerID === "test" && model.modelID === "reasoning") === true
    )
    for (const character of "/effort") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Seteffortlevel"))
    harness.stdin.write("\u001b[B")
    await Bun.sleep(50)
    harness.stdin.write("\r")
    await waitFor(() => harness.appState()?.variant === "max")

    for (const character of "/models") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Selectmodel"))
    harness.stdin.write("\u001b[B")
    await Bun.sleep(50)
    harness.stdin.write("\r")
    await waitFor(() => harness.appState()?.modelID === "test/plain")

    expect(harness.appState()?.variant).toBeUndefined()
    expect(await currentFrame(harness)).toContain("Plainmodel")
    expect(await currentFrame(harness)).not.toContain("Plainmodel·max")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("the memory panel responds to Escape and Enter on its CCB controls", async () => {
  const updates: unknown[] = []
  const harness = renderTestApp({
    keybindings: true,
    fetch: async (request) => {
      const value = request instanceof Request ? request : new Request(request)
      const pathname = new URL(value.url).pathname
      if (pathname === "/config/providers") return Response.json({ providers: [], default: {} })
      if (pathname === "/agent") return Response.json([])
      if (pathname === "/session" || pathname === "/permission" || pathname === "/question") {
        return Response.json([])
      }
      if (pathname === "/session/status") return Response.json({})
      if (pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
      if (pathname === "/path") {
        return Response.json({
          home: "C:\\Users\\PC",
          state: "C:\\Users\\PC\\.local\\state\\stodex",
          config: "C:\\Users\\PC\\.config\\stodex",
          worktree: "D:\\techCode",
          directory: "D:\\techCode",
        })
      }
      if (pathname === "/project/current") {
        return Response.json({ id: "project", worktree: "D:\\techCode", vcs: "git", time: { created: 1 } })
      }
      if (pathname === "/global/config" && value.method === "PATCH") {
        updates.push(await value.clone().json())
        return Response.json({})
      }
      if (pathname === "/global/config" || pathname === "/config") {
        return Response.json({ autoMemoryEnabled: true, autoDreamEnabled: true })
      }
      return Response.json([])
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("manualmodeon"))
    for (const character of "/memory") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Auto-memory:on"))
    harness.stdin.write("\u001b")
    await waitFor(() => !text([frontScreen(harness)]).includes("Auto-memory:on"))

    for (const character of "/memory") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Auto-memory:on"))
    harness.stdin.write("\u001b[A")
    await Bun.sleep(50)
    harness.stdin.write("\u001b[A")
    await Bun.sleep(50)
    harness.stdin.write("\r")
    await waitFor(() => updates.length === 1)

    expect(updates).toEqual([{ autoMemoryEnabled: false }])
    expect(await currentFrame(harness)).toContain("Auto-memory:off")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
}, 15_000)

test("the agents command opens the CCB manager without legacy primary categories", async () => {
  const harness = renderTestApp({ fetch: agentsFetch() })
  try {
    await waitFor(() => text(harness.chunks).includes("manualmodeon"))
    for (const character of "/agents") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitFor(() => text(harness.chunks).includes("Createnewagent"))

    const list = text(harness.chunks)
    expect(list).toContain("Agents")
    expect(list).toContain("Noagentsfound")
    expect(list).toContain("Built-inagents(alwaysavailable·Entertoeditmodel)")
    expect(list).toContain("general-purpose")
    expect(list).toContain("DeepSeekV4Flash(New)(inherit)")
    expect(list).not.toContain("Selectagent")
    expect(list).not.toContain("Searchagents")
    expect(list).not.toContain("Stodex主代理")
    expect(list).not.toContain("直接执行角色")
    const builtInNames = ["general-purpose", "compact", "terminalTitleGenerator", "summaryGenerator", "Explore", "Plan"]
    const builtInPositions = builtInNames.map((name) => list.indexOf(name))
    expect(builtInPositions.every((position) => position >= 0)).toBe(true)
    expect(builtInPositions).toEqual(builtInPositions.toSorted((left, right) => left - right))
    harness.stdin.write("\u001b[B")
    await Bun.sleep(100)
    harness.stdin.write("\r")
    const menu = await waitForFrame(harness, (frame) => frame.includes("Currentmodel:DeepSeekV4Flash(New)(inherit)"))
    expect(menu).toContain("EditModel")
    expect(menu).toContain("ViewDefinition")
    expect(menu).toContain("Back")

    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("Createnewagent"))
    for (let index = 0; index < 7; index++) {
      harness.stdin.write("\u001b[B")
      await Bun.sleep(20)
    }
    const staticList = await currentFrame(harness)
    expect(staticList).toContain("StaticWorkflowagents(Staticonly·Entertoeditmodel)")
    const staticNames = ["intake", "architect", "scheduler", "worker", "reviewer"]
    const staticPositions = staticNames.map((name) => staticList.indexOf(name))
    expect(staticPositions.every((position) => position >= 0)).toBe(true)
    expect(staticPositions).toEqual(staticPositions.toSorted((left, right) => left - right))
    for (let index = 0; index < 5; index++) {
      harness.stdin.write("\u001b[B")
      await Bun.sleep(20)
    }
    expect(await currentFrame(harness)).toContain("❯Createnewagent")
    const closeAt = harness.chunks.length
    harness.stdin.write("\u001b")
    await waitFor(() => text(harness.chunks.slice(closeAt)).includes("/helptocommands"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("an agent model override is persisted through the current-directory config", async () => {
  const updates: unknown[] = []
  const harness = renderTestApp({ fetch: agentsFetch(updates) })
  try {
    await waitFor(() => text(harness.chunks).includes("manualmodeon"))
    for (const character of "/agents") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Createnewagent"))
    harness.stdin.write("\u001b[B")
    await waitForFrame(harness, (frame) => frame.includes("❯general-purpose"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("EditModel"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Inheritcurrentmodel"))
    harness.stdin.write("\u001b[B")
    await Bun.sleep(100)
    harness.stdin.write("\r")
    await waitFor(() => updates.length === 1)
    expect(updates[0]).toEqual({ agent: { general: { model: "test/model" } } })
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("create new agent writes a usable project subagent definition", async () => {
  const updates: unknown[] = []
  const harness = renderTestApp({ fetch: agentsFetch(updates) })
  const type = async (value: string) => {
    for (const character of value) {
      harness.stdin.write(character)
      await Bun.sleep(8)
    }
  }
  try {
    await waitFor(() => text(harness.chunks).includes("manualmodeon"))
    await type("/agents")
    harness.stdin.write("\r")
    await waitFor(() => text(harness.chunks).includes("Createnewagent"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Agentname"))
    await type("code-reviewer")
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("WhenshouldStodexusethisagent?"))
    await type("Reviews code changes")
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Systemprompt"))
    await type("Review code and report concrete findings.")
    harness.stdin.write("\r")
    await waitFor(() => text(harness.chunks).includes("Inheritcurrentmodel"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Configureagentmemory"))
    harness.stdin.write("\r")
    await waitFor(() => updates.length === 1)
    expect(updates[0]).toEqual({
      agent: {
        "code-reviewer": {
          description: "Reviews code changes",
          prompt: "Review code and report concrete findings.",
          mode: "subagent",
          memory: "project",
        },
      },
    })
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("the workflow slash command opens the unified panel and child transcript", async () => {
  const chalkLevel = chalk.level
  chalk.level = 1
  const requested: string[] = []
  const now = Date.now()
  const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "0"
  const harness = renderTestApp({
    rows: 18,
    fetch: (request) => {
      const url = new URL(request instanceof Request ? request.url : request.toString())
      requested.push(url.pathname)
      if (url.pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(
          Response.json({
            named: ["review-code"],
            runs: [
              {
                runId: "wfr_abcd",
                workflowName: "review-code",
                status: "running",
                phases: [{ title: "Scan", status: "done" }],
                declaredPhases: ["Scan"],
                currentPhase: null,
                agents: [
                  {
                    id: 1,
                    label: "scan:source",
                    phase: "Scan",
                    status: "done",
                    resultKind: "ok",
                    model: "test/model",
                    tokenCount: 1200,
                    toolCount: 2,
                    sessionId: "agent-session",
                  },
                  {
                    id: 2,
                    label: "verify:result",
                    phase: "Verify",
                    status: "done",
                    resultKind: "ok",
                    agentType: "general",
                    tokenCount: 300,
                    toolCount: 1,
                  },
                  ...Array.from({ length: 6 }, (_, index) => ({
                    id: index + 3,
                    label: `queued:${index + 3}`,
                    phase: "Verify",
                    status: "done",
                    resultKind: "ok",
                    agentType: "general",
                    tokenCount: 0,
                    toolCount: 0,
                  })),
                ],
                agentCount: 8,
                startedAt: now - 2000,
                updatedAt: now,
              },
            ],
          }),
        )
      }
      if (url.pathname === "/session/agent-session/message") {
        return Promise.resolve(
          Response.json([
            {
              info: {
                id: "msg-agent",
                sessionID: "agent-session",
                role: "assistant",
                parentID: "msg-user",
                providerID: "test",
                modelID: "model",
                mode: "general",
                agent: "general",
                path: { cwd: "D:\\techCode", root: "D:\\techCode" },
                cost: 0,
                tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
                time: { created: now, completed: now },
              },
              parts: [
                {
                  id: "part-agent",
                  sessionID: "agent-session",
                  messageID: "msg-agent",
                  type: "text",
                  text: [
                    "AGENT_DETAIL_TRANSCRIPT",
                    ...Array.from({ length: 40 }, (_, index) => `summary-segment-${index + 1}`),
                  ].join(" "),
                },
              ],
            },
          ]),
        )
      }
      if (url.pathname === "/find/file") return Promise.resolve(Response.json([]))
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    for (const character of "/workflow") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitFor(() => text(harness.chunks).includes("1.5ktok")).catch((error) => {
      throw new Error(`${error}\nrequests: ${requested.join(", ")}\noutput: ${text(harness.chunks).slice(-2000)}`)
    })

    const panel = text(harness.chunks)
    expect(panel).toContain("1.5ktok")
    expect(panel).toContain("Dynamic·model-generatedworkflow")
    expect(panel).toContain("Enteropen")
    expect(requested).toContain("/experimental/dynamic-workflow/state")

    const detailOpenedAt = harness.chunks.length
    harness.stdin.write("\r")
    await waitFor(() => text(harness.chunks).includes("Task"))
    expect(harness.chunks.slice(detailOpenedAt).join("")).toContain("\u001b[?1049h")

    const detailTop = await waitForFrame(harness, (frame) => frame.includes("↓more"))
    instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
    await Bun.sleep(20)
    expect(detailTop).toContain("scan:source")
    expect(detailTop).toContain("Agents/Phases")
    const selectSecondAt = harness.chunks.length
    harness.stdin.write("\u001b[B")
    await waitFor(() => text(harness.chunks.slice(selectSecondAt)).includes("verify:result"))
    await Bun.sleep(50)
    expect(stripAnsi(harness.chunks.slice(selectSecondAt).join(""))).toContain("scan:source")
    expectSingleWorkflowSelection(harness, ["scan:source", "verify:result", "queued:3"], 1)
    const selectThirdAt = harness.chunks.length
    harness.stdin.write("\u001b[B")
    await waitFor(() => text(harness.chunks.slice(selectThirdAt)).includes("queued:3"))
    await Bun.sleep(50)
    expectSingleWorkflowSelection(harness, ["scan:source", "verify:result", "queued:3"], 2)
    const selectSecondAgainAt = harness.chunks.length
    harness.stdin.write("\u001b[A")
    await waitFor(() => text(harness.chunks.slice(selectSecondAgainAt)).includes("verify:result"))
    await Bun.sleep(50)
    expectSingleWorkflowSelection(harness, ["scan:source", "verify:result", "queued:3"], 1)
    const secondAgent = await waitForFrame(
      harness,
      (frame) => frame.includes("verify:result") && frame.includes("↓more"),
    )
    expect(secondAgent).not.toContain("↑more")
    const selectFirstAt = harness.chunks.length
    harness.stdin.write("\u001b[A")
    await waitFor(() => text(harness.chunks.slice(selectFirstAt)).includes("scan:source"))
    await Bun.sleep(50)
    expect(stripAnsi(harness.chunks.slice(selectFirstAt).join(""))).toContain("verify:result")
    expectSingleWorkflowSelection(harness, ["scan:source", "verify:result", "queued:3"], 0)
    await waitForFrame(harness, (frame) => frame.includes("scan:source") && frame.includes("↓more"))
    harness.stdin.write("\u001b[<0;70;10M")
    harness.stdin.write("\u001b[<32;76;11M")
    harness.stdin.write("\u001b[<0;76;11m")
    await waitForFrame(harness, (frame) => frame.includes("Workflowdetail") && frame.includes("←back"))
    const leftAtTop = workflowLeftColumn(await currentScreen(harness), 8)
    const rightScrollAt = harness.chunks.length
    harness.stdin.write("k")
    await waitFor(() => harness.chunks.length > rightScrollAt)
    await Bun.sleep(50)
    expect(harness.chunks.slice(rightScrollAt).join("")).not.toMatch(/\x1b\[\d+;\d+r/)
    const detailScrolled = await waitForFrame(harness, (frame) => frame.includes("↑↓more") || frame.includes("↑more"))
    expect(detailScrolled).toContain("Agents/Phases")
    expect(workflowLeftColumn(await currentScreen(harness), 8)).toBe(leftAtTop)
    harness.stdin.write("j")
    await waitForFrame(harness, (frame) => frame.includes("↓more") && !frame.includes("↑↓more"))
    expect(workflowLeftColumn(await currentScreen(harness), 8)).toBe(leftAtTop)
    harness.stdin.write("\u001b[<65;50;10M")
    await Bun.sleep(100)
    await waitForFrame(harness, (frame) => frame.includes("↓more") && !frame.includes("↑↓more"))
    expect(workflowLeftColumn(await currentScreen(harness), 8)).toBe(leftAtTop)
    harness.stdin.write("\u001b[<64;50;10M")
    await Bun.sleep(100)
    await waitForFrame(harness, (frame) => frame.includes("↓more") && !frame.includes("↑↓more"))
    expect(workflowLeftColumn(await currentScreen(harness), 8)).toBe(leftAtTop)

    const leftScrollAt = harness.chunks.length
    for (let index = 0; index < 6; index++) {
      harness.stdin.write("\u001b[B")
      await Bun.sleep(20)
    }
    await waitFor(() => harness.chunks.length > leftScrollAt)
    await Bun.sleep(50)
    expect(harness.chunks.slice(leftScrollAt).join("")).not.toMatch(/\x1b\[\d+;\d+r/)
    expect(await currentFrame(harness)).toContain("queued:7")
    for (let index = 0; index < 6; index++) {
      harness.stdin.write("\u001b[A")
      await Bun.sleep(20)
    }
    await waitForFrame(harness, (frame) => frame.includes("scan:source"))

    const agentOpenedAt = harness.chunks.length
    harness.stdin.write("\r")
    await waitFor(() => requested.includes("/session/agent-session/message"))
    await waitFor(() => text(harness.chunks).includes("AGENT_DETAIL_TRANSCRIPT"))
    expect(harness.chunks.slice(agentOpenedAt).join("")).not.toContain("\u001b[?1049l")

    const backAt = harness.chunks.length
    harness.stdin.write("\u001B[D")
    await waitFor(() => text(harness.chunks.slice(backAt)).includes("Task"))

    instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(false)
    const listOpenedAt = harness.chunks.length
    harness.stdin.write("\u001B[D")
    await waitFor(() => text(harness.chunks.slice(listOpenedAt)).includes("Workflows"))
    expect(harness.chunks.slice(listOpenedAt).join("")).toContain("\u001b[?1049l")
  } finally {
    chalk.level = chalkLevel
    harness.instance.unmount()
    harness.instance.cleanup()
    if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
  }
}, 15_000)

test("the Workflow detail lazily loads only the selected historical Agent transcript", async () => {
  const current = session("historical-root", "Historical Workflow root")
  const now = Date.now()
  const agents = Array.from({ length: 40 }, (_, index) => ({
    id: `historical-agent-${index + 1}`,
    taskID: `t-${String(index + 1).padStart(3, "0")}`,
    role: "worker",
    status: "completed",
    startedAt: now - 10_000 + index,
    finishedAt: now - 9_000 + index,
  }))
  const requestedAgents: string[] = []
  const harness = renderTestApp({
    args: { sessionID: current.id },
    rows: 30,
    fetch: (request) => {
      const url = new URL(request instanceof Request ? request.url : request.toString())
      if (url.pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (url.pathname === "/session") return Promise.resolve(Response.json([current]))
      if (url.pathname === "/session/status") return Promise.resolve(Response.json({ [current.id]: { type: "idle" } }))
      if (url.pathname === `/session/${current.id}/message` || url.pathname === `/session/${current.id}/todo`) {
        return Promise.resolve(Response.json([]))
      }
      const agent = agents.find((candidate) => url.pathname === `/session/${candidate.id}/message`)
      if (agent) {
        requestedAgents.push(agent.id)
        return Promise.resolve(
          Response.json([
            userMessage(agent.id, `Historical task ${agent.taskID}`),
            assistantMessage(agent.id, `Historical result ${agent.taskID}`, 100, 20, 0),
          ]),
        )
      }
      if (url.pathname === "/experimental/coordinator/state") {
        return Promise.resolve(
          Response.json({
            execution: {
              id: "exe_historical",
              status: "active",
              label: "Historical Workflow",
              createdAt: now - 20_000,
              graphRevision: 1,
            },
            tasks: agents.map((agent, index) => ({
              id: agent.taskID,
              title: `Historical task ${index + 1}`,
              status: "completed",
              stateKind: "completed",
              retryCount: 0,
              reviewEscalated: false,
              phase: 1,
              dependencies: [],
            })),
            jobs: agents,
          }),
        )
      }
      if (url.pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("manualmodeon"))
    for (const character of "/workflow") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("40/40agents"))
    expect(requestedAgents).toEqual([])

    harness.stdin.write("\r")
    await waitFor(() => requestedAgents.length === 1)
    const first = await waitForFrame(harness, (frame) => frame.includes("Historicalresultt-001"))
    expect(first).toContain("✓Phase1·t-001·worker#1")
    expect(requestedAgents).toEqual(["historical-agent-1"])

    harness.stdin.write("\u001b[B")
    await waitFor(() => requestedAgents.length === 2)
    await waitForFrame(harness, (frame) => frame.includes("Historicalresultt-002"))
    expect(requestedAgents).toEqual(["historical-agent-1", "historical-agent-2"])

    harness.stdin.write("\u001b[A")
    await waitForFrame(harness, (frame) => frame.includes("Historicalresultt-001"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Historicalresultt-001") && frame.includes("Ctrl+Oexpand"))
    expect(requestedAgents).toEqual(["historical-agent-1", "historical-agent-2"])
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("switching an old host session never renders or restores the previous Workflow state", async () => {
  const previous = { ...session("previous-root", "Previous root"), time: { created: 1, updated: 1 } }
  const selected = { ...session("selected-root", "Selected root"), time: { created: 2, updated: 2 } }
  const latePrevious = Promise.withResolvers<void>()
  const selectedCoordinator = Promise.withResolvers<void>()
  let previousCoordinatorRequests = 0
  const coordinatorState = (id: string, label: string) => ({
    execution: { id, status: "active", label, createdAt: Date.now() - 10_000, graphRevision: 1 },
    tasks: [],
    jobs: [],
  })
  const harness = renderTestApp({
    args: { sessionID: previous.id },
    trackState: true,
    fetch: (request) => {
      const value = request instanceof Request ? request : new Request(request)
      const url = new URL(value.url)
      if (url.pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (url.pathname === "/session") return Promise.resolve(Response.json([selected, previous]))
      if (url.pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (url.pathname === "/agent") return Promise.resolve(Response.json([]))
      if (url.pathname.endsWith("/message") || url.pathname.endsWith("/todo")) {
        return Promise.resolve(Response.json([]))
      }
      if (url.pathname === `/session/${selected.id}`) return Promise.resolve(Response.json(selected))
      if (url.pathname === "/experimental/coordinator/state") {
        const target = url.searchParams.get("sessionID")
        if (target === previous.id) {
          previousCoordinatorRequests++
          if (previousCoordinatorRequests === 1) {
            return Promise.resolve(Response.json(coordinatorState("exe_previous", "Previous Workflow")))
          }
          return latePrevious.promise.then(() => Response.json(coordinatorState("exe_previous", "Previous Workflow")))
        }
        return selectedCoordinator.promise.then(() =>
          Response.json(coordinatorState("exe_selected", "Selected Workflow")),
        )
      }
      if (url.pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => harness.appState()?.coordinator?.execution?.id === "exe_previous")
    for (const character of "/workflow") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("PreviousWorkflow"))
    await waitFor(() => previousCoordinatorRequests === 2)
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("MessageStodex"))

    for (const character of "/sessions") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Resumesession") && frame.includes("Selectedroot"))
    harness.stdin.write("\r")
    await waitFor(() => harness.appState()?.sessionID === selected.id)
    expect(harness.appState()?.coordinator).toBeUndefined()

    for (const character of "/workflow") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    const pending = await waitForFrame(harness, (frame) => frame.includes("NoStaticWorkflowruns"))
    expect(pending).not.toContain("PreviousWorkflow")

    selectedCoordinator.resolve()
    const current = await waitForFrame(harness, (frame) => frame.includes("SelectedWorkflow"))
    expect(current).not.toContain("PreviousWorkflow")
    latePrevious.resolve()
    await Bun.sleep(100)
    expect(harness.appState()?.coordinator?.execution?.id).toBe("exe_selected")
    expect(await currentFrame(harness)).not.toContain("PreviousWorkflow")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("the Workflow detail renders the V3 Result and Activity lists from the child session", async () => {
  const now = Date.now()
  const previousFullscreen = process.env.CLAUDE_CODE_NO_FLICKER
  process.env.CLAUDE_CODE_NO_FLICKER = "1"
  const result = assistantMessage(
    "v3-agent",
    [
      "## Summary",
      "Inspected 18 files and found 3 high-risk issues and 6 general issues.",
      "Generated a severity-sorted review summary.",
      "",
      "## Internal report",
      "INTERNAL_LONG_REPORT_MUST_STAY_IN_AGENT_DETAIL",
      "```json",
      '{"internal":true,"command":"Get-ChildItem D:\\\\techCode"}',
      "```",
    ].join("\n"),
    700,
    80,
    20,
  )
  const programmatic = userMessage(
    "v3-agent",
    [
      '<task id="ses_internal" state="completed">',
      "<summary>Background task completed: unrelated coordinator update</summary>",
      "<task_result>",
      '{"internal":true}',
      "</task_result>",
      "</task>",
    ].join("\n"),
  )
  const messages = [
    userMessage("v3-agent", "Inspect the source tree and run the test suite"),
    {
      ...programmatic,
      info: { ...programmatic.info, id: "user-v3-agent-programmatic" },
      parts: programmatic.parts.map((part) => ({
        ...part,
        id: "prompt-v3-agent-programmatic",
        messageID: "user-v3-agent-programmatic",
      })),
    },
    assistantMessage(
      "v3-agent",
      "Completed dependency analysis and recorded 4 affected modules.",
      100,
      20,
      5,
      undefined,
      "v3-progress",
    ),
    {
      ...result,
      parts: [
        ...result.parts,
        ...Array.from({ length: 10 }, (_, index) => ({
          id: `tool-v3-${index}`,
          sessionID: "v3-agent",
          messageID: result.info.id,
          type: "tool" as const,
          callID: `call-v3-${index}`,
          tool: index === 0 ? "bash" : "task",
          state:
            index === 9
              ? {
                  status: "running" as const,
                  input: { command: "bun test" },
                  title: `Stage summary ${index}`,
                  metadata: {},
                  time: { start: now - 1_500 },
                }
              : {
                  status: "completed" as const,
                  input: { pattern: "src/**/*" },
                  output: "src/app.tsx",
                  title:
                    index === 0
                      ? '$evidenceDir = "D:\\techCode\\.stodex"; Get-ChildItem $evidenceDir'
                      : `Stage summary ${index}`,
                  metadata: {},
                  time: { start: now - (10 - index) * 1_000, end: now - (9 - index) * 1_000 },
                },
        })),
      ],
    },
  ]
  const harness = renderTestApp({
    columns: 180,
    rows: 60,
    fetch: (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(
          Response.json({
            named: [],
            runs: [
              {
                runId: "wfr_v3_detail",
                workflowName: "V3 detail",
                status: "running",
                phases: [{ title: "Phase 1", status: "done" }],
                declaredPhases: ["Phase 1"],
                currentPhase: null,
                agents: [
                  {
                    id: 1,
                    label: "Build and verify",
                    phase: "Phase 1",
                    status: "done",
                    resultKind: "ok",
                    agentType: "general",
                    tokenCount: 800,
                    toolCount: 2,
                    sessionId: "v3-agent",
                  },
                ],
                agentCount: 1,
                startedAt: now - 10_000,
                updatedAt: now,
              },
            ],
          }),
        )
      }
      if (pathname === "/session/v3-agent/message") return Promise.resolve(Response.json(messages))
      if (pathname === "/find/file") return Promise.resolve(Response.json([]))
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    for (const character of "/workflow") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitFor(() => text(harness.chunks).includes("V3detail"))
    harness.stdin.write("\r")

    const detail = await waitForFrame(
      harness,
      (frame) => frame.includes("Inspected18files") && frame.includes("Activity"),
    )
    expect(detail).toContain(">Workflowdetail")
    expect(detail).toContain("Task")
    expect(detail).toContain("Inspectthesourcetreeandrunthetestsuite")
    expect(detail).not.toContain("Backgroundtaskcompleted")
    expect(detail).not.toContain("internal:true")
    expect(detail).toContain("Result")
    expect(detail).toContain("✓Completeddependencyanalysisandrecorded4affectedmodules")
    expect(detail).toContain("✓Inspected18filesandfound3high-riskissuesand6general")
    expect(detail).toContain("issues.")
    expect(detail).toContain("Generatedaseverity-sortedreviewsummary")
    expect(detail).not.toContain("INTERNAL_LONG_REPORT")
    expect(detail).not.toContain("Get-ChildItem")
    expect(detail).toContain("Activity")
    expect(detail).toContain("↓more")
    expect(detail).toMatch(/·\d{2}:\d{2}:\d{2}Runcommands1s/)

    await Bun.sleep(1_100)
    expect(await currentFrame(harness)).toMatch(/Runcommands1s/)

    const stopAt = harness.chunks.length
    harness.stdin.write("x")
    await waitFor(() => text(harness.chunks.slice(stopAt)).includes('Stopworkflow"V3detail"'))
    await waitForFrame(harness, (frame) => frame.includes('Stopworkflow"V3detail"'))
    const stopLine = frontScreen(harness)
      .split("\n")
      .find((line) => line.includes("Stop workflow"))
    expect(stopLine?.trimStart().startsWith("Stop workflow")).toBe(true)
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("Inspected18files") && !frame.includes("Stopworkflow"))

    for (let index = 0; index < 6; index++) {
      harness.stdin.write("k")
      await Bun.sleep(10)
    }
    const activityLines = frontScreen(harness).split("\n")
    const activityRow = activityLines.findIndex((line) => line.includes("Stage summary"))
    const activityColumn = activityRow < 0 ? -1 : activityLines[activityRow]!.indexOf("Stage summary")
    expect(activityRow).toBeGreaterThanOrEqual(0)
    expect(activityColumn).toBeGreaterThanOrEqual(0)
    for (let index = 0; index < 10; index++) {
      harness.stdin.write(`\u001b[<65;${activityColumn + 1};${activityRow + 1}M`)
      await Bun.sleep(10)
    }
    const activity = await waitForFrame(harness, (frame) => frame.includes("Stagesummary9"))
    const runningBefore = Number(activity.match(/Stagesummary9(\d+)s/)?.[1])
    expect(runningBefore).toBeGreaterThanOrEqual(1)
    expect(activity).not.toContain("evidenceDir")
    expect(activity).not.toContain("Get-ChildItem")
    await Bun.sleep(1_100)
    const runningAfter = Number((await currentFrame(harness)).match(/Stagesummary9(\d+)s/)?.[1])
    expect(runningAfter).toBeGreaterThan(runningBefore)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
    if (previousFullscreen === undefined) delete process.env.CLAUDE_CODE_NO_FLICKER
    else process.env.CLAUDE_CODE_NO_FLICKER = previousFullscreen
  }
})

test("Workflow list and detail do not expose p pause or resume controls", async () => {
  const current = session("pause-root", "Pause root")
  const controls: string[] = []
  let status = "active"
  const harness = renderTestApp({
    args: { sessionID: current.id },
    fetch: async (request) => {
      const value = request instanceof Request ? request : new Request(request)
      const pathname = new URL(value.url).pathname
      if (pathname === "/config/providers") return Response.json({ providers: [], default: {} })
      if (pathname === "/session") return Response.json([current])
      if (pathname === "/session/status") return Response.json({ [current.id]: { type: "idle" } })
      if (pathname === `/session/${current.id}/message` || pathname === `/session/${current.id}/todo`) {
        return Response.json([])
      }
      if (pathname === "/experimental/coordinator/state") {
        return Response.json({
          execution: {
            id: "exe_pause",
            status,
            label: "Pause workflow",
            createdAt: Date.now() - 5_000,
            graphRevision: 1,
          },
          tasks: [],
          jobs: [],
        })
      }
      if (pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
      if (pathname === "/experimental/coordinator/control") {
        const body = (await value.clone().json()) as { action?: string }
        controls.push(body.action ?? "")
        status = body.action === "pause" ? "paused" : body.action === "resume" ? "active" : status
        return Response.json({ ok: true, status })
      }
      return Response.json([])
    },
  })
  try {
    for (const character of "/workflow") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("1running"))

    const list = await currentFrame(harness)
    expect(list).not.toContain("pause/resumestatic")

    harness.stdin.write("p")
    await Bun.sleep(100)
    expect(controls).toEqual([])

    harness.stdin.write("\r")
    const detail = await waitForFrame(harness, (frame) => frame.includes(">Workflowdetail"))
    expect(detail).not.toContain("pause/resumestatic")

    harness.stdin.write("p")
    await Bun.sleep(100)
    expect(controls).toEqual([])
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("Static Workflow detail keeps every retry Agent and its own terminal status", async () => {
  const current = session("retry-root", "Retry root")
  const now = Date.now()
  const attempts = [
    {
      id: "retry-agent-1",
      status: "error",
      text: "First attempt failed",
      startedAt: now - 9_000,
      finishedAt: now - 8_000,
    },
    {
      id: "retry-agent-2",
      status: "error",
      text: "Second attempt failed",
      startedAt: now - 7_000,
      finishedAt: now - 6_000,
    },
    {
      id: "retry-agent-3",
      status: "completed",
      text: "Created the happy directory",
      startedAt: now - 5_000,
      finishedAt: now - 4_000,
    },
  ]
  const harness = renderTestApp({
    args: { sessionID: current.id },
    rows: 30,
    fetch: (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === "/session/status") {
        return Promise.resolve(
          Response.json({
            [current.id]: { type: "idle" },
            ...Object.fromEntries(attempts.map((attempt) => [attempt.id, { type: "idle" }])),
          }),
        )
      }
      if (pathname === `/session/${current.id}/message` || pathname === `/session/${current.id}/todo`) {
        return Promise.resolve(Response.json([]))
      }
      const attempt = attempts.find((candidate) => pathname === `/session/${candidate.id}/message`)
      if (attempt) {
        return Promise.resolve(
          Response.json([assistantMessage(attempt.id, attempt.text, 100, 20, 0, undefined, attempt.id)]),
        )
      }
      if (pathname === "/experimental/coordinator/state") {
        return Promise.resolve(
          Response.json({
            execution: {
              id: "exe_retry",
              status: "active",
              label: "Retry workflow",
              createdAt: now - 10_000,
              graphRevision: 1,
            },
            tasks: [
              {
                id: "t-001",
                title: "Create the happy directory",
                status: "completed",
                stateKind: "completed",
                retryCount: 2,
                reviewEscalated: false,
                phase: 1,
                dependencies: [],
              },
            ],
            jobs: attempts.map((attempt) => ({
              id: attempt.id,
              taskID: "t-001",
              role: "worker",
              status: attempt.status,
              startedAt: attempt.startedAt,
              finishedAt: attempt.finishedAt,
            })),
          }),
        )
      }
      if (pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    for (const character of "/workflow") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("1/3agents"))
    harness.stdin.write("\r")

    const first = await waitForFrame(
      harness,
      (frame) => frame.includes("t-001·worker#1") && frame.includes("Firstattemptfailed"),
    )
    expect(first).toContain("×Phase1·t-001·worker#1")
    expect(first).toContain("×Phase1·t-001·worker#2")
    expect(first).toContain("✓Phase1·t-001·worker#3")

    harness.stdin.write("\u001b[B")
    harness.stdin.write("\u001b[B")
    const third = await waitForFrame(harness, (frame) => frame.includes("Createdthehappydirectory"))
    expect(third).toContain("t-001·worker#3")
    expect(third).not.toContain("Firstattemptfailed")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("the workflow overlay preserves the active Main spinner elapsed time", async () => {
  const current = session("busy-workflow", "Busy workflow host")
  const messages = [assistantMessage(current.id, "WORKFLOW_MAIN_VIEW_ANCHOR", 10, 4, 0)]
  const now = Date.now()
  const harness = renderTestApp({
    args: { sessionID: current.id },
    fetch: (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === "/session/status") {
        return Promise.resolve(Response.json({ [current.id]: { type: "busy" } }))
      }
      if (pathname === `/session/${current.id}/message`) return Promise.resolve(Response.json(messages))
      if (pathname === `/session/${current.id}/todo`) return Promise.resolve(Response.json([]))
      if (pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(
          Response.json({
            named: [],
            runs: [
              {
                runId: "wfr_main_view",
                workflowName: "Main view guard",
                status: "running",
                phases: [],
                declaredPhases: [],
                currentPhase: null,
                agents: [
                  {
                    id: 1,
                    label: "Guard the host view",
                    status: "running",
                    agentType: "general",
                  },
                ],
                agentCount: 1,
                startedAt: now - 3_000,
                updatedAt: now,
              },
            ],
          }),
        )
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("esctointerrupt"))
    await Bun.sleep(1_100)
    const before = spinnerSeconds(await currentFrame(harness))
    expect(before).toBeGreaterThanOrEqual(1)

    for (const character of "/workflow") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Workflows") && frame.includes("Mainviewguard"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes(">Workflowdetail"))
    harness.stdin.write("\u001b[<65;50;10M")
    harness.stdin.write("\u001b[<64;50;10M")
    await Bun.sleep(100)
    expect(await currentFrame(harness)).toContain(">Workflowdetail")
    harness.stdin.write("\u001b[D")
    await waitForFrame(harness, (frame) => frame.includes("Workflows"))
    harness.stdin.write("\u001b")
    const main = await waitForFrame(
      harness,
      (frame) => frame.includes("WORKFLOW_MAIN_VIEW_ANCHOR") && frame.includes("esctointerrupt"),
    )

    const after = spinnerSeconds(main)
    expect(main).toContain("WORKFLOW_MAIN_VIEW_ANCHOR")
    expect(after).toBeGreaterThanOrEqual(before)
    expect(after).toBeGreaterThan(0)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("ctrl+t without todos preserves the busy Main view and spinner elapsed time", async () => {
  const current = session("busy-without-todos", "Busy without todos")
  const messages = [assistantMessage(current.id, "MAIN_VIEW_ANCHOR", 10, 4, 0)]
  const harness = renderTestApp({
    args: { sessionID: current.id },
    rows: 18,
    fetch: (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === "/session/status") {
        return Promise.resolve(Response.json({ [current.id]: { type: "busy" } }))
      }
      if (pathname === `/session/${current.id}/message`) return Promise.resolve(Response.json(messages))
      if (pathname === `/session/${current.id}/todo`) return Promise.resolve(Response.json([]))
      if (pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("MAIN_VIEW_ANCHOR"))
    await Bun.sleep(1_100)
    const beforeFrame = await currentFrame(harness)
    const before = spinnerSeconds(beforeFrame)
    expect(beforeFrame).toContain("MAIN_VIEW_ANCHOR")
    expect(before).toBeGreaterThanOrEqual(1)

    harness.stdin.write("\u0014")
    await Bun.sleep(250)

    const afterFrame = await currentFrame(harness)
    expect(afterFrame).toContain("MAIN_VIEW_ANCHOR")
    expect(afterFrame).not.toContain("Showingdetailedtranscript")
    expect(spinnerSeconds(afterFrame)).toBeGreaterThanOrEqual(before)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("child permissions and questions preempt the workflow overlay and return to it", async () => {
  const root = session("approval-root", "Approval root")
  const controller = session("approval-controller", "Static planning", root.id)
  const child = session("approval-child", "Architect", controller.id)
  const requested: string[] = []
  let subscribed = false
  let emit: (event: GlobalEvent) => void = () => {}
  const harness = renderTestApp({
    args: { sessionID: root.id },
    trackState: true,
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: (request) => {
      const url = new URL(request instanceof Request ? request.url : request.toString())
      requested.push(url.pathname)
      if (url.pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (url.pathname === "/session") return Promise.resolve(Response.json([root, controller, child]))
      if (url.pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (url.pathname === `/session/${root.id}/message` || url.pathname === `/session/${root.id}/todo`) {
        return Promise.resolve(Response.json([]))
      }
      if (url.pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (url.pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => subscribed)
    await waitFor(() => requested.includes(`/session/${root.id}/message`))
    for (const character of "/workflow") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitFor(() => text(harness.chunks).includes("Workflows"))

    emit({
      directory: "D:\\techCode",
      payload: {
        type: "permission.asked",
        properties: {
          id: "permission-child",
          sessionID: child.id,
          permission: "bash",
          patterns: ["bun test"],
          metadata: {},
          always: [],
        },
      },
    })
    await waitFor(() => harness.appState()?.permissions.some((request) => request.id === "permission-child") === true)
    expect(harness.appState()?.sessionID).toBe(root.id)
    expect(harness.appState()?.sessions.map((item) => [item.id, item.parentID])).toContainEqual([
      child.id,
      controller.id,
    ])
    expect(await currentFrame(harness)).toContain("PowerShellcommand")
    const permissionReturnAt = harness.chunks.length
    harness.stdin.write("\r")
    await waitFor(() => text(harness.chunks.slice(permissionReturnAt)).includes("Workflows"))

    const questionAt = harness.chunks.length
    emit({
      directory: "D:\\techCode",
      payload: {
        type: "question.asked",
        properties: {
          id: "question-child",
          sessionID: child.id,
          questions: [
            {
              header: "Blueprint",
              question: "Approve the Architect blueprint?",
              options: [
                { label: "Approve", description: "Resume the Static Workflow" },
                { label: "Revise", description: "Return changes to Architect" },
              ],
              multiple: false,
            },
          ],
          tool: { messageID: "msg-question", callID: "call-question" },
        },
      },
    })
    await waitFor(() => text(harness.chunks.slice(questionAt)).includes("ApprovetheArchitectblueprint?"))
    expect(await currentFrame(harness)).toContain("ApprovetheArchitectblueprint?")
    const questionReturnAt = harness.chunks.length
    harness.stdin.write("\r")
    await waitFor(() => text(harness.chunks.slice(questionReturnAt)).includes("Workflows"))

    expect(requested).toContain("/permission/permission-child/reply")
    expect(requested).toContain("/question/question-child/reply")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("a permission arriving while typing cannot consume the current Enter key", async () => {
  const current = {
    ...session("typing-permission", "Typing permission"),
    agent: "general",
    model: { providerID: "test", id: "model" },
  }
  const promptRequests: Request[] = []
  const permissionReplies: Request[] = []
  let emit: (event: GlobalEvent) => void = () => {}
  let subscribed = false
  const harness = renderTestApp({
    args: { sessionID: current.id },
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/config/providers") {
        return Promise.resolve(
          Response.json({
            providers: [
              {
                id: "test",
                name: "Test provider",
                source: "custom",
                env: [],
                options: {},
                models: {
                  model: {
                    id: "model",
                    providerID: "test",
                    name: "Permission Test Model",
                    limit: { context: 100_000, output: 8_192 },
                  },
                },
              },
            ],
            default: {},
          }),
        )
      }
      if (pathname === "/agent") {
        return Promise.resolve(Response.json([agent("general", "all", true, "General-purpose agent")]))
      }
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (pathname === `/session/${current.id}` && value.method === "PATCH") {
        return Promise.resolve(Response.json(current))
      }
      if (pathname === `/session/${current.id}/message` && value.method === "POST") {
        promptRequests.push(value.clone())
        return new Promise<Response>(() => {})
      }
      if (pathname === `/session/${current.id}/message` || pathname === `/session/${current.id}/todo`) {
        return Promise.resolve(Response.json([]))
      }
      if (pathname === "/permission/permission-typing/reply") {
        permissionReplies.push(value.clone())
        return Promise.resolve(Response.json(true))
      }
      if (pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => subscribed && text(harness.chunks).includes("PermissionTestModel"))
    for (const character of "DRAFT_MESSAGE") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    await waitForFrame(harness, (frame) => frame.includes("DRAFT_MESSAGE"))

    emit(permissionAsked("permission-typing", current.id, "bun test"))
    const deferred = await waitForFrame(
      harness,
      (frame) => frame.includes("Waitingforpermission") && frame.includes("DRAFT_MESSAGE"),
    )
    expect(deferred).not.toContain("Permissionrequired")

    harness.stdin.write("\r")
    await waitFor(() => promptRequests.length === 1)
    await waitForFrame(harness, (frame) => frame.includes("PowerShellcommand"))
    expect(permissionReplies).toHaveLength(0)
    expect((await promptRequests[0]!.clone().json()).parts[0].text).toBe("DRAFT_MESSAGE")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("an unchanged prompt reveals the deferred permission after the CCB timeout", async () => {
  const current = session("deferred-permission", "Deferred permission")
  let emit: (event: GlobalEvent) => void = () => {}
  let subscribed = false
  const harness = renderTestApp({
    args: { sessionID: current.id },
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (pathname === `/session/${current.id}/message` || pathname === `/session/${current.id}/todo`) {
        return Promise.resolve(Response.json([]))
      }
      if (pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => subscribed)
    for (const character of "UNCHANGED_DRAFT") harness.stdin.write(character)
    await waitForFrame(harness, (frame) => frame.includes("UNCHANGED_DRAFT"))

    emit(permissionAsked("permission-deferred", current.id, "bun typecheck"))
    await waitForFrame(harness, (frame) => frame.includes("Waitingforpermission"))
    await Bun.sleep(1_500)
    await waitForFrame(harness, (frame) => frame.includes("PowerShellcommand") && frame.includes("buntypecheck"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("switching permission requests resets the CCB selection to Allow once", async () => {
  const current = session("permission-queue", "Permission queue")
  const replies: unknown[] = []
  let emit: (event: GlobalEvent) => void = () => {}
  let subscribed = false
  const harness = renderTestApp({
    args: { sessionID: current.id },
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/config/providers") return Response.json({ providers: [], default: {} })
      if (pathname === "/session") return Response.json([current])
      if (pathname === "/session/status") return Response.json({})
      if (pathname === `/session/${current.id}/message` || pathname === `/session/${current.id}/todo`) {
        return Response.json([])
      }
      if (pathname === "/permission/permission-second/reply") {
        replies.push(await value.clone().json())
        return Response.json(true)
      }
      if (pathname === "/experimental/coordinator/state") return Response.json({ tasks: [], jobs: [] })
      if (pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
      return Response.json([])
    },
  })
  try {
    await waitFor(() => subscribed)
    emit(permissionAsked("permission-first", current.id, "first-command"))
    await waitForFrame(harness, (frame) => frame.includes("first-command"))
    harness.stdin.write("\u001B[B")
    await Bun.sleep(50)

    emit({
      directory: "D:\\techCode",
      payload: {
        type: "permission.replied",
        properties: { sessionID: current.id, requestID: "permission-first", reply: "once" },
      },
    })
    emit(permissionAsked("permission-second", current.id, "second-command"))
    await waitForFrame(harness, (frame) => frame.includes("second-command"))
    harness.stdin.write("\r")

    await waitFor(() => replies.length === 1)
    expect(replies[0]).toEqual({ reply: "once" })
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("CCB permission feedback is sent through the existing message field", async () => {
  const current = session("permission-feedback", "Permission feedback")
  const replies: unknown[] = []
  let emit: (event: GlobalEvent) => void = () => {}
  let subscribed = false
  const harness = renderTestApp({
    args: { sessionID: current.id },
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/config/providers") return Response.json({ providers: [], default: {} })
      if (pathname === "/session") return Response.json([current])
      if (pathname === "/session/status") return Response.json({})
      if (pathname === `/session/${current.id}/message` || pathname === `/session/${current.id}/todo`) {
        return Response.json([])
      }
      if (pathname === "/permission/permission-feedback/reply") {
        replies.push(await value.clone().json())
        return Response.json(true)
      }
      if (pathname === "/experimental/coordinator/state") return Response.json({ tasks: [], jobs: [] })
      if (pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
      return Response.json([])
    },
  })
  try {
    await waitFor(() => subscribed)
    emit({
      directory: "D:\\techCode",
      payload: {
        type: "permission.asked",
        properties: {
          id: "permission-feedback",
          sessionID: current.id,
          permission: "bash",
          patterns: ["bun test"],
          metadata: { command: "bun test" },
          always: ["bun test:*"],
        },
      },
    })
    await waitForFrame(harness, (frame) => frame.includes("PowerShellcommand") && frame.includes("buntest"))
    harness.stdin.write("\t")
    await waitForFrame(harness, (frame) => frame.includes("andtellStodexwhattodonext"))
    for (const character of "run unit only") {
      harness.stdin.write(character)
      await Bun.sleep(5)
    }
    await waitForFrame(harness, (frame) => frame.includes("rununitonly"))
    harness.stdin.write("\r")
    await waitFor(() => replies.length === 1)
    expect(replies[0]).toEqual({ reply: "once", message: "run unit only" })
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("CCB permission pages render real file, WebFetch, and Skill boundaries", async () => {
  const current = session("permission-pages", "Permission pages")
  let emit: (event: GlobalEvent) => void = () => {}
  let subscribed = false
  const harness = renderTestApp({
    args: { sessionID: current.id },
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: async (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (pathname === "/config/providers") return Response.json({ providers: [], default: {} })
      if (pathname === "/session") return Response.json([current])
      if (pathname === "/session/status") return Response.json({})
      if (pathname === `/session/${current.id}/message` || pathname === `/session/${current.id}/todo`) {
        return Response.json([])
      }
      if (pathname === "/experimental/coordinator/state") return Response.json({ tasks: [], jobs: [] })
      if (pathname === "/experimental/dynamic-workflow/state") return Response.json({ named: [], runs: [] })
      return Response.json([])
    },
  })
  const remove = (id: string) => emit({
    directory: "D:\\techCode",
    payload: { type: "permission.replied", properties: { sessionID: current.id, requestID: id, reply: "once" } },
  })
  try {
    await waitFor(() => subscribed)
    emit({
      directory: "D:\\techCode",
      payload: {
        type: "permission.asked",
        properties: {
          id: "permission-file",
          sessionID: current.id,
          permission: "edit",
          patterns: ["src/demo.ts"],
          metadata: {
            filepath: "D:\\techCode\\src\\demo.ts",
            diff: "--- a/src/demo.ts\n+++ b/src/demo.ts\n@@ -1 +1 @@\n-const value = 1\n+const value = 2",
          },
          always: ["*"],
        },
      },
    })
    const file = await waitForFrame(harness, (frame) => frame.includes("Editfile") && frame.includes("constvalue"))
    expect(file).toContain("src\\demo.ts")
    expect(file).toContain("Yes,allowalleditsduringthissession")
    remove("permission-file")

    emit({
      directory: "D:\\techCode",
      payload: {
        type: "permission.asked",
        properties: {
          id: "permission-web",
          sessionID: current.id,
          permission: "webfetch",
          patterns: ["https://example.com/docs"],
          metadata: { url: "https://example.com/docs" },
          always: ["*"],
        },
      },
    })
    const web = await waitForFrame(harness, (frame) => frame.includes("Fetch") && frame.includes("example.com/docs"))
    expect(web).toContain("don'taskagainforWebFetchrequests")
    expect(web).not.toContain("don'taskagainforexample.com")
    remove("permission-web")

    emit({
      directory: "D:\\techCode",
      payload: {
        type: "permission.asked",
        properties: {
          id: "permission-skill",
          sessionID: current.id,
          permission: "skill",
          patterns: ["review"],
          metadata: {},
          always: ["review"],
        },
      },
    })
    const skill = await waitForFrame(harness, (frame) => frame.includes('Useskill"review"?'))
    expect(skill).toContain("instructions,code,orfilesfromthisSkill")
    remove("permission-skill")

    emit({
      directory: "D:\\techCode",
      payload: {
        type: "permission.asked",
        properties: {
          id: "permission-mcp",
          sessionID: current.id,
          permission: "mcp_server_search",
          patterns: ["*"],
          metadata: {},
          always: ["*"],
        },
      },
    })
    const fallback = await waitForFrame(harness, (frame) => frame.includes("Tooluse") && frame.includes("mcp_server_search"))
    expect(fallback).toContain("mcp_server_search(*)")
    expect(fallback).toContain("duringthissession")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("approval events arriving before hydration survive stale startup snapshots", async () => {
  const root = session("startup-root", "Startup root")
  const controller = session("startup-controller", "Static planning", root.id)
  const child = session("startup-child", "Architect", controller.id)
  const requested: string[] = []
  const sessions = Promise.withResolvers<Response>()
  let subscribed = false
  let emit: (event: GlobalEvent) => void = () => {}
  const harness = renderTestApp({
    args: { sessionID: root.id },
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: (request) => {
      const url = new URL(request instanceof Request ? request.url : request.toString())
      requested.push(url.pathname)
      if (url.pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (url.pathname === "/session") return sessions.promise
      if (url.pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (url.pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (url.pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => subscribed)
    for (const info of [controller, child]) {
      emit({
        directory: "D:\\techCode",
        payload: { type: "session.updated", properties: { info } },
      })
    }
    emit({
      directory: "D:\\techCode",
      payload: {
        type: "permission.asked",
        properties: {
          id: "permission-startup",
          sessionID: child.id,
          permission: "bash",
          patterns: ["bun test"],
          metadata: {},
          always: [],
        },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: {
        type: "question.asked",
        properties: {
          id: "question-startup",
          sessionID: child.id,
          questions: [
            {
              header: "Blueprint",
              question: "Approve the startup blueprint?",
              options: [{ label: "Approve", description: "Resume the Static Workflow" }],
              multiple: false,
            },
          ],
          tool: { messageID: "msg-startup", callID: "call-startup" },
        },
      },
    })
    sessions.resolve(Response.json([root]))

    await waitForFrame(harness, (frame) => frame.includes("PowerShellcommand"))
    harness.stdin.write("\r")
    await waitFor(() => requested.includes("/permission/permission-startup/reply"))
    await waitForFrame(harness, (frame) => frame.includes("Approvethestartupblueprint?"))
    harness.stdin.write("\r")
    await waitFor(() => requested.includes("/question/question-startup/reply"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("terminal approval events arriving before hydration are not resurrected by stale snapshots", async () => {
  const root = session("resolved-root", "Resolved root")
  const child = session("resolved-child", "Resolved child", root.id)
  const permission = {
    id: "permission-resolved",
    sessionID: child.id,
    permission: "bash",
    patterns: ["bun test"],
    metadata: {},
    always: [],
  }
  const question = {
    id: "question-resolved",
    sessionID: child.id,
    questions: [
      {
        header: "Blueprint",
        question: "Approve the resolved blueprint?",
        options: [{ label: "Approve", description: "Resume the Static Workflow" }],
        multiple: false,
      },
    ],
    tool: { messageID: "msg-resolved", callID: "call-resolved" },
  }
  const requested: string[] = []
  const sessions = Promise.withResolvers<Response>()
  let subscribed = false
  let emit: (event: GlobalEvent) => void = () => {}
  const harness = renderTestApp({
    args: { sessionID: root.id },
    trackState: true,
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: (request) => {
      const url = new URL(request instanceof Request ? request.url : request.toString())
      requested.push(url.pathname)
      if (url.pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (url.pathname === "/session") return sessions.promise
      if (url.pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (url.pathname === "/permission") return Promise.resolve(Response.json([permission]))
      if (url.pathname === "/question") return Promise.resolve(Response.json([question]))
      if (url.pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (url.pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(
      () =>
        subscribed &&
        requested.includes("/session") &&
        requested.includes("/permission") &&
        requested.includes("/question"),
    )
    emit({
      directory: "D:\\techCode",
      payload: {
        type: "permission.replied",
        properties: { sessionID: child.id, requestID: permission.id, reply: "once" },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: {
        type: "question.rejected",
        properties: { sessionID: child.id, requestID: question.id },
      },
    })
    emit({
      directory: "D:\\techCode",
      payload: {
        type: "session.deleted",
        properties: { sessionID: child.id, info: child },
      },
    })
    sessions.resolve(Response.json([root, child]))

    await waitFor(() => harness.appState()?.loading === false)
    expect(harness.appState()?.permissions).toEqual([])
    expect(harness.appState()?.questions).toEqual([])
    expect(harness.appState()?.sessions.some((item) => item.id === child.id)).toBe(false)
    const frame = await currentFrame(harness)
    expect(frame).not.toContain("Permissionrequired")
    expect(frame).not.toContain("Approvetheresolvedblueprint?")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("child permissions preempt the agents overlay and return to it", async () => {
  const root = session("agents-approval-root", "Agents approval root")
  const child = session("agents-approval-child", "Worker", root.id)
  const requested: string[] = []
  let subscribed = false
  let emit: (event: GlobalEvent) => void = () => {}
  const harness = renderTestApp({
    args: { sessionID: root.id },
    trackState: true,
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: (request) => {
      const url = new URL(request instanceof Request ? request.url : request.toString())
      requested.push(url.pathname)
      if (url.pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (url.pathname === "/session") return Promise.resolve(Response.json([root, child]))
      if (url.pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (url.pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (url.pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => subscribed && requested.includes(`/session/${root.id}/message`))
    for (const character of "/agents") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitFor(() => text(harness.chunks).includes("Createnewagent"))

    emit({
      directory: "D:\\techCode",
      payload: {
        type: "permission.asked",
        properties: {
          id: "permission-agents-child",
          sessionID: child.id,
          permission: "bash",
          patterns: ["bun test"],
          metadata: {},
          always: [],
        },
      },
    })
    await waitFor(
      () => harness.appState()?.permissions.some((request) => request.id === "permission-agents-child") === true,
    )
    expect(harness.appState()?.sessionID).toBe(root.id)
    expect(harness.appState()?.sessions.map((item) => [item.id, item.parentID])).toContainEqual([child.id, root.id])
    expect(await currentFrame(harness)).toContain("PowerShellcommand")
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Createnewagent"))
    expect(requested).toContain("/permission/permission-agents-child/reply")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("live Workflow child sessions stay off the main prompt and populate the three-level panel", async () => {
  const now = Date.now()
  const requested: string[] = []
  const sessions = [
    session("root", "Root session"),
    session(
      "live-one",
      "review:api (@general subagent)",
      "root",
      { dynamicWorkflow: { workflowID: "wfr_live", hostSessionID: "root", interactive: true } },
      "general",
    ),
    session(
      "live-two",
      "review:ui (@general subagent)",
      "root",
      { dynamicWorkflow: { workflowID: "wfr_live", hostSessionID: "root", interactive: true } },
      "general",
    ),
  ]
  const harness = renderTestApp({
    args: { sessionID: "root" },
    fetch: (request) => {
      const url = new URL(request instanceof Request ? request.url : request.toString())
      requested.push(url.pathname)
      if (url.pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (url.pathname === "/session") return Promise.resolve(Response.json(sessions))
      if (url.pathname === "/session/status") {
        return Promise.resolve(
          Response.json({ root: { type: "idle" }, "live-one": { type: "busy" }, "live-two": { type: "busy" } }),
        )
      }
      if (url.pathname === "/session/root/message" || url.pathname === "/session/root/todo") {
        return Promise.resolve(Response.json([]))
      }
      if (url.pathname === "/session/live-one/message") {
        const longPrompt = [
          "FULL_CHILD_PROMPT",
          ...Array.from({ length: 45 }, (_, index) => `prompt-segment-${index + 1}`),
          "LAST_CHILD_PROMPT_SEGMENT",
        ].join(" ")
        const longAssistant = [
          "FIRST_AGENT_TRANSCRIPT",
          ...Array.from({ length: 45 }, (_, index) => `assistant-segment-${index + 1}`),
          "LAST_CHILD_ASSISTANT_SEGMENT",
        ].join(" ")
        return Promise.resolve(
          Response.json([
            userMessage("live-one", longPrompt),
            assistantMessage(
              "live-one",
              "EARLIER_CONTEXT_MUST_NOT_BE_ADDED",
              100_000,
              10_000,
              5_000,
              undefined,
              "earlier",
            ),
            assistantMessage(
              "live-one",
              longAssistant,
              1000,
              200,
              50,
              [
                "FULL_CHILD_TOOL_OUTPUT",
                ...Array.from({ length: 5 }, (_, index) => `tool-line-${index + 2}`),
                "LAST_CHILD_TOOL_LINE",
              ].join("\n"),
            ),
          ]),
        )
      }
      if (url.pathname === "/session/live-two/message") {
        return Promise.resolve(Response.json([assistantMessage("live-two", "SECOND_AGENT_TRANSCRIPT", 900, 100, 50)]))
      }
      if (url.pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (url.pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(
          Response.json({
            named: [],
            runs: [
              {
                runId: "wfr_live",
                workflowName: "review-project",
                status: "running",
                phases: [],
                declaredPhases: [],
                currentPhase: null,
                agents: [],
                agentCount: 2,
                startedAt: now - 5000,
                updatedAt: now,
              },
            ],
          }),
        )
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("manualmodeon"))
    expect(text(harness.chunks)).not.toContain("review:api")
    expect(text(harness.chunks)).not.toContain("FIRST_AGENT_TRANSCRIPT")

    for (const character of "/workflow") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitFor(() => text(harness.chunks).includes("0/2agents·0tok")).catch((error) => {
      throw new Error(`${error}\nrequests: ${requested.join(", ")}\noutput: ${text(harness.chunks).slice(-2000)}`)
    })
    expect(requested).not.toContain("/session/live-one/message")
    expect(requested).not.toContain("/session/live-two/message")

    harness.stdin.write("\r")
    await waitFor(() => requested.includes("/session/live-one/message"))
    const selectedAgent = await waitForFrame(
      harness,
      (frame) => frame.includes("review:api") && frame.includes("general·running·1.3ktok"),
    )
    expect(selectedAgent).toContain("review:api")
    expect(requested).not.toContain("/session/live-two/message")

    instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
    harness.stdin.write("\r")
    const collapsed = await waitForFrame(
      harness,
      (frame) =>
        frame.includes("FULL_CHILD_PROMPT") &&
        frame.includes("FIRST_AGENT_TRANSCRIPT") &&
        frame.includes("FULL_CHILD_TOOL_OUTPUT"),
    )
    expect(collapsed).toContain("FIRST_AGENT_TRANSCRIPT")
    expect(collapsed).toContain("FULL_CHILD_PROMPT")
    expect(collapsed).toContain("FULL_CHILD_TOOL_OUTPUT")
    expect(collapsed).toContain("+4lin")
    expect(collapsed).toContain("Ctrl+Oexpand")
    expect(collapsed).not.toContain("LAST_CHILD_PROMPT_SEGMENT")
    expect(collapsed).not.toContain("LAST_CHILD_ASSISTANT_SEGMENT")
    expect(collapsed).not.toContain("LAST_CHILD_TOOL_LINE")

    await clickFrameText(harness, ["FULL_CHILD_PROMPT", "prompt-segment-20"])
    const promptExpanded = await waitForFrame(harness, (frame) => frame.includes("LAST_CHILD_PROMPT_SEGMENT"))
    expect(promptExpanded).not.toContain("LAST_CHILD_ASSISTANT_SEGMENT")
    expect(promptExpanded).not.toContain("LAST_CHILD_TOOL_LINE")
    await clickFrameText(harness, ["FULL_CHILD_PROMPT", "prompt-segment-20"])
    await waitForFrame(harness, (frame) => !frame.includes("LAST_CHILD_PROMPT_SEGMENT"))

    harness.stdin.write("\u000f")
    const detailsOnly = await waitForFrame(harness, (frame) => frame.includes("Ctrl+Ocollapse"))
    expect(detailsOnly).not.toContain("LAST_CHILD_PROMPT_SEGMENT")
    expect(detailsOnly).not.toContain("LAST_CHILD_ASSISTANT_SEGMENT")
    expect(detailsOnly).not.toContain("LAST_CHILD_TOOL_LINE")
    harness.stdin.write("\u000f")
    await waitForFrame(harness, (frame) => frame.includes("Ctrl+Oexpand"))

    await clickFrameText(harness, "FIRST_AGENT_TRANSCRIPT")
    const assistantExpanded = await waitForFrame(harness, (frame) => frame.includes("LAST_CHILD_ASSISTANT_SEGMENT"))
    expect(assistantExpanded).not.toContain("LAST_CHILD_TOOL_LINE")
    await clickFrameText(harness, "FULL_CHILD_TOOL_OUTPUT")
    await waitForFrame(harness, (frame) => frame.includes("LAST_CHILD_TOOL_LINE"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("the workflow panel groups Static and Dynamic runs and left arrow returns from details", async () => {
  const now = Date.now()
  const requested: string[] = []
  const staticSessions = [
    session("root", "Root session"),
    session(
      "static-controller",
      "Static planning (@coordinator subagent)",
      "root",
      { staticWorkflow: { executionID: "exe_static", hostSessionID: "root", role: "coordinator", status: "waiting" } },
      "coordinator",
    ),
    session(
      "static-intake",
      "Intake (@intake subagent)",
      "static-controller",
      { staticWorkflow: { executionID: "exe_static", hostSessionID: "root", role: "intake" } },
      "intake",
    ),
    session(
      "static-architect",
      "Architect (@architect subagent)",
      "static-controller",
      { staticWorkflow: { executionID: "exe_static", hostSessionID: "root", role: "architect" } },
      "architect",
    ),
  ]
  const harness = renderTestApp({
    args: { sessionID: "root" },
    fetch: (request) => {
      const url = new URL(request instanceof Request ? request.url : request.toString())
      requested.push(url.pathname)
      if (url.pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (url.pathname === "/session") return Promise.resolve(Response.json(staticSessions))
      if (url.pathname === "/session/status") {
        return Promise.resolve(
          Response.json({
            root: { type: "idle" },
            "static-controller": { type: "idle" },
            "static-intake": { type: "idle" },
            "static-architect": { type: "busy" },
          }),
        )
      }
      if (url.pathname === "/session/root/message" || url.pathname === "/session/root/todo") {
        return Promise.resolve(Response.json([]))
      }
      if (url.pathname === "/session/static-controller/message") {
        return Promise.resolve(
          Response.json([assistantMessage("static-controller", "CONTROLLER_TRANSCRIPT", 500, 50, 10)]),
        )
      }
      if (url.pathname === "/session/static-intake/message") {
        return Promise.resolve(Response.json([assistantMessage("static-intake", "INTAKE_TRANSCRIPT", 600, 60, 20)]))
      }
      if (url.pathname === "/session/static-architect/message") {
        return Promise.resolve(
          Response.json([assistantMessage("static-architect", "ARCHITECT_TRANSCRIPT", 700, 70, 30)]),
        )
      }
      if (url.pathname === "/experimental/coordinator/state") {
        return Promise.resolve(
          Response.json({
            execution: {
              id: "exe_static",
              status: "paused",
              label: "release-check",
              createdAt: new Date(now - 5000).toISOString(),
              graphRevision: 1,
            },
            tasks: [
              {
                id: "t-001",
                title: "Verify release",
                status: "running",
                stateKind: "worker_running",
                retryCount: 0,
                reviewEscalated: false,
                phase: 1,
                dependencies: [],
              },
            ],
            jobs: [
              {
                id: "static-agent",
                taskID: "t-001",
                role: "reviewer",
                status: "running",
                startedAt: now - 4000,
              },
            ],
          }),
        )
      }
      if (url.pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(
          Response.json({
            named: [],
            runs: [
              {
                runId: "wfr_dynamic",
                workflowName: "deep-research",
                status: "running",
                phases: [],
                declaredPhases: [],
                currentPhase: null,
                agents: [
                  {
                    id: 1,
                    label: "failed-check",
                    status: "done",
                    resultKind: "error",
                    agentType: "general",
                  },
                ],
                agentCount: 1,
                startedAt: now - 3000,
                updatedAt: now,
              },
              {
                runId: "wfr_old_failure",
                workflowName: "old-failure-must-stay-hidden",
                status: "failed",
                phases: [],
                declaredPhases: [],
                currentPhase: null,
                agents: [],
                agentCount: 0,
                startedAt: now - 10_000,
                updatedAt: now - 5_000,
              },
            ],
          }),
        )
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => requested.includes("/experimental/coordinator/state"))
    expect(await currentFrame(harness)).not.toContain("◆StaticWorkflow")

    for (const character of "/workflow") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    await waitFor(() => {
      const output = text(harness.chunks)
      return (
        output.includes("Static·user-definedworkflow") &&
        output.includes("1/4agents") &&
        output.includes("Dynamic·model-generatedworkflow")
      )
    })
    expect(requested).not.toContain("/session/static-controller/message")
    expect(requested).not.toContain("/session/static-intake/message")
    expect(requested).not.toContain("/session/static-architect/message")
    expect(text(harness.chunks)).not.toContain("old-failure-must-stay-hidden")
    const workflowGroups = await currentFrame(harness)
    expect(workflowGroups).toContain("Static·user-definedworkflow")
    expect(workflowGroups).toContain("1paused")
    expect(workflowGroups).toContain("Ⅱrelease-check")
    const pausedDuration = workflowGroups.match(/release-check1\/4agents·[\d.]+tok·([^│\n]+)/)?.[1]
    await Bun.sleep(1_100)
    const pausedFrame = await currentFrame(harness)
    expect(pausedDuration).toBeDefined()
    expect(pausedFrame.match(/release-check1\/4agents·[\d.]+tok·([^│\n]+)/)?.[1]).toBe(pausedDuration)

    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Staticworkflow·state-machinepolicy·role-scoped")).catch(
      (error) => {
        throw new Error(`${error}\nrequests: ${requested.join(", ")}\noutput: ${text(harness.chunks).slice(-1800)}`)
      },
    )
    const staticDetail = text(harness.chunks)
    expect(staticDetail).toContain("Staticplanning")
    expect(staticDetail).toContain("Intake")
    expect(staticDetail).toContain("Architect")
    const staticDetailFrame = await currentFrame(harness)
    expect(staticDetailFrame).toContain("paused")
    expect(staticDetailFrame).toContain("Ⅱ")

    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("CONTROLLER_TRANSCRIPT") && frame.includes("Ctrl+Oexpand"))

    harness.stdin.write("\u001B[D")
    await waitForFrame(harness, (frame) => frame.includes("Staticworkflow·state-machinepolicy·role-scoped"))
    harness.stdin.write("\u001B[B")
    await Bun.sleep(50)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("INTAKE_TRANSCRIPT") && frame.includes("Ctrl+Oexpand"))

    harness.stdin.write("\u001B[D")
    await waitForFrame(harness, (frame) => frame.includes("Staticworkflow·state-machinepolicy·role-scoped"))

    harness.stdin.write("\u001B[B")
    await Bun.sleep(50)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("ARCHITECT_TRANSCRIPT") && frame.includes("Ctrl+Oexpand"))

    harness.stdin.write("\u001B[D")
    await waitForFrame(harness, (frame) => frame.includes("Staticworkflow·state-machinepolicy·role-scoped"))

    const backAt = harness.chunks.length
    harness.stdin.write("\u001B[D")
    await waitFor(() => text(harness.chunks.slice(backAt)).includes("Static·user-definedworkflow"))

    harness.stdin.write("\u001B[B")
    await Bun.sleep(50)
    harness.stdin.write("\r")
    await waitFor(() => text(harness.chunks).includes("Dynamicworkflow·acceptEdits·inheritedallowlist"))
    expect(text(harness.chunks)).toContain("general·failed")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("new Static Workflow planning Agents display as running without resuming the execution", async () => {
  const root = session("created-static-root", "Created Static")
  const executionID = "exe_created_static"
  let subscribed = false
  let emit: (event: GlobalEvent) => void = () => {}
  const coordinatorState = {
    execution: {
      id: executionID,
      status: "paused",
      label: "CSP-J 入门级初赛模拟试卷",
      createdAt: Date.now(),
      graphRevision: 0,
    },
    tasks: [],
    jobs: [],
    executions: [
      {
        execution: {
          id: executionID,
          status: "paused",
          label: "CSP-J 入门级初赛模拟试卷",
          createdAt: Date.now(),
          graphRevision: 0,
        },
        tasks: [],
        jobs: [],
      },
    ],
  }
  const harness = renderTestApp({
    args: { sessionID: root.id },
    events: {
      subscribe: async (handler) => {
        emit = handler
        subscribed = true
        return () => {}
      },
    },
    fetch: async (request) => {
      const value = request instanceof Request ? request : new Request(request)
      const url = new URL(value.url)
      if (url.pathname === "/config/providers") return Response.json({ providers: [], default: {} })
      if (url.pathname === "/agent") return Response.json([])
      if (url.pathname === "/session") return Response.json([root])
      if (url.pathname === "/session/status") return Response.json({})
      if (url.pathname === "/session/" + root.id + "/message" || url.pathname === "/session/" + root.id + "/todo") {
        return Response.json([])
      }
      if (url.pathname === "/experimental/coordinator/state") return Response.json(coordinatorState)
      if (url.pathname === "/experimental/dynamic-workflow/state") {
        return Response.json({ named: [], runs: [] })
      }
      return Response.json([])
    },
  })
  try {
    await waitFor(() => subscribed)
    const controller = session(
      "created-controller",
      "CSP-J workflow (@coordinator subagent)",
      root.id,
      { staticWorkflow: { executionID, hostSessionID: root.id, role: "coordinator", status: "running" } },
      "coordinator",
    )
    const architect = session(
      "created-architect",
      "Architect blueprint (@architect subagent)",
      controller.id,
      { staticWorkflow: { executionID, hostSessionID: root.id, role: "architect" } },
      "architect",
    )
    for (const info of [controller, architect]) {
      emit({
        directory: "D:\\techCode",
        payload: { type: "session.created", properties: { info } },
      })
    }
    emit({
      directory: "D:\\techCode",
      payload: {
        type: "session.status",
        properties: { sessionID: architect.id, status: { type: "busy" } },
      },
    })

    await waitForFrame(harness, (frame) => frame.includes("1backgroundworkflow"))
    harness.stdin.write("\u001b[B")
    await Bun.sleep(30)
    harness.stdin.write("\r")
    const backgroundTasks = await waitForFrame(
      harness,
      (frame) =>
        frame.includes("Backgroundtasks") &&
        frame.includes("1activeworkflow") &&
        frame.includes("CSP-J入门级初赛模拟试卷(2agents)"),
    )
    expect(backgroundTasks).not.toContain("1pausedworkflow")
    expect(coordinatorState.execution.status).toBe("paused")
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("1backgroundworkflow"))

    for (const character of "/workflow") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    const list = await waitForFrame(harness, (frame) => {
      const compact = frame.replace(/\s/g, "")
      return (
        compact.includes("CSP-J入门级初赛模拟试卷") && compact.includes("1/2agents") && compact.includes("1running")
      )
    })
    expect(list.replace(/\s/g, "")).not.toContain("0/0agents")

    harness.stdin.write("\r")
    const detail = await waitForFrame(harness, (frame) => {
      const compact = frame.replace(/\s/g, "")
      return compact.includes("CSP-Jworkflow") && compact.includes("Architectblueprint")
    })
    expect(detail.toLowerCase()).toContain("architect")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("the CCB Workflow list shows and controls multiple Static executions independently", async () => {
  const root = session("multi-static-root", "Multi Static")
  const controls: Array<Record<string, unknown>> = []
  const coordinatorState = {
    execution: {
      id: "exe_final",
      status: "paused",
      label: "CSP-S复赛",
      createdAt: 200,
      graphRevision: 0,
    },
    tasks: [],
    jobs: [],
    executions: [
      {
        execution: {
          id: "exe_preliminary",
          status: "paused",
          label: "CSP-S初赛提题",
          createdAt: 100,
          graphRevision: 0,
        },
        tasks: [],
        jobs: [],
      },
      {
        execution: {
          id: "exe_final",
          status: "paused",
          label: "CSP-S复赛",
          createdAt: 200,
          graphRevision: 0,
        },
        tasks: [],
        jobs: [],
      },
    ],
  }
  const harness = renderTestApp({
    args: { sessionID: root.id },
    fetch: async (request) => {
      const value = request instanceof Request ? request : new Request(request)
      const url = new URL(value.url)
      if (url.pathname === "/config/providers") return Response.json({ providers: [], default: {} })
      if (url.pathname === "/session") return Response.json([root])
      if (url.pathname === "/session/status") return Response.json({})
      if (url.pathname === `/session/${root.id}/message` || url.pathname === `/session/${root.id}/todo`) {
        return Response.json([])
      }
      if (url.pathname === "/experimental/coordinator/state") return Response.json(coordinatorState)
      if (url.pathname === "/experimental/dynamic-workflow/state") {
        return Response.json({ named: [], runs: [] })
      }
      if (url.pathname === "/experimental/coordinator/control") {
        controls.push((await value.clone().json()) as Record<string, unknown>)
        return Response.json({ ok: true, status: "cancelled" })
      }
      return Response.json([])
    },
  })
  try {
    for (const character of "/workflow") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    harness.stdin.write("\r")
    const list = await waitForFrame(
      harness,
      (frame) => frame.includes("CSP-S初赛提题") && frame.includes("CSP-S复赛") && frame.includes("2paused"),
    )
    expect(list).toContain("CSP-S初赛提题")
    expect(list).toContain("CSP-S复赛")

    harness.stdin.write("x")
    await waitForFrame(harness, (frame) => frame.includes('Stopworkflow"CSP-S初赛提题"?'))
    harness.stdin.write("y")
    await waitFor(() => controls.length === 1)
    expect(controls[0]).toMatchObject({ action: "cancel_execution", executionID: "exe_preliminary" })

    await waitForFrame(harness, (frame) => frame.includes("CSP-S初赛提题") && frame.includes("CSP-S复赛"))
    harness.stdin.write("\u001B[B")
    harness.stdin.write("x")
    await waitForFrame(harness, (frame) => frame.includes('Stopworkflow"CSP-S复赛"?'))
    harness.stdin.write("y")
    await waitFor(() => controls.length === 2)
    expect(controls[1]).toMatchObject({ action: "cancel_execution", executionID: "exe_final" })
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("workflow.start renders a CCB-style approval prompt instead of a hash result", async () => {
  const current = session("workflow-permission", "Workflow permission")
  const harness = renderTestApp({
    args: { sessionID: current.id },
    fetch: (request) => {
      const url = new URL(request instanceof Request ? request.url : request.toString())
      if (url.pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (url.pathname === "/session") return Promise.resolve(Response.json([current]))
      if (url.pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (url.pathname === "/permission") {
        return Promise.resolve(
          Response.json([
            {
              id: "permission-workflow",
              sessionID: current.id,
              permission: "workflow.start",
              patterns: ["dynamic:very-long-source-hash"],
              metadata: {
                dynamicWorkflow: true,
                workflowKind: "dynamic",
                description: "Review the current project",
              },
              always: ["dynamic:very-long-source-hash"],
            },
          ]),
        )
      }
      if (url.pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("Runworkflow?"))
    const output = text(harness.chunks)
    expect(output).toContain("Reviewthecurrentproject")
    expect(output).toContain("workflow·model-generat")
    expect(output).toContain("Yes,anddon'taskagainthissession")
    expect(output).not.toContain("very-long-source-hash")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("a permission already resolved elsewhere closes without surfacing a stale-request error", async () => {
  const current = session("stale-permission", "Stale permission")
  const requested: string[] = []
  const harness = renderTestApp({
    args: { sessionID: current.id },
    fetch: (request) => {
      const url = new URL(request instanceof Request ? request.url : request.toString())
      requested.push(url.pathname)
      if (url.pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (url.pathname === "/session") return Promise.resolve(Response.json([current]))
      if (url.pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (url.pathname === "/permission") {
        return Promise.resolve(
          Response.json([
            {
              id: "permission-stale",
              sessionID: current.id,
              permission: "workflow.start",
              patterns: ["dynamic:stale"],
              metadata: { dynamicWorkflow: true, description: "Stale workflow approval" },
              always: ["dynamic:stale"],
            },
          ]),
        )
      }
      if (url.pathname === "/permission/permission-stale/reply") {
        return Promise.resolve(
          Response.json(
            { name: "NotFound", data: { message: "Permission request not found: permission-stale" } },
            { status: 404 },
          ),
        )
      }
      if (url.pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("Staleworkflowapproval"))
    const repliedAt = harness.chunks.length
    harness.stdin.write("\r")
    await waitFor(() => requested.includes("/permission/permission-stale/reply"))
    await waitForFrame(harness, (frame) => frame.includes("Ctrl+Otodetails"))
    expect(text(harness.chunks.slice(repliedAt))).not.toContain("Permissionrequestnotfound")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("ctrl+o uses the CCB detailed transcript screen and toggles back", async () => {
  const harness = renderTestApp()
  try {
    await waitFor(() => text(harness.chunks).includes("Ctrl+Otodetails"))
    expect(harness.chunks.join("")).not.toContain("\u001b[?1049h")
    const openedAt = harness.chunks.length
    harness.stdin.write("\u000f")
    const detail = await waitForFrame(harness, (frame) => frame.includes("Showingdetailedtranscript·Ctrl+Ototoggle"))
    expect(detail).toContain("Showingdetailedtranscript·Ctrl+Ototoggle")
    expect(harness.chunks.slice(openedAt).join("")).not.toContain("\u001b[?1049l")
    expect(harness.chunks.slice(openedAt).join("")).toContain("\u001b[?1049h")

    const closedAt = harness.chunks.length
    harness.stdin.write("\u000f")
    await waitForFrame(harness, (frame) => frame.includes("Ctrl+Otodetails"))
    expect(harness.chunks.slice(closedAt).join("")).toContain("\u001b[?1049l")
    expect(harness.chunks.slice(closedAt).join("")).not.toContain("\u001b[?1049h")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("permission rejection stays visible in the main and Ctrl+O transcripts", async () => {
  const current = session("rejected-transcript", "Rejected transcript")
  const base = assistantMessage(current.id, "Permission result", 100, 20, 0)
  const messages = [
    {
      ...base,
      parts: [
        ...base.parts,
        {
          id: "tool-rejected",
          sessionID: current.id,
          messageID: base.info.id,
          type: "tool",
          callID: "call-rejected",
          tool: "bash",
          state: {
            status: "error",
            input: { command: "bun test" },
            error: "The user rejected permission to use this specific tool call.",
            metadata: { permissionDecision: "rejected" },
            time: { start: 1, end: 2 },
          },
        },
      ],
    },
  ]
  const harness = renderTestApp({
    args: { sessionID: current.id },
    fetch: (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (pathname === `/session/${current.id}/message`) return Promise.resolve(Response.json(messages))
      if (pathname === `/session/${current.id}/todo`) return Promise.resolve(Response.json([]))
      if (pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("Tooluserejected"))
    harness.stdin.write("\u000f")
    const detailed = await waitForFrame(
      harness,
      (frame) => frame.includes("Showingdetailedtranscript") && frame.includes("Tooluserejected"),
    )
    expect(detailed).not.toContain("Theuserrejectedpermission")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("ctrl+o restores the existing per-block collapse and click expansion for long content", async () => {
  const current = session("collapsed-transcript", "Collapsed transcript")
  const programmatic = assistantMessage(
    current.id,
    '<task id="task-zhihu" state="completed">\n<summary>SEARCH_ZHIHU</summary>\n<task_result>\nPROGRAM_HEAD\nPROGRAM_2\nPROGRAM_3\nPROGRAM_4\nPROGRAM_5\nPROGRAM_TAIL\n</task_result>\n</task>',
    100,
    20,
    0,
    undefined,
    "programmatic",
  )
  const messages = [
    userMessage(current.id, "USER_HEAD\nUSER_2\nUSER_3\nUSER_4\nUSER_5\nUSER_TAIL"),
    assistantMessage(
      current.id,
      "ASSISTANT_HEAD\nASSISTANT_2\nASSISTANT_3\nASSISTANT_4\nASSISTANT_5\nASSISTANT_TAIL",
      100,
      20,
      0,
      "TOOL_HEAD\nTOOL_2\nTOOL_3\nTOOL_4\nTOOL_5\nTOOL_TAIL",
      "normal",
      "grep",
    ),
    assistantMessage(
      current.id,
      "",
      100,
      20,
      0,
      "File created successfully",
      "write",
      "write",
      {
        file_path: "审核\\2610审核\\IC1-G2-2609审核意见.md",
        content:
          "WRITE_HEAD\nWRITE_2\nWRITE_3\nWRITE_4\nWRITE_5\nWRITE_6\nWRITE_7\nWRITE_8\nWRITE_9\nWRITE_10\nWRITE_11\nWRITE_TAIL",
      },
    ),
    {
      ...programmatic,
      parts: programmatic.parts.map((part) => ({ ...part, synthetic: true })),
    },
  ]
  const harness = renderTestApp({
    args: { sessionID: current.id },
    rows: 50,
    fetch: (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (pathname === `/session/${current.id}/message`) return Promise.resolve(Response.json(messages))
      if (pathname === `/session/${current.id}/todo`) return Promise.resolve(Response.json([]))
      if (pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    const main = await waitForFrame(
      harness,
      (frame) =>
        frame.includes("USER_TAIL") &&
        frame.includes("ASSISTANT_TAIL") &&
        frame.includes("WRITE_HEAD") &&
        frame.includes("Ctrl+Otodetails"),
    )
    expect(main).not.toContain("WRITE_TAIL")

    instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.setAltScreenActive(true)
    harness.stdin.write("\u000f")
    const collapsed = await waitForFrame(
      harness,
      (frame) =>
        frame.includes("Showingdetailedtranscript") &&
        frame.includes("USER_HEAD") &&
        frame.includes("ASSISTANT_HEAD") &&
        frame.includes("TOOL_HEAD") &&
        frame.includes("WRITE_HEAD") &&
        frame.includes("SEARCH_ZHIHU"),
    )
    expect(collapsed).not.toContain("USER_TAIL")
    expect(collapsed).not.toContain("ASSISTANT_TAIL")
    expect(collapsed).not.toContain("TOOL_TAIL")
    expect(collapsed).not.toContain("WRITE_TAIL")
    expect(collapsed).not.toContain("PROGRAM_TAIL")
    expect(collapsed.match(/…\+\d+lines/g)?.length).toBeGreaterThanOrEqual(5)
    expect(collapsed).not.toContain("(ctrl+otoexpand)")

    await clickFrameText(harness, "WRITE_HEAD")
    const writeExpanded = await waitForFrame(harness, (frame) => frame.includes("WRITE_TAIL"))
    expect(writeExpanded).not.toContain("USER_TAIL")
    expect(writeExpanded).not.toContain("ASSISTANT_TAIL")
    expect(writeExpanded).not.toContain("TOOL_TAIL")
    expect(writeExpanded).not.toContain("PROGRAM_TAIL")

    await clickFrameText(harness, "WRITE_HEAD")
    await waitForFrame(harness, (frame) => !frame.includes("WRITE_TAIL"))

    await clickFrameText(harness, "TOOL_HEAD")
    const searchExpanded = await waitForFrame(harness, (frame) => frame.includes("TOOL_TAIL"))
    expect(searchExpanded).not.toContain("USER_TAIL")
    expect(searchExpanded).not.toContain("ASSISTANT_TAIL")
    expect(searchExpanded).not.toContain("PROGRAM_TAIL")

    await clickFrameText(harness, "TOOL_HEAD")
    await waitForFrame(harness, (frame) => !frame.includes("TOOL_TAIL"))

    await clickFrameText(harness, "SEARCH_ZHIHU")
    const programExpanded = await waitForFrame(harness, (frame) => frame.includes("PROGRAM_TAIL"))
    expect(programExpanded).not.toContain("USER_TAIL")
    expect(programExpanded).not.toContain("ASSISTANT_TAIL")
    expect(programExpanded).not.toContain("TOOL_TAIL")

    await clickFrameText(harness, "SEARCH_ZHIHU")
    await waitForFrame(harness, (frame) => !frame.includes("PROGRAM_TAIL"))
    await clickFrameText(harness, "ASSISTANT_HEAD")
    const assistantExpanded = await waitForFrame(harness, (frame) => frame.includes("ASSISTANT_TAIL"))
    expect(assistantExpanded).not.toContain("USER_TAIL")
    expect(assistantExpanded).not.toContain("TOOL_TAIL")
    expect(assistantExpanded).not.toContain("PROGRAM_TAIL")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("ctrl+o virtualizes long transcripts and only expands the latest thinking block", async () => {
  const current = session("long-transcript", "Long transcript")
  const messages = [
    ...Array.from({ length: 40 }, (_, index) => {
      const suffix = String(index).padStart(3, "0")
      const message = assistantMessage(current.id, "ANSWER_" + suffix, 100 + index, 1, 0, undefined, suffix)
      return {
        ...message,
        parts: [
          ...message.parts,
          {
            id: "reasoning-" + suffix,
            sessionID: current.id,
            messageID: message.info.id,
            type: "reasoning",
            text:
              index === 0
                ? "EARLIEST_REASONING_MUST_NOT_RENDER"
                : index === 39
                  ? "LATEST_REASONING_MUST_RENDER"
                  : "reasoning-" + suffix,
          },
        ],
      }
    }),
    ...Array.from({ length: 250 }, (_, index) => {
      const message = assistantMessage(current.id, "", 0, 0, 0, undefined, "hidden-" + index)
      return {
        ...message,
        parts: [
          {
            id: "hidden-" + index,
            sessionID: current.id,
            messageID: message.info.id,
            type: "text",
            text: "<internal-placeholder>",
            synthetic: true,
          },
        ],
      }
    }),
  ]
  const harness = renderTestApp({
    args: { sessionID: current.id },
    fetch: (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (pathname === "/session/" + current.id + "/message") return Promise.resolve(Response.json(messages))
      if (pathname === "/session/" + current.id + "/todo") return Promise.resolve(Response.json([]))
      if (pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("Ctrl+Otodetails"))
    const openedAt = harness.chunks.length
    harness.stdin.write("\u000f")
    await waitFor(() => text(harness.chunks.slice(openedAt)).includes("ANSWER_039"))
    const detailed = await currentFrame(harness)
    expect(detailed).toContain("ANSWER_039")
    expect(detailed).toContain("LATEST_REASONING_MUST_RENDER")
    expect(detailed).not.toContain("ANSWER_000")
    expect(detailed).not.toContain("EARLIEST_REASONING_MUST_NOT_RENDER")
    expect(detailed).not.toContain("reasoning-050")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("context progress survives overlays and zero-token assistant placeholders", async () => {
  const current = {
    ...session("stable-tokens", "Stable tokens"),
    model: { providerID: "test", id: "model" },
  }
  const messages = [
    assistantMessage(current.id, "Used context", 41_000, 100, 2_000, undefined, "001"),
    assistantMessage(current.id, "Pending response", 0, 0, 0, undefined, "002"),
  ]
  const harness = renderTestApp({
    args: { sessionID: current.id },
    columns: 24,
    fetch: (request) => {
      const pathname = new URL(request instanceof Request ? request.url : request.toString()).pathname
      if (pathname === "/config/providers") {
        return Promise.resolve(
          Response.json({
            providers: [
              {
                id: "test",
                name: "Test provider",
                source: "custom",
                env: [],
                options: {},
                models: {
                  model: {
                    id: "model",
                    providerID: "test",
                    name: "Test model",
                    limit: { context: 100_000, output: 8_192 },
                  },
                },
              },
            ],
            default: {},
          }),
        )
      }
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (pathname === "/session/" + current.id + "/message") return Promise.resolve(Response.json(messages))
      if (pathname === "/session/" + current.id + "/todo") return Promise.resolve(Response.json([]))
      if (pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("▓▓▓▓░░░░░░43%"))
    for (const character of "/help") {
      harness.stdin.write(character)
      await Bun.sleep(25)
    }
    harness.stdin.write("\r")
    await waitFor(() => text(harness.chunks).includes("Commands"))
    const returnedAt = harness.chunks.length
    harness.stdin.write("\u001b")
    await waitFor(() => text(harness.chunks.slice(returnedAt)).includes("▓▓▓▓░░░░░░43%"))
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("Enter immediately clears and renders a prompt while its request is still pending", async () => {
  const current = {
    ...session("instant-submit", "Instant submit"),
    agent: "general",
    model: { providerID: "test", id: "model" },
  }
  const history = [
    assistantMessage(current.id, "Earlier response", 40_000, 100, 2_000, undefined, "000"),
    ...Array.from({ length: 200 }, (_, index) => ({
      ...assistantMessage(current.id, "", 0, 0, 0, undefined, String(index + 1).padStart(3, "0")),
      parts: [],
    })),
  ]
  let promptRequest: Request | undefined
  const requested: string[] = []
  const harness = renderTestApp({
    args: { sessionID: current.id },
    fetch: (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      requested.push(`${value.method} ${pathname}`)
      if (pathname === "/config/providers") {
        return Promise.resolve(
          Response.json({
            providers: [
              {
                id: "test",
                name: "Test provider",
                source: "custom",
                env: [],
                options: {},
                models: {
                  model: {
                    id: "model",
                    providerID: "test",
                    name: "DeepSeek V4 Flash (New)",
                    limit: { context: 128_000, output: 8_192 },
                  },
                },
              },
            ],
            default: {},
          }),
        )
      }
      if (pathname === "/agent") {
        return Promise.resolve(Response.json([agent("general", "all", true, "General-purpose agent")]))
      }
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (pathname === `/session/${current.id}` && value.method === "PATCH") {
        return Promise.resolve(Response.json(current))
      }
      if (pathname === `/session/${current.id}/message` && value.method === "GET") {
        return Promise.resolve(Response.json(history))
      }
      if (pathname === `/session/${current.id}/message` && value.method === "POST") {
        promptRequest = value.clone()
        return new Promise<Response>(() => {})
      }
      if (pathname === `/session/${current.id}/todo`) return Promise.resolve(Response.json([]))
      if (pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("DeepSeekV4Flash(New)"))
    for (const character of "IMMEDIATE_MESSAGE") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    await waitForFrame(harness, (frame) => frame.includes("IMMEDIATE_MESSAGE"))

    harness.stdin.write("\r")
    await waitFor(() => Boolean(promptRequest), 2000).catch((error) => {
      throw new Error(`${error}\nrequests: ${requested.join(", ")}\noutput: ${text(harness.chunks).slice(-1200)}`)
    })
    const frame = await waitForFrame(harness, (current) => current.includes("IMMEDIATE_MESSAGE"), 2000)
    expect(frame.match(/IMMEDIATE_MESSAGE/g)?.length).toBe(1)
    const body = (await promptRequest?.json()) as {
      messageID?: string
      parts?: Array<{ id?: string; text?: string }>
    }
    expect(body.messageID?.startsWith("msg_")).toBe(true)
    expect(body.parts?.[0]?.id?.startsWith("prt_")).toBe(true)
    expect(body.parts?.[0]?.text).toBe("IMMEDIATE_MESSAGE")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("a single escape interrupts the busy session", async () => {
  const current = session("busy", "Busy session")
  const requested: string[] = []
  const harness = renderTestApp({
    args: { sessionID: current.id },
    fetch: (request) => {
      const url = new URL(request instanceof Request ? request.url : request.toString())
      requested.push(url.pathname)
      if (url.pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (url.pathname === "/session") return Promise.resolve(Response.json([current]))
      if (url.pathname === "/session/status") return Promise.resolve(Response.json({ [current.id]: { type: "busy" } }))
      if (url.pathname === "/experimental/coordinator/state")
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("esctointerrupt"))
    const before = requested.filter((path) => path === `/session/${current.id}/abort`).length

    harness.stdin.write("\u001b")
    await waitFor(() => requested.filter((path) => path === `/session/${current.id}/abort`).length === before + 1)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("questions render as a direct CCB choice list without a search field", async () => {
  const current = session("question-session", "Question session")
  const harness = renderTestApp({
    args: { sessionID: current.id },
    fetch: (request) => {
      const url = new URL(request instanceof Request ? request.url : request.toString())
      if (url.pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (url.pathname === "/session") return Promise.resolve(Response.json([current]))
      if (url.pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (url.pathname === "/question") {
        return Promise.resolve(
          Response.json([
            {
              id: "question-1",
              sessionID: current.id,
              questions: [
                {
                  header: "New task",
                  question: "What should the pipeline deliver?",
                  options: [
                    { label: "Describe it directly", description: "Type the project in the next message" },
                    { label: "A small tool", description: "CLI or web application" },
                  ],
                  custom: false,
                },
              ],
            },
          ]),
        )
      }
      if (url.pathname === "/experimental/coordinator/state")
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    const output = await waitForFrame(harness, (frame) => frame.includes("Whatshouldthepipelinedeliver"))
    expect(output).toContain("directly")
    expect(output).toContain("nextmessage")
    expect(output).toContain("↑/↓tonavigate")
    expect(output).not.toContain("Filterchoices")
    expect(output).not.toContain("Filterortypeananswer")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("multiple CCB questions can be revisited and edited before one final submission", async () => {
  const current = session("multi-question-session", "Multi question session")
  let reply: Request | undefined
  const harness = renderTestApp({
    args: { sessionID: current.id },
    fetch: (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (pathname === `/session/${current.id}/message` || pathname === `/session/${current.id}/todo`) {
        return Promise.resolve(Response.json([]))
      }
      if (pathname === "/question") {
        return Promise.resolve(
          Response.json([
            {
              id: "multi-question",
              sessionID: current.id,
              questions: [
                {
                  header: "First",
                  question: "Choose the first answer",
                  options: [
                    { label: "One", description: "First initial choice" },
                    { label: "Two", description: "First revised choice" },
                  ],
                },
                {
                  header: "Second",
                  question: "Choose the second answer",
                  options: [
                    { label: "Alpha", description: "Second initial choice" },
                    { label: "Beta", description: "Second revised choice" },
                  ],
                },
              ],
            },
          ]),
        )
      }
      if (pathname === "/question/multi-question/reply") {
        reply = value.clone()
        return Promise.resolve(Response.json(true))
      }
      if (pathname === "/experimental/coordinator/state") {
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      }
      if (pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("Choosethefirstanswer"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Choosethesecondanswer"))

    harness.stdin.write("\u001b[D")
    await waitForFrame(harness, (frame) => frame.includes("Choosethefirstanswer"))
    harness.stdin.write("\u001b[B")
    await currentFrame(harness)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Choosethesecondanswer"))

    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Reviewyouranswers") && frame.includes("Alpha"))
    harness.stdin.write("\u001b[D")
    await waitForFrame(harness, (frame) => frame.includes("Choosethesecondanswer"))
    harness.stdin.write("\u001b[B")
    await currentFrame(harness)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Reviewyouranswers") && frame.includes("Beta")).catch(
      async (error) => {
        throw new Error(`${error}\nEarly reply: ${reply ? await reply.clone().text() : "none"}`)
      },
    )

    expect(reply).toBeUndefined()
    harness.stdin.write("\r")
    await waitFor(() => Boolean(reply))
    expect(await reply?.json()).toEqual({ answers: [["Two"], ["Beta"]] })
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("CCB custom answer persists and remains editable after returning from review", async () => {
  const current = session("custom-question-session", "Custom question session")
  let reply: Request | undefined
  const harness = renderTestApp({
    args: { sessionID: current.id },
    fetch: (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (pathname === `/session/${current.id}/message` || pathname === `/session/${current.id}/todo`) {
        return Promise.resolve(Response.json([]))
      }
      if (pathname === "/question") {
        return Promise.resolve(
          Response.json([
            {
              id: "custom-question",
              sessionID: current.id,
              questions: [
                {
                  header: "Custom",
                  question: "Choose or type an answer",
                  options: [{ label: "Preset", description: "Use the preset" }],
                },
                {
                  header: "Confirm",
                  question: "Continue with this answer",
                  options: [{ label: "Continue", description: "Continue to review" }],
                },
              ],
            },
          ]),
        )
      }
      if (pathname === "/question/custom-question/reply") {
        reply = value.clone()
        return Promise.resolve(Response.json(true))
      }
      if (pathname === "/experimental/coordinator/state") return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      if (pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("Chooseortypeananswer"))
    harness.stdin.write("\u001b[B")
    await currentFrame(harness)
    harness.stdin.write("custom")
    await waitForFrame(harness, (frame) => frame.includes("custom"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Continuewiththisanswer"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Reviewyouranswers") && frame.includes("custom"))

    harness.stdin.write("\u001b[D")
    await waitForFrame(harness, (frame) => frame.includes("Continuewiththisanswer"))
    harness.stdin.write("\u001b[D")
    await waitForFrame(harness, (frame) => frame.includes("Chooseortypeananswer") && frame.includes("custom"))
    harness.stdin.write("!")
    await waitForFrame(harness, (frame) => frame.includes("custom!"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Continuewiththisanswer"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Reviewyouranswers") && frame.includes("custom!"))

    expect(reply).toBeUndefined()
    harness.stdin.write("\r")
    await waitFor(() => Boolean(reply))
    expect(await reply?.json()).toEqual({ answers: [["custom!"], ["Continue"]] })
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("CCB multi-select answer remains editable after returning from review", async () => {
  const current = session("multi-select-session", "Multi select session")
  let reply: Request | undefined
  const harness = renderTestApp({
    args: { sessionID: current.id },
    fetch: (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      const pathname = new URL(value.url).pathname
      if (pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (pathname === "/session") return Promise.resolve(Response.json([current]))
      if (pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (pathname === `/session/${current.id}/message` || pathname === `/session/${current.id}/todo`) {
        return Promise.resolve(Response.json([]))
      }
      if (pathname === "/question") {
        return Promise.resolve(
          Response.json([
            {
              id: "multi-select-question",
              sessionID: current.id,
              questions: [
                {
                  header: "Colors",
                  question: "Choose colors",
                  multiple: true,
                  options: [
                    { label: "Red", description: "Keep this color" },
                    { label: "Blue", description: "Remove this color later" },
                  ],
                },
                {
                  header: "Confirm",
                  question: "Continue with these colors",
                  options: [{ label: "Continue", description: "Continue to review" }],
                },
              ],
            },
          ]),
        )
      }
      if (pathname === "/question/multi-select-question/reply") {
        reply = value.clone()
        return Promise.resolve(Response.json(true))
      }
      if (pathname === "/experimental/coordinator/state") return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      if (pathname === "/experimental/dynamic-workflow/state") {
        return Promise.resolve(Response.json({ named: [], runs: [] }))
      }
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitForFrame(harness, (frame) => frame.includes("Choosecolors"))
    harness.stdin.write("\r")
    await currentFrame(harness)
    harness.stdin.write("\u001b[B")
    await currentFrame(harness)
    harness.stdin.write("\r")
    await currentFrame(harness)
    harness.stdin.write("\u001b[B")
    await currentFrame(harness)
    harness.stdin.write("\u001b[B")
    await currentFrame(harness)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Continuewiththesecolors"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Reviewyouranswers") && frame.includes("Red,Blue"))

    harness.stdin.write("\u001b[D")
    await waitForFrame(harness, (frame) => frame.includes("Continuewiththesecolors"))
    harness.stdin.write("\u001b[D")
    await waitForFrame(harness, (frame) => frame.includes("Choosecolors"))
    harness.stdin.write("\u001b[B")
    await currentFrame(harness)
    harness.stdin.write("\r")
    await currentFrame(harness)
    harness.stdin.write("\u001b[B")
    await currentFrame(harness)
    harness.stdin.write("\u001b[B")
    await currentFrame(harness)
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Continuewiththesecolors"))
    harness.stdin.write("\r")
    await waitForFrame(harness, (frame) => frame.includes("Reviewyouranswers") && frame.includes("Red"))

    expect(reply).toBeUndefined()
    harness.stdin.write("\r")
    await waitFor(() => Boolean(reply))
    expect(await reply?.json()).toEqual({ answers: [["Red"], ["Continue"]] })
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("the real prompt only renders current-directory files and folders after at-sign", async () => {
  const requested: string[] = []
  const harness = renderTestApp({
    fetch: (request) => {
      const url = new URL(request instanceof Request ? request.url : request.toString())
      requested.push(`${url.pathname}?${url.searchParams.toString()}`)
      if (url.pathname === "/find/file") return Promise.resolve(Response.json(["review/docs/"]))
      if (url.pathname === "/agent") {
        return Promise.resolve(
          Response.json([agent("review-helper", "subagent", true, "AGENT_MUST_NOT_APPEAR_IN_AT_COMPLETION")]),
        )
      }
      if (url.pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (url.pathname === "/session/status") return Promise.resolve(Response.json({}))
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("manualmodeon"))
    for (const character of "@review") {
      harness.stdin.write(character)
      await Bun.sleep(10)
    }
    await waitFor(() => requested.some((path) => path.startsWith("/find/file?query=review"))).catch((error) => {
      throw new Error(`${error}\nrequests: ${requested.join(", ")}\noutput: ${text(harness.chunks).slice(-1200)}`)
    })
    const completion = await waitForFrame(harness, (frame) => frame.includes("docs/"))
    expect(completion).toContain("docs/")
    expect(completion).not.toContain("AGENT_MUST_NOT_APPEAR_IN_AT_COMPLETION")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("the CCB task footer opens and steers a background agent without switching the host session", async () => {
  const now = Date.now()
  const root = {
    ...session("root-task-panel", "Root session"),
    agent: "general",
    model: { providerID: "test", id: "model" },
    time: { created: now - 10_000, updated: now },
  }
  const child = {
    ...session("child-task-panel", "@explore subagent", root.id, undefined, "explore"),
    model: { providerID: "test", id: "model" },
    time: { created: now - 5_000, updated: now },
  }
  const taskMessage = {
    ...assistantMessage(root.id, "", 10, 2, 0),
    parts: [
      {
        id: "tool-task-panel",
        sessionID: root.id,
        messageID: `msg-${root.id}`,
        type: "tool",
        callID: "call-task-panel",
        tool: "Task",
        state: {
          status: "completed",
          input: { subagent_type: "explore", description: "Inspect task panel behavior" },
          output: "",
          title: "Inspect task panel behavior",
          metadata: { background: true, sessionId: child.id, jobId: "job-task-panel" },
          time: { start: now - 5_000, end: now - 1_000 },
        },
      },
    ],
  }
  const requested: Request[] = []
  const harness = renderTestApp({
    args: { sessionID: root.id },
    trackState: true,
    fetch: async (request, init) => {
      const value = request instanceof Request ? request : new Request(request, init)
      requested.push(value.clone())
      const url = new URL(value.url)
      if (url.pathname === "/config/providers") {
        return Response.json({
          providers: [
            {
              id: "test",
              name: "Test provider",
              source: "custom",
              env: [],
              options: {},
              models: {
                model: {
                  id: "model",
                  providerID: "test",
                  name: "Test model",
                  limit: { context: 128_000, output: 8_192 },
                },
              },
            },
          ],
          default: {},
        })
      }
      if (url.pathname === "/agent") {
        return Response.json([
          agent("general", "all", true, "General-purpose agent"),
          agent("explore", "subagent", true, "Explore agent"),
        ])
      }
      if (url.pathname === "/session") return Response.json([root, child])
      if (url.pathname === "/session/status") {
        return Response.json({ [root.id]: { type: "idle" }, [child.id]: { type: "busy" } })
      }
      if (url.pathname === `/session/${root.id}` && value.method === "PATCH") return Response.json(root)
      if (url.pathname === `/session/${root.id}/message` && value.method === "GET") {
        return Response.json([userMessage(root.id, "Start background work"), taskMessage])
      }
      if (url.pathname === `/session/${root.id}/todo`) return Response.json([])
      if (url.pathname === `/session/${child.id}/message` && value.method === "GET") {
        return Response.json([
          userMessage(child.id, "Inspect task panel behavior"),
          assistantMessage(child.id, "CHILD_AGENT_TRANSCRIPT", 20, 5, 0),
        ])
      }
      if (url.pathname === `/session/${child.id}/message` && value.method === "POST") return Response.json({})
      if (url.pathname === "/experimental/coordinator/state") return Response.json({ tasks: [], jobs: [] })
      if (url.pathname === "/experimental/dynamic-workflow/state") {
        return Response.json({
          named: [],
          runs: [
            {
              runId: "run-task-panel",
              workflowName: "deep-research",
              status: "running",
              phases: [],
              declaredPhases: [],
              currentPhase: null,
              agents: [{ id: 1, status: "running" }],
              agentCount: 1,
              startedAt: now - 2_000,
              updatedAt: now,
            },
          ],
        })
      }
      return Response.json([])
    },
  })
  try {
    await waitForFrame(
      harness,
      (frame) => frame.includes("2backgroundtasks") && frame.includes("explore:Inspecttaskpanelbehavior"),
    )
    harness.stdin.write("\u001b[B")
    await Bun.sleep(30)
    harness.stdin.write("\r")
    await waitForFrame(
      harness,
      (frame) =>
        frame.includes("Backgroundtasks") &&
        frame.includes("Localagents") &&
        frame.includes("Workflows") &&
        frame.includes("deep-research"),
    )
    harness.stdin.write("\u001b[B")
    await Bun.sleep(30)
    harness.stdin.write("\r")
    const workflowTask = await waitForFrame(
      harness,
      (frame) => frame.includes("Workflowdetail") && frame.includes("deep-research"),
    )
    expect(workflowTask).toContain("0/1agents")
    expect(workflowTask).not.toContain("Use/workflowtoviewphaseandagentprogress")
    harness.stdin.write("\u001b[D")
    await waitForFrame(harness, (frame) => frame.includes("Dynamic·model-generatedworkflow") && frame.includes("deep-research"))
    harness.stdin.write("\u001b")
    await waitForFrame(harness, (frame) => frame.includes("2backgroundtasks") && frame.includes("●main"))

    harness.stdin.write("\u001b[B")
    await Bun.sleep(30)
    harness.stdin.write("\u001b[B")
    await Bun.sleep(30)
    harness.stdin.write("\u001b[B")
    await Bun.sleep(30)
    harness.stdin.write("\r")
    await waitFor(() =>
      requested.some(
        (request) => new URL(request.url).pathname === `/session/${child.id}/message` && request.method === "GET",
      ),
    )
    await waitForFrame(harness, (frame) => frame.includes("CHILD_AGENT_TRANSCRIPT") && frame.includes("@explore"))
    expect(harness.appState()?.sessionID).toBe(root.id)

    harness.stdin.write("\u001b[A")
    await Bun.sleep(30)
    harness.stdin.write("\u001b[A")
    await Bun.sleep(30)
    harness.stdin.write("\u001b[A")
    await Bun.sleep(50)
    for (const character of "STEER_FROM_PANEL") {
      harness.stdin.write(character)
      await Bun.sleep(5)
    }
    harness.stdin.write("\r")
    await waitFor(() =>
      requested.some(
        (request) => new URL(request.url).pathname === `/session/${child.id}/message` && request.method === "POST",
      ),
    ).catch((error) => {
      throw new Error(
        `${error}\nrequests: ${requested.map((request) => `${request.method} ${new URL(request.url).pathname}`).join(", ")}\nframe: ${frontScreen(harness)}`,
      )
    })
    expect(
      requested.some(
        (request) => new URL(request.url).pathname === `/session/${root.id}/message` && request.method === "POST",
      ),
    ).toBe(false)
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

test("a child agent shows the CCB return hint and left arrow opens its parent", async () => {
  const requested: string[] = []
  const sessions = [session("child", "@reviewer subagent", "parent"), session("parent", "Parent session")]
  const harness = renderTestApp({
    args: { sessionID: "child" },
    fetch: (request) => {
      const url = new URL(request instanceof Request ? request.url : request.toString())
      requested.push(url.pathname)
      if (url.pathname === "/config/providers") return Promise.resolve(Response.json({ providers: [], default: {} }))
      if (url.pathname === "/session") return Promise.resolve(Response.json(sessions))
      if (url.pathname === "/session/status") return Promise.resolve(Response.json({}))
      if (url.pathname === "/experimental/coordinator/state")
        return Promise.resolve(Response.json({ tasks: [], jobs: [] }))
      return Promise.resolve(Response.json([]))
    },
  })
  try {
    await waitFor(() => text(harness.chunks).includes("←toreturn"))
    expect(text(harness.chunks)).toContain("@reviewer")
    expect(text(harness.chunks)).toContain("←toreturn")

    harness.stdin.write("\u001B[D")
    await waitFor(() => requested.includes("/session/parent/message"))

    expect(requested).toContain("/session/parent/message")
  } finally {
    harness.instance.unmount()
    harness.instance.cleanup()
  }
})

function renderTestApp(options?: {
  args?: TuiInput["args"]
  fetch?: typeof fetch
  trackPermissionMode?: boolean
  trackState?: boolean
  events?: TuiInput["events"]
  columns?: number
  rows?: number
  keybindings?: boolean
}) {
  const stdout = Object.assign(new PassThrough(), {
    columns: options?.columns ?? 100,
    rows: options?.rows ?? 30,
    isTTY: true,
  })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const chunks: string[] = []
  let permissionMode: PermissionMode = options?.args?.auto ? "auto" : "default"
  let appState: AppState | undefined
  stdout.on("data", (chunk) => chunks.push(chunk.toString()))
  const input: TuiInput = {
    url: "http://stodex.test",
    args: options?.args ?? {},
    config: TuiConfig.resolve({}, { terminalSuspend: false }),
    fetch:
      options?.fetch ??
      ((request) => {
        if (new URL(request instanceof Request ? request.url : request.toString()).pathname === "/find/file") {
          return Promise.resolve(Response.json(["src/app.tsx", "src/state.tsx"]))
        }
        return new Promise<Response>(() => {})
      }),
    events: options?.events ?? { subscribe: async () => () => {} },
  }
  const app = (
    <AppStateProvider input={input}>
      {options?.trackPermissionMode ? <PermissionModeProbe onChange={(mode) => (permissionMode = mode)} /> : null}
      {options?.trackState ? <AppStateProbe onChange={(state) => (appState = state)} /> : null}
      <TuiApp input={input} onExit={() => {}} />
    </AppStateProvider>
  )
  const instance = renderSync(
    <ThemeProvider initialState="dark">
      {options?.keybindings !== false ? (
        <KeybindingSetup loadBindings={loadBindings} subscribeToChanges={subscribeToChanges}>
          {app}
        </KeybindingSetup>
      ) : app}
    </ThemeProvider>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  )
  return { chunks, stdin, stdout, instance, permissionMode: () => permissionMode, appState: () => appState }
}

const loadBindings = () => ({
  bindings: parseBindings([
    {
      context: "Select",
      bindings: {
        up: "select:previous",
        down: "select:next",
        j: "select:next",
        k: "select:previous",
        "ctrl+n": "select:next",
        "ctrl+p": "select:previous",
        enter: "select:accept",
        escape: "select:cancel",
      },
    },
    {
      context: "Tabs",
      bindings: {
        tab: "tabs:next",
        "shift+tab": "tabs:previous",
        right: "tabs:next",
        left: "tabs:previous",
      },
    },
  ]),
  warnings: [],
})

const subscribeToChanges = () => () => {}

function PermissionModeProbe({ onChange }: { onChange: (mode: PermissionMode) => void }) {
  const permissionMode = useAppState((state) => state.permissionMode)
  onChange(permissionMode)
  return null
}

function AppStateProbe({ onChange }: { onChange: (state: AppState) => void }) {
  const state = useAppState((current) => current)
  onChange(state)
  return null
}

function text(chunks: string[]) {
  return stripAnsi(chunks.join("")).replace(/\s/g, "")
}

function workflowLeftColumn(screen: string, height: number) {
  const lines = screen.split("\n")
  const start = lines.findIndex((line) => line.replace(/\s/g, "").includes("Agents/Phases"))
  if (start < 0) throw new Error(`Workflow left column not found in frame:\n${screen}`)
  return lines
    .slice(start, start + height)
    .map((line) => {
      const divider = line.indexOf("│", 1)
      return (divider < 0 ? line : line.slice(0, divider + 1)).replace(/\s/g, "")
    })
    .join("\n")
}

async function clickFrameText(harness: ReturnType<typeof renderTestApp>, marker: string | readonly string[]) {
  const instance = instances.get(harness.stdout as unknown as NodeJS.WriteStream)
  const markers = typeof marker === "string" ? [marker] : marker
  let lines: string[] = []
  for (let waited = 0; waited < 4000; waited += 20) {
    lines = frontScreen(harness).split("\n")
    const row = lines.findIndex((line) => markers.some((value) => line.includes(value)))
    if (row >= 0) {
      const visible = markers.find((value) => lines[row]!.includes(value))!
      expect(instance?.dispatchClick(lines[row]!.indexOf(visible), row)).toBe(true)
      return
    }
    await Bun.sleep(20)
  }
  throw new Error(`Clickable text not found: ${markers.join(", ")}\n${lines.join("\n")}`)
}

function frontScreen(harness: ReturnType<typeof renderTestApp>) {
  const screen = (
    instances.get(harness.stdout as unknown as NodeJS.WriteStream) as unknown as {
      frontFrame: Frame
    }
  ).frontFrame.screen
  return Array.from({ length: screen.height }, (_, row) =>
    Array.from({ length: screen.width }, (_, column) => cellAt(screen, column, row)?.char ?? " ").join(""),
  ).join("\n")
}

function testProvider(id: string, name: string, modelID: string, modelName: string) {
  return {
    id,
    name,
    source: "custom",
    env: [],
    options: {},
    models: {
      [modelID]: {
        id: modelID,
        providerID: id,
        name: modelName,
        limit: { context: 128_000, output: 8_192 },
      },
    },
  }
}

function expectSingleWorkflowSelection(harness: ReturnType<typeof renderTestApp>, labels: string[], selected: number) {
  const screen = (
    instances.get(harness.stdout as unknown as NodeJS.WriteStream) as unknown as {
      frontFrame: Frame
    }
  ).frontFrame.screen
  const lines = Array.from({ length: screen.height }, (_, row) =>
    Array.from({ length: screen.width }, (_, column) => cellAt(screen, column, row)?.char ?? " ").join(""),
  )
  const backgroundCells = labels.map((label) => {
    const row = lines.findIndex((line) => {
      const leftBorder = line.indexOf("│")
      const divider = line.indexOf("│", leftBorder + 1)
      return divider > leftBorder && line.slice(leftBorder + 1, divider).includes(label)
    })
    if (row < 0) throw new Error(`Workflow Agent row not found: ${label}\n${lines.join("\n")}`)
    const leftBorder = lines[row]!.indexOf("│")
    const divider = lines[row]!.indexOf("│", leftBorder + 1)
    return Array.from({ length: divider - leftBorder - 2 }, (_, index) =>
      cellAt(screen, leftBorder + index + 1, row),
    ).filter((cell) => cell?.char === " " && (cell.styleId & 1) === 1).length
  })
  expect(backgroundCells[selected]).toBeGreaterThan(0)
  expect(
    backgroundCells.filter((count) => count > 0),
    JSON.stringify({ selected, backgroundCells }),
  ).toHaveLength(1)
}

function spinnerSeconds(frame: string) {
  const value = frame.match(/\((\d+)s(?:·[^)]*)?·esctointerrupt\)/)?.[1]
  if (!value) throw new Error(`Spinner elapsed time not found in frame: ${frame}`)
  return Number(value)
}

async function currentFrame(harness: ReturnType<typeof renderTestApp>) {
  return (await currentScreen(harness)).replace(/\s/g, "")
}

async function currentScreen(harness: ReturnType<typeof renderTestApp>) {
  await Bun.sleep(10)
  const startedAt = harness.chunks.length
  instances.get(harness.stdout as unknown as NodeJS.WriteStream)?.forceRedraw()
  await waitFor(() => harness.chunks.length > startedAt)
  return stripAnsi(harness.chunks.slice(startedAt).join("")).replace(/\r/g, "")
}

async function waitForFrame(
  harness: ReturnType<typeof renderTestApp>,
  check: (frame: string) => boolean,
  timeoutMs = 4000,
) {
  let lastFrame = ""
  for (let waited = 0; waited < timeoutMs; waited += 100) {
    lastFrame = await currentFrame(harness)
    if (check(lastFrame)) {
      // stdout can emit during Ink's commit before passive input handlers finish mounting.
      await Bun.sleep(10)
      return lastFrame
    }
    await Bun.sleep(100)
  }
  throw new Error(`Timed out after ${timeoutMs}ms\nLast frame:\n${lastFrame}`)
}

function session(id: string, title: string, parentID?: string, metadata?: Record<string, unknown>, agentName?: string) {
  return {
    id,
    slug: id,
    projectID: "project",
    directory: "D:\\techCode",
    parentID,
    title,
    agent: agentName,
    metadata,
    version: "1",
    time: { created: 1, updated: 1 },
  }
}

function assistantMessage(
  sessionID: string,
  content: string,
  input: number,
  output: number,
  cacheRead: number,
  toolOutput?: string,
  idSuffix?: string,
  tool = "shell",
  toolInput?: Record<string, unknown>,
) {
  const messageID = `msg-${sessionID}${idSuffix ? `-${idSuffix}` : ""}`
  return {
    info: {
      id: messageID,
      sessionID,
      role: "assistant",
      parentID: `user-${sessionID}`,
      providerID: "test",
      modelID: "model",
      mode: "general",
      agent: "general",
      path: { cwd: "D:\\techCode", root: "D:\\techCode" },
      cost: 0,
      tokens: { input, output, reasoning: 0, cache: { read: cacheRead, write: 0 } },
      time: { created: Date.now() },
    },
    parts: [
      {
        id: `part-${messageID}`,
        sessionID,
        messageID,
        type: "text",
        text: content,
      },
      ...(toolOutput
        ? [
            {
              id: `tool-${messageID}`,
              sessionID,
              messageID,
              type: "tool",
              callID: `call-${messageID}`,
              tool,
              state: {
                status: "completed",
                input: toolInput ?? (tool === "grep" ? { pattern: "难度标注错误" } : { command: "verify" }),
                output: toolOutput,
                title: "Verify child work",
                metadata: {},
                time: { start: Date.now(), end: Date.now() },
              },
            },
          ]
        : []),
    ],
  }
}

function userMessage(sessionID: string, content: string) {
  return {
    info: {
      id: `user-${sessionID}`,
      sessionID,
      role: "user",
      agent: "general",
      model: { providerID: "test", modelID: "model" },
      time: { created: Date.now() - 1 },
    },
    parts: [
      {
        id: `prompt-${sessionID}`,
        sessionID,
        messageID: `user-${sessionID}`,
        type: "text",
        text: content,
      },
    ],
  }
}

function permissionAsked(id: string, sessionID: string, pattern: string): GlobalEvent {
  return {
    directory: "D:\\techCode",
    payload: {
      type: "permission.asked",
      properties: {
        id,
        sessionID,
        permission: "bash",
        patterns: [pattern],
        metadata: {},
        always: [],
      },
    },
  }
}

function agent(name: string, mode: "subagent" | "primary" | "all", native: boolean, description?: string) {
  return {
    name,
    description,
    mode,
    native,
    permission: [],
    options: {},
  }
}

function agentsFetch(updates: unknown[] = []) {
  return async (request: RequestInfo | URL, init?: RequestInit) => {
    const value = request instanceof Request ? request : new Request(request, init)
    const url = new URL(value.url)
    if (url.pathname === "/config/providers") {
      return Response.json({
        providers: [
          {
            id: "test",
            name: "Test provider",
            source: "custom",
            env: [],
            options: {},
            models: {
              model: {
                id: "model",
                providerID: "test",
                name: "DeepSeek V4 Flash (New)",
                limit: { context: 128_000, output: 8_192 },
              },
            },
          },
        ],
        default: {},
      })
    }
    if (url.pathname === "/agent") {
      return Response.json([
        agent("main", "primary", true, "legacy main"),
        agent("build", "primary", true, "legacy build"),
        agent("general", "all", true, "General-purpose agent"),
        agent("compaction", "primary", true, "Compaction agent"),
        agent("title", "primary", true, "Title agent"),
        agent("summary", "primary", true, "Summary agent"),
        agent("explore", "subagent", true, "Explore agent"),
        agent("plan", "all", true, "Planning agent"),
        agent("intake", "subagent", true, "Static Workflow intake agent"),
        agent("architect", "subagent", true, "Static Workflow architect agent"),
        agent("scheduler", "subagent", true, "Static Workflow scheduler agent"),
        agent("worker", "subagent", true, "Static Workflow worker agent"),
        agent("reviewer", "subagent", true, "Static Workflow reviewer agent"),
      ])
    }
    if (url.pathname === "/config" && value.method === "PATCH") {
      updates.push(await value.json())
      return Response.json({})
    }
    if (url.pathname === "/path") {
      return Response.json({
        home: "C:\\Users\\PC",
        state: "C:\\Users\\PC\\.local\\state\\stodex",
        config: "C:\\Users\\PC\\.config\\stodex",
        worktree: "D:\\techCode",
        directory: "D:\\techCode",
      })
    }
    if (url.pathname === "/project/current") {
      return Response.json({ id: "project", worktree: "D:\\techCode", vcs: "git", time: { created: 1 } })
    }
    if (url.pathname === "/global/config" || url.pathname === "/config") {
      return Response.json({ autoMemoryEnabled: true, autoDreamEnabled: true })
    }
    if (url.pathname === "/session/status") return Response.json({})
    return Response.json([])
  }
}
