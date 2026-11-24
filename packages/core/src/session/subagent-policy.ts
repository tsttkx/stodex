export * as SubagentPolicy from "./subagent-policy"

import { ToolDefinition } from "@stodex-ai/llm"
import { ToolRegistry } from "../tool/registry"

export type Info = {
  interactive: boolean
  teamsEnabled?: boolean
  forkMode: boolean
  backgroundDisabled: boolean
  maxDepth: number
  maxConcurrent: number
}

export function resolve(interactive: boolean, env = process.env): Info {
  const fork = env.STODEX_FORK_SUBAGENT ?? env.CLAUDE_CODE_FORK_SUBAGENT
  return {
    interactive,
    teamsEnabled: ["1", "true"].includes(
      (env.STODEX_EXPERIMENTAL_AGENT_TEAMS ?? env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS ?? "").toLowerCase(),
    ),
    forkMode: fork === undefined ? interactive : ["1", "true"].includes(fork.toLowerCase()),
    backgroundDisabled: ["1", "true"].includes(
      (env.STODEX_DISABLE_BACKGROUND_TASKS ?? env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS ?? "").toLowerCase(),
    ),
    maxDepth: positive(env.STODEX_MAX_SUBAGENT_SPAWN_DEPTH ?? env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH, 3),
    maxConcurrent: positive(env.STODEX_MAX_CONCURRENT_SUBAGENTS ?? env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS, 20),
  }
}

export function background(policy: Info, requested?: boolean, configured?: boolean) {
  if (policy.backgroundDisabled) return false
  return policy.forkMode || configured === true || requested === true
}

export function teammate(
  policy: Info,
  input: {
    lead: boolean
    workflow: boolean
    name?: string
    contextMode?: "fresh" | "fork"
    isolation?: "worktree"
  },
) {
  return (
    policy.interactive &&
    policy.teamsEnabled === true &&
    input.lead &&
    !input.workflow &&
    !!input.name?.trim() &&
    input.contextMode !== "fork" &&
    input.isolation === undefined
  )
}

const unavailable = new Set([
  "AskUserQuestion",
  "question",
  "EndConversation",
  "EnterPlanMode",
  "ScheduleWakeup",
  "TaskOutput",
  "WaitForMcpServers",
  "Workflow",
  "workflow",
])
const backgroundTools = new Set([
  "Read",
  "read",
  "Grep",
  "grep",
  "Glob",
  "glob",
  "Bash",
  "bash",
  "shell",
  "PowerShell",
  "Edit",
  "edit",
  "Write",
  "write",
  "apply_patch",
  "NotebookEdit",
  "notebookedit",
  "WebFetch",
  "webfetch",
  "WebSearch",
  "websearch",
  "TodoWrite",
  "todowrite",
  "Skill",
  "skill",
  "ToolSearch",
  "EnterWorktree",
  "ExitWorktree",
  "Monitor",
  "TaskStop",
  "SendMessage",
  "workspace_read",
  "workspace_write",
  "canvas_workflow_list",
  "canvas_workflow_get",
  "canvas_workflow_create",
  "canvas_workflow_update",
  "canvas_workflow_validate",
  "canvas_workflow_runs",
  "canvas_workflow_status",
  "canvas_workflow_result",
  "canvas_workflow_save_result",
  "Artifact",
  "SubagentHandback",
])
const taskTools = new Set(["Task", "task", "Agent"])

export function tools(
  materialization: ToolRegistry.Materialization,
  input: {
    policy: Info
    depth: number
    child: boolean
    fork: boolean
    background: boolean
    plan: boolean
  },
): ToolRegistry.Materialization {
  const filtered =
    !input.child || input.fork
      ? materialization
      : ToolRegistry.without(
          materialization,
          new Set(
            materialization.definitions
              .filter((tool) => {
                if (tool.isMcp) return false
                if (unavailable.has(tool.name)) return true
                if (taskTools.has(tool.name)) return input.depth >= input.policy.maxDepth
                if (tool.name === "ExitPlanMode") return !input.plan
                return input.background && !backgroundTools.has(tool.name)
              })
              .map((tool) => tool.name),
          ),
        )
  // Forks inherit the parent's exact prefix. The leaf still enforces depth/mode.
  if (input.fork || (!input.policy.forkMode && !input.policy.backgroundDisabled)) return filtered
  return {
    ...filtered,
    definitions: filtered.definitions.map((tool) => {
      if (!taskTools.has(tool.name)) return tool
      const properties = tool.inputSchema.properties
      return new ToolDefinition({
        ...tool,
        description: tool.description.replace(
          /- You can optionally run agents in the background[^\n]*\n- Foreground vs background:[^\n]*/,
          input.policy.backgroundDisabled
            ? "- Background tasks are disabled. Agents run in the foreground and return their results before you continue."
            : "- Agents run in the background automatically. You will be notified when they finish. Continue independent work; do not poll, duplicate their work, or report their findings before their results arrive.",
        ),
        inputSchema: {
          ...tool.inputSchema,
          properties:
            properties &&
            Object.fromEntries(Object.entries(properties).filter(([name]) => name !== "run_in_background")),
        },
      })
    }),
  }
}

function positive(value: string | undefined, fallback: number) {
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback
}
