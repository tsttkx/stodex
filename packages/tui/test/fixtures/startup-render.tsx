import { renderSync, ThemeProvider } from "@anthropic/ink"
import { PassThrough } from "node:stream"
import React from "react"
import stripAnsi from "strip-ansi"
import { ClaudeAppStateProvider } from "../../src-claude/stodex/runtime"
import { enableConfigs } from "../../src-claude/utils/config"
import { TuiApp } from "../../src-ink/app"
import { TuiConfig } from "../../src-ink/config"
import { AppStateProvider } from "../../src-ink/state"
import type { TuiInput } from "../../src-ink/types"

enableConfigs()
const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
const stdin = Object.assign(new PassThrough(), {
  isTTY: true,
  setRawMode: () => stdin,
  ref: () => stdin,
  unref: () => stdin,
})
const chunks: string[] = []
stdout.on("data", (chunk) => chunks.push(chunk.toString()))
const input: TuiInput = {
  url: "http://startup.test",
  directory: process.cwd(),
  configDirectory: process.env.STODEX_CONFIG_DIR,
  args: {},
  config: TuiConfig.resolve({}, { terminalSuspend: false }),
  fetch: () => new Promise<Response>(() => {}),
  events: { subscribe: async () => () => {} },
}
const instance = renderSync(
  <ThemeProvider initialState="dark">
    <ClaudeAppStateProvider>
      <AppStateProvider input={input}>
        <TuiApp input={input} onExit={() => {}} />
      </AppStateProvider>
    </ClaudeAppStateProvider>
  </ThemeProvider>,
  {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  },
)
try {
  await waitFor("Message Stodex")
  stdin.write("STARTUP_INPUT")
  await waitFor("STARTUP_INPUT")
  const optional = Object.keys(require.cache).map(file => file.replaceAll("\\", "/")).filter(file =>
    /(?:\/lodash-es\/(?:pickBy|cloneDeep|sumBy)\.js|\/src-ink\/mcp-panel\.tsx)$/.test(file))
  if (optional.length) throw new Error(`Ordinary input loaded optional operations: ${optional.join(", ")}`)
  const specialized = Object.keys(require.cache).map(file => file.replaceAll("\\", "/")).filter(file =>
    /\/src-claude\/components\/(?:CompactSummary|messages\/(?:AdvisorMessage|AssistantRedactedThinkingMessage|AssistantToolUseMessage|AttachmentMessage|CollapsedReadSearchContent|CompactBoundaryMessage|GroupedToolUseContent|SystemTextMessage|UserImageMessage|UserToolResultMessage\/UserToolResultMessage))\.tsx$/.test(file))
  if (specialized.length) throw new Error(`Ordinary input loaded specialized message views: ${specialized.join(", ")}`)
  await import("../../src-ink/claude-mcp-panel")
  await import("../../src-ink/claude-help-panel")
  await import("../../src-ink/workflow/WorkflowsPanel")
  const executionModules = Object.keys(require.cache)
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => /src-(claude|ccb)\/(?:utils\/(?:messages|permissions\/permissionSetup)\.ts|services\/api\.ts|tools\/(?:AgentTool\/AgentTool|BashTool\/BashTool)\.tsx|components\/LogoV2\/LogoV2\.tsx)$/.test(file))
  if (executionModules.length) throw new Error(`Startup loaded execution modules: ${executionModules.join(", ")}`)
  const providers = Object.keys(require.cache)
    .map(file => file.replaceAll("\\", "/"))
    .filter(file => /packages\/llm\/src\/(?:route|providers|protocols)\//.test(file))
  if (providers.length) throw new Error(`UI startup loaded model execution: ${providers.join(", ")}`)
} finally {
  instance.unmount()
  instance.cleanup()
}
process.stdout.write("STARTUP_BOUNDARY_OK\n")
process.exit(0)

async function waitFor(text: string) {
  const deadline = Date.now() + 5_000
  while (!stripAnsi(chunks.join("")).replace(/\s/g, "").includes(text.replace(/\s/g, ""))) {
    if (Date.now() > deadline) throw new Error(`Startup did not render ${text}`)
    await Bun.sleep(10)
  }
}
