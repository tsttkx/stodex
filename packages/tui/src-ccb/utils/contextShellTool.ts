import { randomUUID } from "crypto"
import { z } from "zod/v4"
import { findToolByName, type ToolUseContext } from "../Tool.js"
import type { CanUseToolFn } from "../types/permissions.js"
import type { ShellProgress } from "../../src-claude/types/tools.js"
import { AbortError, MalformedCommandError } from "./errors.js"
import { createAssistantMessage } from "./messages.js"
import { hasPermissionsToUseTool } from "./permissions/permissions.js"

const shellProgressSchema = z.object({
  type: z.enum(["bash_progress", "powershell_progress"]),
  output: z.string(),
  fullOutput: z.string(),
  elapsedTimeSeconds: z.number().nonnegative().optional(),
  totalLines: z.number().nonnegative().optional(),
  totalBytes: z.number().nonnegative().optional(),
  taskId: z.string().optional(),
  timeoutMs: z.number().nonnegative().optional(),
})

const shellResultSchema = z
  .object({
    stdout: z.string(),
    stderr: z.string(),
    interrupted: z.boolean(),
  })
  .passthrough()

// A copied context owns its tool registry and permission callback. Importing a
// concrete native shell would pair it with a different AppState/command store.
export async function callContextShellTool(
  context: ToolUseContext & { canUseTool?: CanUseToolFn },
  name: "Bash" | "PowerShell",
  input: { command: string; dangerouslyDisableSandbox?: boolean },
  onProgress?: (progress: ShellProgress) => void,
) {
  const tool = findToolByName(context.options.tools, name)
  if (!tool) throw new MalformedCommandError(`${name} is unavailable in this command context.`)
  if (context.abortController.signal.aborted) throw new AbortError()
  const parsed = tool.inputSchema.safeParse(input)
  if (!parsed.success) throw new MalformedCommandError(`Invalid ${name} command: ${parsed.error.message}`)
  const parent = createAssistantMessage({ content: [] })
  const toolUseID = randomUUID()
  const canUseTool = context.canUseTool ?? hasPermissionsToUseTool
  const permission = await canUseTool(tool, parsed.data, context, parent, toolUseID)
  if (permission.behavior !== "allow") {
    throw new MalformedCommandError(permission.message || `${name} permission denied.`)
  }
  if (context.abortController.signal.aborted) throw new AbortError()
  const permittedInput = tool.inputSchema.parse(permission.updatedInput ?? parsed.data)
  // User shell commands and prompt substitutions have always called the shell
  // directly. Shell safety checks must remain in call(), not validateInput().
  const response = await tool.call(permittedInput, context, canUseTool, parent, ({ data }: { data: unknown }) => {
    const progress = shellProgressSchema.safeParse(data)
    if (progress.success) onProgress?.(progress.data)
  })
  const result = shellResultSchema.safeParse(response.data)
  if (!result.success) throw new Error(`Invalid ${name} result: ${result.error.message}`)
  return { tool, data: result.data }
}
