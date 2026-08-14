import path from "node:path"
import type { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import type { PermissionV1 } from "@opencode-ai/core/v1/permission"
import type { Agent } from "@/agent/agent"
import { AgentMemorySnapshot } from "@/memory/agent-snapshot"
import { MemoryPaths } from "@/memory/paths"
import { MemoryPrompt } from "@/memory/prompt"
import type { InstanceContext } from "@/project/instance-context"

export async function enrich(input: {
  agent: Agent.Info
  instance: InstanceContext
  globalConfig: ConfigV1.Info
  main: boolean
}) {
  const prompts = input.agent.prompt ? [input.agent.prompt] : []
  const permissions = [...input.agent.permission]

  if (input.main && MemoryPaths.enabled(input.globalConfig)) {
    const prompt = await MemoryPrompt.load({ instance: input.instance, globalConfig: input.globalConfig })
    if (prompt) prompts.push(prompt)
    permissions.push(...directoryPermissions(input.instance, MemoryPaths.auto(input)))
  }

  if (MemoryPaths.enabled(input.globalConfig) && input.agent.memory) {
    const memoryDir = MemoryPaths.agent({
      instance: input.instance,
      name: input.agent.name,
      scope: input.agent.memory,
    })
    if (input.agent.memory === "user") {
      const snapshot = await AgentMemorySnapshot.check({
        instance: input.instance,
        agent: input.agent.name,
        scope: input.agent.memory,
      })
      if (snapshot.action === "initialize") {
        await AgentMemorySnapshot.initialize({
          instance: input.instance,
          agent: input.agent.name,
          scope: input.agent.memory,
          snapshotTimestamp: snapshot.snapshotTimestamp,
        })
      }
    }
    prompts.push(
      await MemoryPrompt.buildMemoryPrompt({
        displayName: "Persistent Agent Memory",
        memoryDir,
        transcriptDir: MemoryPaths.transcripts(input.instance),
        extraGuidelines: [scopeNote(input.agent.memory)],
      }),
    )
    permissions.push(...directoryPermissions(input.instance, memoryDir))
  }

  return { ...input.agent, prompt: prompts.join("\n\n"), permission: permissions }
}

export function display(input: {
  instance: InstanceContext
  scope: "user" | "project" | "local" | undefined
}) {
  if (input.scope === "user") return `User (${path.join(MemoryPaths.base(), "agent-memory")}${path.sep})`
  if (input.scope === "project") return `Project (${path.join(".stodex", "agent-memory")}${path.sep})`
  if (input.scope === "local") {
    return `Local (${MemoryPaths.agent({ instance: input.instance, name: "...", scope: "local" })}${path.sep})`
  }
  return "None"
}

function scopeNote(scope: "user" | "project" | "local") {
  if (scope === "user") return "- Since this memory is user-scope, keep learnings general since they apply across all projects"
  if (scope === "project") {
    return "- Since this memory is project-scope and shared with your team via version control, tailor your memories to this project"
  }
  return "- Since this memory is local-scope (not checked into version control), tailor your memories to this project and machine"
}

function directoryPermissions(instance: InstanceContext, directory: string): PermissionV1.Ruleset {
  return [
    { permission: "external_directory", pattern: path.join(directory, "*"), action: "allow" },
    { permission: "edit", pattern: path.relative(instance.worktree, path.join(directory, "*")), action: "allow" },
  ]
}

export * as AgentMemory from "./agent-memory"
